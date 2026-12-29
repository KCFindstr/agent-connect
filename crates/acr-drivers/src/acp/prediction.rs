//! ACP-specific routes for read-only next-message suggestions.
//! Persist only the helper id, not a process, between Antigravity predictions.
use super::*;
use crate::health::{read_probe_stdout, ProbeWorkspace};
use crate::prediction::PredictionRequest;

const LIMIT: Duration = Duration::from_secs(10);
const MAX_HELPER_TURNS: u8 = 20;
const HELPER_MODEL: &str = "gemini-helium";

#[derive(Default)]
pub(super) struct Predictions(Mutex<BTreeMap<String, Arc<Mutex<Conversation>>>>);

#[derive(Default)]
struct Conversation {
    parent: String,
    generation: u64,
    disabled: bool,
    helper: Option<AgyHelper>,
}

struct AgyHelper {
    workspace: ProbeWorkspace,
    binary: ResolvedBinary,
    id: Option<String>,
    uses: u8,
}

impl AgyHelper {
    // Only session/new on this helper may populate id. Never pass a parent
    // id, a prefix, an option or an empty argument to conversations clean.
    async fn clean(binary: ResolvedBinary, id: String) {
        let Ok(scratch) = ProbeWorkspace::new() else {
            return;
        };
        if read_probe_stdout(
            &binary,
            &scratch.0,
            &["conversations", "clean", "--yes", &id],
            Duration::from_secs(5),
        )
        .await
        .is_none()
        {
            tracing::warn!("Could not clean up the Antigravity ephemeral session");
        }
    }
}

/// Removes a temporary Antigravity conversation created by `/btw` or prediction helpers.
/// Caller MUST ensure `id` is not a parent conversation ID.
pub(super) async fn clean_agy_conversation(binary: ResolvedBinary, id: String) {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return;
    }
    AgyHelper::clean(binary, trimmed.to_owned()).await;
}

impl Drop for AgyHelper {
    fn drop(&mut self) {
        // Rotation or an interrupted request. Explicit closure awaits cleanup below.
        if let (Some(id), Ok(runtime)) = (self.id.take(), tokio::runtime::Handle::try_current()) {
            runtime.spawn(Self::clean(self.binary.clone(), id));
        }
    }
}

impl Predictions {
    pub(super) async fn forget(&self, seat: &str) {
        let slot = self.0.lock().await.remove(seat);
        if let Some(slot) = slot {
            let helper = slot.lock().await.helper.take();
            if let Some(mut helper) = helper {
                if let Some(id) = helper.id.take() {
                    AgyHelper::clean(helper.binary.clone(), id).await;
                }
            }
        }
    }

    async fn acquire(
        &self,
        req: &PredictionRequest,
    ) -> Option<tokio::sync::OwnedMutexGuard<Conversation>> {
        let slot = self
            .0
            .lock()
            .await
            .entry(req.seat_id.clone())
            .or_default()
            .clone();
        let mut state = slot.lock_owned().await;
        if state.parent != req.session_id {
            *state = Conversation {
                parent: req.session_id.clone(),
                ..Default::default()
            };
        }
        (!state.disabled).then_some(state)
    }

