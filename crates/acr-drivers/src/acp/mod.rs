//! Universal `GenericAcpDriver` qualified for `agy acp --stdio` (Antigravity `1.5.15`),
//! `gemini --acp`, and `opencode acp` over shared duplex `transport.rs`.
//!
//! Resolves Sol R2/R3 findings:
//! - `P0.1`: Native-only override validation, pre-probe SHA-256, per-vendor schema hashes,
//!   pinned minor window, and `protocolVersion == 1` validation.
//! - `P0.4`: Live pending permission tracking, strict `choice_id` verification, `claimed` lock
//!   restored on write error, and pending invalidation on turn terminal / cancel.
//! - `P0.5`: Bound `sessionId` enforcement, canonical worktree containment in `AutoWorkspace`,
//!   `CommandLine` rejection of any JSON type, and zero fallback to `allow_always`.
//! - `P0.6`: Never passes `--dangerously-skip-permissions` at spawn so downgrading from
//!   `FullControl` to `Manual`/`AutoWorkspace` takes effect immediately in-session!
//! - `P1.9`, `P1.10`, `P1.13`, `P1.16`, `P2.1`: Per-field camelCase+snake_case capability merge,
//!   fail-closed resume (`session/resume` -> `session/load` with replay quarantine -> error),
//!   shared `transport.rs` + `spawn_with_duplex`, short-lived dispatch permit, single lead op
//!   slot + mid-turn steering without clobbering `active_turn_id`, shared cancel path with
//!   `InterruptSettled`, strict `acr_world`-only MCP loading, and draining PTY release gated on
//!   `supports_close()`.

pub mod wire;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use acr_core::domain::{ApprovalMode, HarnessKind, SubagentInteractionTier};
use acr_core::ids::NativeRequestId;
use acr_core::runtime::{SessionFence, ThreadScope};
use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, watch, Mutex, Notify};
use tokio::task::JoinHandle;

use crate::discovery::{
    discover_acp_vendor_binary, probe_cli_version, qualify_observed_schema_hash_for_vendor,
    validate_explicit_executable, verify_vendor_artifact_identity, ResolvedBinary, SemVer,
    VersionPolicy,
};
use crate::manifest::{DriverCapabilities, DriverManifest, SchemaCompatibility};
use crate::ndjson::compose_literal_prompt;
use crate::process::{spawn_supervised_stdio, ProcessTreeGuard, StderrRing, SupervisedChild};
use crate::protocol::{
    derive_launch_policy_revision, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest,
    DriverResult, EventOrigin, FencedDriverEvent, ProcessTreeTerminationProof, ReconcileOutcome,
    SessionReleaseReceipt, TurnOutcome, VerifiedLaunchPlan,
};
use crate::trait_def::{AgentDriver, DriverEventChannels, DriverSession};
use crate::transport::{
    call_rpc_with_timeout, cancel_frame_if_not_writing, emit_fault_bounded, emit_fenced_event,
    spawn_ndjson_reader, spawn_ndjson_reader_cancellable, teardown_supervised_transport,
    AbortOnDrop, BoundedEventPublisher, EventPublisherMsg, NdjsonWriterHandle, PendingRpcTable,
    TryPushBatchErr, FRAME_QUEUED, FRAME_WRITING,
};

use self::wire::{
    build_acp_permission_cancelled_reply, build_acp_permission_selected_reply, normalize_acp_frame,
    resolve_acp_permission_option, AcpInboundFrame, AcpInitializeResult, AcpNormalizerState,
    AcpNotification, AcpRequest, AcpRequestId,
};

pub const AGY_PINNED_VERSION: &str = "1.5.15";
pub const AGY_SCHEMA_HASH: &str = "acp-v1-agy-1.5";
pub const GEMINI_ACP_SCHEMA_HASH: &str = "acp-v1-gemini-0.1";
pub const OPENCODE_ACP_SCHEMA_HASH: &str = "acp-v1-opencode-0.1";
const ACP_RPC_TIMEOUT: Duration = Duration::from_secs(30);
const ACP_LEAD_PROMPT_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const ACP_LOAD_REPLAY_SETTLE: Duration = Duration::from_millis(120);

/// Supported ACP vendor manifests qualified under `GenericAcpDriver`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpVendor {
    Antigravity,
    GeminiCli,
    OpenCode,
}

impl AcpVendor {
    pub fn binary_name(self) -> &'static str {
        match self {
            Self::Antigravity => "agy",
            Self::GeminiCli => "gemini",
            Self::OpenCode => "opencode",
        }
    }

    pub fn schema_hash(self) -> &'static str {
        match self {
            Self::Antigravity => AGY_SCHEMA_HASH,
            Self::GeminiCli => GEMINI_ACP_SCHEMA_HASH,
            Self::OpenCode => OPENCODE_ACP_SCHEMA_HASH,
        }
    }

    /// Base CLI arguments.
    ///
    /// Security invariant (`P0.6`): NEVER passes `--dangerously-skip-permissions` at spawn time
    /// so Guild `ApprovalMode` upgrades AND downgrades (`FullControl` -> `Manual`/`AutoWorkspace`)
    /// are enforced immediately via `session/request_permission` without relaunching.
    pub fn base_args(self) -> Vec<String> {
        self.base_args_for_mode(ApprovalMode::Manual)
    }

    /// Mode-aware CLI arguments (`P0.6`): enables Antigravity's native `--sandbox` restriction
    /// whenever launching in a restricted mode (`Manual` / `AutoWorkspace`).
    pub fn base_args_for_mode(self, mode: ApprovalMode) -> Vec<String> {
        match self {
            Self::Antigravity => {
                let mut args = vec!["acp".to_string(), "--stdio".to_string()];
                if mode != ApprovalMode::FullControl {
                    args.push("--sandbox".to_string());
                }
                args
            }
            Self::GeminiCli => vec!["--acp".to_string()],
            Self::OpenCode => vec!["acp".to_string()],
        }
    }
}

/// Universal ACP v1 driver implementing `AgentDriver`.
pub struct GenericAcpDriver {
    vendor: AcpVendor,
    manifest: DriverManifest,
    version_policy: VersionPolicy,
    executable_override: Option<PathBuf>,
}

impl Default for GenericAcpDriver {
    fn default() -> Self {
        Self::new(AcpVendor::Antigravity)
    }
}

impl GenericAcpDriver {
    pub fn new(vendor: AcpVendor) -> Self {
        let (driver_id, display_name, pinned_version, schema_hash, min_ver, max_minor) =
            match vendor {
                AcpVendor::Antigravity => (
                    "acp-antigravity",
                    "Antigravity ACP (agy acp)",
                    AGY_PINNED_VERSION,
                    AGY_SCHEMA_HASH,
                    SemVer::new(1, 5, 0),
                    (1, 5),
                ),
                AcpVendor::GeminiCli => (
                    "acp-gemini-cli",
                    "Gemini CLI (gemini --acp)",
                    "0.1.0",
                    GEMINI_ACP_SCHEMA_HASH,
                    SemVer::new(0, 1, 0),
                    (0, 1),
                ),
                AcpVendor::OpenCode => (
                    "acp-opencode",
                    "OpenCode (opencode acp)",
                    "0.1.0",
                    OPENCODE_ACP_SCHEMA_HASH,
                    SemVer::new(0, 1, 0),
                    (0, 1),
                ),
            };

        Self {
            vendor,
            manifest: DriverManifest {
                driver_id: driver_id.to_string(),
                harness: HarnessKind::Acp,
                display_name: display_name.to_string(),
                pinned_cli_version: pinned_version.to_string(),
                schema_hash: schema_hash.to_string(),
                executable_candidates_windows: vec![format!("{}.exe", vendor.binary_name())],
                executable_candidates_macos: vec![vendor.binary_name().to_string()],
                executable_candidates_linux: vec![vendor.binary_name().to_string()],
                capabilities: DriverCapabilities {
                    supports_structured_approvals: true,
                    supports_concurrent_approvals: true,
                    supports_turn_steer: vendor == AcpVendor::Antigravity,
                    supports_mid_turn_prompt_steer: vendor == AcpVendor::Antigravity,
                    supports_turn_interrupt: true,
                    // P1.13: Conservatively false in static manifest until runtime `initialize` negotiates them.
                    supports_session_load: false,
                    supports_session_resume: vendor == AcpVendor::Antigravity,
                    supports_native_slash_commands: true,
                    supports_pty_handoff: false,
                    supports_rate_limit_events: false,
                    default_subagent_tier: SubagentInteractionTier::SteerViaLead,
                },
            },
            version_policy: VersionPolicy {
                min_supported: min_ver,
                max_tested_minor: max_minor,
                expected_schema_hash: schema_hash.to_string(),
                allowed_prerelease_prefix: None,
            },
            executable_override: None,
        }
    }

    pub fn with_executable_override(mut self, path: PathBuf) -> Self {
        self.executable_override = Some(path);
        self
    }

    fn resolve_executable(&self) -> DriverResult<ResolvedBinary> {
        let resolved = if let Some(overridden) = &self.executable_override {
            // P0.1: Enforce identical trusted-root + DACL + native-header checks on explicit overrides!
            validate_explicit_executable(overridden, true)?
        } else {
            discover_acp_vendor_binary(self.vendor.binary_name())?
        };
        verify_vendor_artifact_identity(
            HarnessKind::Acp,
            Some(self.vendor.binary_name()),
            &resolved,
        )?;
        Ok(resolved)
    }

