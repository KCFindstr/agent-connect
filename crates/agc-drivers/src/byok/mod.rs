//! Direct HTTPS SSE streaming `ByokApiDriver` for OpenAI, Anthropic, and Gemini REST APIs
//! plus scoped image-generation artifact stub (`P0.7`, `P1.11`, `P1.12`, `P2.3`).
//!
//! Security & lifecycle boundaries:
//! - Production default uses `FailClosedByokSecretProvider` (NEVER reads env vars or `env_allowlist`!).
//! - HTTP client construction FAILS CLOSED if `redirect::Policy::none()` cannot be configured
//!   (never falling back to an unconstrained default client, `P0.7`).
//! - Production base URLs strictly require `https://` with valid host authority (no userinfo,
//!   query, or fragment); plaintext loopback mock helper is strictly `#[cfg(test)]` (`P0.7`).
//! - Raw HTTP error bodies are NEVER echoed into `TurnOutcome::Failed`.
//! - Byte-safe SSE parsing verifies explicit vendor completion signals, stops promptly on
//!   completion, enforces per-chunk inactivity timeout, and rejects truncated EOF (`P1.11`).
//! - Worker start is gated AFTER `TurnAcknowledged` + `TurnStarted`, and the active turn slot
//!   is retained until AFTER `TurnTerminal` is emitted across completion, interrupt, shutdown,
//!   and drop (`P1.12`).

pub mod sse;

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use agc_core::domain::{HarnessKind, SubagentInteractionTier};
use agc_core::ids::RedactedSecret;
use agc_core::runtime::{SessionFence, ThreadScope};
use async_trait::async_trait;
use chrono::Utc;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::task::JoinHandle;

use crate::manifest::{DriverCapabilities, DriverManifest, SchemaCompatibility};
use crate::ndjson::compose_literal_prompt;
use crate::protocol::{
    derive_launch_policy_revision, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest,
    DriverResult, EventOrigin, FencedDriverEvent, ProcessTreeTerminationProof, ReconcileOutcome,
    SessionReleaseReceipt, TurnOutcome, VerifiedLaunchPlan,
};
use crate::trait_def::{AgentDriver, DriverEventChannels, DriverSession};
use crate::transport::CONTROL_SEND_TIMEOUT;

use self::sse::{parse_vendor_sse_event, ByokVendor, SseFrameParser};

pub const BYOK_SCHEMA_HASH: &str = "byok-rest-sse-v1";
const BYOK_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const BYOK_RESPONSE_HEADER_TIMEOUT: Duration = Duration::from_secs(45);
const BYOK_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(90);

/// Injected secret lookup abstraction (wired to OS Keychain in `agc-daemon`).
///
/// Security invariant (`P0.7`): `get_api_key_for_origin` binds credential lookup to the exact
/// normalized target origin (`scheme://host[:port]`). By default, `get_api_key(vendor)` is ONLY
/// returned for the vendor's official default HTTPS origin — custom override URLs NEVER silently
/// receive official vendor API keys unless explicitly bound via `with_origin_key` / custom override!
pub trait ByokSecretProvider: Send + Sync {
    fn get_api_key(&self, vendor: ByokVendor) -> Option<RedactedSecret>;

    /// Origin-bound credential lookup (`P0.7`).
    fn get_api_key_for_origin(&self, vendor: ByokVendor, origin: &str) -> Option<RedactedSecret> {
        let official = default_vendor_base_url(vendor);
        if origin.eq_ignore_ascii_case(official) {
            return self.get_api_key(vendor);
        }
        #[cfg(test)]
        if origin.starts_with("http://127.0.0.1:") || origin.starts_with("http://[::1]:") {
            return self.get_api_key(vendor);
        }
        None
    }
}

/// Fail-closed default provider (`P0.7`): returns `None` for all vendors so production BYOK
/// NEVER silently reads ambient environment variables or generic `env_allowlist` secrets.
#[derive(Debug, Default)]
pub struct FailClosedByokSecretProvider;

impl ByokSecretProvider for FailClosedByokSecretProvider {
    fn get_api_key(&self, _vendor: ByokVendor) -> Option<RedactedSecret> {
        None
    }
}

/// Explicit in-memory secret provider for Keychain adapters & deterministic tests, supporting
/// explicit origin-bound credentials (`P0.7`).
#[derive(Default)]
pub struct StaticByokSecretProvider {
    keys: BTreeMap<ByokVendor, RedactedSecret>,
    origin_keys: BTreeMap<(ByokVendor, String), RedactedSecret>,
}

impl StaticByokSecretProvider {
    pub fn new(keys: BTreeMap<ByokVendor, RedactedSecret>) -> Self {
        Self {
            keys,
            origin_keys: BTreeMap::new(),
        }
    }

    pub fn with_key(mut self, vendor: ByokVendor, key: impl Into<String>) -> Self {
        self.keys.insert(vendor, RedactedSecret::new(key.into()));
        self
    }