    pub(super) async fn isolated(
        &self,
        driver: &GenericAcpDriver,
        req: PredictionRequest,
        mut cancel: watch::Receiver<bool>,
    ) -> Option<String> {
        if *cancel.borrow()
            || req.session_id.is_empty()
            || !matches!(driver.vendor, AcpVendor::Grok | AcpVendor::Antigravity)
        {
            return None;
        }
        let mut state = self.acquire(&req).await?;
        let binary = driver.resolve_executable().ok()?;
        if driver.vendor == AcpVendor::Antigravity
            && state
                .helper
                .as_ref()
                .is_none_or(|h| h.uses >= MAX_HELPER_TURNS || h.binary != binary)
        {
            state.helper = Some(AgyHelper {
                binary: binary.clone(),
                workspace: ProbeWorkspace::new().ok()?,
                id: None,
                uses: 0,
            });
        }
        let snap = driver.runtime_settings.snapshot();
        let harness = driver.vendor.harness_kind();
        let cli_env = driver.runtime_settings.load_cli_env(harness);
        let harness_env = acp_harness_env(driver.vendor, &snap);
        let cwd = state
            .helper
            .as_ref()
            .map(|h| h.workspace.0.clone())
            .unwrap_or_else(|| PathBuf::from(&req.canonical_cwd));
        let mut args = driver.vendor.base_args_for_mode(ApprovalMode::Manual);
        if driver.vendor == AcpVendor::Antigravity {
            if let Some(dir) = snap.config_dir_for(HarnessKind::Acp) {
                args.extend(["--app-data-dir".into(), dir.to_string_lossy().into_owned()]);
            }
        }
        let mut process = crate::process::spawn_supervised_stdio_with_policy(
            format!("prediction-{}", uuid::Uuid::new_v4()),
            &binary.canonical_path,
            &args,
            &cwd,
            req.port_base,
            &cli_env,
            &harness_env,
            &snap.process,
        )
        .ok()?;
        let _stderr = AbortOnDrop::new(process.stderr_task);
        let (stop_tx, stop_rx) = watch::channel(false);
        let output = Arc::new(std::sync::Mutex::new(Output::default()));
        let (blocked, mut denied) = watch::channel(false);
        let sdk = connect(
            process.stdout,
            process.stdin,
            stop_rx,
            output.clone(),
            blocked,
        )
        .await
        .ok()?;
        let prediction_model = snap.agy.prediction_model.as_deref();
        let result = tokio::select! {
            biased;
            _ = cancel.changed() => None,
            _ = denied.changed() => None,
            _ = tokio::time::sleep(LIMIT) => None,
            result = state.query(&sdk, &req, &output, prediction_model) => result,
        };
        if let Some(id) = state.helper.as_ref().and_then(|h| h.id.as_ref()) {
            if result.is_none() {
                let _ = sdk.send_notification("session/cancel", json!({"sessionId":id}));
            }
        }
        let _ = stop_tx.send(true);
        sdk.close_and_join().await;
        let _ = process
            .tree_guard
            .terminate_and_verify(&mut process.child, None)
            .await;
        if result.is_none()
            || state
                .helper
                .as_ref()
                .is_some_and(|h| h.uses >= MAX_HELPER_TURNS)
        {
            state.helper = None;
        }
        result
    }
}

impl AcpSession {
    pub(super) async fn predict_live(
        &self,
        req: PredictionRequest,
        mut cancel: watch::Receiver<bool>,
    ) -> Option<String> {
        if *cancel.borrow()
            || self.vendor != AcpVendor::Grok
            || self.session_id != req.session_id
            || self.fence.seat_id != req.seat_id
        {
            return None;
        }
        let mut state = self.predictions.acquire(&req).await?;
        {
            let norm = self.normalizer.lock().await;
            if norm.active_turn_id.is_some()
                || norm.active_detached_wake_id.is_some()
                || !matches!(&norm.last_settled_turn, Some((id, TurnOutcome::Completed)) if id == &req.turn_id)
            {
                return None;
            }
        }
        tokio::select! {
            biased;
            _ = cancel.changed() => None,
            result = state.suggest(&self.sdk) => result,
        }
    }
}

impl Conversation {
    async fn suggest(&mut self, sdk: &AcpSdkClient) -> Option<String> {
        self.generation += 1;
        match sdk
            .call_rpc(
                "_x.ai/suggestPrompt",
                json!({"sessionId":self.parent, "generation":self.generation}),
                LIMIT,
            )
            .await
        {
            Ok(reply)
                if reply.get("generation").and_then(Value::as_u64) == Some(self.generation) =>
            {
                reply.get("suggestion")?.as_str().map(str::to_owned)
            }
            Err(DriverError::Protocol(msg)) if msg == "ACP RPC error -32601" => {
                self.disabled = true;
                None
            }
            _ => None,
        }
    }