    /// Safe zero-token live probe that spawns `agy.exe acp --stdio`, runs `initialize` +
    /// `session/new` (in temp dir, zero prompts sent), validates `protocolVersion == 1`, and
    /// terminates the supervised process tree cleanly.
    pub async fn probe_live_handshake(&self) -> DriverResult<(AcpInitializeResult, String)> {
        let resolved = self.resolve_executable()?;
        let cwd = std::env::temp_dir();
        let args = self.vendor.base_args();
        let mut proc = spawn_supervised_stdio(
            "acp-probe".to_string(),
            &resolved.canonical_path,
            &args,
            &cwd,
            4992,
            &BTreeMap::new(),
        )?;

        let (writer, writer_task) = NdjsonWriterHandle::spawn(proc.stdin);
        let pending: PendingRpcTable<AcpRequestId> = PendingRpcTable::default();
        let pending_reader = pending.clone();
        let pending_close = pending.clone();

        let reader_task = spawn_ndjson_reader(
            proc.stdout,
            move |line| {
                let pending_reader = pending_reader.clone();
                async move {
                    if let Ok(frame) = serde_json::from_str::<AcpInboundFrame>(&line) {
                        if let (Some(id), None) = (frame.id, frame.method) {
                            let res = match frame.error {
                                Some(err) => Err(DriverError::Protocol(format!(
                                    "acp rpc error {}: {}",
                                    err.code, err.message
                                ))),
                                None => Ok(frame.result.unwrap_or(Value::Null)),
                            };
                            pending_reader.resolve(&id, res).await;
                        }
                    }
                    Ok(())
                }
            },
            move |err| async move {
                let reason = err
                    .map(|e| e.to_string())
                    .unwrap_or_else(|| "ACP probe stdout closed".to_string());
                pending_close.fail_all(&reason).await;
            },
        );

        let result = async {
            let init_val = call_rpc_with_timeout(
                &writer,
                &pending,
                AcpRequestId::Int(1),
                &AcpRequest {
                    jsonrpc: "2.0",
                    id: AcpRequestId::Int(1),
                    method: "initialize",
                    params: build_initialize_params(),
                },
                ACP_RPC_TIMEOUT,
                false,
                "initialize",
            )
            .await?;
            let init: AcpInitializeResult = serde_json::from_value(init_val).map_err(|err| {
                DriverError::Protocol(format!("invalid ACP initialize result: {err}"))
            })?;
            init.validate()?;

            let sess_val = call_rpc_with_timeout(
                &writer,
                &pending,
                AcpRequestId::Int(2),
                &AcpRequest {
                    jsonrpc: "2.0",
                    id: AcpRequestId::Int(2),
                    method: "session/new",
                    params: json!({
                        "cwd": cwd.to_string_lossy(),
                        "mcpServers": [],
                    }),
                },
                ACP_RPC_TIMEOUT,
                false,
                "session/new",
            )
            .await?;
            let session_id = sess_val
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| DriverError::Protocol("ACP session/new missing sessionId".into()))?
                .to_string();
            Ok((init, session_id))
        }
        .await;

