//! Dedicated read-only app-server for ephemeral turns. Never attach its notifications
//! or process to the managed seat's session.
use super::*;
use crate::prediction::PredictionRequest;

struct Sidecar {
    writer: NdjsonWriterHandle,
    pending: PendingRpcTable<CodexRequestId>,
    next_id: i64,
    rpc_timeout: Duration,
    notifications: mpsc::Receiver<CodexInboundFrame>,
    _tasks: crate::health::ProbeTasks,
}

impl Sidecar {
    fn spawn(
        driver: &CodexDriver,
        key: String,
        cwd: &str,
        port_base: u16,
        veto: Option<Arc<Notify>>,
    ) -> DriverResult<(Self, CodexProcessHandle)> {
        let resolved = driver.resolve_executable()?;
        let cwd = Path::new(cwd);
        let snap = driver.runtime_settings.snapshot();
        let rpc_timeout = snap.common_for(HarnessKind::Codex).request_timeout;
        let cli_env = driver.runtime_settings.load_cli_env(HarnessKind::Codex);
        let (codex_env, excluded_env, _) = collect_codex_provider_env_with_settings(&cli_env, &snap);
        let mut args = codex_btw_runtime_args_with_excluded_env(cwd, &excluded_env);
        if veto.is_some() {
            for option in [
                "features.shell_tool=false",
                "features.unified_exec=false",
                "features.multi_agent=false",
                "web_search=\"disabled\"",
            ] {
                args.extend(["-c".into(), option.into()]);
            }
        }
        let proc = spawn_supervised_stdio_with_policy(
            key,
            &resolved.canonical_path,
            &args,
            cwd,
            port_base,
            &cli_env,
            &codex_env,
            &snap.process,
        )?;
        let mut io = Self::bind(
            proc.stdin,
            proc.stdout,
            proc.stderr_task.abort_handle(),
            veto,
        );
        io.rpc_timeout = rpc_timeout;
        Ok((
            io,
            CodexProcessHandle {
                child: proc.child,
                tree_guard: proc.tree_guard,
                stderr_ring: proc.stderr_ring,
                stderr_task: proc.stderr_task,
            },
        ))
    }

    fn bind(
        stdin: impl AsyncWrite + Send + Unpin + 'static,
        stdout: impl AsyncRead + Send + Unpin + 'static,
        stderr: tokio::task::AbortHandle,
        veto: Option<Arc<Notify>>,
    ) -> Self {
        let (writer, writer_task) = NdjsonWriterHandle::spawn(stdin);
        let pending: PendingRpcTable<CodexRequestId> = PendingRpcTable::default();
        let pending_reader = pending.clone();
        let pending_close = pending.clone();
        let (notif_tx, notif_rx) = mpsc::channel::<CodexInboundFrame>(256);
        let writer_for_reader = writer.clone();

        let reader_task = crate::transport::spawn_ndjson_reader(
            stdout,
            move |line| {
                let pending_reader = pending_reader.clone();
                let notif_tx = notif_tx.clone();
                let veto = veto.clone();
                let writer_for_reader = writer_for_reader.clone();
                async move {
                    if let Ok(frame) = serde_json::from_str::<CodexInboundFrame>(&line) {
                        if let Some(veto) = &veto {
                            if is_tool_or_request(&frame) {
                                veto.notify_one();
                                return Err(DriverError::Closed);
                            }
                        }
                        if let (Some(id), None) = (frame.id.clone(), frame.method.as_deref()) {
                            let res = match frame.error {
                                Some(err) => Err(DriverError::Protocol(format!(
                                    "codex rpc error {}: {}",
                                    err.code, err.message
                                ))),
                                None => Ok(frame.result.unwrap_or(Value::Null)),
                            };
                            pending_reader.resolve(&id, res).await;
                        } else if let (Some(id), Some(_method)) =
                            (frame.id.clone(), frame.method.as_deref())
                        {
                            // Fail-closed decline any unexpected server approval/input request.
                            let _ = writer_for_reader
                                .send_json(&CodexOutboundResponse {
                                    id,
                                    result: json!({ "decision": "decline" }),
                                })
                                .await;
                        } else if frame.method.is_some() {
                            let _ = notif_tx.send(frame).await;
                        }
                    }
                    Ok(())
                }
            },
            move |err| async move {
                let reason = err
                    .map(|e| e.to_string())
                    .unwrap_or_else(|| "Codex sidecar stdout closed".to_string());
                pending_close.fail_all(&reason).await;
            },
        );

        Self {
            writer,
            pending,
            next_id: 1,
            rpc_timeout: RPC_TIMEOUT,
            notifications: notif_rx,
            _tasks: crate::health::ProbeTasks([
                reader_task.abort_handle(),
                writer_task.abort_handle(),
                stderr,
            ]),
        }
    }

    async fn rpc(
        &mut self,
        method: &'static str,
        params: impl serde::Serialize,
    ) -> DriverResult<Value> {
        let id = CodexRequestId::Int(self.next_id);
        self.next_id += 1;
        let unsubscribing = method == "thread/unsubscribe";
        call_rpc_with_timeout(
            &self.writer,
            &self.pending,
            id.clone(),
            &CodexOutboundRequest {
                id,
                method,
                params: Some(params),
            },
            if unsubscribing {
                Duration::from_secs(3)
            } else {
                self.rpc_timeout
            },
            unsubscribing,
            method,
        )
        .await
    }