    /// Explicitly binds a credential to a validated custom `https://` origin (`P0.7`).
    pub fn with_origin_key(
        mut self,
        vendor: ByokVendor,
        origin: impl AsRef<str>,
        key: impl Into<String>,
    ) -> DriverResult<Self> {
        let validated = validate_https_base_url(origin.as_ref())?;
        let parsed = reqwest::Url::parse(&validated)
            .map_err(|_| DriverError::InvalidEndpoint("malformed credential origin".into()))?;
        self.origin_keys.insert(
            (vendor, parsed.origin().ascii_serialization()),
            RedactedSecret::new(key.into()),
        );
        Ok(self)
    }
}

impl ByokSecretProvider for StaticByokSecretProvider {
    fn get_api_key(&self, vendor: ByokVendor) -> Option<RedactedSecret> {
        self.keys.get(&vendor).cloned()
    }

    fn get_api_key_for_origin(&self, vendor: ByokVendor, origin: &str) -> Option<RedactedSecret> {
        if let Some(bound) = self.origin_keys.get(&(vendor, origin.to_string())) {
            return Some(bound.clone());
        }
        let official = default_vendor_base_url(vendor);
        if origin.eq_ignore_ascii_case(official) {
            return self.keys.get(&vendor).cloned();
        }
        #[cfg(test)]
        if origin.starts_with("http://127.0.0.1:") || origin.starts_with("http://[::1]:") {
            return self.keys.get(&vendor).cloned();
        }
        None
    }
}

/// Request & response contracts for Drawing Corner image generation stub.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGenerationRequest {
    pub prompt: String,
    pub model_slug: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGenerationArtifact {
    pub mime_type: String,
    pub bytes: Vec<u8>,
    pub model_slug: String,
}

/// Infers `ByokVendor` cleanly from a `model_slug`.
pub fn infer_byok_vendor(model_slug: &str) -> ByokVendor {
    let lower = model_slug.to_ascii_lowercase();
    if lower.starts_with("claude") {
        ByokVendor::Anthropic
    } else if lower.starts_with("gemini") {
        ByokVendor::Gemini
    } else {
        ByokVendor::OpenAi
    }
}

/// Default official HTTPS base URL for each BYOK vendor (`P0.7`).
pub fn default_vendor_base_url(vendor: ByokVendor) -> &'static str {
    match vendor {
        ByokVendor::OpenAi => "https://api.openai.com",
        ByokVendor::Anthropic => "https://api.anthropic.com",
        ByokVendor::Gemini => "https://generativelanguage.googleapis.com",
    }
}