        let _ = proc
            .tree_guard
            .terminate_and_verify(&mut proc.child, None)
            .await;
        reader_task.abort();
        writer_task.abort();
        proc.stderr_task.abort();
        result
    }

    /// Spawns a live `AcpSession` over arbitrary `AsyncRead`/`AsyncWrite` duplex streams (`P1.16`).
    /// Used by both production `spawn_session` and M0 duplex replay tests!
    pub async fn spawn_with_duplex<R, W>(
        &self,
        request: DriverLaunchRequest,
        verified_cli_version: String,
        policy_revision: i64,
        stdout: R,
        stdin: W,
        process_handles: Option<AcpProcessHandles>,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        const MAX_PRE_BIND_EVENTS: usize = 256;

        let (control_tx, control_rx) = mpsc::channel(128);
        let (delta_tx, delta_rx) = mpsc::channel(512);
        let (fault_tx, fault_rx) = watch::channel::<Option<String>>(None);
        let (startup_done_tx, startup_done_rx) = watch::channel(false);
        let (reader_cancel_tx, reader_cancel_rx) = watch::channel(false);

        let base_fence = SessionFence {
            connection_id: request.connection_id.clone(),
            seat_id: request.seat_id.clone(),
            daemon_epoch: request.daemon_epoch,
            conn_gen: request.conn_gen,
            harness_session_id: None,
        };
        let fence_shared = Arc::new(Mutex::new(base_fence.clone()));

        struct AcpPreBind {
            bound: bool,
            bound_fence: Option<SessionFence>,
            events: Vec<(bool, FencedDriverEvent)>,
            bytes: usize,
            overflowed: bool,
            early_fault: Option<String>,
        }
        let bind_gate = Arc::new(std::sync::Mutex::new(AcpPreBind {
            bound: false,
            bound_fence: None,
            events: Vec::new(),
            bytes: 0,
            overflowed: false,
            early_fault: None,
        }));
        let pub_queue = BoundedEventPublisher::new();

        let pending_rpcs: PendingRpcTable<AcpRequestId> = PendingRpcTable::default();
        let fault_pending = pending_rpcs.clone();
        let fault_bind_gate = Arc::clone(&bind_gate);
        let fault_pub_queue = pub_queue.clone();
        let fault_base_fence = base_fence.clone();
        let (writer, writer_task) =
            NdjsonWriterHandle::spawn_with_fault_hook(stdin, move |reason| {
                // P1.1 + R9/R10 P1 #2: Fail RPC waiters AND route writer fault atomically through
                // `bind_gate` + bounded publisher queue so faults never overtake `SessionBound`
                // and never fail `pending_rpcs` prematurely while `StartupFlush` is still draining!
                let mut g = fault_bind_gate.lock().unwrap_or_else(|e| e.into_inner());
                if !g.bound {
                    fault_pending.fail_all_detached(reason.clone());
                    if g.early_fault.is_none() {
                        g.early_fault = Some(reason);
                    }
                } else {
                    if !fault_pub_queue.is_startup_active() {
                        fault_pending.fail_all_detached(reason.clone());
                    }
                    let f = g
                        .bound_fence
                        .clone()
                        .unwrap_or_else(|| fault_base_fence.clone());
                    fault_pub_queue.push_ordered_fault(f, reason);
                }
            });
        let writer_task = AbortOnDrop::new(writer_task);

        let bound_worktree_root = PathBuf::from(&request.canonical_cwd);
        let normalizer = Arc::new(Mutex::new(AcpNormalizerState {
            approval_mode: request.approval_mode,
            vendor_uses_usage_for_wake_completion: self.vendor == AcpVendor::Antigravity,
            bound_worktree_root: Some(bound_worktree_root),
            ..Default::default()
        }));

        let session_new_rpc_id = Arc::new(Mutex::new(None::<AcpRequestId>));
        let turn_settled_notify = Arc::new(Notify::new());
        // Atomic policy & turn epochs (`P0.4`, `P0.6`): incremented on every `SetApprovalMode`
        // cutover AND on every turn terminal/cancel so reader-generated auto-grants can NEVER
        // outlive their authorizing policy OR turn!
        let policy_epoch = Arc::new(AtomicU64::new(1));
        let turn_epoch = Arc::new(AtomicU64::new(1));
        let stderr_ring = process_handles.as_ref().map(|p| p.stderr_ring.clone());

        // Single bounded ordered event publisher task for ACP (`R9 P1 #4`): drains `StartupFlush`
        // asynchronously after returning channels and signals persistent `fault_tx` + cancels
        // idle `reader_task` on any control backpressure/close failure!
        let pub_queue_task = pub_queue.clone();
        let pub_control_tx = control_tx.clone();
        let pub_delta_tx = delta_tx.clone();
        let pub_fence = Arc::clone(&fence_shared);
        let pub_writer = writer.clone();
        let pub_pending = pending_rpcs.clone();
        let pub_fault_tx = fault_tx.clone();
        let pub_startup_done = startup_done_tx.clone();
        let pub_reader_cancel = reader_cancel_tx.clone();
        let mut publisher_task = AbortOnDrop::new(tokio::spawn(async move {
            while let Some(msg) = pub_queue_task.recv().await {
                match msg {
                    EventPublisherMsg::StartupFlush(events) => {
                        for (is_ctrl, ev) in events {
                            if let Err(err) =
                                emit_fenced_event(&pub_control_tx, &pub_delta_tx, is_ctrl, ev).await
                            {
                                let reason = format!("ACP control publisher faulted: {err}");
                                pub_queue_task.mark_faulted();
                                let _ = pub_startup_done.send(true);
                                let _ = pub_reader_cancel.send(true);
                                pub_writer.close();
                                pub_pending.fail_all(&reason).await;
                                let fence_snap = pub_fence.lock().await.clone();
                                emit_fault_bounded(
                                    &pub_control_tx,
                                    fence_snap,
                                    reason.clone(),
                                    true,
                                )
                                .await;
                                let _ = pub_fault_tx.send(Some(reason));
                                return;
                            }
                        }
                        pub_queue_task.finish_startup();
                        let _ = pub_startup_done.send(true);
                    }
                    EventPublisherMsg::LiveBatch { events, .. } => {
                        for (is_ctrl, ev) in events {
                            if let Err(err) =
                                emit_fenced_event(&pub_control_tx, &pub_delta_tx, is_ctrl, ev).await
                            {
                                let reason = format!("ACP control publisher faulted: {err}");
                                pub_queue_task.mark_faulted();
                                let _ = pub_startup_done.send(true);
                                let _ = pub_reader_cancel.send(true);
                                pub_writer.close();
                                pub_pending.fail_all(&reason).await;
                                let fence_snap = pub_fence.lock().await.clone();
                                emit_fault_bounded(
                                    &pub_control_tx,
                                    fence_snap,
                                    reason.clone(),
                                    true,
                                )
                                .await;
                                let _ = pub_fault_tx.send(Some(reason));
                                return;
                            }
                        }
                    }
                    EventPublisherMsg::TransportFault { fence, reason } => {
                        let _ = pub_startup_done.send(true);
                        let _ = pub_reader_cancel.send(true);
                        pub_writer.close();
                        pub_pending.fail_all(&reason).await;
                        emit_fault_bounded(&pub_control_tx, fence, reason.clone(), true).await;
                        let _ = pub_fault_tx.send(Some(reason));
                        return;
                    }
                }
            }
        }));

        let reader_pending = pending_rpcs.clone();
        let reader_norm = Arc::clone(&normalizer);
        let reader_fence = Arc::clone(&fence_shared);
        let reader_base_fence = base_fence.clone();
        let reader_base_fence_close = base_fence.clone();
        let reader_bind_gate = Arc::clone(&bind_gate);
        let reader_bind_gate_close = Arc::clone(&bind_gate);
        let reader_pub_queue = pub_queue.clone();
        let reader_pub_queue_close = pub_queue.clone();
        let reader_session_new_id = Arc::clone(&session_new_rpc_id);
        let reader_policy_epoch = Arc::clone(&policy_epoch);
        let reader_turn_epoch = Arc::clone(&turn_epoch);
        let reader_writer = writer.clone();
        let reader_writer_close = writer.clone();
        let reader_fault_tx = fault_tx.clone();
        let reader_cancel_tx_line = reader_cancel_tx.clone();

        let close_pending = pending_rpcs.clone();
        let close_stderr = stderr_ring.clone();

        let reader_task = AbortOnDrop::new(spawn_ndjson_reader_cancellable(
            stdout,
            reader_cancel_rx,
            move |line| {
                let reader_pending = reader_pending.clone();
                let reader_norm = Arc::clone(&reader_norm);
                let reader_fence = Arc::clone(&reader_fence);
                let reader_bind_gate = Arc::clone(&reader_bind_gate);
                let reader_pub_queue = reader_pub_queue.clone();
                let reader_session_new_id = Arc::clone(&reader_session_new_id);
                let reader_policy_epoch = Arc::clone(&reader_policy_epoch);
                let reader_turn_epoch = Arc::clone(&reader_turn_epoch);
                let reader_writer = reader_writer.clone();
                let fallback_fence = reader_base_fence.clone();
                let r_fault_tx = reader_fault_tx.clone();
                let r_cancel = reader_cancel_tx_line.clone();
                async move {
                    let line_bytes = line.len();
                    let Ok(frame) = serde_json::from_str::<AcpInboundFrame>(&line) else {
                        return Ok(());
                    };
                    // P1.9: Enforce JSON-RPC 2.0 version on inbound ACP frames!
                    if frame.jsonrpc.as_deref() != Some("2.0") {
                        return Ok(());
                    }
                    if let (Some(id), None) = (&frame.id, &frame.method) {
                        // Bind `bound_session_id` ONCE atomically on `session/new` response by
                        // consuming the token (`take()`), preventing repeated responses from
                        // mutating `bound_session_id` (`P0.5`)!
                        if frame.error.is_none() {
                            let matched_bind_token = {
                                let mut slot = reader_session_new_id.lock().await;
                                if slot.as_ref() == Some(id) {
                                    slot.take();
                                    true
                                } else {
                                    false
                                }
                            };
                            if matched_bind_token {
                                if let Some(sid) = frame
                                    .result
                                    .as_ref()
                                    .and_then(|r| r.get("sessionId"))
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                                {
                                    let mut norm = reader_norm.lock().await;
                                    if norm.bound_session_id.is_none() {
                                        norm.bound_session_id = Some(sid.to_string());
                                    }
                                }
                            }
                        }
                        let res = match frame.error {
                            Some(err) => {
                                Err(DriverError::Protocol(format!("acp rpc error {}", err.code)))
                            }
                            None => Ok(frame.result.unwrap_or(Value::Null)),
                        };
                        reader_pending.resolve(id, res).await;
                        return Ok(());
                    }
                    let fence_snap = reader_fence.lock().await.clone();
                    let captured_policy_epoch = reader_policy_epoch.load(Ordering::Acquire);
                    let captured_turn_epoch = reader_turn_epoch.load(Ordering::Acquire);
                    let norm_out = {
                        let mut norm = reader_norm.lock().await;
                        if norm.quarantining_load_replay {
                            // P1.9: Update replay activity atomically under the SAME normalizer lock!
                            norm.last_replay_activity = Some(tokio::time::Instant::now());
                        }
                        normalize_acp_frame(&fence_snap, &mut norm, &frame)
                    };
                    for reply in norm_out.immediate_replies {
                        let is_selected = reply
                            .result
                            .get("outcome")
                            .and_then(|o| o.get("outcome"))
                            .and_then(Value::as_str)
                            == Some("selected");
                        if is_selected {
                            let p_ref = Arc::clone(&reader_policy_epoch);
                            let t_ref = Arc::clone(&reader_turn_epoch);
                            reader_writer.try_send_json_with_auth(
                                &reply,
                                Some(Box::new(move || {
                                    if p_ref.load(Ordering::Acquire) != captured_policy_epoch {
                                        return Err(DriverError::PolicyViolation(
                                            "suppressed stale ACP auto-grant after policy cutover"
                                                .into(),
                                        ));
                                    }
                                    if t_ref.load(Ordering::Acquire) != captured_turn_epoch {
                                        return Err(DriverError::ApprovalRejected(
                                            "suppressed stale ACP auto-grant after turn settled"
                                                .into(),
                                        ));
                                    }
                                    Ok(())
                                })),
                            )?;
                        } else {
                            reader_writer.try_send_json(&reply)?;
                        }
                    }
                    if norm_out.events.is_empty() {
                        return Ok(());
                    }
                    // Single ordered bind gate (`P1.3`, R9 P1 #4, R10 P2 #1): stage under count &
                    // byte caps using conservative owned-event byte estimation; once bound, push
                    // strictly into the bounded publisher queue!
                    let estimated_bytes: usize = norm_out
                        .events
                        .iter()
                        .map(|(_, ev)| crate::transport::estimate_fenced_event_bytes(ev))
                        .fold(0usize, |acc, b| acc.saturating_add(b));
                    let batch_bytes = line_bytes.max(estimated_bytes);
                    let push_res = {
                        let mut g = reader_bind_gate.lock().unwrap_or_else(|e| e.into_inner());
                        if !g.bound {
                            if g.events.len().saturating_add(norm_out.events.len())
                                > MAX_PRE_BIND_EVENTS
                                || g.bytes.saturating_add(batch_bytes)
                                    > crate::transport::MAX_RETAINED_INBOUND_BYTES
                            {
                                g.overflowed = true;
                            } else {
                                g.bytes = g.bytes.saturating_add(batch_bytes);
                                g.events.extend(norm_out.events);
                            }
                            return Ok(());
                        }
                        let f = g.bound_fence.clone().unwrap_or(fallback_fence);
                        reader_pub_queue.try_push_live(norm_out.events, batch_bytes, &f)
                    };
                    match push_res {
                        Ok(()) => Ok(()),
                        Err(TryPushBatchErr::AlreadyFaulted) => Err(DriverError::Closed),
                        Err(TryPushBatchErr::Overflow {
                            reason,
                            startup_active,
                        }) => {
                            let _ = r_cancel.send(true);
                            reader_writer.close();
                            if !startup_active {
                                reader_pending.fail_all(&reason).await;
                                let _ = r_fault_tx.send(Some(reason.clone()));
                            }
                            Err(DriverError::ControlBackpressure(reason))
                        }
                    }
                }
            },
            move |close_err| async move {
                reader_writer_close.close();
                let reason = match close_err {
                    Some(err) => err.to_string(),
                    None => {
                        let tail = close_stderr
                            .as_ref()
                            .map(|r| r.snapshot_redacted())
                            .unwrap_or_default();
                        if tail.trim().is_empty() {
                            "ACP stdout closed".to_string()
                        } else {
                            format!("ACP exited: {}", tail.trim())
                        }
                    }
                };
                let mut g = reader_bind_gate_close
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if !g.bound {
                    close_pending.fail_all_detached(reason.clone());
                    if g.early_fault.is_none() {
                        g.early_fault = Some(reason);
                    }
                } else {
                    if !reader_pub_queue_close.is_startup_active() {
                        close_pending.fail_all_detached(reason.clone());
                    }
                    let fence_snap = g.bound_fence.clone().unwrap_or(reader_base_fence_close);
                    reader_pub_queue_close.push_ordered_fault(fence_snap, reason);
                }
            },
        ));

        let next_id = Arc::new(AtomicI64::new(1));

        // 1. Handshake `initialize` + strict protocolVersion & capability validation (`P1.9`).
        let init_rpc_id = AcpRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
        let init_val = call_rpc_with_timeout(
            &writer,
            &pending_rpcs,
            init_rpc_id.clone(),
            &AcpRequest {
                jsonrpc: "2.0",
                id: init_rpc_id,
                method: "initialize",
                params: build_initialize_params(),
            },
            ACP_RPC_TIMEOUT,
            false,
            "initialize",
        )
        .await;
        let init_val = match init_val {
            Ok(v) => v,
            Err(err) => {
                abort_bootstrap(
                    &writer,
                    &pending_rpcs,
                    process_handles,
                    reader_task,
                    writer_task,
                )
                .await;
                return Err(err);
            }
        };
        let init: AcpInitializeResult = match serde_json::from_value(init_val) {
            Ok(i) => i,
            Err(err) => {
                abort_bootstrap(
                    &writer,
                    &pending_rpcs,
                    process_handles,
                    reader_task,
                    writer_task,
                )
                .await;
                return Err(DriverError::Protocol(format!(
                    "invalid ACP initialize result: {err}"
                )));
            }
        };
        if let Err(err) = init.validate() {
            abort_bootstrap(
                &writer,
                &pending_rpcs,
                process_handles,
                reader_task,
                writer_task,
            )
            .await;
            return Err(err);
        }

        // P0.1: Verify exact anchored Antigravity ACP server identity on handshake (`agentInfo.name`)
        // so a masquerading server cannot pass qualification via loose substring or bare version!
        if self.vendor == AcpVendor::Antigravity {
            let is_agy = init
                .agent_info
                .as_ref()
                .map(|info| {
                    let n = info.name.trim();
                    n == "Antigravity ACP Server" || n == "Antigravity"
                })
                .unwrap_or(false);
            if !is_agy {
                abort_bootstrap(
                    &writer,
                    &pending_rpcs,
                    process_handles,
                    reader_task,
                    writer_task,
                )
                .await;
                return Err(DriverError::VerificationFailed(
                    "Antigravity ACP handshake failed vendor identity check (`agentInfo.name`)"
                        .into(),
                ));
            }
        }

        let steers_with_prompt = init.supports_agy_prompt_steering();
        let supports_close = init.supports_close();
        let supports_resume_or_load = init.supports_resume() || init.supports_load();
        let mcp_servers = match load_mcp_servers_for_acp(request.mcp_config_path.as_deref()) {
            Ok(v) => v,
            Err(err) => {
                abort_bootstrap(
                    &writer,
                    &pending_rpcs,
                    process_handles,
                    reader_task,
                    writer_task,
                )
                .await;
                return Err(err);
            }
        };

        // 2. Open or resume ACP session (`P1.9`):
        //    - Validate `resume.canonical_cwd == request.canonical_cwd` before resuming.
        //    - NEVER pre-bind `bound_session_id` before provider resume succeeds!
        //    - Verify returned `sessionId` matches requested resume sessionId if echoed.
        //    - On `session/load`, fail closed if replay never settles quiet within the 2s bound!
        let session_id = if let Some(resume) = &request.resume_binding {
            if resume.canonical_cwd != request.canonical_cwd {
                abort_bootstrap(
                    &writer,
                    &pending_rpcs,
                    process_handles,
                    reader_task,
                    writer_task,
                )
                .await;
                return Err(DriverError::VerificationFailed(format!(
                    "ACP resume_binding cwd `{}` does not match launch cwd `{}`",
                    resume.canonical_cwd, request.canonical_cwd
                )));
            }
            if init.supports_resume() {
                let rid = AcpRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
                let res = call_rpc_with_timeout(
                    &writer,
                    &pending_rpcs,
                    rid.clone(),
                    &AcpRequest {
                        jsonrpc: "2.0",
                        id: rid,
                        method: "session/resume",
                        params: json!({
                            "sessionId": resume.harness_session_id,
                            "cwd": request.canonical_cwd,
                            "mcpServers": mcp_servers,
                        }),
                    },
                    ACP_RPC_TIMEOUT,
                    false,
                    "session/resume",
                )
                .await;
                let resp_val = match res {
                    Ok(v) => v,
                    Err(err) => {
                        abort_bootstrap(
                            &writer,
                            &pending_rpcs,
                            process_handles,
                            reader_task,
                            writer_task,
                        )
                        .await;
                        return Err(err);
                    }
                };
                if let Some(returned_sid) = resp_val.get("sessionId").and_then(Value::as_str) {
                    if returned_sid != resume.harness_session_id {
                        abort_bootstrap(
                            &writer,
                            &pending_rpcs,
                            process_handles,
                            reader_task,
                            writer_task,
                        )
                        .await;
                        return Err(DriverError::VerificationFailed(
                            "ACP session/resume returned mismatched sessionId".into(),
                        ));
                    }
                }
                normalizer.lock().await.bound_session_id = Some(resume.harness_session_id.clone());
                resume.harness_session_id.clone()
            } else if init.supports_load() {
                {
                    let mut norm = normalizer.lock().await;
                    norm.bound_session_id = Some(resume.harness_session_id.clone());
                    norm.quarantining_load_replay = true;
                    norm.last_replay_activity = Some(tokio::time::Instant::now());
                }
                let rid = AcpRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
                let res = call_rpc_with_timeout(
                    &writer,
                    &pending_rpcs,
                    rid.clone(),
                    &AcpRequest {
                        jsonrpc: "2.0",
                        id: rid,
                        method: "session/load",
                        params: json!({
                            "sessionId": resume.harness_session_id,
                            "cwd": request.canonical_cwd,
                            "mcpServers": mcp_servers,
                        }),
                    },
                    ACP_RPC_TIMEOUT,
                    false,
                    "session/load",
                )
                .await;
                let resp_val = match res {
                    Ok(v) => v,
                    Err(err) => {
                        abort_bootstrap(
                            &writer,
                            &pending_rpcs,
                            process_handles,
                            reader_task,
                            writer_task,
                        )
                        .await;
                        return Err(err);
                    }
                };
                if let Some(returned_sid) = resp_val.get("sessionId").and_then(Value::as_str) {
                    if returned_sid != resume.harness_session_id {
                        abort_bootstrap(
                            &writer,
                            &pending_rpcs,
                            process_handles,
                            reader_task,
                            writer_task,
                        )
                        .await;
                        return Err(DriverError::VerificationFailed(
                            "ACP session/load returned mismatched sessionId".into(),
                        ));
                    }
                }
                // Bounded idle-quiet replay quarantine (`P1.9`): check `last_replay_activity` AND
                // clear `quarantining_load_replay` atomically under the SAME normalizer lock so a
                // late replay frame cannot enter the live path between check and clear!
                let max_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                let mut settled_quiet = false;
                loop {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    let now = tokio::time::Instant::now();
                    let mut norm = normalizer.lock().await;
                    let last = norm.last_replay_activity.unwrap_or(now);
                    if now.saturating_duration_since(last) >= ACP_LOAD_REPLAY_SETTLE {
                        norm.quarantining_load_replay = false;
                        settled_quiet = true;
                        break;
                    }
                    if now >= max_deadline {
                        break;
                    }
                }
                if !settled_quiet {
                    abort_bootstrap(
                        &writer,
                        &pending_rpcs,
                        process_handles,
                        reader_task,
                        writer_task,
                    )
                    .await;
                    return Err(DriverError::Timeout(
                        "ACP session/load replay did not settle quiet within 2s quarantine ceiling"
                            .into(),
                    ));
                }
                resume.harness_session_id.clone()
            } else {
                abort_bootstrap(
                    &writer,
                    &pending_rpcs,
                    process_handles,
                    reader_task,
                    writer_task,
                )
                .await;
                return Err(DriverError::Unsupported(
                    "ACP agent advertises neither session/resume nor session/load for requested resume_binding".into(),
                ));
            }
        } else {
            let mut new_params = json!({
                "cwd": request.canonical_cwd,
                "mcpServers": mcp_servers,
            });
            if init.supports_agy_system_prompt_append() {
                if let Some(world_dir) = &request.world_skill_dir {
                    let prompt_path = PathBuf::from(world_dir).join("world_prompt.txt");
                    if let Ok(prompt_txt) = std::fs::read_to_string(prompt_path) {
                        if let Some(obj) = new_params.as_object_mut() {
                            obj.insert(
                                "_meta".to_string(),
                                json!({
                                    "antigravity": {
                                        "systemPrompt": { "append": prompt_txt }
                                    }
                                }),
                            );
                        }
                    }
                }
            }
            let rid = AcpRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
            *session_new_rpc_id.lock().await = Some(rid.clone());
            let resp = match call_rpc_with_timeout(
                &writer,
                &pending_rpcs,
                rid.clone(),
                &AcpRequest {
                    jsonrpc: "2.0",
                    id: rid,
                    method: "session/new",
                    params: new_params,
                },
                ACP_RPC_TIMEOUT,
                false,
                "session/new",
            )
            .await
            {
                Ok(v) => v,
                Err(err) => {
                    abort_bootstrap(
                        &writer,
                        &pending_rpcs,
                        process_handles,
                        reader_task,
                        writer_task,
                    )
                    .await;
                    return Err(err);
                }
            };
            // Always clear the one-shot bind token even if reader already consumed it (`P0.5`).
            session_new_rpc_id.lock().await.take();
            let Some(sid) = resp.get("sessionId").and_then(Value::as_str) else {
                abort_bootstrap(
                    &writer,
                    &pending_rpcs,
                    process_handles,
                    reader_task,
                    writer_task,
                )
                .await;
                return Err(DriverError::Protocol(
                    "ACP session/new missing sessionId".into(),
                ));
            };
            sid.to_string()
        };

        let bound_fence = SessionFence {
            harness_session_id: Some(session_id.clone()),
            ..base_fence
        };
        {
            normalizer.lock().await.bound_session_id = Some(session_id.clone());
            *fence_shared.lock().await = bound_fence.clone();
        }

        // Single ordered bind transition (`P1.3`, R9 P1 #4): verify no early fault/overflow/closed
        // writer, publish `SessionBound` into empty `control_tx` (propagating errors to verified
        // teardown!), enqueue `StartupFlush` onto the bounded publisher task, then flip `g.bound = true`!
        let publish_res: DriverResult<()> = {
            let mut g = bind_gate.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(reason) = g.early_fault.clone() {
                Err(DriverError::Transport(reason))
            } else if writer.is_closed() {
                Err(DriverError::Closed)
            } else if g.overflowed {
                Err(DriverError::Protocol(format!(
                    "ACP pre-bind inbound buffer exceeded budget ({MAX_PRE_BIND_EVENTS} events / {} bytes)",
                    crate::transport::MAX_RETAINED_INBOUND_BYTES
                )))
            } else {
                control_tx
                    .try_send(FencedDriverEvent {
                        fence: bound_fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::SessionBound {
                            harness_session_id: session_id.clone(),
                            cli_version: init
                                .agent_info
                                .as_ref()
                                .and_then(|i| i.version.clone())
                                .unwrap_or(verified_cli_version),
                            canonical_cwd: request.canonical_cwd.clone(),
                            policy_revision,
                        },
                    })
                    .map_err(|_| DriverError::Closed)?;
                let buffered: Vec<(bool, FencedDriverEvent)> = std::mem::take(&mut g.events)
                    .into_iter()
                    .map(|(is_ctrl, mut ev)| {
                        ev.fence = bound_fence.clone();
                        (is_ctrl, ev)
                    })
                    .collect();
                g.bytes = 0;
                let empty_startup = buffered.is_empty();
                pub_queue.push_startup(buffered);
                if empty_startup {
                    let _ = startup_done_tx.send(true);
                }
                g.bound_fence = Some(bound_fence.clone());
                g.bound = true;
                Ok(())
            }
        };
        if let Err(err) = publish_res {
            let _ = reader_cancel_tx.send(true);
            publisher_task
                .abort_and_join_bounded(Duration::from_millis(250))
                .await;
            abort_bootstrap(
                &writer,
                &pending_rpcs,
                process_handles,
                reader_task,
                writer_task,
            )
            .await;
            return Err(err);
        }

        let launched_with_sandbox = self.vendor != AcpVendor::Antigravity
            || request.approval_mode != ApprovalMode::FullControl;
        let session = AcpSession {
            vendor: self.vendor,
            launched_with_sandbox,
            fence: bound_fence,
            session_id,
            steers_with_prompt,
            supports_close,
            supports_resume_or_load,
            dispatch_permit: Arc::new(Mutex::new(())),
            policy_epoch,
            turn_epoch,
            writer,
            pending_rpcs,
            normalizer,
            next_id,
            control_tx,
            delta_tx,
            pub_queue,
            fault_tx,
            _startup_done_tx: startup_done_tx,
            reader_cancel_tx,
            turn_settled_notify,
            process_handles: Arc::new(Mutex::new(process_handles)),
            reader_task: Mutex::new(reader_task),
            writer_task: Mutex::new(writer_task),
            publisher_task: Mutex::new(publisher_task),
        };

        Ok((
            Box::new(session),
            DriverEventChannels {
                control: control_rx,
                deltas: delta_rx,
                fault: fault_rx,
                startup_done: startup_done_rx,
            },
        ))
    }
}