    async fn initialize(&mut self, cwd: &str) -> DriverResult<Option<HashMap<String, Value>>> {
        let init_val = self
            .rpc(
                "initialize",
                InitializeParams {
                    client_info: ClientInfo {
                        name: "agent-connect".to_string(),
                        title: Some("Agent Connect".to_string()),
                        version: env!("CARGO_PKG_VERSION").to_string(),
                    },
                    capabilities: Some(InitializeCapabilities {
                        experimental_api: true,
                    }),
                },
            )
            .await?;
        let init: InitializeResult = serde_json::from_value(init_val).map_err(|err| {
            DriverError::Protocol(format!("invalid codex initialize result: {err}"))
        })?;
        if init.user_agent.trim().is_empty() {
            return Err(DriverError::Protocol(
                "Codex initialize missing userAgent".into(),
            ));
        }
        self.writer
            .send_json(&CodexOutboundNotification::<Value> {
                method: "initialized",
                params: None,
            })
            .await?;
        let config = self
            .rpc("config/read", json!({ "cwd": cwd, "includeLayers": true }))
            .await?;
        codex_btw_disable_mcp_config(&config)
    }

    async fn predict(&mut self, req: PredictionRequest) -> Option<String> {
        let config = self.initialize(&req.canonical_cwd).await.ok()?;
        // Prediction forks require a loaded, persisted parent in this app-server. They
        // reject config overrides, so confine the load first. No parent turn is started.
        let parent = self
            .rpc(
                "thread/resume",
                ThreadResumeParams {
                    thread_id: req.session_id.clone(),
                    cwd: Some(req.canonical_cwd.clone()),
                    model: (!req.model_slug.is_empty()).then_some(req.model_slug),
                    approval_policy: Some(wire::AskForApproval::Simple("never".into())),
                    approvals_reviewer: None,
                    sandbox: Some("read-only".into()),
                    developer_instructions: None,
                    config,
                    exclude_turns: Some(true),
                    ephemeral: None,
                },
            )
            .await
            .ok()?;
        if parent.pointer("/thread/id")?.as_str()? != req.session_id {
            return None;
        }
        let fork = self
            .rpc(
                "thread/fork",
                json!({
                    "threadId": req.session_id,
                    "ephemeral": true,
                    "experimentalPredictionMode": true,
                    "excludeTurns": true,
                }),
            )
            .await
            .ok()?;
        let child = fork.pointer("/thread/id")?.as_str()?;
        if child.is_empty()
            || child == req.session_id
            || !fork.pointer("/thread/ephemeral")?.as_bool()?
        {
            return None;
        }
        let started = self
            .rpc(
                "turn/start",
                json!({
                    "threadId": child,
                    "input": [{"type": "text", "text": req.prompt}],
                    "approvalPolicy": "never",
                    "sandboxPolicy": {"type":"readOnly", "networkAccess":false},
                }),
            )
            .await
            .ok()?;
        let turn = started.pointer("/turn/id")?.as_str()?;
        let mut answer = None;
        while let Some(frame) = self.notifications.recv().await {
            let Some(params) = frame.params else {
                continue;
            };
            if !codex_btw_frame_matches(&params, child, Some(turn)) {
                continue;
            }
            match frame.method.as_deref() {
                Some("item/completed")
                    if params.pointer("/item/type")?.as_str()? == "agentMessage" =>
                {
                    answer = Some(params.pointer("/item/text")?.as_str()?.to_owned());
                }
                Some("turn/completed") => {
                    return if params.pointer("/turn/status")?.as_str()? == "completed" {
                        answer
                    } else {
                        None
                    }
                }
                _ => (),
            }
        }
        None
    }
}

pub(super) async fn predict(
    driver: &CodexDriver,
    req: PredictionRequest,
    mut cancel: watch::Receiver<bool>,
) -> Option<String> {
    if *cancel.borrow() || req.session_id.trim().is_empty() {
        return None;
    }
    let veto = Arc::new(Notify::new());
    let (mut io, mut proc) = Sidecar::spawn(
        driver,
        format!("prediction-codex-{}", req.turn_id),
        &req.canonical_cwd,
        req.port_base,
        Some(veto.clone()),
    )
    .ok()?;
    // Veto covers server requests even if a turn/start response is still outstanding.
    let result = tokio::select! {
        biased;
        _ = cancel.changed() => None,
        _ = veto.notified() => None,
        text = io.predict(req) => text,
    };
    let _ = proc
        .tree_guard
        .terminate_and_verify(&mut proc.child, None)
        .await;
    result
}

fn is_tool_or_request(frame: &CodexInboundFrame) -> bool {
    match frame.method.as_deref() {
        None => false,
        Some(_) if frame.id.is_some() => true,
        Some("item/started" | "item/completed") => !matches!(
            frame
                .params
                .as_ref()
                .and_then(|p| p.pointer("/item/type"))
                .and_then(Value::as_str),
            Some("userMessage" | "agentMessage" | "reasoning" | "plan")
        ),
        _ => false,
    }
}