    async fn query(
        &mut self,
        sdk: &AcpSdkClient,
        req: &PredictionRequest,
        output: &std::sync::Mutex<Output>,
        preferred_model: Option<&str>,
    ) -> Option<String> {
        let raw = sdk
            .call_rpc("initialize", build_initialize_params(), LIMIT)
            .await
            .ok()?;
        let init: AcpInitializeResult = serde_json::from_value(raw).ok()?;
        init.validate().ok()?;
        if !init.supports_resume() {
            return None;
        }
        let Some(helper) = self.helper.as_mut() else {
            resume(sdk, &self.parent, &req.canonical_cwd).await?;
            return self.suggest(sdk).await;
        };
        if !is_agy_initialize(&init) {
            return None;
        }
        let cwd = helper.workspace.0.to_str()?;
        let session = if let Some(id) = helper.id.as_ref() {
            resume(sdk, id, cwd).await?
        } else {
            let new = sdk
                .call_rpc("session/new", json!({"cwd":cwd, "mcpServers":[]}), LIMIT)
                .await
                .ok()?;
            let id = new.get("sessionId")?.as_str()?;
            if id == req.session_id || uuid::Uuid::parse_str(id).ok()?.to_string() != id {
                return None;
            }
            helper.id = Some(id.to_string());
            new
        };
        let id = helper.id.as_deref()?;
        for attempt in 0..2 {
            // A fresh session response usually has the model catalog. Only start a second
            // CLI for sparse resume responses or to refresh after a rejected model id.
            let mut models = if attempt == 0 {
                advertised_models(&session)
            } else {
                BTreeMap::new()
            };
            if models.is_empty() {
                models = antigravity::read_agy_model_efforts(&helper.binary, &helper.workspace.0)
                    .await?;
            }
            let (model, effort) =
                helper_model_with_override(&models, &req.model_slug, preferred_model)?;
            match configure_read_only_session(
                AcpVendor::Antigravity,
                sdk,
                id,
                &session,
                model,
                effort,
            )
            .await
            {
                Ok(()) => break,
                Err(DriverError::HarnessRejected(
                    acr_core::error::RejectionCode::UnsupportedModel,
                )) => {
                    if attempt == 1 {
                        self.disabled = true;
                        return None;
                    }
                }
                Err(_) => return None,
            }
        }
        helper.uses += 1;
        output.lock().ok()?.session = Some(id.to_owned());
        let response = sdk
            .call_rpc(
                "session/prompt",
                json!({"sessionId":id,"prompt":[{"type":"text","text":req.prompt}]}),
                LIMIT,
            )
            .await
            .ok()?;
        if !matches!(
            response.get("stopReason")?.as_str()?,
            "end_turn" | "stop_sequence"
        ) {
            return None;
        }
        let text = std::mem::take(&mut output.lock().ok()?.text);
        if init.supports_close() {
            let _ = sdk
                .call_rpc(
                    "session/close",
                    json!({"sessionId":id}),
                    Duration::from_secs(1),
                )
                .await;
        }
        Some(text)
    }
}

async fn resume(sdk: &AcpSdkClient, id: &str, cwd: &str) -> Option<Value> {
    let session = sdk
        .call_rpc(
            "session/resume",
            json!({"sessionId":id, "cwd":cwd,"mcpServers":[]}),
            LIMIT,
        )
        .await
        .ok()?;
    if session
        .get("sessionId")
        .and_then(Value::as_str)
        .is_some_and(|returned| returned != id)
    {
        return None;
    }
    Some(session)
}

fn advertised_models(session: &Value) -> BTreeMap<String, Vec<String>> {
    acp_probe_details(session, None, None)
        .models
        .into_iter()
        .map(|model| (model.id, model.efforts))
        .collect()
}

#[cfg(test)]
fn helper_model<'a>(
    models: &'a BTreeMap<String, Vec<String>>,
    current: &'a str,
) -> Option<(&'a str, Option<&'a str>)> {
    helper_model_with_override(models, current, None)
}

fn helper_model_with_override<'a>(
    models: &'a BTreeMap<String, Vec<String>>,
    current: &'a str,
    preferred: Option<&'a str>,
) -> Option<(&'a str, Option<&'a str>)> {
    let model = if let Some(custom) = preferred.filter(|m| models.contains_key(*m)) {
        custom
    } else if models.contains_key(HELPER_MODEL) {
        HELPER_MODEL
    } else {
        tracing::info!("Antigravity helper model unavailable; using the seat model");
        current
    };
    let efforts = models.get(model)?;
    let minimum = antigravity::EFFORT_ORDER
        .iter()
        .copied()
        .find(|&level| efforts.iter().any(|entry| entry == level));
    Some((model, minimum.or((model == HELPER_MODEL).then_some("low"))))
}

#[derive(Default)]
struct Output {
    session: Option<String>,
    text: String,
}

impl Output {
    fn receive(&mut self, params: &Value) -> bool {
        let Some(id) = self.session.as_deref() else {
            return true;
        };
        if params.get("sessionId").and_then(Value::as_str) != Some(id) {
            return true;
        }
        match params
            .pointer("/update/sessionUpdate")
            .and_then(Value::as_str)
        {
            Some("tool_call" | "tool_call_update") => return false,
            Some("agent_message_chunk") => {
                if let Some(s) = params
                    .pointer("/update/content/text")
                    .and_then(Value::as_str)
                {
                    if self.text.len() + s.len() > 2048 {
                        return false;
                    }
                    self.text.push_str(s);
                }
            }
            _ => (),
        }
        true
    }
}