/// Live OS child process handles (absent in in-memory `tokio::io::duplex` tests).
pub struct AcpProcessHandles {
    pub child: SupervisedChild,
    pub tree_guard: ProcessTreeGuard,
    pub stderr_ring: StderrRing,
    pub stderr_task: JoinHandle<bool>,
    pub(crate) proof_sink: Option<Arc<std::sync::Mutex<Option<ProcessTreeTerminationProof>>>>,
}

async fn abort_bootstrap(
    writer: &NdjsonWriterHandle,
    pending: &PendingRpcTable<AcpRequestId>,
    handles: Option<AcpProcessHandles>,
    mut reader_task: AbortOnDrop,
    mut writer_task: AbortOnDrop,
) {
    let (mut child_opt, guard_opt, stderr_opt, proof_sink) = match handles {
        Some(h) => (
            Some(h.child),
            Some(h.tree_guard),
            Some(h.stderr_task),
            h.proof_sink,
        ),
        None => (None, None, None, None),
    };
    let proof = teardown_supervised_transport(
        writer,
        pending,
        "ACP bootstrap aborted",
        reader_task.take(),
        writer_task.take(),
        child_opt.as_mut(),
        guard_opt.as_ref(),
        stderr_opt,
        None,
    )
    .await;
    if let Some(sink) = proof_sink {
        *sink.lock().unwrap_or_else(|e| e.into_inner()) = proof;
    }
}