struct CodexBtwLive {
    io: Sidecar,
    proc: Option<CodexProcessHandle>,
    thread_id: String,
    req: crate::btw::BtwSessionOpenRequest,
    dirty: bool,
}

impl Drop for CodexBtwLive {
    fn drop(&mut self) {
        if let Some(proc) = &self.proc {
            proc.stderr_task.abort();
        }
    }
}

struct CodexBtwSession {
    forked_from_session: bool,
    closed: std::sync::atomic::AtomicBool,
    live: tokio::sync::Mutex<Option<CodexBtwLive>>,
}

impl CodexBtwSession {
    async fn open_over_io(
        mut io: Sidecar,
        proc: Option<CodexProcessHandle>,
        req: crate::btw::BtwSessionOpenRequest,
    ) -> DriverResult<Self> {
        let compat = req.as_compat_request(String::new());
        let disable_mcp_config = io.initialize(&req.canonical_cwd).await?;
        let mut forked_from_session = false;
        let mut thread_resp: Option<Value> = None;

        if let Some(source_tid) = req
            .source_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let fork_params = build_codex_btw_thread_fork_params(
                &compat,
                source_tid,
                disable_mcp_config.clone(),
            );
            match io.rpc("thread/fork", fork_params).await {
                Ok(resp) => {
                    forked_from_session = true;
                    thread_resp = Some(resp);
                }
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        source_thread = %source_tid,
                        "Codex /btw thread/fork failed; falling back to ephemeral thread/start"
                    );
                }
            }
        }

        let thread_resp = match thread_resp {
            Some(resp) => resp,
            None => {
                io.rpc(
                    "thread/start",
                    build_codex_btw_thread_start_params(&compat, disable_mcp_config),
                )
                .await?
            }
        };

        let thread_id = thread_resp
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .or_else(|| thread_resp.get("threadId").and_then(Value::as_str))
            .ok_or_else(|| DriverError::Protocol("Codex /btw missing thread id".into()))?
            .to_string();

        Ok(Self {
            forked_from_session,
            closed: std::sync::atomic::AtomicBool::new(false),
            live: tokio::sync::Mutex::new(Some(CodexBtwLive {
                io,
                proc,
                thread_id,
                req,
                dirty: false,
            })),
        })
    }
}