/// Strictly parses and validates a production BYOK `https://` base URL via `reqwest::Url::parse`
/// (`P0.7`). Rejects non-https schemes, credentials/userinfo, query strings, fragments, and invalid
/// ports/hosts WITHOUT EVER echoing the rejected URL string in error messages!
pub fn validate_https_base_url(base_url: &str) -> DriverResult<String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| DriverError::InvalidEndpoint("malformed BYOK base URL".into()))?;
    if parsed.scheme() != "https" {
        return Err(DriverError::InvalidEndpoint(
            "BYOK base URL must use https:// scheme".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(DriverError::InvalidEndpoint(
            "BYOK base URL must not contain embedded credentials".into(),
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(DriverError::InvalidEndpoint(
            "BYOK base URL must not contain query or fragment".into(),
        ));
    }
    if parsed.host_str().map(str::is_empty).unwrap_or(true) {
        return Err(DriverError::InvalidEndpoint(
            "BYOK base URL missing valid host authority".into(),
        ));
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

/// Validates that `candidate_url` shares the exact `(scheme, host, port)` origin of `authorized_base`
/// before any vendor API key is attached to the outbound HTTP request (`P0.7`).
fn verify_credential_origin(
    candidate_url: &str,
    authorized_base: &str,
) -> DriverResult<reqwest::Url> {
    let target = reqwest::Url::parse(candidate_url)
        .map_err(|_| DriverError::InvalidEndpoint("malformed BYOK request URL".into()))?;
    let expected = reqwest::Url::parse(authorized_base)
        .map_err(|_| DriverError::InvalidEndpoint("malformed authorized BYOK base URL".into()))?;
    if target.origin() != expected.origin() {
        return Err(DriverError::InvalidEndpoint(
            "BYOK request URL escaped authorized credential origin".into(),
        ));
    }
    if !target.username().is_empty() || target.password().is_some() {
        return Err(DriverError::InvalidEndpoint(
            "BYOK request URL must not carry userinfo".into(),
        ));
    }
    Ok(target)
}

/// Direct `reqwest` SSE streaming driver implementing `AgentDriver`.
pub struct ByokApiDriver {
    manifest: DriverManifest,
    /// `Err` if TLS/redirect-disabled HTTP client failed to initialize (`P0.7` fail closed!).
    client: Result<reqwest::Client, String>,
    secrets: Arc<dyn ByokSecretProvider>,
    base_url_overrides: BTreeMap<ByokVendor, String>,
}

impl Default for ByokApiDriver {
    fn default() -> Self {
        Self::new(Arc::new(FailClosedByokSecretProvider))
    }
}

impl ByokApiDriver {
    pub fn new(secrets: Arc<dyn ByokSecretProvider>) -> Self {
        // P0.7: NEVER fall back to `reqwest::Client::new()` if hardened builder fails!
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(BYOK_CONNECT_TIMEOUT)
            .build()
            .map_err(|err| format!("failed to build hardened BYOK HTTP client: {err}"));

        Self {
            manifest: DriverManifest {
                driver_id: "byok-rest-sse".to_string(),
                harness: HarnessKind::Byok,
                display_name: "BYOK Direct API (OpenAI / Anthropic / Gemini)".to_string(),
                pinned_cli_version: "1.0.0".to_string(),
                schema_hash: BYOK_SCHEMA_HASH.to_string(),
                executable_candidates_windows: Vec::new(),
                executable_candidates_macos: Vec::new(),
                executable_candidates_linux: Vec::new(),
                capabilities: DriverCapabilities {
                    supports_structured_approvals: false,
                    supports_concurrent_approvals: false,
                    supports_turn_steer: false,
                    supports_mid_turn_prompt_steer: false,
                    supports_turn_interrupt: true,
                    supports_session_load: false,
                    supports_session_resume: false,
                    supports_native_slash_commands: false,
                    supports_pty_handoff: false,
                    supports_rate_limit_events: false,
                    default_subagent_tier: SubagentInteractionTier::ApprovalAndCancel,
                },
            },
            client,
            secrets,
            base_url_overrides: BTreeMap::new(),
        }
    }

    /// Configures a custom `https://` endpoint override (`P0.7`).
    pub fn with_base_url(
        mut self,
        vendor: ByokVendor,
        base_url: impl AsRef<str>,
    ) -> DriverResult<Self> {
        let validated = validate_https_base_url(base_url.as_ref())?;
        self.base_url_overrides.insert(vendor, validated);
        Ok(self)
    }

    /// Loopback-only plaintext HTTP override strictly confined to `#[cfg(test)]` (`P0.7`)!
    #[cfg(test)]
    fn with_loopback_http_base_url_for_tests(
        mut self,
        vendor: ByokVendor,
        base_url: impl AsRef<str>,
    ) -> DriverResult<Self> {
        let trimmed = base_url.as_ref().trim().trim_end_matches('/');
        let parsed = reqwest::Url::parse(trimmed)
            .map_err(|_| DriverError::InvalidEndpoint("malformed test loopback URL".into()))?;
        let is_loopback = parsed.scheme() == "http"
            && matches!(parsed.host_str(), Some("127.0.0.1" | "[::1]"))
            && parsed.username().is_empty()
            && parsed.password().is_none();
        if !is_loopback {
            return Err(DriverError::InvalidEndpoint(
                "test HTTP override must bind to loopback 127.0.0.1 or [::1]".into(),
            ));
        }
        self.base_url_overrides
            .insert(vendor, parsed.as_str().trim_end_matches('/').to_string());
        Ok(self)
    }

    /// Scoped image-generation entry point for Drawing Corner (stub until endpoint key enabled).
    pub async fn generate_image_artifact(
        &self,
        req: ImageGenerationRequest,
    ) -> DriverResult<ImageGenerationArtifact> {
        let vendor = infer_byok_vendor(&req.model_slug);
        if self.secrets.get_api_key(vendor).is_none() {
            return Err(DriverError::MissingApiKey {
                vendor: vendor.as_str().to_string(),
            });
        }
        Err(DriverError::Unsupported(format!(
            "BYOK image generation transport not yet enabled for model `{}`",
            req.model_slug
        )))
    }
}

#[async_trait]
impl AgentDriver for ByokApiDriver {
    fn manifest(&self) -> &DriverManifest {
        &self.manifest
    }

    async fn probe_compatibility(&self) -> DriverResult<SchemaCompatibility> {
        Ok(SchemaCompatibility::Verified {
            cli_version: "1.0.0".to_string(),
            schema_hash: BYOK_SCHEMA_HASH.to_string(),
        })
    }

    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan> {
        if let Err(err) = &self.client {
            return Err(DriverError::Transport(err.clone()));
        }
        let policy_revision = derive_launch_policy_revision(&request);
        Ok(VerifiedLaunchPlan::new_verified(
            self.manifest.driver_id.clone(),
            "https://api".to_string(),
            None,
            None,
            "1.0.0".to_string(),
            BYOK_SCHEMA_HASH.to_string(),
            self.manifest.capabilities.clone(),
            request,
            policy_revision,
        ))
    }

    async fn spawn_session(
        &self,
        plan: VerifiedLaunchPlan,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)> {
        plan.verify_for_driver(&self.manifest.driver_id)?;
        let client = self
            .client
            .as_ref()
            .map_err(|err| DriverError::Transport(err.clone()))?
            .clone();

        let (control_tx, control_rx) = mpsc::channel(64);
        let (delta_tx, delta_rx) = mpsc::channel(256);

        let vendor = infer_byok_vendor(&plan.request.model_slug);
        let base_url = self.base_url_overrides.get(&vendor).cloned();
        let target_base = base_url
            .as_deref()
            .unwrap_or_else(|| default_vendor_base_url(vendor));
        let target_origin = reqwest::Url::parse(target_base)
            .map(|u| u.origin().ascii_serialization())
            .unwrap_or_default();
        // P0.7: Bind credential lookup to the exact authorized target origin!
        let api_key = self.secrets.get_api_key_for_origin(vendor, &target_origin);

        let session_id = format!("byok-{}", plan.request.connection_id);
        let fence = SessionFence {
            connection_id: plan.request.connection_id.clone(),
            seat_id: plan.request.seat_id.clone(),
            daemon_epoch: plan.request.daemon_epoch,
            conn_gen: plan.request.conn_gen,
            harness_session_id: Some(session_id.clone()),
        };

        let verified_cli = plan.verified_cli_version().to_string();
        let policy_rev = plan.policy_revision();
        let _ = control_tx
            .send(FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin: EventOrigin::LiveTurn,
                emitted_at: Utc::now(),
                event: DriverEvent::SessionBound {
                    harness_session_id: session_id,
                    cli_version: verified_cli,
                    canonical_cwd: plan.request.canonical_cwd.clone(),
                    policy_revision: policy_rev,
                },
            })
            .await;

        let session = ByokSession {
            fence,
            vendor,
            model_slug: plan.request.model_slug,
            api_key,
            base_url,
            client,
            control_tx,
            delta_tx,
            closed: Arc::new(AtomicBool::new(false)),
            lifecycle_lock: Arc::new(Mutex::new(())),
            slot_state: Arc::new(Mutex::new(ByokSlotState::default())),
        };

        Ok((
            Box::new(session),
            DriverEventChannels {
                control: control_rx,
                deltas: delta_rx,
            },
        ))
    }
}

struct ActiveByokTurn {
    turn_id: String,
    handle: JoinHandle<()>,
}

#[derive(Default)]
struct ByokSlotState {
    active: Option<ActiveByokTurn>,
    /// Retained AFTER worker finishes streaming UNTIL `TurnTerminal` is actually published so
    /// no new turn can overtake settlement (`P1.12`).
    settling_turn_id: Option<String>,
}

struct ByokSession {
    fence: SessionFence,
    vendor: ByokVendor,
    model_slug: String,
    api_key: Option<RedactedSecret>,
    base_url: Option<String>,
    client: reqwest::Client,
    control_tx: mpsc::Sender<FencedDriverEvent>,
    delta_tx: mpsc::Sender<FencedDriverEvent>,
    closed: Arc<AtomicBool>,
    /// Serializes `StartTurn` acceptance (ack+start) against `InterruptTurn`/`Shutdown` (`P1.12`).
    lifecycle_lock: Arc<Mutex<()>>,
    /// Short-lived slot lock — NEVER held across `.await` control-channel sends (`P1.12`)!
    slot_state: Arc<Mutex<ByokSlotState>>,
}

impl ByokSession {
    /// Aborts any active HTTP streaming worker, awaits join, and emits bounded `TurnTerminal`
    /// while retaining settlement ownership through publication (`P1.12`).
    async fn abort_and_settle_active_turn(
        &self,
        expected_turn_id: Option<&str>,
        outcome: TurnOutcome,
    ) -> DriverResult<Option<String>> {
        let _lifecycle = self.lifecycle_lock.lock().await;
        let taken = {
            let mut st = self.slot_state.lock().await;
            if let Some(req_tid) = expected_turn_id {
                let active_id = st.active.as_ref().map(|a| a.turn_id.clone());
                if active_id.as_deref() != Some(req_tid) {
                    return Err(DriverError::StaleTurn {
                        expected: req_tid.to_string(),
                        active: active_id,
                    });
                }
            }
            if let Some(active) = st.active.take() {
                st.settling_turn_id = Some(active.turn_id.clone());
                Some(active)
            } else {
                None
            }
        };
        if let Some(active) = taken {
            active.handle.abort();
            let _ = active.handle.await;
            let sent = tokio::time::timeout(
                CONTROL_SEND_TIMEOUT,
                self.control_tx.send(FencedDriverEvent {
                    fence: self.fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::TurnTerminal {
                        turn_id: active.turn_id.clone(),
                        outcome,
                    },
                }),
            )
            .await;
            match sent {
                Ok(Ok(())) => {
                    let mut st = self.slot_state.lock().await;
                    if st.settling_turn_id.as_deref() == Some(active.turn_id.as_str()) {
                        st.settling_turn_id = None;
                    }
                    Ok(Some(active.turn_id))
                }
                _ => {
                    // P1.12: Make lost terminal delivery observable & fence further dispatch!
                    self.closed.store(true, Ordering::SeqCst);
                    Err(DriverError::ControlBackpressure(
                        "BYOK control channel failed or timed out publishing TurnTerminal".into(),
                    ))
                }
            }
        } else {
            Ok(None)
        }
    }
}

impl Drop for ByokSession {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.slot_state.try_lock() {
            if let Some(active) = guard.active.take() {
                active.handle.abort();
            }
        }
    }
}

#[async_trait]
impl DriverSession for ByokSession {
    fn fence(&self) -> &SessionFence {
        &self.fence
    }

    async fn send_fenced(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
    ) -> DriverResult<()> {
        if expected_fence != &self.fence {
            return Err(DriverError::FenceMismatch(format!(
                "expected {:?}, session holds {:?}",
                expected_fence, self.fence
            )));
        }
        if self.closed.load(Ordering::SeqCst) && !matches!(request, DriverRequest::Shutdown) {
            return Err(DriverError::Closed);
        }

        match request {
            DriverRequest::StartTurn {
                client_request_id,
                prompt_text,
                attributed_context,
                target_thread,
                ..
            } => {
                if !matches!(target_thread, ThreadScope::Lead) {
                    return Err(DriverError::Unsupported(
                        "BYOK driver only supports ThreadScope::Lead".into(),
                    ));
                }
                let api_key = self
                    .api_key
                    .clone()
                    .ok_or_else(|| DriverError::MissingApiKey {
                        vendor: self.vendor.as_str().to_string(),
                    })?;

                let full_prompt =
                    compose_literal_prompt(&prompt_text, attributed_context.as_deref());
                let turn_id = client_request_id.clone();

                // P1.12: Hold `lifecycle_lock` across single atomic acceptance (`closed` check ->
                // slot reserve -> bounded ack/start -> worker release) so Interrupt/Shutdown can
                // NEVER interleave between TurnAcknowledged and TurnStarted!
                let _lifecycle = self.lifecycle_lock.lock().await;
                if self.closed.load(Ordering::SeqCst) {
                    return Err(DriverError::Closed);
                }
                let (start_tx, start_rx) = oneshot::channel::<()>();
                {
                    let mut st = self.slot_state.lock().await;
                    if let Some(ref settling) = st.settling_turn_id {
                        return Err(DriverError::Protocol(format!(
                            "BYOK turn `{settling}` terminal settlement still pending"
                        )));
                    }
                    if let Some(existing) = st.active.as_ref() {
                        if !existing.handle.is_finished() {
                            return Err(DriverError::Protocol(format!(
                                "BYOK turn `{}` already active; wait or interrupt before starting another turn",
                                existing.turn_id
                            )));
                        }
                        st.active = None;
                    }

                    let vendor = self.vendor;
                    let model = self.model_slug.clone();
                    let base_url = self.base_url.clone();
                    let client = self.client.clone();
                    let fence = self.fence.clone();
                    let control_tx = self.control_tx.clone();
                    let delta_tx = self.delta_tx.clone();
                    let slot_ref = Arc::clone(&self.slot_state);
                    let closed_ref = Arc::clone(&self.closed);
                    let worker_turn_id = turn_id.clone();
                    let worker_scope = target_thread.clone();

                    let handle = tokio::spawn(async move {
                        if start_rx.await.is_err() {
                            return;
                        }
                        let outcome = stream_byok_request(
                            &client,
                            vendor,
                            base_url.as_deref(),
                            api_key.expose_secret(),
                            &model,
                            &full_prompt,
                            &fence,
                            &worker_scope,
                            &worker_turn_id,
                            &delta_tx,
                        )
                        .await;
                        // P1.12: Transition `active -> settling_turn_id` under lock, RELEASE lock
                        // immediately, publish bounded `TurnTerminal`, and ONLY clear `settling_turn_id`
                        // after publication succeeds! On timeout/failure, fence the session!
                        let should_emit = {
                            let mut guard = slot_ref.lock().await;
                            let still_owned = guard
                                .active
                                .as_ref()
                                .map(|a| a.turn_id.as_str() == worker_turn_id.as_str())
                                .unwrap_or(false);
                            if still_owned {
                                guard.active = None;
                                guard.settling_turn_id = Some(worker_turn_id.clone());
                            }
                            still_owned
                        };
                        if should_emit {
                            let sent = tokio::time::timeout(
                                CONTROL_SEND_TIMEOUT,
                                control_tx.send(FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: worker_scope,
                                    origin: EventOrigin::LiveTurn,
                                    emitted_at: Utc::now(),
                                    event: DriverEvent::TurnTerminal {
                                        turn_id: worker_turn_id.clone(),
                                        outcome,
                                    },
                                }),
                            )
                            .await;
                            match sent {
                                Ok(Ok(())) => {
                                    let mut guard = slot_ref.lock().await;
                                    if guard.settling_turn_id.as_deref()
                                        == Some(worker_turn_id.as_str())
                                    {
                                        guard.settling_turn_id = None;
                                    }
                                }
                                _ => {
                                    closed_ref.store(true, Ordering::SeqCst);
                                    crate::transport::emit_fault_bounded(
                                        &control_tx,
                                        fence,
                                        "BYOK control channel timed out publishing TurnTerminal; session fenced"
                                            .to_string(),
                                        false,
                                    )
                                    .await;
                                }
                            }
                        }
                    });

                    st.active = Some(ActiveByokTurn {
                        turn_id: turn_id.clone(),
                        handle,
                    });
                }

                let ack_res = tokio::time::timeout(
                    CONTROL_SEND_TIMEOUT,
                    self.control_tx.send(FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: target_thread.clone(),
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::TurnAcknowledged {
                            client_request_id: Some(client_request_id),
                            turn_id: turn_id.clone(),
                            queued: false,
                        },
                    }),
                )
                .await;
                let start_ok = if matches!(ack_res, Ok(Ok(()))) {
                    matches!(
                        tokio::time::timeout(
                            CONTROL_SEND_TIMEOUT,
                            self.control_tx.send(FencedDriverEvent {
                                fence: self.fence.clone(),
                                thread_scope: target_thread,
                                origin: EventOrigin::LiveTurn,
                                emitted_at: Utc::now(),
                                event: DriverEvent::TurnStarted { turn_id },
                            }),
                        )
                        .await,
                        Ok(Ok(()))
                    )
                } else {
                    false
                };

                if !start_ok {
                    let mut guard = self.slot_state.lock().await;
                    if let Some(active) = guard.active.take() {
                        active.handle.abort();
                    }
                    return Err(DriverError::ControlBackpressure(
                        "BYOK control channel closed or backpressured during turn start".into(),
                    ));
                }

                // Release gated HTTP worker now that ack & start are delivered in order!
                let _ = start_tx.send(());
            }
            DriverRequest::InterruptTurn {
                correlation_id,
                turn_id,
                target_thread,
                ..
            } => {
                if !matches!(target_thread, ThreadScope::Lead) {
                    return Err(DriverError::Unsupported(
                        "BYOK driver only supports ThreadScope::Lead interrupts".into(),
                    ));
                }
                let interrupted_tid = self
                    .abort_and_settle_active_turn(turn_id.as_deref(), TurnOutcome::Interrupted)
                    .await?;
                if let Some(corr) = correlation_id {
                    let _ = tokio::time::timeout(
                        CONTROL_SEND_TIMEOUT,
                        self.control_tx.send(FencedDriverEvent {
                            fence: self.fence.clone(),
                            thread_scope: target_thread.clone(),
                            origin: EventOrigin::LiveTurn,
                            emitted_at: Utc::now(),
                            event: DriverEvent::InterruptSettled {
                                correlation_id: corr,
                                target_thread,
                                turn_id: interrupted_tid,
                                outcome: TurnOutcome::Interrupted,
                            },
                        }),
                    )
                    .await;
                }
            }
            DriverRequest::Shutdown => {
                self.closed.store(true, Ordering::SeqCst);
                let _ = self
                    .abort_and_settle_active_turn(None, TurnOutcome::Interrupted)
                    .await;
            }
            DriverRequest::ReconcileHistory {
                correlation_id,
                scope,
            } => {
                let _ = self
                    .control_tx
                    .send(FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::Reconciliation,
                        emitted_at: Utc::now(),
                        event: DriverEvent::ReconciliationResult {
                            scope,
                            correlation_id,
                            outcome: ReconcileOutcome::UnresolvedIndeterminate {
                                reason: "BYOK REST turns are stateless".to_string(),
                            },
                        },
                    })
                    .await;
            }
            DriverRequest::SetApprovalMode { .. } => {}
            other => {
                return Err(DriverError::Unsupported(format!(
                    "BYOK driver does not support request {other:?}"
                )));
            }
        }
        Ok(())
    }

    async fn release_for_pty(&self) -> DriverResult<SessionReleaseReceipt> {
        self.closed.store(true, Ordering::SeqCst);
        let _ = self
            .abort_and_settle_active_turn(None, TurnOutcome::Interrupted)
            .await;
        Ok(SessionReleaseReceipt {
            connection_id: self.fence.connection_id.clone(),
            fence: Some(self.fence.clone()),
            harness_session_id: self.fence.harness_session_id.clone(),
            same_session_resumable: false,
            released_at: Utc::now(),
        })
    }

    async fn kill_process_tree(&self) -> DriverResult<ProcessTreeTerminationProof> {
        self.closed.store(true, Ordering::SeqCst);
        let _ = self
            .abort_and_settle_active_turn(None, TurnOutcome::Interrupted)
            .await;
        Ok(ProcessTreeTerminationProof {
            connection_id: self.fence.connection_id.clone(),
            fence: Some(self.fence.clone()),
            process_tree_id: None,
            verified_dead: true,
            verified_at: Utc::now(),
        })
    }
}