/// Builds ACP `initialize` params strictly keeping `fs.writeTextFile = false` & `terminal = false`
/// (`t3code` `AntigravityAcpSupport.ts:133-138`).
pub fn build_initialize_params() -> Value {
    json!({
        "protocolVersion": 1,
        "clientCapabilities": {
            "fs": {
                "readTextFile": false,
                "writeTextFile": false
            },
            "terminal": false
        },
        "clientInfo": {
            "name": "agent-connect",
            "version": env!("CARGO_PKG_VERSION")
        }
    })
}

#[async_trait]
impl AgentDriver for GenericAcpDriver {
    fn manifest(&self) -> &DriverManifest {
        &self.manifest
    }

    async fn probe_compatibility(&self) -> DriverResult<SchemaCompatibility> {
        let resolved = self.resolve_executable()?;
        let banner = probe_cli_version(&resolved).await?;
        let observed_schema = qualify_observed_schema_hash_for_vendor(
            HarnessKind::Acp,
            Some(self.vendor.binary_name()),
            &banner,
        );
        Ok(self.version_policy.evaluate(&banner, &observed_schema))
    }

    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan> {
        let resolved = self.resolve_executable()?;
        let banner = probe_cli_version(&resolved).await?;
        let observed_schema = qualify_observed_schema_hash_for_vendor(
            HarnessKind::Acp,
            Some(self.vendor.binary_name()),
            &banner,
        );
        let compat = self.version_policy.evaluate(&banner, &observed_schema);
        match compat {
            SchemaCompatibility::Verified {
                cli_version,
                schema_hash,
            } => {
                let policy_revision = derive_launch_policy_revision(&request);
                Ok(VerifiedLaunchPlan::new_verified(
                    self.manifest.driver_id.clone(),
                    resolved.path.to_string_lossy().into_owned(),
                    Some(resolved.canonical_path.to_string_lossy().into_owned()),
                    Some(resolved.sha256),
                    cli_version,
                    schema_hash,
                    self.manifest.capabilities.clone(),
                    request,
                    policy_revision,
                ))
            }
            SchemaCompatibility::ReadOnlyDrift {
                cli_version,
                reason,
                ..
            } => Err(DriverError::SchemaDrift {
                // P0.7: Store parsed semver or static tag, never raw untrusted banner text.
                cli_version: SemVer::parse_from_banner(&cli_version)
                    .map(|v| format!("{}.{}.{}", v.major, v.minor, v.patch))
                    .unwrap_or_else(|| "unrecognized".to_string()),
                reason,
            }),
            SchemaCompatibility::Refused {
                cli_version,
                reason,
            } => Err(DriverError::SchemaDrift {
                cli_version: cli_version
                    .as_deref()
                    .and_then(SemVer::parse_from_banner)
                    .map(|v| format!("{}.{}.{}", v.major, v.minor, v.patch))
                    .unwrap_or_else(|| "unrecognized".to_string()),
                reason,
            }),
        }
    }

    async fn spawn_session(
        &self,
        plan: VerifiedLaunchPlan,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)> {
        plan.verify_for_driver(&self.manifest.driver_id)?;
        let cwd = PathBuf::from(&plan.request.canonical_cwd);
        let args = self.vendor.base_args_for_mode(plan.request.approval_mode);
        let exe_path = plan
            .canonical_executable_path()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(plan.executable_path()));
        let proc = spawn_supervised_stdio(
            plan.request.connection_id.clone(),
            &exe_path,
            &args,
            &cwd,
            plan.request.port_base,
            &plan.request.env_allowlist,
        )?;

        let proof_sink = Arc::new(std::sync::Mutex::new(None));
        let handles = AcpProcessHandles {
            child: proc.child,
            tree_guard: proc.tree_guard,
            stderr_ring: proc.stderr_ring,
            stderr_task: proc.stderr_task,
            proof_sink: Some(Arc::clone(&proof_sink)),
        };
        let verified_ver = plan.verified_cli_version().to_string();
        let policy_rev = plan.policy_revision();
        match self
            .spawn_with_duplex(
                plan.request,
                verified_ver,
                policy_rev,
                proc.stdout,
                proc.stdin,
                Some(handles),
            )
            .await
        {
            Ok(pair) => Ok(pair),
            Err(err) => {
                let proof = proof_sink.lock().unwrap_or_else(|e| e.into_inner()).take();
                Err(DriverError::PostSpawnFailed {
                    reason: err.to_string(),
                    termination_proof: proof,
                })
            }
        }
    }
}

struct AcpSession {
    vendor: AcpVendor,
    /// True if launched with native sandbox enforcement (`--sandbox` for Antigravity, `P0.6`).
    launched_with_sandbox: bool,
    fence: SessionFence,
    session_id: String,
    steers_with_prompt: bool,
    supports_close: bool,
    supports_resume_or_load: bool,
    /// Single cutover gate serializing prompt enqueue, `session/cancel`, and `SetApprovalMode` (`P0.6`).
    dispatch_permit: Arc<Mutex<()>>,
    /// Atomic policy epoch incremented on `SetApprovalMode` to revoke queued reader auto-grants (`P0.6`).
    policy_epoch: Arc<AtomicU64>,
    /// Atomic turn epoch incremented on turn terminal/cancel to revoke stale reader auto-grants (`P0.4`).
    turn_epoch: Arc<AtomicU64>,
    writer: NdjsonWriterHandle,
    pending_rpcs: PendingRpcTable<AcpRequestId>,
    normalizer: Arc<Mutex<AcpNormalizerState>>,
    next_id: Arc<AtomicI64>,
    control_tx: mpsc::Sender<FencedDriverEvent>,
    delta_tx: mpsc::Sender<FencedDriverEvent>,
    pub_queue: BoundedEventPublisher,
    fault_tx: watch::Sender<Option<String>>,
    _startup_done_tx: watch::Sender<bool>,
    reader_cancel_tx: watch::Sender<bool>,
    turn_settled_notify: Arc<Notify>,
    process_handles: Arc<Mutex<Option<AcpProcessHandles>>>,
    reader_task: Mutex<AbortOnDrop>,
    writer_task: Mutex<AbortOnDrop>,
    publisher_task: Mutex<AbortOnDrop>,
}