#[async_trait::async_trait]
impl crate::btw::BtwSession for CodexBtwSession {
    fn forked_from_session(&self) -> bool {
        self.forked_from_session
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    async fn ask(
        &self,
        turn: crate::btw::BtwTurnRequest,
        events: mpsc::Sender<crate::btw::BtwDriverEvent>,
        mut cancel: watch::Receiver<bool>,
    ) -> DriverResult<()> {
        use crate::btw::BtwDriverEvent;
        let mut guard = self.live.lock().await;
        if guard.as_ref().is_some_and(|live| live.dirty) {
            if let Some(mut dead) = guard.take() {
                if let Some(mut proc) = dead.proc.take() {
                    proc.stderr_task.abort();
                    let _ = proc
                        .tree_guard
                        .terminate_and_verify(&mut proc.child, None)
                        .await;
                }
            }
            self.closed.store(true, Ordering::Release);
            return Err(DriverError::Closed);
        }
        let Some(live) = guard.as_mut() else {
            self.closed.store(true, Ordering::Release);
            return Err(DriverError::Closed);
        };

        let _ = events
            .send(BtwDriverEvent::Started {
                forked_from_session: self.forked_from_session,
            })
            .await;

        if *cancel.borrow() {
            return Ok(());
        }

        live.dirty = true;
        let compat = live.req.as_compat_request(turn.prompt.clone());
        let prompt_text = crate::btw::format_btw_turn_prompt(turn.turn_number, &turn.prompt);
        let turn_start_params = build_codex_btw_turn_start_params_for_turn(
            &compat,
            &live.thread_id,
            prompt_text,
            &turn.mentions,
            &turn.attachments,
        );
        let turn_resp = tokio::select! {
            biased;
            _ = cancel.changed() => {
                // Cancelled before `turn/start` returned a `turn_id` we can interrupt safely.
                if let Some(mut dead) = guard.take() {
                    if let Some(mut proc) = dead.proc.take() {
                        proc.stderr_task.abort();
                        let _ = proc
                            .tree_guard
                            .terminate_and_verify(&mut proc.child, None)
                            .await;
                    }
                }
                self.closed.store(true, Ordering::Release);
                return Err(DriverError::Closed);
            }
            res = live.io.rpc("turn/start", turn_start_params) => match res {
                Ok(resp) => resp,
                Err(err) => {
                    if matches!(err, DriverError::Closed | DriverError::Transport(_) | DriverError::Timeout(_)) {
                        if let Some(mut dead) = guard.take() {
                            if let Some(mut proc) = dead.proc.take() {
                                proc.stderr_task.abort();
                                let _ = proc
                                    .tree_guard
                                    .terminate_and_verify(&mut proc.child, None)
                                    .await;
                            }
                        }
                        self.closed.store(true, Ordering::Release);
                    } else {
                        live.dirty = false;
                    }
                    return Err(err);
                }
            }
        };
        let active_turn_id = turn_resp
            .pointer("/turn/id")
            .and_then(Value::as_str)
            .or_else(|| turn_resp.get("turnId").and_then(Value::as_str))
            .map(str::to_owned);

        let fence = live.req.display_fence(Some(live.thread_id.clone()));
        let mut normalizer = CodexNormalizerState {
            root_thread_id: Some(live.thread_id.clone()),
            ..Default::default()
        };
        if let Some(turn_id) = &active_turn_id {
            normalizer
                .active_turn_by_thread
                .insert(live.thread_id.clone(), turn_id.clone());
        }

        let mut cancelled = false;
        let mut transport_broken = false;
        let turn_res: DriverResult<()> = loop {
            if *cancel.borrow() {
                cancelled = true;
                break Ok(());
            }
            let maybe_frame = tokio::select! {
                _ = cancel.changed() => {
                    cancelled = true;
                    break Ok(());
                }
                f = live.io.notifications.recv() => f,
            };
            let Some(frame) = maybe_frame else {
                if *cancel.borrow() {
                    cancelled = true;
                    break Ok(());
                }
                transport_broken = true;
                let stderr = live
                    .proc
                    .as_ref()
                    .map(|p| p.stderr_ring.snapshot_redacted())
                    .unwrap_or_default();
                let detail = if stderr.trim().is_empty() {
                    "Codex /btw stream ended before turn completion".to_string()
                } else {
                    format!(
                        "Codex /btw stream ended before turn completion: {}",
                        stderr.trim()
                    )
                };
                break Err(DriverError::Protocol(detail));
            };
            let method = frame.method.as_deref().unwrap_or("");
            let params = frame.params.as_ref().unwrap_or(&Value::Null);
            if !codex_btw_frame_matches(params, &live.thread_id, active_turn_id.as_deref()) {
                continue;
            }
            if matches!(
                method,
                "item/agentMessage/delta"
                    | "item/reasoning/summaryTextDelta"
                    | "item/reasoning/textDelta"
                    | "item/reasoning/summaryPartAdded"
                    | "item/started"
                    | "item/completed"
            ) {
                for (_, item) in normalize_codex_frame(&fence, &mut normalizer, &frame) {
                    if let Some(chat) = BtwDriverEvent::from_display(item) {
                        let _ = events.send(chat).await;
                    }
                }
            }
            if method == "turn/completed" {
                let status = params
                    .pointer("/turn/status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                if status == "failed" {
                    let msg = params
                        .pointer("/turn/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("Codex /btw turn failed");
                    break Err(DriverError::Protocol(msg.to_string()));
                }
                if status != "completed" {
                    if *cancel.borrow() {
                        cancelled = true;
                        break Ok(());
                    }
                    break Err(DriverError::Protocol(format!(
                        "Codex /btw turn ended with status `{status}`"
                    )));
                }
                let _ = events.send(BtwDriverEvent::Completed).await;
                break Ok(());
            }
        };

        if cancelled && !transport_broken {
            // Interrupt ONLY the active turn and wait for `turn/completed` inside ONE bounded
            // 5s budget so a hung `turn/interrupt` RPC cannot stall cleanup for 30s.
            if let Some(turn_id) = active_turn_id.as_deref() {
                let thread_id = live.thread_id.clone();
                let settle = tokio::time::timeout(Duration::from_secs(5), async {
                    let _ = live
                        .io
                        .rpc(
                            "turn/interrupt",
                            TurnInterruptParams {
                                thread_id: thread_id.clone(),
                                turn_id: turn_id.to_owned(),
                            },
                        )
                        .await;
                    while let Some(frame) = live.io.notifications.recv().await {
                        if frame.method.as_deref() == Some("turn/completed") {
                            let params = frame.params.as_ref().unwrap_or(&Value::Null);
                            if codex_btw_frame_matches(params, &thread_id, Some(turn_id)) {
                                return true;
                            }
                        }
                    }
                    false
                })
                .await;
                if !matches!(settle, Ok(true)) {
                    transport_broken = true;
                }
            } else {
                transport_broken = true;
            }
        }

        if transport_broken {
            if let Some(mut dead) = guard.take() {
                if let Some(mut proc) = dead.proc.take() {
                    proc.stderr_task.abort();
                    let _ = proc
                        .tree_guard
                        .terminate_and_verify(&mut proc.child, None)
                        .await;
                }
            }
            self.closed.store(true, Ordering::Release);
            return match turn_res {
                Err(err) => Err(err),
                Ok(()) => Err(DriverError::Closed),
            };
        }

        live.dirty = false;
        turn_res
    }

    async fn close(&self) {
        self.closed.store(true, Ordering::Release);
        if let Some(mut live) = self.live.lock().await.take() {
            if !live.dirty {
                let _ = live
                    .io
                    .rpc(
                        "thread/unsubscribe",
                        ThreadIdOnlyParams {
                            thread_id: live.thread_id.clone(),
                        },
                    )
                    .await;
            }
            if let Some(mut proc) = live.proc.take() {
                proc.stderr_task.abort();
                let _ = proc
                    .tree_guard
                    .terminate_and_verify(&mut proc.child, None)
                    .await;
            }
        }
    }
}

impl CodexDriver {
    pub(super) async fn open_side_question_session(
        &self,
        req: crate::btw::BtwSessionOpenRequest,
    ) -> DriverResult<Arc<dyn crate::btw::BtwSession>> {
        let (io, mut proc) = Sidecar::spawn(
            self,
            format!("btw-codex-{}", req.btw_id),
            &req.canonical_cwd,
            req.port_base,
            None,
        )?;
        match CodexBtwSession::open_over_io(io, None, req).await {
            Ok(session) => {
                if let Some(live) = session.live.lock().await.as_mut() {
                    live.proc = Some(proc);
                }
                Ok(Arc::new(session))
            }
            Err(err) => {
                let _ = proc
                    .tree_guard
                    .terminate_and_verify(&mut proc.child, None)
                    .await;
                Err(err)
            }
        }
    }

    pub(super) async fn consume_quota_reset_credit(
        &self,
        credit_id: Option<&str>,
        idempotency_key: &str,
    ) -> DriverResult<acr_core::quota_resets::UseQuotaResetResult> {
        let workspace = crate::health::ProbeWorkspace::new()?;
        let cwd = workspace.0.to_string_lossy().into_owned();
        let (mut io, mut proc) = Sidecar::spawn(
            self,
            format!("codex-reset-{}", uuid::Uuid::new_v4().simple()),
            &cwd,
            0,
            None,
        )?;
        let res = io
            .consume_quota_reset_over_io(credit_id, idempotency_key)
            .await;
        let _ = proc
            .tree_guard
            .terminate_and_verify(&mut proc.child, None)
            .await;
        res
    }
}

impl Sidecar {
    async fn consume_quota_reset_over_io(
        &mut self,
        credit_id: Option<&str>,
        idempotency_key: &str,
    ) -> DriverResult<acr_core::quota_resets::UseQuotaResetResult> {
        use acr_core::quota_resets::{UseQuotaResetOutcome, UseQuotaResetResult};

        let init_val = self
            .rpc(
                "initialize",
                InitializeParams {
                    client_info: ClientInfo {
                        name: "agent-connect".to_string(),
                        title: Some("Agent Connect".to_string()),
                        version: env!("CARGO_PKG_VERSION").to_string(),
                    },
                    capabilities: Some(InitializeCapabilities {
                        experimental_api: true,
                    }),
                },
            )
            .await?;
        let init: InitializeResult = serde_json::from_value(init_val).map_err(|err| {
            DriverError::Protocol(format!("invalid codex initialize result: {err}"))
        })?;
        if init.user_agent.trim().is_empty() {
            return Err(DriverError::Protocol(
                "Codex initialize missing userAgent".into(),
            ));
        }
        self.writer
            .send_json(&CodexOutboundNotification::<Value> {
                method: "initialized",
                params: None,
            })
            .await?;

        let mut params = serde_json::Map::new();
        params.insert("idempotencyKey".into(), json!(idempotency_key));
        if let Some(cid) = credit_id.map(str::trim).filter(|s| !s.is_empty()) {
            params.insert("creditId".into(), json!(cid));
        }

        // Send EXACTLY ONE consume RPC; never auto-retry on timeout/transport/protocol ambiguity.
        let outcome = match self
            .rpc(
                "account/rateLimitResetCredit/consume",
                Value::Object(params),
            )
            .await
        {
            Ok(resp) => wire::quota::parse_codex_consume_outcome(&resp),
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    "Codex account/rateLimitResetCredit/consume returned ambiguous error; reporting unknown without retry"
                );
                UseQuotaResetOutcome::Unknown
            }
        };

        // Best-effort read of the updated credit summary after the attempt.
        let resets = match self.rpc("account/rateLimits/read", json!({})).await {
            Ok(val) => serde_json::from_value::<CodexRateLimitsEnvelope>(val)
                .ok()
                .and_then(|env| wire::quota::parse_codex_quota_resets(&env, Utc::now())),
            Err(_) => None,
        };

        Ok(UseQuotaResetResult { outcome, resets })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[tokio::test]
    async fn prediction_uses_only_a_distinct_ephemeral_fork_and_aborts_on_tools() {
        for tool in [false, true] {
            let (client, server) = tokio::io::duplex(8192);
            let (rx, tx) = tokio::io::split(client);
            let veto = Arc::new(Notify::new());
            let mut io = Sidecar::bind(
                tx,
                rx,
                tokio::spawn(async {}).abort_handle(),
                Some(veto.clone()),
            );
            let predict = async {
                let req = PredictionRequest {
                    session_id: "parent".into(),
                    turn_id: "previous".into(),
                    prompt: "predict".into(),
                    model_slug: "same-model".into(),
                    canonical_cwd: "/repo".into(),
                    seat_id: "seat".into(),
                    effort: None,
                    port_base: 4301,
                    trust_profile: acr_core::domain::TrustProfile::UserTrusted,
                };
                tokio::select! {
                    biased;
                    _ = veto.notified() => None,
                    text = io.predict(req) => text,
                }
            };
            let peer = async {
                let (rx, mut tx) = tokio::io::split(server);
                let mut lines = BufReader::new(rx).lines();
                for method in [
                    "initialize",
                    "initialized",
                    "config/read",
                    "thread/resume",
                    "thread/fork",
                    "turn/start",
                ] {
                    let line = lines.next_line().await.unwrap().unwrap();
                    let request: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(request["method"], method);
                    let p = &request["params"];
                    let result = match method {
                        "initialize" => json!({"userAgent":"test"}),
                        "initialized" => continue,
                        "config/read" => json!({"config":{"mcp_servers":{"inherited":{}}}}),
                        "thread/resume" => {
                            assert_eq!(p["model"], "same-model");
                            assert_eq!(p["sandbox"], "read-only");
                            assert_eq!(p["config"]["mcp_servers.inherited.enabled"], false);
                            json!({"thread":{"id":"parent"}})
                        }
                        "thread/fork" => {
                            assert_eq!(
                                p,
                                &json!({"threadId":"parent","ephemeral":true,"experimentalPredictionMode":true,"excludeTurns":true})
                            );
                            json!({"thread":{"id":"fork","ephemeral":true}})
                        }
                        _ => {
                            assert_eq!(p["threadId"], "fork");
                            assert_eq!(p["input"][0]["text"], "predict");
                            assert_eq!(p["approvalPolicy"], "never");
                            json!({"turn":{"id":"t"}})
                        }
                    };
                    let reply = json!({"id":request["id"], "result":result});
                    tx.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                }
                let kind = if tool {
                    "commandExecution"
                } else {
                    "agentMessage"
                };
                for event in [
                    json!({"method":"item/started","params":{"threadId":"fork","turnId":"t","item":{"type":kind}}}),
                    json!({"method":"item/completed","params":{"threadId":"fork","turnId":"t","item":{"type":"agentMessage","text":"accepted"}}}),
                    json!({"method":"item/completed","params":{"threadId":"parent","turnId":"t","item":{"type":"agentMessage","text":"unrelated"}}}),
                    json!({"method":"turn/completed","params":{"threadId":"fork","turn":{"id":"t","status":"completed"}}}),
                ] {
                    tx.write_all(format!("{event}\n").as_bytes()).await.unwrap();
                }
            };
            let (answer, ()) = tokio::time::timeout(Duration::from_secs(2), async {
                tokio::join!(predict, peer)
            })
            .await
            .unwrap();
            assert_eq!(answer.as_deref(), (!tool).then_some("accepted"));
        }
    }

    #[tokio::test]
    async fn consume_quota_reset_maps_all_outcomes_sorts_credits_and_never_retries_on_error() {
        use acr_core::quota_resets::UseQuotaResetOutcome;

        for (wire_outcome, expected, fail_rpc) in [
            ("reset", UseQuotaResetOutcome::Reset, false),
            ("nothingToReset", UseQuotaResetOutcome::NothingToReset, false),
            ("noCredit", UseQuotaResetOutcome::NoCredit, false),
            ("alreadyRedeemed", UseQuotaResetOutcome::AlreadyRedeemed, false),
            ("unexpectedStatus", UseQuotaResetOutcome::Unknown, false),
            ("", UseQuotaResetOutcome::Unknown, true),
        ] {
            let (client, server) = tokio::io::duplex(8192);
            let (rx, tx) = tokio::io::split(client);
            let mut io = Sidecar::bind(tx, rx, tokio::spawn(async {}).abort_handle(), None);
            let consume_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let consume_calls_peer = Arc::clone(&consume_calls);

            let run = io.consume_quota_reset_over_io(Some("cred-soon"), "idem-123");
            let peer = async move {
                let (rx, mut tx) = tokio::io::split(server);
                let mut lines = BufReader::new(rx).lines();
                while let Some(line) = lines.next_line().await.unwrap() {
                    let req: Value = serde_json::from_str(&line).unwrap();
                    let method = req["method"].as_str().unwrap_or("");
                    match method {
                        "initialize" => {
                            let reply = json!({"id": req["id"], "result": {"userAgent": "codex/0.167.0"}});
                            tx.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                        }
                        "initialized" => {}
                        "account/rateLimitResetCredit/consume" => {
                            consume_calls_peer.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            assert_eq!(req["params"]["creditId"], "cred-soon");
                            assert_eq!(req["params"]["idempotencyKey"], "idem-123");
                            let reply = if fail_rpc {
                                json!({"id": req["id"], "error": {"code": -32000, "message": "gateway timeout"}})
                            } else {
                                json!({"id": req["id"], "result": {"outcome": wire_outcome}})
                            };
                            tx.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                        }
                        "account/rateLimits/read" => {
                            let reply = json!({
                                "id": req["id"],
                                "result": {
                                    "rateLimits": {},
                                    "rateLimitResetCredits": {
                                        "availableCount": 3,
                                        "credits": [
                                            {"id": "cred-no-exp", "title": "Evergreen", "resetType": "codexRateLimits", "status": "available", "grantedAt": 1700000000, "expiresAt": null},
                                            {"id": "cred-later", "title": "Later", "resetType": "codexRateLimits", "status": "available", "grantedAt": 1700000000, "expiresAt": 1900000000},
                                            {"id": "cred-redeemed", "title": "Used", "resetType": "codexRateLimits", "status": "redeemed", "grantedAt": 1700000000, "expiresAt": 1800000000},
                                            {"id": "cred-soon", "title": "Soonest", "resetType": "codexRateLimits", "status": "available", "grantedAt": 1700000000, "expiresAt": 1800000000}
                                        ]
                                    }
                                }
                            });
                            tx.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                            break;
                        }
                        other => panic!("unexpected RPC method: {other}"),
                    }
                }
            };

            let (result, ()) = tokio::time::timeout(Duration::from_secs(2), async {
                tokio::join!(run, peer)
            })
            .await
            .unwrap();
            let result = result.unwrap();
            assert_eq!(result.outcome, expected);
            assert_eq!(
                consume_calls.load(std::sync::atomic::Ordering::SeqCst),
                1,
                "consume RPC must be sent exactly once and never auto-retried"
            );
            let resets = result.resets.expect("post-consume resets read");
            assert_eq!(resets.available_count, 3);
            assert!(resets.usable);
            let ids: Vec<&str> = resets.credits.iter().map(|c| c.credit_id.as_str()).collect();
            assert_eq!(ids, vec!["cred-soon", "cred-later", "cred-no-exp"]);
        }
    }

    #[tokio::test]
    async fn codex_btw_session_supports_multi_turn_and_turn_interrupt_without_closing_fork() {
        use crate::btw::{BtwDriverEvent, BtwSession, BtwSessionOpenRequest, BtwTurnRequest};

        let (client, server) = tokio::io::duplex(16 * 1024);
        let (rx, tx) = tokio::io::split(client);
        let io = Sidecar::bind(tx, rx, tokio::spawn(async {}).abort_handle(), None);

        let peer = tokio::spawn(async move {
            let (rx, mut tx) = tokio::io::split(server);
            let mut lines = BufReader::new(rx).lines();
            let mut turn_num = 0;
            while let Some(line) = lines.next_line().await.unwrap() {
                let req: Value = serde_json::from_str(&line).unwrap();
                match req["method"].as_str().unwrap_or("") {
                    "initialize" => {
                        let r = json!({"id": req["id"], "result": {"userAgent": "codex/0.167.0"}});
                        tx.write_all(format!("{r}\n").as_bytes()).await.unwrap();
                    }
                    "initialized" => {}
                    "config/read" => {
                        let r = json!({"id": req["id"], "result": {"config": {}}});
                        tx.write_all(format!("{r}\n").as_bytes()).await.unwrap();
                    }
                    "thread/fork" => {
                        assert_eq!(req["params"]["ephemeral"], true);
                        assert_eq!(req["params"]["sandbox"], "read-only");
                        let r = json!({"id": req["id"], "result": {"thread": {"id": "fork-1", "ephemeral": true}}});
                        tx.write_all(format!("{r}\n").as_bytes()).await.unwrap();
                    }
                    "turn/start" => {
                        turn_num += 1;
                        let tid = format!("turn-{turn_num}");
                        assert_eq!(req["params"]["threadId"], "fork-1");
                        let r = json!({"id": req["id"], "result": {"turn": {"id": tid}}});
                        tx.write_all(format!("{r}\n").as_bytes()).await.unwrap();
                        if turn_num == 2 {
                            // Wait for turn/interrupt before completing turn-2.
                            continue;
                        }
                        let msg = json!({"method": "item/completed", "params": {"threadId": "fork-1", "turnId": tid, "item": {"type": "agentMessage", "id": format!("m-{turn_num}"), "text": format!("reply-{turn_num}")}}});
                        let done = json!({"method": "turn/completed", "params": {"threadId": "fork-1", "turn": {"id": tid, "status": "completed"}}});
                        tx.write_all(format!("{msg}\n{done}\n").as_bytes()).await.unwrap();
                    }
                    "turn/interrupt" => {
                        assert_eq!(req["params"]["turnId"], "turn-2");
                        let r = json!({"id": req["id"], "result": {}});
                        let done = json!({"method": "turn/completed", "params": {"threadId": "fork-1", "turn": {"id": "turn-2", "status": "interrupted"}}});
                        tx.write_all(format!("{r}\n{done}\n").as_bytes()).await.unwrap();
                    }
                    "thread/unsubscribe" => {
                        let r = json!({"id": req["id"], "result": {}});
                        tx.write_all(format!("{r}\n").as_bytes()).await.unwrap();
                        break;
                    }
                    other => panic!("unexpected RPC: {other}"),
                }
            }
        });

        let open_req = BtwSessionOpenRequest {
            btw_id: "btw-codex-multi".into(),
            seat_id: "seat-1".into(),
            canonical_cwd: "/repo".into(),
            model_slug: "gpt-5".into(),
            effort: None,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            source_session_id: Some("parent-1".into()),
            claude_resume_at: None,
            port_base: 0,
            turn_timeout: Duration::from_secs(30),
        };
        let session = CodexBtwSession::open_over_io(io, None, open_req)
            .await
            .unwrap();
        assert!(session.forked_from_session());

        // Turn 1 completes.
        let (ev_tx, mut ev_rx) = mpsc::channel(32);
        let (_c1_tx, c1_rx) = watch::channel(false);
        session
            .ask(
                BtwTurnRequest {
                    turn_key: "btw-codex-multi".into(),
                    turn_number: 1,
                    prompt: "first".into(),
                    attachments: vec![],
                    mentions: vec![],
                },
                ev_tx,
                c1_rx,
            )
            .await
            .unwrap();
        let mut saw_completed = false;
        while let Ok(ev) = ev_rx.try_recv() {
            if matches!(ev, BtwDriverEvent::Completed) {
                saw_completed = true;
            }
        }
        assert!(saw_completed);

        // Turn 2 is interrupted mid-flight; fork must stay alive.
        let (ev_tx2, _ev_rx2) = mpsc::channel(32);
        let (c2_tx, c2_rx) = watch::channel(false);
        let ask2 = session.ask(
            BtwTurnRequest {
                turn_key: "btw-codex-multi-t2".into(),
                turn_number: 2,
                prompt: "cancel me".into(),
                attachments: vec![],
                mentions: vec![],
            },
            ev_tx2,
            c2_rx,
        );
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            let _ = c2_tx.send(true);
        });
        ask2.await.unwrap();