async fn connect(
    stdout: impl AsyncRead + Unpin + Send + 'static,
    stdin: impl AsyncWrite + Unpin + Send + 'static,
    cancel: watch::Receiver<bool>,
    output: Arc<std::sync::Mutex<Output>>,
    blocked: watch::Sender<bool>,
) -> DriverResult<Arc<AcpSdkClient>> {
    let denied = blocked.clone();
    AcpSdkClient::connect(
        stdout,
        stdin,
        cancel,
        None,
        |_| {},
        Arc::new(move |req, responder, _, _, _| {
            let _ = denied.send(true);
            Box::pin(async move {
                if req.method == "session/request_permission" {
                    let _ = responder.respond(json!({"outcome":{"outcome":"cancelled"}}));
                } else {
                    let _ = responder
                        .respond_with_error(agent_client_protocol::Error::method_not_found());
                }
                Ok(())
            })
        }),
        Arc::new(move |notif, _| {
            if notif.method == "session/update"
                && !output
                    .lock()
                    .unwrap_or_else(|err| err.into_inner())
                    .receive(&notif.params)
            {
                let _ = blocked.send(true);
            }
            Box::pin(async { Ok(()) })
        }),
        Box::new(|_| Box::pin(async {})),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[tokio::test]
    async fn grok_matches_generation_and_stops_when_unsupported() {
        let (client, server) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(client);
        let (_stop, stopped) = watch::channel(false);
        let (deny, _denied) = watch::channel(false);
        let sdk = connect(reader, writer, stopped, Arc::default(), deny)
            .await
            .unwrap();
        let (read, mut write) = tokio::io::split(server);
        let mut lines = BufReader::new(read).lines();
        let mut state = Conversation {
            parent: "sid".into(),
            ..Default::default()
        };
        for (generation, expected) in [(1, Some("Show me")), (2, None), (3, None)] {
            let respond = async {
                let msg: Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                assert_eq!(msg["method"], "_x.ai/suggestPrompt");
                assert_eq!(
                    msg["params"],
                    json!({"sessionId":"sid","generation":generation})
                );
                let mut response = json!({"jsonrpc":"2.0","id":msg["id"]});
                if generation == 3 {
                    response["error"] = json!({"code":-32601,"message":"method not found"});
                } else {
                    response["result"] = json!({"suggestion":"Show me","generation":1});
                }
                write
                    .write_all(format!("{response}\n").as_bytes())
                    .await
                    .unwrap();
            };
            let (result, ()) = tokio::join!(state.suggest(&sdk), respond);
            assert_eq!(result.as_deref(), expected);
        }
        assert!(state.disabled);
        sdk.close_and_join().await;
    }

    #[test]
    fn helper_prefers_low_cost_model_and_drops_foreign_output_and_tools() {
        let mut models = advertised_models(
            &json!({"configOptions":[{"category":"model","currentValue":"primary","options":[
                {"value":"primary","name":"Primary","supportedEffortLevels":["high","medium"]},
                {"value":"gemini-helium","name":"Helium","supportedEffortLevels":["high","low"]}
            ]}]}),
        );
        assert_eq!(
            helper_model(&models, "primary"),
            Some(("gemini-helium", Some("low")))
        );
        assert_eq!(
            helper_model_with_override(&models, "primary", Some("primary")),
            Some(("primary", Some("medium")))
        );
        assert_eq!(
            helper_model_with_override(&models, "primary", Some("nonexistent-model")),
            Some(("gemini-helium", Some("low")))
        );
        models.remove("gemini-helium");
        assert_eq!(
            helper_model(&models, "primary"),
            Some(("primary", Some("medium")))
        );
        let mut output = Output {
            session: Some("aux".into()),
            ..Default::default()
        };
        for (id, kind, text) in [
            ("parent", "agent_message_chunk", "foreign"),
            ("aux", "agent_thought_chunk", "reasoning"),
            ("aux", "agent_message_chunk", "suggestion"),
        ] {
            assert!(output.receive(&json!({"sessionId":id,"update":{"sessionUpdate":kind,"content":{"type":"text","text":text}}})));
        }
        assert_eq!(output.text, "suggestion");
        assert!(!output.receive(&json!({"sessionId":"aux","update":{"sessionUpdate":"tool_call"}})));
    }
}