impl AcpSession {
    fn next_rpc_id(&self) -> AcpRequestId {
        AcpRequestId::Int(self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    /// Emits a direct ACP control event (`TurnAcknowledged`, etc.) and fences the entire
    /// transport (`pub_queue`, `reader_cancel_tx`, `writer`, `pending_rpcs`, `fault_tx`) on any
    /// control-channel backpressure or close failure (R10 P1 #5).
    async fn emit_control_or_fence(&self, ev: FencedDriverEvent) -> DriverResult<()> {
        if let Err(err) = emit_fenced_event(&self.control_tx, &self.delta_tx, true, ev).await {
            let reason = format!("ACP direct control emit faulted: {err}");
            self.pub_queue.mark_faulted();
            let _ = self.reader_cancel_tx.send(true);
            self.writer.close();
            self.pending_rpcs.fail_all(&reason).await;
            emit_fault_bounded(&self.control_tx, self.fence.clone(), reason.clone(), true).await;
            let _ = self.fault_tx.send(Some(reason));
            return Err(err);
        }
        Ok(())
    }

    /// Dispatches a lead `session/prompt` reserving the single lead turn slot (`P1.10`).
    async fn dispatch_lead_prompt(
        &self,
        client_request_id: String,
        text: String,
    ) -> DriverResult<()> {
        let turn_id = client_request_id.clone();
        let rpc_id = self.next_rpc_id();

        let rx = {
            let _permit = self.dispatch_permit.lock().await;
            {
                let mut norm = self.normalizer.lock().await;
                if norm.downgrade_fenced {
                    return Err(DriverError::PolicyViolation(
                        "ACP session is fenced after an incomplete FullControl downgrade; retry downgrade or restart session"
                            .into(),
                    ));
                }
                if let Some(existing) = &norm.active_turn_id {
                    return Err(DriverError::Protocol(format!(
                        "ACP lead turn `{existing}` already active; use SteerTurn or wait for terminal"
                    )));
                }
                norm.active_turn_id = Some(turn_id.clone());
            }

            let rx = match self.pending_rpcs.insert(rpc_id.clone()).await {
                Ok(r) => r,
                Err(err) => {
                    self.normalizer.lock().await.active_turn_id = None;
                    return Err(err);
                }
            };

            if let Err(err) = self
                .writer
                .send_json(&AcpRequest {
                    jsonrpc: "2.0",
                    id: rpc_id.clone(),
                    method: "session/prompt",
                    params: json!({
                        "sessionId": self.session_id,
                        "prompt": [{ "type": "text", "text": text }],
                    }),
                })
                .await
            {
                self.pending_rpcs.remove(&rpc_id).await;
                self.normalizer.lock().await.active_turn_id = None;
                return Err(err);
            }
            rx
        };
        // `_permit` is dropped BEFORE awaiting control channel send (`P1.10`).
        // R10 P1 #5: Propagate & fence transport if direct `TurnAcknowledged` delivery fails!
        self.emit_control_or_fence(FencedDriverEvent {
            fence: self.fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: Utc::now(),
            event: DriverEvent::TurnAcknowledged {
                client_request_id: Some(client_request_id),
                turn_id: turn_id.clone(),
                queued: false,
            },
        })
        .await?;

        let fence = self.fence.clone();
        let control_tx = self.control_tx.clone();
        let delta_tx = self.delta_tx.clone();
        let pub_queue = self.pub_queue.clone();
        let fault_tx = self.fault_tx.clone();
        let reader_cancel_tx = self.reader_cancel_tx.clone();
        let normalizer = Arc::clone(&self.normalizer);
        let turn_settled = Arc::clone(&self.turn_settled_notify);
        let turn_epoch = Arc::clone(&self.turn_epoch);
        let writer_timeout_fence = self.writer.clone();
        let pending_cleanup = self.pending_rpcs.clone();
        tokio::spawn(async move {
            // P1.10: Bound lead `session/prompt` waiter lifetime and qualify exact ACP `stopReason`!
            let mut timed_out = false;
            let outcome = match tokio::time::timeout(ACP_LEAD_PROMPT_TIMEOUT, rx).await {
                Ok(Ok(Ok(val))) => match val.get("stopReason").and_then(Value::as_str) {
                    Some("end_turn" | "max_tokens" | "stop_sequence" | "refusal" | "tool_use") => {
                        TurnOutcome::Completed
                    }
                    Some("cancelled") => TurnOutcome::Cancelled,
                    Some("error" | "failed") => TurnOutcome::Failed {
                        error_message: "ACP session/prompt reported error stopReason".to_string(),
                    },
                    Some(other) => TurnOutcome::Failed {
                        error_message: format!(
                            "ACP session/prompt returned unrecognized stopReason `{other}`"
                        ),
                    },
                    None => TurnOutcome::Failed {
                        error_message: "ACP session/prompt response missing stopReason".to_string(),
                    },
                },
                Ok(Ok(Err(err))) => TurnOutcome::Failed {
                    error_message: err.to_string(),
                },
                Ok(Err(_)) => TurnOutcome::Interrupted,
                Err(_) => {
                    timed_out = true;
                    pending_cleanup.remove(&rpc_id).await;
                    // P1.10: Close writer to fence further dispatch because native execution may
                    // still be running after lead timeout!
                    writer_timeout_fence.close();
                    TurnOutcome::Failed {
                        error_message: "ACP lead session/prompt timed out".to_string(),
                    }
                }
            };
            turn_epoch.fetch_add(1, Ordering::SeqCst);
            {
                let mut norm = normalizer.lock().await;
                if !timed_out && norm.active_turn_id.as_deref() == Some(turn_id.as_str()) {
                    norm.active_turn_id = None;
                    norm.cancel_in_progress = false;
                }
                norm.last_settled_turn = Some((turn_id.clone(), outcome.clone()));
                norm.revoke_all_pending_permissions();
            }
            turn_settled.notify_waiters();
            if let Err(err) = emit_fenced_event(
                &control_tx,
                &delta_tx,
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::TurnTerminal { turn_id, outcome },
                },
            )
            .await
            {
                let reason = format!("ACP TurnTerminal control emit faulted: {err}");
                pub_queue.mark_faulted();
                let _ = reader_cancel_tx.send(true);
                writer_timeout_fence.close();
                pending_cleanup.fail_all(&reason).await;
                emit_fault_bounded(&control_tx, fence.clone(), reason.clone(), true).await;
                let _ = fault_tx.send(Some(reason));
            }
            if timed_out {
                let reason =
                    "ACP lead prompt timed out; transport fenced to prevent overlapping dispatch"
                        .to_string();
                pub_queue.mark_faulted();
                let _ = reader_cancel_tx.send(true);
                writer_timeout_fence.close();
                pending_cleanup.fail_all(&reason).await;
                emit_fault_bounded(&control_tx, fence, reason.clone(), true).await;
                let _ = fault_tx.send(Some(reason));
            }
        });

        Ok(())
    }

    /// Dispatches a mid-turn steering `session/prompt` WITHOUT clobbering `active_turn_id`,
    /// enforces `downgrade_fenced` (`P0.6`), and closes the writer on steer timeout (`P1.10`).
    async fn dispatch_steer_prompt(
        &self,
        expected_turn_id: &str,
        text: String,
    ) -> DriverResult<()> {
        let rpc_id = self.next_rpc_id();
        let rx = {
            let _permit = self.dispatch_permit.lock().await;
            let active = {
                let norm = self.normalizer.lock().await;
                if norm.downgrade_fenced {
                    return Err(DriverError::PolicyViolation(
                        "ACP session is fenced during/after FullControl downgrade; steer blocked until settled or relaunched"
                            .into(),
                    ));
                }
                norm.active_turn_id.clone()
            };
            if active.as_deref() != Some(expected_turn_id) {
                return Err(DriverError::StaleTurn {
                    expected: expected_turn_id.to_string(),
                    active,
                });
            }
            let rx = self.pending_rpcs.insert(rpc_id.clone()).await?;
            if let Err(err) = self
                .writer
                .send_json(&AcpRequest {
                    jsonrpc: "2.0",
                    id: rpc_id.clone(),
                    method: "session/prompt",
                    params: json!({
                        "sessionId": self.session_id,
                        "prompt": [{ "type": "text", "text": text }],
                    }),
                })
                .await
            {
                self.pending_rpcs.remove(&rpc_id).await;
                return Err(err);
            }
            rx
        };

        let pending_cleanup = self.pending_rpcs.clone();
        let writer_timeout_fence = self.writer.clone();
        let fence = self.fence.clone();
        let control_tx = self.control_tx.clone();
        tokio::spawn(async move {
            match tokio::time::timeout(Duration::from_secs(60), rx).await {
                Ok(Ok(Ok(_))) => {}
                Ok(Ok(Err(err))) => {
                    emit_fault_bounded(
                        &control_tx,
                        fence,
                        format!("ACP steer session/prompt failed: {err}"),
                        true,
                    )
                    .await;
                }
                Ok(Err(_)) => {}
                Err(_) => {
                    pending_cleanup.remove(&rpc_id).await;
                    // P1.10: Close writer matching lead timeout so overlapping dispatch cannot race
                    // an unconfirmed steer execution!
                    writer_timeout_fence.close();
                    emit_fault_bounded(
                        &control_tx,
                        fence,
                        "ACP steer session/prompt timed out; transport fenced".to_string(),
                        true,
                    )
                    .await;
                }
            }
        });
        Ok(())
    }

    /// Shared cancel path used by `InterruptTurn`, `/stop`, and `SetApprovalMode` downgrade (`P0.6`, `P1.10`, `P1.2`, `P1.6`).
    /// Validates optional target `expected_turn_id`, revokes pending permissions, sends `session/cancel`,
    /// and awaits native lead prompt settlement propagating exact observed outcome!
    async fn cancel_active_turn(
        &self,
        correlation_id: Option<String>,
        expected_turn_id: Option<String>,
        target_thread: ThreadScope,
    ) -> DriverResult<TurnOutcome> {
        let _permit = self.dispatch_permit.lock().await;
        self.cancel_active_turn_with_permit(correlation_id, expected_turn_id, target_thread)
            .await
    }

    async fn cancel_active_turn_with_permit(
        &self,
        correlation_id: Option<String>,
        expected_turn_id: Option<String>,
        target_thread: ThreadScope,
    ) -> DriverResult<TurnOutcome> {
        if !matches!(target_thread, ThreadScope::Lead) {
            return Err(DriverError::Unsupported(
                "ACP generic session does not support direct child-thread interrupts; cancel via Lead"
                    .into(),
            ));
        }

        let (pending_ids, active_tid) = {
            let mut norm = self.normalizer.lock().await;
            if let Some(ref req_tid) = expected_turn_id {
                if norm.active_turn_id.as_deref() != Some(req_tid.as_str()) {
                    return Err(DriverError::StaleTurn {
                        expected: req_tid.clone(),
                        active: norm.active_turn_id.clone(),
                    });
                }
            }
            let ids: Vec<AcpRequestId> = norm
                .revoke_all_pending_permissions()
                .into_iter()
                .map(|k| AcpRequestId::from(&k))
                .collect();
            // P0.4: Advance `turn_epoch` AND set `cancel_in_progress = true` IMMEDIATELY before
            // sending `session/cancel` so both queued auto-grants AND permission requests arriving
            // mid-cancel are cancelled immediately until lead settlement completes!
            self.turn_epoch.fetch_add(1, Ordering::SeqCst);
            let tid = norm.active_turn_id.clone();
            if tid.is_some() {
                norm.cancel_in_progress = true;
            }
            (ids, tid)
        };

        self.writer
            .send_json(&AcpNotification {
                jsonrpc: "2.0",
                method: "session/cancel",
                params: json!({ "sessionId": self.session_id }),
            })
            .await?;

        for pid in pending_ids {
            let _ = self
                .writer
                .send_json(&build_acp_permission_cancelled_reply(pid))
                .await;
        }

        // P1.2 + P1.10: If a lead turn was active, await native prompt settlement and propagate
        // the EXACT observed native outcome (never fabricating `Cancelled` on timeout/failure)!
        let outcome = if let Some(ref tid) = active_tid {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            loop {
                let notified = self.turn_settled_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                {
                    let norm = self.normalizer.lock().await;
                    if let Some((settled_id, settled_outcome)) = &norm.last_settled_turn {
                        if settled_id == tid {
                            break settled_outcome.clone();
                        }
                    }
                    if norm.active_turn_id.as_deref() != Some(tid.as_str()) {
                        break TurnOutcome::Cancelled;
                    }
                }
                let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                if rem.is_zero() || tokio::time::timeout(rem, notified).await.is_err() {
                    break TurnOutcome::Failed {
                        error_message:
                            "timed out waiting for ACP lead session/prompt settlement after cancel"
                                .to_string(),
                    };
                }
            }
        } else {
            TurnOutcome::Cancelled
        };

        if let Some(corr) = correlation_id {
            let _ = emit_fenced_event(
                &self.control_tx,
                &self.delta_tx,
                true,
                FencedDriverEvent {
                    fence: self.fence.clone(),
                    thread_scope: target_thread.clone(),
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::InterruptSettled {
                        correlation_id: corr,
                        target_thread,
                        turn_id: active_tid,
                        outcome: outcome.clone(),
                    },
                },
            )
            .await;
        }
        Ok(outcome)
    }
}

#[async_trait]
impl DriverSession for AcpSession {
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
                        "ACP generic session does not support direct child-thread StartTurn; steer via lead".into(),
                    ));
                }
                let text = compose_literal_prompt(&prompt_text, attributed_context.as_deref());
                self.dispatch_lead_prompt(client_request_id, text).await?;
            }
            DriverRequest::SteerTurn {
                expected_turn_id,
                input_text,
                target_thread,
                ..
            } => {
                if !matches!(target_thread, ThreadScope::Lead) {
                    return Err(DriverError::Unsupported(
                        "ACP generic session does not support direct child-thread SteerTurn; steer via lead".into(),
                    ));
                }
                if !self.steers_with_prompt {
                    return Err(DriverError::Unsupported(
                        "ACP agent does not advertise mid-turn prompt steering".into(),
                    ));
                }
                // P1.15: Apply `compose_literal_prompt` on steer paths too!
                self.dispatch_steer_prompt(
                    &expected_turn_id,
                    compose_literal_prompt(&input_text, None),
                )
                .await?;
            }
            DriverRequest::InterruptTurn {
                correlation_id,
                turn_id,
                target_thread,
                ..
            } => {
                self.cancel_active_turn(correlation_id, turn_id, target_thread)
                    .await?;
            }
            DriverRequest::InvokeMappedRpc {
                command_id,
                args,
                client_request_id,
            } => match command_id.as_str() {
                "acp:model" | "/model" => {
                    let rid = self.next_rpc_id();
                    call_rpc_with_timeout(
                        &self.writer,
                        &self.pending_rpcs,
                        rid.clone(),
                        &AcpRequest {
                            jsonrpc: "2.0",
                            id: rid,
                            method: "session/set_config_option",
                            params: json!({
                                "sessionId": self.session_id,
                                "configId": "model",
                                "value": args.trim(),
                            }),
                        },
                        ACP_RPC_TIMEOUT,
                        false,
                        "session/set_config_option",
                    )
                    .await?;
                }
                "acp:stop" | "/stop" => {
                    self.cancel_active_turn(Some(client_request_id), None, ThreadScope::Lead)
                        .await?;
                }
                other => {
                    return Err(DriverError::Unsupported(format!(
                        "unsupported ACP MappedRpc `{other}` (req {client_request_id})"
                    )));
                }
            },
            DriverRequest::ResolveApproval {
                native_request_id,
                choice_id,
                choice,
            } => {
                // P0.4: Check expiry, claim with RAII drop guard, and authorize AT THE WRITER BOUNDARY!
                let (selected_option, revoked_flag, expires_at) = {
                    let mut norm = self.normalizer.lock().await;
                    let expired = norm
                        .pending_permissions
                        .get(&native_request_id)
                        .map(|p| Utc::now() > p.expires_at)
                        .unwrap_or(false);
                    if expired {
                        if let Some(p) = norm.pending_permissions.remove(&native_request_id) {
                            p.revoked.store(true, Ordering::Release);
                        }
                        return Err(DriverError::ApprovalRejected(
                            "ACP permission request expired".into(),
                        ));
                    }
                    let Some(pending) = norm.pending_permissions.get_mut(&native_request_id) else {
                        return Err(DriverError::ApprovalRejected(format!(
                            "unknown or already-resolved ACP permission {:?}",
                            native_request_id
                        )));
                    };
                    if pending.claimed {
                        return Err(DriverError::ApprovalRejected(format!(
                            "ACP permission {:?} is already being resolved",
                            native_request_id
                        )));
                    }
                    let resolved =
                        resolve_acp_permission_option(pending, choice_id.as_deref(), choice)?;
                    pending.claimed = true;
                    (resolved, Arc::clone(&pending.revoked), pending.expires_at)
                };

                let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
                let mut claim_guard = AcpClaimGuard {
                    normalizer: Arc::clone(&self.normalizer),
                    id: Some(native_request_id.clone()),
                    write_state: Arc::clone(&write_state),
                };

                let rpc_id = AcpRequestId::from(&native_request_id);
                let reply = match selected_option {
                    Some(opt_id) => build_acp_permission_selected_reply(rpc_id, opt_id),
                    None => build_acp_permission_cancelled_reply(rpc_id),
                };

                let write_res = self
                    .writer
                    .send_json_authorized_tracked(&reply, Arc::clone(&write_state), move || {
                        if revoked_flag.load(Ordering::Acquire) {
                            return Err(DriverError::ApprovalRejected(
                                "ACP permission invalidated before OS pipe write".into(),
                            ));
                        }
                        if Utc::now() > expires_at {
                            return Err(DriverError::ApprovalRejected(
                                "ACP permission expired before OS pipe write".into(),
                            ));
                        }
                        Ok(())
                    })
                    .await;

                let mut norm = self.normalizer.lock().await;
                match write_res {
                    Ok(()) => {
                        claim_guard.disarm();
                        if let Some(p) = norm.pending_permissions.remove(&native_request_id) {
                            p.revoked.store(true, Ordering::Release);
                        }
                    }
                    Err(err) => {
                        claim_guard.disarm();
                        // P0.4: Fence indeterminate delivery whenever `FRAME_WRITING` started OR Timeout!
                        let write_started = write_state.load(Ordering::Acquire) == FRAME_WRITING;
                        if !write_started && !matches!(err, DriverError::Timeout(_)) {
                            if let Some(pending) =
                                norm.pending_permissions.get_mut(&native_request_id)
                            {
                                pending.claimed = false;
                            }
                        }
                        return Err(err);
                    }
                }
            }
            DriverRequest::SubmitUserInput { .. } => {
                return Err(DriverError::Unsupported(
                    "ACP generic session does not support standalone SubmitUserInput".into(),
                ));
            }
            DriverRequest::SetApprovalMode { approval_mode } => {
                // P0.6: Hold ONE single cutover gate (`dispatch_permit`).
                // If Antigravity ACP was launched in `FullControl` WITHOUT `--sandbox`, NEVER
                // claim restricted sandbox cutover in-place — fence dispatch & steer, cancel any
                // active turn, and fail closed requiring a sandboxed relaunch!
                let _permit = self.dispatch_permit.lock().await;
                if self.vendor == AcpVendor::Antigravity
                    && !self.launched_with_sandbox
                    && approval_mode != ApprovalMode::FullControl
                {
                    let has_active = {
                        let mut norm = self.normalizer.lock().await;
                        norm.downgrade_fenced = true;
                        self.policy_epoch.fetch_add(1, Ordering::SeqCst);
                        self.turn_epoch.fetch_add(1, Ordering::SeqCst);
                        norm.revoke_all_pending_permissions();
                        norm.active_turn_id.is_some()
                    };
                    if has_active {
                        let _ = self
                            .cancel_active_turn_with_permit(None, None, ThreadScope::Lead)
                            .await;
                    }
                    return Err(DriverError::PolicyViolation(
                        "Antigravity ACP launched in FullControl without --sandbox requires sandboxed relaunch to downgrade"
                            .into(),
                    ));
                }

                let needs_cancel = {
                    let mut norm = self.normalizer.lock().await;
                    let prev = norm.approval_mode;
                    let downgrading = (prev == ApprovalMode::FullControl || norm.downgrade_fenced)
                        && approval_mode != ApprovalMode::FullControl;
                    if downgrading && norm.active_turn_id.is_some() {
                        norm.downgrade_fenced = true;
                        self.policy_epoch.fetch_add(1, Ordering::SeqCst);
                        true
                    } else {
                        norm.approval_mode = approval_mode;
                        norm.downgrade_fenced = false;
                        self.policy_epoch.fetch_add(1, Ordering::SeqCst);
                        false
                    }
                };
                if needs_cancel {
                    let outcome = self
                        .cancel_active_turn_with_permit(None, None, ThreadScope::Lead)
                        .await?;
                    if matches!(outcome, TurnOutcome::Failed { .. }) {
                        return Err(DriverError::PolicyViolation(
                            "FullControl downgrade could not verify active ACP turn settled".into(),
                        ));
                    }
                    let mut norm = self.normalizer.lock().await;
                    norm.approval_mode = approval_mode;
                    norm.downgrade_fenced = false;
                }
            }
            DriverRequest::ReconcileHistory {
                correlation_id,
                scope,
            } => {
                let _ = emit_fenced_event(
                    &self.control_tx,
                    &self.delta_tx,
                    true,
                    FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::Reconciliation,
                        emitted_at: Utc::now(),
                        event: DriverEvent::ReconciliationResult {
                            scope,
                            correlation_id,
                            outcome: ReconcileOutcome::UnresolvedIndeterminate {
                                reason: "ACP requires explicit user review after crash".to_string(),
                            },
                        },
                    },
                )
                .await;
            }
            DriverRequest::Shutdown => {
                self.writer.enter_draining();
                if self.supports_close {
                    let rid = self.next_rpc_id();
                    let _ = call_rpc_with_timeout(
                        &self.writer,
                        &self.pending_rpcs,
                        rid.clone(),
                        &AcpRequest {
                            jsonrpc: "2.0",
                            id: rid,
                            method: "session/close",
                            params: json!({ "sessionId": self.session_id }),
                        },
                        Duration::from_secs(5),
                        true,
                        "session/close",
                    )
                    .await;
                }
            }
        }
        Ok(())
    }

    async fn release_for_pty(&self) -> DriverResult<SessionReleaseReceipt> {
        self.writer.enter_draining();
        // P1.7: Only certify `same_session_resumable = true` when agent advertises AND completes
        // `session/close` cleanly, supports resume/load, AND writer-tree death is verified!
        let closed_cleanly = if self.supports_close {
            let rid = self.next_rpc_id();
            call_rpc_with_timeout(
                &self.writer,
                &self.pending_rpcs,
                rid.clone(),
                &AcpRequest {
                    jsonrpc: "2.0",
                    id: rid,
                    method: "session/close",
                    params: json!({ "sessionId": self.session_id }),
                },
                Duration::from_secs(5),
                true,
                "session/close",
            )
            .await
            .is_ok()
        } else {
            false
        };
        let proof = self.kill_process_tree().await?;
        Ok(SessionReleaseReceipt {
            connection_id: self.fence.connection_id.clone(),
            fence: Some(self.fence.clone()),
            harness_session_id: Some(self.session_id.clone()),
            same_session_resumable: closed_cleanly
                && proof.verified_dead
                && self.supports_resume_or_load,
            released_at: Utc::now(),
        })
    }

    async fn kill_process_tree(&self) -> DriverResult<ProcessTreeTerminationProof> {
        let _ = self.reader_cancel_tx.send(true);
        self.writer.close();
        self.normalizer
            .lock()
            .await
            .revoke_all_pending_permissions();
        self.pending_rpcs.fail_all("session killed").await;
        self.publisher_task
            .lock()
            .await
            .abort_and_join_bounded(Duration::from_millis(250))
            .await;
        self.reader_task
            .lock()
            .await
            .abort_and_join_bounded(Duration::from_millis(250))
            .await;
        self.writer_task
            .lock()
            .await
            .join_or_abort_bounded(Duration::from_millis(250), Duration::from_millis(100))
            .await;
        let mut guard = self.process_handles.lock().await;
        let proof = if let Some(ref mut handles) = *guard {
            let p = handles
                .tree_guard
                .terminate_and_verify(&mut handles.child, Some(self.fence.clone()))
                .await;
            handles.stderr_task.abort();
            p
        } else {
            ProcessTreeTerminationProof {
                connection_id: self.fence.connection_id.clone(),
                fence: Some(self.fence.clone()),
                process_tree_id: None,
                verified_dead: true,
                verified_at: Utc::now(),
            }
        };
        Ok(proof)
    }
}