/// Maps an HTTP error status code to a bounded, secret-free diagnostic string (`P0.7`).
fn sanitize_http_status_error(vendor: ByokVendor, status: reqwest::StatusCode) -> String {
    let label = match status.as_u16() {
        400 => "bad request",
        401 => "unauthorized",
        403 => "forbidden",
        404 => "endpoint or model not found",
        408 => "request timeout",
        429 => "rate limited",
        500..=599 => "upstream server error",
        300..=399 => "redirect refused by security policy",
        _ => "http error",
    };
    format!(
        "BYOK ({}) HTTP {} {label}",
        vendor.as_str(),
        status.as_u16()
    )
}

#[allow(clippy::too_many_arguments)]
async fn stream_byok_request(
    client: &reqwest::Client,
    vendor: ByokVendor,
    base_url: Option<&str>,
    api_key: &str,
    model: &str,
    prompt: &str,
    fence: &SessionFence,
    thread_scope: &ThreadScope,
    turn_id: &str,
    delta_tx: &mpsc::Sender<FencedDriverEvent>,
) -> TurnOutcome {
    let authorized_base = base_url
        .unwrap_or_else(|| default_vendor_base_url(vendor))
        .trim_end_matches('/');

    let req_builder = match vendor {
        ByokVendor::OpenAi => {
            let raw_url = format!("{authorized_base}/v1/chat/completions");
            let url = match verify_credential_origin(&raw_url, authorized_base) {
                Ok(u) => u,
                Err(_) => {
                    return TurnOutcome::Failed {
                        error_message: "BYOK (openai) refused unauthorized endpoint origin".into(),
                    };
                }
            };
            client.post(url).bearer_auth(api_key).json(&json!({
                "model": model,
                "stream": true,
                "messages": [{ "role": "user", "content": prompt }],
            }))
        }
        ByokVendor::Anthropic => {
            let raw_url = format!("{authorized_base}/v1/messages");
            let url = match verify_credential_origin(&raw_url, authorized_base) {
                Ok(u) => u,
                Err(_) => {
                    return TurnOutcome::Failed {
                        error_message: "BYOK (anthropic) refused unauthorized endpoint origin"
                            .into(),
                    };
                }
            };
            client
                .post(url)
                .header("x-api-key", api_key)
                .header("anthropic-version", "2023-06-01")
                .json(&json!({
                    "model": model,
                    "max_tokens": 4096,
                    "stream": true,
                    "messages": [{ "role": "user", "content": prompt }],
                }))
        }
        ByokVendor::Gemini => {
            // Prevent path/query injection through model slug before attaching API key (`P0.7`).
            if model.is_empty()
                || !model
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
            {
                return TurnOutcome::Failed {
                    error_message: "BYOK (gemini) rejected invalid model identifier".into(),
                };
            }
            let raw_url =
                format!("{authorized_base}/v1beta/models/{model}:streamGenerateContent?alt=sse");
            let url = match verify_credential_origin(&raw_url, authorized_base) {
                Ok(u) => u,
                Err(_) => {
                    return TurnOutcome::Failed {
                        error_message: "BYOK (gemini) refused unauthorized endpoint origin".into(),
                    };
                }
            };
            client
                .post(url)
                .header("x-goog-api-key", api_key)
                .json(&json!({
                    "contents": [{ "role": "user", "parts": [{ "text": prompt }] }],
                }))
        }
    };

    // P1.11: Bound the HTTP response-header wait (not just TCP connect and body chunks)!
    let resp = match tokio::time::timeout(BYOK_RESPONSE_HEADER_TIMEOUT, req_builder.send()).await {
        Ok(Ok(r)) => r,
        Ok(Err(err)) => {
            let kind = if err.is_timeout() {
                "timeout"
            } else if err.is_connect() {
                "connection failed"
            } else if err.is_redirect() {
                "redirect rejected"
            } else {
                "transport error"
            };
            return TurnOutcome::Failed {
                error_message: format!("BYOK ({}) HTTP request {kind}", vendor.as_str()),
            };
        }
        Err(_) => {
            return TurnOutcome::Failed {
                error_message: format!("BYOK ({}) HTTP response header timeout", vendor.as_str()),
            };
        }
    };

    if !resp.status().is_success() {
        let status = resp.status();
        return TurnOutcome::Failed {
            error_message: sanitize_http_status_error(vendor, status),
        };
    }

    let mut parser = SseFrameParser::default();
    let mut seen_done = false;
    let mut anthropic_stop_reason: Option<String> = None;
    let mut byte_stream = resp.bytes_stream();
    while !seen_done {
        let next_chunk =
            match tokio::time::timeout(BYOK_STREAM_IDLE_TIMEOUT, byte_stream.next()).await {
                Ok(Some(res)) => res,
                Ok(None) => break,
                Err(_) => {
                    return TurnOutcome::Failed {
                        error_message: "BYOK SSE stream idle timeout".to_string(),
                    };
                }
            };
        let Ok(bytes) = next_chunk else {
            return TurnOutcome::Failed {
                error_message: "BYOK SSE stream interrupted".to_string(),
            };
        };
        let events = match parser.push_bytes(&bytes) {
            Ok(ev) => ev,
            Err(err) => {
                return TurnOutcome::Failed {
                    error_message: err.to_string(),
                };
            }
        };
        for ev in events {
            let parsed = parse_vendor_sse_event(vendor, &ev);
            if let Some(err_reason) = parsed.error_reason {
                return TurnOutcome::Failed {
                    error_message: err_reason,
                };
            }
            if let Some(sr) = parsed.stop_reason {
                anthropic_stop_reason = Some(sr);
            }
            if let Some(delta) = parsed.delta {
                let _ = delta_tx.try_send(FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: thread_scope.clone(),
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::AssistantDelta {
                        turn_id: turn_id.to_string(),
                        child_id: None,
                        text_delta: delta,
                    },
                });
            }
            if parsed.is_done {
                // P1.11: Anthropic `message_stop` MUST be qualified by a valid `message_delta.stop_reason`!
                if vendor == ByokVendor::Anthropic {
                    match anthropic_stop_reason.as_deref() {
                        Some(
                            "end_turn" | "max_tokens" | "stop_sequence" | "tool_use" | "pause_turn",
                        ) => {}
                        Some(_) => {
                            return TurnOutcome::Failed {
                                error_message:
                                    "Anthropic SSE terminated with non-success stop_reason"
                                        .to_string(),
                            };
                        }
                        None => {
                            return TurnOutcome::Failed {
                                error_message:
                                    "Anthropic SSE message_stop arrived without message_delta.stop_reason"
                                        .to_string(),
                            };
                        }
                    }
                }
                seen_done = true;
                break;
            }
        }
    }

    // P1.11: If we did not see a complete terminal signal, verify no trailing partial frame AND fail closed!
    if !seen_done {
        if let Err(err) = parser.finish() {
            return TurnOutcome::Failed {
                error_message: err.to_string(),
            };
        }
        return TurnOutcome::Failed {
            error_message: "BYOK SSE stream truncated before provider completion signal"
                .to_string(),
        };
    }

    TurnOutcome::Completed
}