        // Turn 3 still succeeds on the exact same ephemeral fork!
        let (ev_tx3, mut ev_rx3) = mpsc::channel(32);
        let (_c3_tx, c3_rx) = watch::channel(false);
        session
            .ask(
                BtwTurnRequest {
                    turn_key: "btw-codex-multi-t3".into(),
                    turn_number: 3,
                    prompt: "third".into(),
                    attachments: vec![],
                    mentions: vec![],
                },
                ev_tx3,
                c3_rx,
            )
            .await
            .unwrap();
        let mut saw_t3 = false;
        while let Ok(ev) = ev_rx3.try_recv() {
            if matches!(ev, BtwDriverEvent::Completed) {
                saw_t3 = true;
            }
        }
        assert!(saw_t3);

        session.close().await;
        peer.await.unwrap();
    }

    #[tokio::test]
    async fn consume_quota_reset_forwards_identical_idempotency_key_and_maps_already_redeemed() {
        use acr_core::quota_resets::UseQuotaResetOutcome;

        let seen_keys = Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
        let mut outcomes = Vec::new();

        for attempt in 0..2 {
            let (client, server) = tokio::io::duplex(8192);
            let (rx, tx) = tokio::io::split(client);
            let mut io = Sidecar::bind(tx, rx, tokio::spawn(async {}).abort_handle(), None);
            let seen_peer = Arc::clone(&seen_keys);

            let run = io.consume_quota_reset_over_io(Some("cred-42"), "same-idem-key-001");
            let peer = async move {
                let (rx, mut tx) = tokio::io::split(server);
                let mut lines = BufReader::new(rx).lines();
                while let Some(line) = lines.next_line().await.unwrap() {
                    let req: Value = serde_json::from_str(&line).unwrap();
                    match req["method"].as_str().unwrap_or("") {
                        "initialize" => {
                            let r = json!({"id": req["id"], "result": {"userAgent": "codex/0.167.0"}});
                            tx.write_all(format!("{r}\n").as_bytes()).await.unwrap();
                        }
                        "initialized" => {}
                        "account/rateLimitResetCredit/consume" => {
                            let cid = req["params"]["creditId"].as_str().unwrap().to_owned();
                            let idem = req["params"]["idempotencyKey"].as_str().unwrap().to_owned();
                            seen_peer.lock().unwrap().push((cid, idem));
                            let r = if attempt == 0 {
                                // First submission encounters an ambiguous error.
                                json!({"id": req["id"], "error": {"code": -32000, "message": "upstream timeout"}})
                            } else {
                                // Second submission with the SAME idempotencyKey returns alreadyRedeemed.
                                json!({"id": req["id"], "result": {"outcome": "alreadyRedeemed"}})
                            };
                            tx.write_all(format!("{r}\n").as_bytes()).await.unwrap();
                        }
                        "account/rateLimits/read" => {
                            let r = if attempt == 0 {
                                // Ambiguous read failure -> resets must be None, NOT faked as 0.
                                json!({"id": req["id"], "error": {"code": -32000, "message": "unavailable"}})
                            } else {
                                // Confirmed 0 remaining credits -> resets is Some(available_count=0).
                                json!({"id": req["id"], "result": {"rateLimits": {}, "rateLimitResetCredits": {"availableCount": 0, "credits": []}}})
                            };
                            tx.write_all(format!("{r}\n").as_bytes()).await.unwrap();
                            break;
                        }
                        other => panic!("unexpected RPC: {other}"),
                    }
                }
            };
            let (res, ()) = tokio::time::timeout(Duration::from_secs(2), async {
                tokio::join!(run, peer)
            })
            .await
            .unwrap();
            let res = res.unwrap();
            outcomes.push((res.outcome, res.resets));
        }

        assert_eq!(
            *seen_keys.lock().unwrap(),
            vec![
                ("cred-42".into(), "same-idem-key-001".into()),
                ("cred-42".into(), "same-idem-key-001".into()),
            ]
        );
        assert_eq!(outcomes[0].0, UseQuotaResetOutcome::Unknown);
        assert!(outcomes[0].1.is_none());
        assert_eq!(outcomes[1].0, UseQuotaResetOutcome::AlreadyRedeemed);
        assert_eq!(
            serde_json::to_value(outcomes[1].0).unwrap(),
            json!("already_redeemed")
        );
        let resets = outcomes[1].1.as_ref().expect("confirmed 0 count returned");
        assert_eq!(resets.available_count, 0);
        assert!(resets.credits.is_empty());
    }
}