struct AcpClaimGuard {
    normalizer: Arc<Mutex<AcpNormalizerState>>,
    id: Option<NativeRequestId>,
    write_state: Arc<AtomicU8>,
}

impl AcpClaimGuard {
    fn disarm(&mut self) {
        self.id = None;
    }
}

impl Drop for AcpClaimGuard {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            // P0.4: Only reopen `claimed = false` if definitively cancelled BEFORE `FRAME_WRITING`!
            if !cancel_frame_if_not_writing(&self.write_state) {
                return;
            }
            if let Ok(mut norm) = self.normalizer.try_lock() {
                if let Some(p) = norm.pending_permissions.get_mut(&id) {
                    p.claimed = false;
                }
            } else {
                let norm = Arc::clone(&self.normalizer);
                tokio::spawn(async move {
                    if let Some(p) = norm.lock().await.pending_permissions.get_mut(&id) {
                        p.claimed = false;
                    }
                });
            }
        }
    }
}

/// Strictly loads ONLY the daemon-owned `acr_world` MCP server definition from `mcp_config_path`
/// (`P1.13`), verifying regular non-symlink file <= 256 KiB and absolute native command binary!
pub fn load_mcp_servers_for_acp(mcp_config_path: Option<&str>) -> DriverResult<Value> {
    let Some(path) = mcp_config_path else {
        return Ok(json!([]));
    };
    let raw = acr_core::artifact_fs::read_no_follow_bounded(Path::new(path), 256 * 1024).map_err(
        |err| {
            DriverError::VerificationFailed(format!(
                "failed to read ACP mcp_config_path `{path}` safely: {err}"
            ))
        },
    )?;
    let text = String::from_utf8(raw).map_err(|err| {
        DriverError::VerificationFailed(format!(
            "ACP mcp_config_path `{path}` is not valid UTF-8: {err}"
        ))
    })?;
    let doc: Value = serde_json::from_str(&text).map_err(|err| {
        DriverError::VerificationFailed(format!(
            "malformed JSON in ACP mcp_config_path `{path}`: {err}"
        ))
    })?;
    let map = doc
        .get("mcpServers")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            DriverError::VerificationFailed(format!(
                "ACP mcp_config_path `{path}` missing `mcpServers` object"
            ))
        })?;

    let mut servers = Vec::new();
    for (name, cfg) in map {
        if name != "acr_world" {
            return Err(DriverError::VerificationFailed(format!(
                "undeclared MCP server `{name}` found in ACP mcp_config_path `{path}` (only `acr_world` is permitted)"
            )));
        }
        let command = cfg
            .get("command")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                DriverError::VerificationFailed(
                    "ACP `acr_world` MCP server entry missing `command`".into(),
                )
            })?;
        // P1.13 / #3: Require an existing verified canonical native executable (no shims/symlinks/reparse).
        crate::discovery::validate_verified_native_binary(Path::new(command))?;
        let args = cfg.get("args").cloned().unwrap_or_else(|| json!([]));
        let env_list: Vec<Value> = cfg
            .get("env")
            .and_then(Value::as_object)
            .map(|e| {
                e.iter()
                    .filter_map(|(k, v)| v.as_str().map(|val| json!({ "name": k, "value": val })))
                    .collect()
            })
            .unwrap_or_default();
        servers.push(json!({
            "name": name,
            "command": command,
            "args": args,
            "env": env_list,
        }));
    }
    Ok(Value::Array(servers))
}