#[cfg(test)]
mod tests {
    use agc_core::domain::{ApprovalMode, AutonomyMode, CollaborationMode, TrustProfile};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    fn test_byok_launch_request() -> DriverLaunchRequest {
        DriverLaunchRequest {
            connection_id: "byok-unit-1".into(),
            seat_id: "seat-byok".into(),
            harness: HarnessKind::Byok,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            model_slug: "gpt-5.4".into(),
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: AutonomyMode::WorkFocused,
            collaboration_mode: CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::Untrusted,
            approved_trust_settings_hash: None,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 4300,
            env_allowlist: BTreeMap::new(),
        }
    }

    #[tokio::test]
    async fn loopback_truncated_sse_fails_closed_and_ack_precedes_terminal() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mock_http = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let body = "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            sock.shutdown().await.unwrap();
        });

        let secrets = Arc::new(
            StaticByokSecretProvider::default().with_key(ByokVendor::OpenAi, "sk-test-loopback"),
        );
        let driver = ByokApiDriver::new(secrets)
            .with_loopback_http_base_url_for_tests(ByokVendor::OpenAi, format!("http://{addr}"))
            .unwrap();
        let plan = driver
            .prepare_launch(test_byok_launch_request())
            .await
            .unwrap();
        let (sess, mut ch) = driver.spawn_session(plan).await.unwrap();
        let _bound = ch.control.recv().await.unwrap();
        sess.send_fenced(
            sess.fence(),
            DriverRequest::StartTurn {
                client_request_id: "b-trunc".into(),
                prompt_text: "hello".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap();

        // P1.12: TurnAcknowledged -> TurnStarted -> TurnTerminal MUST arrive in strict order!
        let ack = ch.control.recv().await.unwrap();
        assert!(matches!(ack.event, DriverEvent::TurnAcknowledged { .. }));
        let started = ch.control.recv().await.unwrap();
        assert!(matches!(started.event, DriverEvent::TurnStarted { .. }));
        let term = ch.control.recv().await.unwrap();
        assert!(matches!(
            term.event,
            DriverEvent::TurnTerminal {
                outcome: TurnOutcome::Failed { ref error_message },
                ..
            } if error_message.contains("truncated")
        ));
        mock_http.await.unwrap();
    }

    #[tokio::test]
    async fn loopback_anthropic_requires_message_delta_stop_reason_before_message_stop() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mock_http = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            // Send message_stop WITHOUT preceding message_delta.stop_reason -> MUST fail closed!
            let body = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"hi\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            sock.shutdown().await.unwrap();
        });

        let secrets = Arc::new(
            StaticByokSecretProvider::default().with_key(ByokVendor::Anthropic, "sk-ant-test"),
        );
        let driver = ByokApiDriver::new(secrets)
            .with_loopback_http_base_url_for_tests(ByokVendor::Anthropic, format!("http://{addr}"))
            .unwrap();
        let mut req = test_byok_launch_request();
        req.model_slug = "claude-sonnet-4-5".into();
        let plan = driver.prepare_launch(req).await.unwrap();
        let (sess, mut ch) = driver.spawn_session(plan).await.unwrap();
        let _bound = ch.control.recv().await.unwrap();
        sess.send_fenced(
            sess.fence(),
            DriverRequest::StartTurn {
                client_request_id: "ant-unqualified".into(),
                prompt_text: "hello".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap();
        let _ack = ch.control.recv().await.unwrap();
        let _started = ch.control.recv().await.unwrap();
        let term = ch.control.recv().await.unwrap();
        assert!(matches!(
            term.event,
            DriverEvent::TurnTerminal {
                outcome: TurnOutcome::Failed { ref error_message },
                ..
            } if error_message.contains("message_delta.stop_reason")
        ));
        mock_http.await.unwrap();
    }
}
