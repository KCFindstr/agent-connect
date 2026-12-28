//! Dedicated read-only app-server for ephemeral turns. Never attach its notifications
//! or process to the managed seat's session.
use super::*;
use crate::prediction::PredictionRequest;

struct Sidecar {
    writer: NdjsonWriterHandle,
    pending: PendingRpcTable<CodexRequestId>,
    next_id: i64,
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
        let (codex_env, excluded_env) = collect_codex_provider_env(&BTreeMap::new());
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
        let proc = spawn_supervised_stdio_with_harness_env(
            key,
            &resolved.canonical_path,
            &args,
            cwd,
            port_base,
            &BTreeMap::new(),
            &codex_env,
        )?;
        let io = Self::bind(
            proc.stdin,
            proc.stdout,
            proc.stderr_task.abort_handle(),
            veto,
        );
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
                RPC_TIMEOUT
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

impl CodexDriver {
    pub(super) async fn run_side_question(
        &self,
        req: crate::btw::BtwDriverRequest,
        events: mpsc::Sender<crate::btw::BtwDriverEvent>,
        mut cancel: tokio::sync::watch::Receiver<bool>,
    ) -> DriverResult<()> {
        use crate::btw::BtwDriverEvent;
        let (mut io, mut proc) = Sidecar::spawn(
            self,
            format!("btw-codex-{}", req.btw_id),
            &req.canonical_cwd,
            req.port_base,
            None,
        )?;
        let result: DriverResult<()> = async {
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
                    &req,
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
                        build_codex_btw_thread_start_params(&req, disable_mcp_config),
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

            let _ = events
                .send(BtwDriverEvent::Started {
                    forked_from_session,
                })
                .await;

            if *cancel.borrow() {
                return Ok(());
            }

            let turn_resp = io
                .rpc(
                    "turn/start",
                    build_codex_btw_turn_start_params(&req, &thread_id),
                )
                .await?;
            let active_turn_id = turn_resp
                .pointer("/turn/id")
                .and_then(Value::as_str)
                .or_else(|| turn_resp.get("turnId").and_then(Value::as_str))
                .map(str::to_owned);

            let fence = req.display_fence(Some(thread_id.clone()));
            let mut normalizer = CodexNormalizerState {
                root_thread_id: Some(thread_id.clone()),
                ..Default::default()
            };
            if let Some(turn_id) = &active_turn_id {
                normalizer
                    .active_turn_by_thread
                    .insert(thread_id.clone(), turn_id.clone());
            }
            loop {
                if *cancel.borrow() {
                    break;
                }
                let maybe_frame = tokio::select! {
                    _ = cancel.changed() => break,
                    f = io.notifications.recv() => f,
                };
                let Some(frame) = maybe_frame else {
                    if *cancel.borrow() {
                        break;
                    }
                    let stderr = proc.stderr_ring.snapshot_redacted();
                    let detail = if stderr.trim().is_empty() {
                        "Codex /btw stream ended before turn completion".to_string()
                    } else {
                        format!(
                            "Codex /btw stream ended before turn completion: {}",
                            stderr.trim()
                        )
                    };
                    return Err(DriverError::Protocol(detail));
                };
                let method = frame.method.as_deref().unwrap_or("");
                let params = frame.params.as_ref().unwrap_or(&Value::Null);
                if !codex_btw_frame_matches(params, &thread_id, active_turn_id.as_deref()) {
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
                match method {
                    "turn/completed" => {
                        let status = params
                            .pointer("/turn/status")
                            .and_then(Value::as_str)
                            .unwrap_or("completed");
                        if status == "failed" {
                            let msg = params
                                .pointer("/turn/error/message")
                                .and_then(Value::as_str)
                                .unwrap_or("Codex /btw turn failed");
                            return Err(DriverError::Protocol(msg.to_string()));
                        }
                        if status != "completed" {
                            if *cancel.borrow() {
                                break;
                            }
                            return Err(DriverError::Protocol(format!(
                                "Codex /btw turn ended with status `{status}`"
                            )));
                        }
                        let _ = events.send(BtwDriverEvent::Completed).await;
                        break;
                    }
                    _ => {}
                }
            }

            let _ = io
                .rpc("thread/unsubscribe", ThreadIdOnlyParams { thread_id })
                .await;
            Ok(())
        }
        .await;

        let _ = proc
            .tree_guard
            .terminate_and_verify(&mut proc.child, None)
            .await;
        result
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
}
