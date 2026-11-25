//! Live native `CodexDriver` (`codex.exe app-server` over shared duplex `transport.rs`).
//!
//! Resolves Sol R2/R3 findings:
//! - `P0.1`: Validates explicit overrides identically, computes SHA-256 pre-probe, validates
//!   `initialize` handshake schema dynamically, binds immutable `VerifiedLaunchPlan`.
//! - `P0.4`: Requires live typed pending request, rejects unoffered `choice_id`, marks `claimed`
//!   before write and restores on failure.
//! - `P0.6`: Sends explicit worktree-bounded `sandboxPolicy` on EVERY `turn/start` in `Manual`/
//!   `AutoWorkspace` mode so downgrading from `FullControl` immediately confines execution.
//! - `P1.1`, `P1.2`, `P1.3`, `P1.5`, `P1.6`, `P1.7`, `P1.13`, `P1.16`, `P2.1`:
//!   Shared non-blocking duplex transport, `spawn_session_with_io` for real duplex M0 replay,
//!   pre-bind event buffering, provisional turn slot before write, queued-turn stop wait,
//!   authoritative lineage interrupts, exact `thread/closed` draining PTY release, `/codex:revert`
//!   & `/codex:skill`, and `acr_world` MCP config wiring.

pub mod wire;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use acr_core::commands::{
    CommandArgSchema, CommandAvailability, CommandEntry, CommandExecClass, CommandSchedulingPolicy,
    CommandSource,
};
use acr_core::domain::{ApprovalMode, ChildAddressHandle, HarnessKind, SubagentInteractionTier};
use acr_core::ids::NativeRequestId;
use acr_core::runtime::{SessionFence, ThreadScope};
use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, watch, Mutex, Notify};
use tokio::task::JoinHandle;

use crate::discovery::{
    discover_binary, probe_cli_version, qualify_observed_schema_hash, validate_explicit_executable,
    verify_vendor_artifact_identity, ResolvedBinary, SemVer, VersionPolicy,
};
use crate::manifest::{DriverCapabilities, DriverManifest, SchemaCompatibility};
use crate::ndjson::{compose_literal_prompt, sanitize_outbound_text};
use crate::process::{spawn_supervised_stdio, ProcessTreeGuard, StderrRing, SupervisedChild};
use crate::protocol::{
    derive_launch_policy_revision, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest,
    DriverResult, EventOrigin, FencedDriverEvent, ProcessTreeTerminationProof, ReconcileOutcome,
    ReconcileScope, SessionReleaseReceipt, TurnOutcome, VerifiedLaunchPlan,
};
use crate::trait_def::{AgentDriver, DriverEventChannels, DriverSession};
use crate::transport::{
    call_rpc_with_timeout, cancel_frame_if_not_writing, emit_fault_bounded, emit_fenced_event,
    estimate_fenced_event_bytes, spawn_ndjson_reader, spawn_ndjson_reader_cancellable,
    teardown_supervised_transport, AbortOnDrop, NdjsonWriterHandle, PendingRpcTable, FRAME_QUEUED,
    FRAME_WRITING,
};

use self::wire::{
    build_turn_sandbox_policy, build_validated_codex_approval_response,
    build_validated_codex_user_input_response, map_approval_mode, normalize_codex_frame,
    quota_events_from_codex_stateful, ClientInfo, CodexInboundFrame, CodexNormalizerState,
    CodexOutboundNotification, CodexOutboundRequest, CodexOutboundResponse,
    CodexRateLimitsEnvelope, CodexRequestId, CodexUserInput, InitializeCapabilities,
    InitializeParams, InitializeResult, ReviewStartParams, ReviewTarget, SkillsExtraRootsSetParams,
    ThreadIdOnlyParams, ThreadReadParams, ThreadResumeParams, ThreadRevertParams,
    ThreadStartParams, TurnInterruptParams, TurnStartParams, TurnSteerParams,
};

pub const CODEX_PINNED_VERSION: &str = "0.167.0-alpha.3.2";
pub const CODEX_SCHEMA_HASH: &str = "codex-app-server-v2-0.167";
const RPC_TIMEOUT: Duration = Duration::from_secs(30);

/// Native `codex app-server` driver implementing `AgentDriver`.
pub struct CodexDriver {
    manifest: DriverManifest,
    version_policy: VersionPolicy,
    executable_override: Option<PathBuf>,
}

impl Default for CodexDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl CodexDriver {
    pub fn new() -> Self {
        Self {
            manifest: DriverManifest {
                driver_id: "codex-app-server".to_string(),
                harness: HarnessKind::Codex,
                display_name: "Codex App-Server (Native)".to_string(),
                pinned_cli_version: CODEX_PINNED_VERSION.to_string(),
                schema_hash: CODEX_SCHEMA_HASH.to_string(),
                executable_candidates_windows: vec![
                    r"%LOCALAPPDATA%\OpenAI\Codex\bin\codex.exe".to_string()
                ],
                executable_candidates_macos: vec![
                    "/usr/local/bin/codex".to_string(),
                    "/opt/homebrew/bin/codex".to_string(),
                ],
                executable_candidates_linux: vec![
                    "/usr/local/bin/codex".to_string(),
                    "~/.local/bin/codex".to_string(),
                ],
                capabilities: DriverCapabilities {
                    supports_structured_approvals: true,
                    supports_concurrent_approvals: true,
                    supports_turn_steer: true,
                    supports_mid_turn_prompt_steer: false,
                    supports_turn_interrupt: true,
                    supports_session_load: true,
                    supports_session_resume: true,
                    supports_native_slash_commands: true,
                    supports_pty_handoff: true,
                    supports_rate_limit_events: true,
                    default_subagent_tier: SubagentInteractionTier::DirectNativeThread,
                },
            },
            version_policy: VersionPolicy {
                min_supported: SemVer::new(0, 167, 0),
                max_tested_minor: (0, 167),
                expected_schema_hash: CODEX_SCHEMA_HASH.to_string(),
                allowed_prerelease_prefix: Some("alpha.3".to_string()),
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
            discover_binary(HarnessKind::Codex, &[])?
        };
        verify_vendor_artifact_identity(HarnessKind::Codex, None, &resolved)?;
        Ok(resolved)
    }

    /// Safe zero-token live probe that spawns `codex.exe app-server`, runs `initialize` ->
    /// `initialized` -> `account/rateLimits/read`, and terminates via Job Object cleanly.
    pub async fn probe_live_handshake(
        &self,
    ) -> DriverResult<(InitializeResult, CodexRateLimitsEnvelope)> {
        let resolved = self.resolve_executable()?;
        let cwd = std::env::temp_dir();
        let args = vec![
            "app-server".to_string(),
            "--stdio".to_string(),
            "-c".to_string(),
            "thread_unload_delay_secs=0".to_string(),
        ];
        let mut proc = spawn_supervised_stdio(
            "codex-probe".to_string(),
            &resolved.canonical_path,
            &args,
            &cwd,
            4990,
            &BTreeMap::new(),
        )?;

        let (writer, writer_task) = NdjsonWriterHandle::spawn(proc.stdin);
        let pending = PendingRpcTable::<CodexRequestId>::default();
        let pending_reader = pending.clone();
        let pending_close = pending.clone();

        let reader_task = spawn_ndjson_reader(
            proc.stdout,
            move |line| {
                let p = pending_reader.clone();
                async move {
                    if let Ok(frame) = serde_json::from_str::<CodexInboundFrame>(&line) {
                        if let (Some(id), None) = (frame.id, frame.method) {
                            let res = match frame.error {
                                Some(err) => Err(DriverError::Protocol(format!(
                                    "codex rpc error {}: {}",
                                    err.code, err.message
                                ))),
                                None => Ok(frame.result.unwrap_or(Value::Null)),
                            };
                            p.resolve(&id, res).await;
                        }
                    }
                    Ok(())
                }
            },
            move |_| async move {
                pending_close.fail_all("codex probe closed").await;
            },
        );

        let init_val = call_rpc_with_timeout(
            &writer,
            &pending,
            CodexRequestId::Int(1),
            &CodexOutboundRequest {
                id: CodexRequestId::Int(1),
                method: "initialize",
                params: Some(InitializeParams {
                    client_info: ClientInfo {
                        name: "agent-connect".to_string(),
                        title: Some("Agent Connect".to_string()),
                        version: env!("CARGO_PKG_VERSION").to_string(),
                    },
                    capabilities: Some(InitializeCapabilities {
                        experimental_api: true,
                    }),
                }),
            },
            RPC_TIMEOUT,
            false,
            "initialize",
        )
        .await?;
        let init: InitializeResult = serde_json::from_value(init_val).map_err(|err| {
            DriverError::Protocol(format!("invalid codex initialize result: {err}"))
        })?;

        writer
            .send_json(&CodexOutboundNotification::<Value> {
                method: "initialized",
                params: None,
            })
            .await?;

        let rl_val = call_rpc_with_timeout(
            &writer,
            &pending,
            CodexRequestId::Int(2),
            &CodexOutboundRequest {
                id: CodexRequestId::Int(2),
                method: "account/rateLimits/read",
                params: Some(json!({})),
            },
            RPC_TIMEOUT,
            false,
            "account/rateLimits/read",
        )
        .await?;
        let rl: CodexRateLimitsEnvelope =
            serde_json::from_value(rl_val).unwrap_or(CodexRateLimitsEnvelope {
                ordinary_usage_allowed: None,
                rate_limits: None,
                rate_limits_by_limit_id: HashMap::new(),
            });

        let _ = proc
            .tree_guard
            .terminate_and_verify(&mut proc.child, None)
            .await;
        reader_task.abort();
        writer_task.abort();
        proc.stderr_task.abort();
        Ok((init, rl))
    }

    /// Duplex I/O seam driving the EXACT production `CodexSession` over any `AsyncRead`/`AsyncWrite`
    /// (used both by `spawn_session` and M0 duplex replay tests, `P1.16`, `P2.1`).
    pub async fn spawn_with_duplex<R, W>(
        &self,
        request: DriverLaunchRequest,
        verified_cli_version: String,
        policy_revision: i64,
        stdout: R,
        stdin: W,
        process_handle: Option<CodexProcessHandle>,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        const MAX_PRE_BIND_FRAMES: usize = 128;
        const MAX_PUBLISHER_FRAMES: usize = 512;
        const MAX_PUBLISHER_BYTES: usize = crate::transport::MAX_RETAINED_INBOUND_BYTES;
        const MAX_STAGED_ACK_CONTROL: usize = 128;
        const MAX_STAGED_ACK_DELTAS: usize = 128;
        const MAX_STAGED_ACK_CONTROL_BYTES: usize = crate::transport::MAX_RETAINED_INBOUND_BYTES;
        const MAX_STAGED_ACK_DELTA_BYTES: usize = crate::transport::MAX_RETAINED_INBOUND_BYTES;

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

        struct PreBindBuffer {
            bound: bool,
            bound_fence: Option<SessionFence>,
            frames: Vec<CodexInboundFrame>,
            bytes: usize,
            overflowed: bool,
            early_fault: Option<String>,
        }
        enum PublisherMsg {
            StartupFlush {
                bound_fence: SessionFence,
                staged_frames: Vec<CodexInboundFrame>,
                initial_rate_limits: Option<CodexRateLimitsEnvelope>,
            },
            LiveFrame {
                frame: CodexInboundFrame,
                approx_bytes: usize,
            },
            TransportFault {
                fence: SessionFence,
                reason: String,
            },
        }
        enum TryPushLiveErr {
            AlreadyFaulted,
            Overflow {
                reason: String,
                startup_active: bool,
            },
        }
        struct BoundedPubInner {
            queue: std::collections::VecDeque<PublisherMsg>,
            live_frames: usize,
            live_bytes: usize,
            startup_in_flight: bool,
            faulted: bool,
        }
        #[derive(Clone)]
        struct BoundedPublisherQueue {
            inner: Arc<std::sync::Mutex<BoundedPubInner>>,
            notify: Arc<Notify>,
        }
        impl BoundedPublisherQueue {
            fn new() -> Self {
                Self {
                    inner: Arc::new(std::sync::Mutex::new(BoundedPubInner {
                        queue: std::collections::VecDeque::new(),
                        live_frames: 0,
                        live_bytes: 0,
                        startup_in_flight: false,
                        faulted: false,
                    })),
                    notify: Arc::new(Notify::new()),
                }
            }

            fn push_startup(
                &self,
                bound_fence: SessionFence,
                staged_frames: Vec<CodexInboundFrame>,
                initial_rate_limits: Option<CodexRateLimitsEnvelope>,
            ) {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if g.faulted {
                    return;
                }
                g.startup_in_flight = true;
                g.queue.push_back(PublisherMsg::StartupFlush {
                    bound_fence,
                    staged_frames,
                    initial_rate_limits,
                });
                self.notify.notify_one();
            }

            fn finish_startup(&self) {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                g.startup_in_flight = false;
            }

            fn is_startup_active(&self) -> bool {
                let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                g.startup_in_flight
                    || g.queue
                        .iter()
                        .any(|m| matches!(m, PublisherMsg::StartupFlush { .. }))
            }

            fn try_push_live(
                &self,
                frame: CodexInboundFrame,
                approx_bytes: usize,
                fence_on_overflow: &SessionFence,
            ) -> Result<(), TryPushLiveErr> {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if g.faulted {
                    return Err(TryPushLiveErr::AlreadyFaulted);
                }
                if g.live_frames >= MAX_PUBLISHER_FRAMES
                    || g.live_bytes.saturating_add(approx_bytes) > MAX_PUBLISHER_BYTES
                {
                    let reason = format!(
                        "codex publisher queue exceeded budget ({MAX_PUBLISHER_FRAMES} frames / {MAX_PUBLISHER_BYTES} bytes)"
                    );
                    g.faulted = true;
                    // R8/R9 P1 #3: Preserve any queued `StartupFlush` AND track `startup_in_flight`
                    // so live overflow during startup publication fences input immediately while
                    // deferring fault teardown until `StartupFlush` finishes publishing!
                    g.queue
                        .retain(|msg| matches!(msg, PublisherMsg::StartupFlush { .. }));
                    let startup_active = g.startup_in_flight || !g.queue.is_empty();
                    g.live_frames = 0;
                    g.live_bytes = 0;
                    g.queue.push_back(PublisherMsg::TransportFault {
                        fence: fence_on_overflow.clone(),
                        reason: reason.clone(),
                    });
                    self.notify.notify_one();
                    return Err(TryPushLiveErr::Overflow {
                        reason,
                        startup_active,
                    });
                }
                g.live_frames += 1;
                g.live_bytes = g.live_bytes.saturating_add(approx_bytes);
                g.queue.push_back(PublisherMsg::LiveFrame {
                    frame,
                    approx_bytes,
                });
                self.notify.notify_one();
                Ok(())
            }

            fn push_ordered_fault(&self, fence: SessionFence, reason: String) {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if g.faulted {
                    return;
                }
                g.faulted = true;
                g.queue
                    .push_back(PublisherMsg::TransportFault { fence, reason });
                self.notify.notify_one();
            }

            fn mark_faulted(&self) {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                g.faulted = true;
                g.startup_in_flight = false;
                g.queue.clear();
                g.live_frames = 0;
                g.live_bytes = 0;
                self.notify.notify_one();
            }

            async fn recv(&self) -> Option<PublisherMsg> {
                loop {
                    let notified = self.notify.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    {
                        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(msg) = g.queue.pop_front() {
                            if let PublisherMsg::LiveFrame { approx_bytes, .. } = &msg {
                                g.live_frames = g.live_frames.saturating_sub(1);
                                g.live_bytes = g.live_bytes.saturating_sub(*approx_bytes);
                            }
                            return Some(msg);
                        }
                        if g.faulted {
                            return None;
                        }
                    }
                    notified.await;
                }
            }
        }

        // Lock hierarchy (strictly non-blocking `std::sync::Mutex`, zero `.await` while held):
        // `bind_gate` -> `pub_queue`. Guarantees:
        // 1. Pre-bind notifications stage under BOTH frame & byte caps (`MAX_PRE_BIND_FRAMES` / `4 MiB`).
        // 2. Writer faults & stdout EOF route through `bind_gate` so faults NEVER overtake `SessionBound` or `StartupFlush`.
        // 3. `StartupFlush` (staged frames + optional `account/rateLimits/read`) always precedes any `LiveFrame`.
        let bind_gate = Arc::new(std::sync::Mutex::new(PreBindBuffer {
            bound: false,
            bound_fence: None,
            frames: Vec::new(),
            bytes: 0,
            overflowed: false,
            early_fault: None,
        }));
        let pub_queue = BoundedPublisherQueue::new();

        let pending_rpcs = PendingRpcTable::<CodexRequestId>::default();
        let fault_pending = pending_rpcs.clone();
        let fault_bind_gate = Arc::clone(&bind_gate);
        let fault_pub_queue = pub_queue.clone();
        let fault_base_fence = base_fence.clone();
        let (writer, writer_task) =
            NdjsonWriterHandle::spawn_with_fault_hook(stdin, move |reason| {
                // P1.1 + R10 P1 #2: Route writer fault atomically through `bind_gate` +
                // bounded publisher queue, deferring RPC failure while `StartupFlush` is active
                // so a dispatch error never cuts off startup publication!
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
        let mut writer_task = AbortOnDrop::new(writer_task);

        let normalizer = Arc::new(Mutex::new(CodexNormalizerState {
            root_thread_id: None,
            account_id: None,
            model_slug: request.model_slug.clone(),
            ..Default::default()
        }));
        let closed_threads = Arc::new(Mutex::new(std::collections::HashSet::<String>::new()));
        let thread_closed_notify = Arc::new(Notify::new());
        let turn_started_notify = Arc::new(Notify::new());
        let turn_settled_notify = Arc::new(Notify::new());

        // P1.5 + R8 P1 #1: Per-thread provisional ack gate staging early `turn/started` &
        // `turn/completed` notifications until `TurnAcknowledged` is published, with SEPARATE
        // budgets for lossy deltas vs guaranteed control events so deltas never drop `TurnTerminal`!
        let pending_ack_gate = Arc::new(Mutex::new(HashMap::<String, ProvisionalAckBuffer>::new()));

        // Single ordered bounded publisher task: keeps `reader_task` RPC routing 100% independent of
        // `control_tx` backpressure while failing closed (signaling persistent `fault_tx`, cancelling
        // `reader_task` even on idle stdout, closing writer, failing pending RPCs, emitting bounded
        // `TransportFaulted`, and stopping) on control backpressure/close (R7/R8 P1 #2).
        let pub_norm = Arc::clone(&normalizer);
        let pub_fence = Arc::clone(&fence_shared);
        let pub_control_tx = control_tx.clone();
        let pub_delta_tx = delta_tx.clone();
        let pub_closed_threads = Arc::clone(&closed_threads);
        let pub_closed_notify = Arc::clone(&thread_closed_notify);
        let pub_turn_started = Arc::clone(&turn_started_notify);
        let pub_turn_settled = Arc::clone(&turn_settled_notify);
        let pub_ack_gate = Arc::clone(&pending_ack_gate);
        let pub_queue_task = pub_queue.clone();
        let pub_writer = writer.clone();
        let pub_pending = pending_rpcs.clone();
        let pub_fault_tx = fault_tx.clone();
        let pub_startup_done_tx = startup_done_tx.clone();
        let pub_reader_cancel = reader_cancel_tx.clone();
        let mut publisher_task = AbortOnDrop::new(tokio::spawn(async move {
            let process_frame = |frame: CodexInboundFrame,
                                 fence_snap: SessionFence,
                                 norm_arc: Arc<Mutex<CodexNormalizerState>>,
                                 c_tx: mpsc::Sender<FencedDriverEvent>,
                                 d_tx: mpsc::Sender<FencedDriverEvent>,
                                 closed_set: Arc<Mutex<std::collections::HashSet<String>>>,
                                 closed_n: Arc<Notify>,
                                 started_n: Arc<Notify>,
                                 settled_n: Arc<Notify>,
                                 ack_gate: Arc<Mutex<HashMap<String, ProvisionalAckBuffer>>>,
                                 allow_ack_stage: bool| async move {
                let events = {
                    let mut norm = norm_arc.lock().await;
                    normalize_codex_frame(&fence_snap, &mut norm, &frame)
                };
                let frame_tid = frame
                    .params
                    .as_ref()
                    .and_then(|p| p.get("threadId"))
                    .and_then(Value::as_str)
                    .map(String::from);
                if allow_ack_stage {
                    if let Some(ref tid) = frame_tid {
                        let mut ag = ack_gate.lock().await;
                        if let Some(staged) = ag.get_mut(tid) {
                            // R10 P2 #1: Charge conservative OWNED payload bytes for every staged
                            // normalized event (separate 4 MiB + 128 caps per lane)!
                            for (is_ctrl, ev) in events {
                                let charge = estimate_fenced_event_bytes(&ev);
                                if is_ctrl {
                                    if staged.control.len() >= MAX_STAGED_ACK_CONTROL
                                        || staged.control_bytes.saturating_add(charge)
                                            > MAX_STAGED_ACK_CONTROL_BYTES
                                    {
                                        return Err(DriverError::ControlBackpressure(format!(
                                            "codex provisional ack control buffer exceeded budget ({MAX_STAGED_ACK_CONTROL} events / {MAX_STAGED_ACK_CONTROL_BYTES} bytes)"
                                        )));
                                    }
                                    staged.control_bytes =
                                        staged.control_bytes.saturating_add(charge);
                                    staged.control.push(ev);
                                } else if staged.deltas.len() < MAX_STAGED_ACK_DELTAS
                                    && staged.delta_bytes.saturating_add(charge)
                                        <= MAX_STAGED_ACK_DELTA_BYTES
                                {
                                    staged.delta_bytes = staged.delta_bytes.saturating_add(charge);
                                    staged.deltas.push(ev);
                                }
                            }
                            drop(ag);
                            match frame.method.as_deref() {
                                Some("thread/closed") => {
                                    closed_set.lock().await.insert(tid.clone());
                                    closed_n.notify_waiters();
                                }
                                Some("turn/started") => started_n.notify_waiters(),
                                Some("turn/completed") => settled_n.notify_waiters(),
                                _ => {}
                            }
                            return Ok(());
                        }
                    }
                }
                match frame.method.as_deref() {
                    Some("thread/closed") => {
                        if let Some(ref tid) = frame_tid {
                            closed_set.lock().await.insert(tid.clone());
                        }
                        closed_n.notify_waiters();
                    }
                    Some("turn/started") => {
                        started_n.notify_waiters();
                    }
                    Some("turn/completed") => {
                        settled_n.notify_waiters();
                    }
                    _ => {}
                }
                for (is_ctrl, ev) in events {
                    emit_fenced_event(&c_tx, &d_tx, is_ctrl, ev).await?;
                }
                DriverResult::Ok(())
            };

            while let Some(msg) = pub_queue_task.recv().await {
                match msg {
                    PublisherMsg::StartupFlush {
                        bound_fence,
                        staged_frames,
                        initial_rate_limits,
                    } => {
                        for frame in staged_frames {
                            if let Err(err) = process_frame(
                                frame,
                                bound_fence.clone(),
                                Arc::clone(&pub_norm),
                                pub_control_tx.clone(),
                                pub_delta_tx.clone(),
                                Arc::clone(&pub_closed_threads),
                                Arc::clone(&pub_closed_notify),
                                Arc::clone(&pub_turn_started),
                                Arc::clone(&pub_turn_settled),
                                Arc::clone(&pub_ack_gate),
                                false,
                            )
                            .await
                            {
                                let reason = format!("codex control publisher faulted: {err}");
                                pub_queue_task.mark_faulted();
                                let _ = pub_reader_cancel.send(true);
                                pub_writer.close();
                                pub_pending.fail_all(&reason).await;
                                emit_fault_bounded(
                                    &pub_control_tx,
                                    bound_fence,
                                    reason.clone(),
                                    true,
                                )
                                .await;
                                let _ = pub_startup_done_tx.send(true);
                                let _ = pub_fault_tx.send(Some(reason));
                                return;
                            }
                        }
                        if let Some(envelope) = initial_rate_limits {
                            let quota_events = {
                                let mut norm = pub_norm.lock().await;
                                let acct = norm.account_id.clone();
                                quota_events_from_codex_stateful(
                                    &bound_fence,
                                    acct.as_deref(),
                                    &envelope,
                                    Utc::now(),
                                    &mut norm.bucket_exhausted,
                                )
                            };
                            for ev in quota_events {
                                if let Err(err) =
                                    emit_fenced_event(&pub_control_tx, &pub_delta_tx, true, ev)
                                        .await
                                {
                                    let reason = format!("codex control publisher faulted: {err}");
                                    pub_queue_task.mark_faulted();
                                    let _ = pub_reader_cancel.send(true);
                                    pub_writer.close();
                                    pub_pending.fail_all(&reason).await;
                                    emit_fault_bounded(
                                        &pub_control_tx,
                                        bound_fence,
                                        reason.clone(),
                                        true,
                                    )
                                    .await;
                                    let _ = pub_startup_done_tx.send(true);
                                    let _ = pub_fault_tx.send(Some(reason));
                                    return;
                                }
                            }
                        }
                        // Explicit startup completion boundary (R9/R10 P1 #2/#3): all staged
                        // pre-bind frames and initial rate limits are now published into `control_tx`.
                        pub_queue_task.finish_startup();
                        let _ = pub_startup_done_tx.send(true);
                    }
                    PublisherMsg::LiveFrame { frame, .. } => {
                        let fence_snap = pub_fence.lock().await.clone();
                        if let Err(err) = process_frame(
                            frame,
                            fence_snap.clone(),
                            Arc::clone(&pub_norm),
                            pub_control_tx.clone(),
                            pub_delta_tx.clone(),
                            Arc::clone(&pub_closed_threads),
                            Arc::clone(&pub_closed_notify),
                            Arc::clone(&pub_turn_started),
                            Arc::clone(&pub_turn_settled),
                            Arc::clone(&pub_ack_gate),
                            true,
                        )
                        .await
                        {
                            let reason = format!("codex control publisher faulted: {err}");
                            pub_queue_task.mark_faulted();
                            let _ = pub_reader_cancel.send(true);
                            pub_writer.close();
                            pub_pending.fail_all(&reason).await;
                            emit_fault_bounded(&pub_control_tx, fence_snap, reason.clone(), true)
                                .await;
                            let _ = pub_fault_tx.send(Some(reason));
                            return;
                        }
                    }
                    PublisherMsg::TransportFault { fence, reason } => {
                        let _ = pub_reader_cancel.send(true);
                        pub_writer.close();
                        pub_pending.fail_all(&reason).await;
                        emit_fault_bounded(&pub_control_tx, fence, reason.clone(), true).await;
                        let _ = pub_startup_done_tx.send(true);
                        let _ = pub_fault_tx.send(Some(reason));
                        return;
                    }
                }
            }
        }));

        let reader_pending = pending_rpcs.clone();
        let reader_pending_close = pending_rpcs.clone();
        let reader_base_fence_close = base_fence.clone();
        let reader_pub_queue = pub_queue.clone();
        let reader_pub_queue_close = pub_queue.clone();
        let reader_bind_gate = Arc::clone(&bind_gate);
        let reader_bind_gate_close = Arc::clone(&bind_gate);
        let reader_stderr = process_handle.as_ref().map(|p| p.stderr_ring.clone());
        let reader_writer = writer.clone();
        let reader_writer_close = writer.clone();
        let reader_base_fence = base_fence.clone();
        let reader_fault_tx = fault_tx.clone();
        let reader_cancel_tx_line = reader_cancel_tx.clone();

        let mut reader_task = AbortOnDrop::new(spawn_ndjson_reader_cancellable(
            stdout,
            reader_cancel_rx,
            move |line| {
                let pending = reader_pending.clone();
                let gate = Arc::clone(&reader_bind_gate);
                let p_queue = reader_pub_queue.clone();
                let r_writer = reader_writer.clone();
                let fallback_fence = reader_base_fence.clone();
                let r_fault_tx = reader_fault_tx.clone();
                let r_cancel = reader_cancel_tx_line.clone();
                async move {
                    let line_bytes = line.len();
                    let frame = match serde_json::from_str::<CodexInboundFrame>(&line) {
                        Ok(f) => f,
                        Err(err) => {
                            // Never log raw frame text (`P0.7`).
                            tracing::debug!(
                                bytes = line_bytes,
                                col = err.column(),
                                "ignoring unparseable codex jsonl frame"
                            );
                            return Ok(());
                        }
                    };
                    // Resolve RPC responses immediately — NEVER blocked by `control_tx` backpressure!
                    if let (Some(id), None) = (&frame.id, &frame.method) {
                        let res = match frame.error {
                            Some(err) => Err(DriverError::Protocol(format!(
                                "codex rpc error {}",
                                err.code
                            ))),
                            None => Ok(frame.result.unwrap_or(Value::Null)),
                        };
                        pending.resolve(id, res).await;
                        return Ok(());
                    }
                    // Single ordered bind gate (`P1.3`, R8 P1 #2/#3): stage pre-bind notifications
                    // under BOTH frame count AND byte caps (either exceeding sets `overflowed = true`!);
                    // once bound, push strictly into the bounded publisher queue!
                    let push_res = {
                        let mut g = gate.lock().unwrap_or_else(|e| e.into_inner());
                        if !g.bound {
                            if g.frames.len() >= MAX_PRE_BIND_FRAMES
                                || g.bytes.saturating_add(line_bytes)
                                    > crate::transport::MAX_RETAINED_INBOUND_BYTES
                            {
                                g.overflowed = true;
                            } else {
                                g.bytes = g.bytes.saturating_add(line_bytes);
                                g.frames.push(frame);
                            }
                            return Ok(());
                        }
                        let fence_snap = g.bound_fence.clone().unwrap_or(fallback_fence);
                        p_queue.try_push_live(frame, line_bytes, &fence_snap)
                    };
                    match push_res {
                        Ok(()) => Ok(()),
                        Err(TryPushLiveErr::AlreadyFaulted) => Err(DriverError::Closed),
                        Err(TryPushLiveErr::Overflow {
                            reason,
                            startup_active,
                        }) => {
                            let _ = r_cancel.send(true);
                            r_writer.close();
                            // R9 P1 #3: If `StartupFlush` is still queued OR currently publishing,
                            // defer failing pending RPCs & firing `fault_tx` until `publisher_task`
                            // finishes publishing startup events (or hits bounded timeout)!
                            if !startup_active {
                                pending.fail_all(&reason).await;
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
                        let tail = reader_stderr
                            .as_ref()
                            .map(|r| r.snapshot_redacted())
                            .unwrap_or_default();
                        if tail.trim().is_empty() {
                            "codex app-server stdout closed".to_string()
                        } else {
                            format!("codex app-server exited: {}", tail.trim())
                        }
                    }
                };
                let mut g = reader_bind_gate_close
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if !g.bound {
                    reader_pending_close.fail_all_detached(reason.clone());
                    if g.early_fault.is_none() {
                        g.early_fault = Some(reason);
                    }
                } else {
                    if !reader_pub_queue_close.is_startup_active() {
                        reader_pending_close.fail_all_detached(reason.clone());
                    }
                    let fence_snap = g.bound_fence.clone().unwrap_or(reader_base_fence_close);
                    reader_pub_queue_close.push_ordered_fault(fence_snap, reason);
                }
            },
        ));

        let next_id = Arc::new(AtomicI64::new(1));

        // 1..4. Run full Codex bootstrap under a single abort helper (`P2.1`) so ANY failure
        // closes the writer, fails pending RPCs, aborts tasks, and kills the child tree cleanly!
        let bootstrap_res: DriverResult<String> = async {
            let init_id = CodexRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
            let init_val = call_rpc_with_timeout(
                &writer,
                &pending_rpcs,
                init_id.clone(),
                &CodexOutboundRequest {
                    id: init_id,
                    method: "initialize",
                    params: Some(InitializeParams {
                        client_info: ClientInfo {
                            name: "agent-connect".to_string(),
                            title: Some("Agent Connect".to_string()),
                            version: env!("CARGO_PKG_VERSION").to_string(),
                        },
                        capabilities: Some(InitializeCapabilities {
                            experimental_api: true,
                        }),
                    }),
                },
                RPC_TIMEOUT,
                false,
                "initialize",
            )
            .await?;
            let init_res: InitializeResult =
                serde_json::from_value(init_val).map_err(|err| DriverError::SchemaDrift {
                    cli_version: verified_cli_version.clone(),
                    reason: format!("codex initialize response schema drift: {err}"),
                })?;
            if init_res.user_agent.trim().is_empty() {
                return Err(DriverError::SchemaDrift {
                    cli_version: verified_cli_version.clone(),
                    reason: "codex initialize response returned empty userAgent".into(),
                });
            }

            writer
                .send_json(&CodexOutboundNotification::<Value> {
                    method: "initialized",
                    params: None,
                })
                .await?;

            // 2. Out-of-repo World skill injection — propagate failures (`P1.13`).
            if let Some(skill_dir) = &request.world_skill_dir {
                let sid = CodexRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
                call_rpc_with_timeout(
                    &writer,
                    &pending_rpcs,
                    sid.clone(),
                    &CodexOutboundRequest {
                        id: sid,
                        method: "skills/extraRoots/set",
                        params: Some(SkillsExtraRootsSetParams {
                            extra_roots: vec![skill_dir.clone()],
                        }),
                    },
                    RPC_TIMEOUT,
                    false,
                    "skills/extraRoots/set",
                )
                .await?;
            }

            // 3. Build verified `acr_world` MCP thread config & localized World Skill instructions (`P1.13`, `#2`, `#16`).
            let thread_config = load_acr_world_codex_config(request.mcp_config_path.as_deref())?;
            let world_instructions =
                load_world_prompt_instructions(request.world_skill_dir.as_deref())?;

            // 4. Start or resume root thread (`P0.6`), passing fresh MCP config & localized instructions on BOTH paths!
            let (approval_policy, sandbox, reviewer) = map_approval_mode(request.approval_mode);
            let thread_resp = if let Some(resume) = &request.resume_binding {
                let rid = CodexRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
                call_rpc_with_timeout(
                    &writer,
                    &pending_rpcs,
                    rid.clone(),
                    &CodexOutboundRequest {
                        id: rid,
                        method: "thread/resume",
                        params: Some(ThreadResumeParams {
                            thread_id: resume.harness_session_id.clone(),
                            cwd: Some(request.canonical_cwd.clone()),
                            model: Some(request.model_slug.clone()),
                            approval_policy: Some(approval_policy),
                            approvals_reviewer: reviewer.map(String::from),
                            sandbox: Some(sandbox.to_string()),
                            developer_instructions: world_instructions,
                            config: thread_config,
                        }),
                    },
                    RPC_TIMEOUT,
                    false,
                    "thread/resume",
                )
                .await?
            } else {
                let sid = CodexRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
                call_rpc_with_timeout(
                    &writer,
                    &pending_rpcs,
                    sid.clone(),
                    &CodexOutboundRequest {
                        id: sid,
                        method: "thread/start",
                        params: Some(ThreadStartParams {
                            cwd: Some(request.canonical_cwd.clone()),
                            model: Some(request.model_slug.clone()),
                            approval_policy: Some(approval_policy),
                            approvals_reviewer: reviewer.map(String::from),
                            sandbox: Some(sandbox.to_string()),
                            developer_instructions: world_instructions,
                            config: thread_config,
                        }),
                    },
                    RPC_TIMEOUT,
                    false,
                    "thread/start",
                )
                .await?
            };

            let thread_id = thread_resp
                .get("thread")
                .and_then(|t| t.get("id"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    DriverError::Protocol("codex thread/start response missing thread.id".into())
                })?
                .to_string();
            Ok(thread_id)
        }
        .await;

        let thread_id = match bootstrap_res {
            Ok(tid) => tid,
            Err(err) => {
                let _ = reader_cancel_tx.send(true);
                publisher_task
                    .abort_and_join_bounded(Duration::from_millis(250))
                    .await;
                let had_process = process_handle.is_some();
                let (mut child_opt, guard_opt, stderr_opt) = match process_handle {
                    Some(h) => (Some(h.child), Some(h.tree_guard), Some(h.stderr_task)),
                    None => (None, None, None),
                };
                let proof = teardown_supervised_transport(
                    &writer,
                    &pending_rpcs,
                    "codex bootstrap aborted",
                    reader_task.take(),
                    writer_task.take(),
                    child_opt.as_mut(),
                    guard_opt.as_ref(),
                    stderr_opt,
                    Some(base_fence),
                )
                .await;
                if had_process {
                    return Err(DriverError::PostSpawnFailed {
                        reason: err.to_string(),
                        termination_proof: proof,
                    });
                }
                return Err(err);
            }
        };

        // Bind authoritative provider identity. Keep `bind_gate.bound = false` while running the
        // optional `account/rateLimits/read` RPC so RPC responses resolve immediately while any
        // concurrent notifications remain staged in wire order (R7 P1 #3).
        let bound_fence = SessionFence {
            harness_session_id: Some(thread_id.clone()),
            ..base_fence
        };
        *fence_shared.lock().await = bound_fence.clone();
        normalizer.lock().await.root_thread_id = Some(thread_id.clone());

        // 5. Optional zero-token account & rate-limit read BEFORE flipping `bind_gate.bound = true`:
        // preserves bootstrap RPC wire order AND guarantees `publisher_task` normalizes the initial
        // rate-limit snapshot strictly AFTER all staged pre-bind frames (with authoritative
        // `account_id` and `bucket_exhausted` state, R7 P1 #3).
        let rl_id = CodexRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
        let initial_rate_limits = match call_rpc_with_timeout(
            &writer,
            &pending_rpcs,
            rl_id.clone(),
            &CodexOutboundRequest {
                id: rl_id,
                method: "account/rateLimits/read",
                params: Some(json!({})),
            },
            Duration::from_secs(5),
            false,
            "account/rateLimits/read",
        )
        .await
        {
            Ok(rl_val) => serde_json::from_value::<CodexRateLimitsEnvelope>(rl_val).ok(),
            Err(_) => None,
        };

        // Atomically hold `bind_gate` once: verify no early transport fault or pre-bind overflow,
        // emit the 2 fixed startup events (`SessionBound` + `CommandCatalogDiscovered`) directly
        // into the empty 128-slot `control_tx`, enqueue `StartupFlush` (staged frames + optional
        // initial rate limits) into the bounded publisher queue, and THEN flip `g.bound = true`!
        let publish_res: DriverResult<()> = {
            let mut g = bind_gate.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(reason) = g.early_fault.clone() {
                Err(DriverError::Transport(reason))
            } else if writer.is_closed() {
                Err(DriverError::Closed)
            } else if g.overflowed {
                Err(DriverError::Protocol(format!(
                    "codex pre-bind inbound buffer exceeded budget ({MAX_PRE_BIND_FRAMES} frames / {} bytes)",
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
                            harness_session_id: thread_id.clone(),
                            cli_version: verified_cli_version.clone(),
                            canonical_cwd: request.canonical_cwd.clone(),
                            policy_revision,
                        },
                    })
                    .map_err(|_| DriverError::Closed)?;
                control_tx
                    .try_send(FencedDriverEvent {
                        fence: bound_fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::CommandCatalogDiscovered {
                            entries: default_codex_commands(),
                        },
                    })
                    .map_err(|_| DriverError::Closed)?;

                let raw_buffered: Vec<CodexInboundFrame> = std::mem::take(&mut g.frames);
                g.bytes = 0;
                if !raw_buffered.is_empty() || initial_rate_limits.is_some() {
                    pub_queue.push_startup(bound_fence.clone(), raw_buffered, initial_rate_limits);
                } else {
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
            let had_process = process_handle.is_some();
            let (mut child_opt, guard_opt, stderr_opt) = match process_handle {
                Some(h) => (Some(h.child), Some(h.tree_guard), Some(h.stderr_task)),
                None => (None, None, None),
            };
            let proof = teardown_supervised_transport(
                &writer,
                &pending_rpcs,
                "codex bind publication aborted",
                reader_task.take(),
                writer_task.take(),
                child_opt.as_mut(),
                guard_opt.as_ref(),
                stderr_opt,
                Some(bound_fence),
            )
            .await;
            if had_process {
                return Err(DriverError::PostSpawnFailed {
                    reason: err.to_string(),
                    termination_proof: proof,
                });
            }
            return Err(err);
        }

        let pub_queue_fault_cb: Arc<dyn Fn() + Send + Sync> = {
            let pq = pub_queue.clone();
            Arc::new(move || pq.mark_faulted())
        };
        let session = CodexSession {
            fence: bound_fence,
            root_thread_id: thread_id,
            canonical_cwd: request.canonical_cwd,
            model_slug: Arc::new(Mutex::new(request.model_slug)),
            approval_mode: Arc::new(Mutex::new(request.approval_mode)),
            downgraded_from_full_control: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            policy_dispatch_lock: Arc::new(Mutex::new(())),
            pending_ack_gate,
            writer,
            pending_rpcs,
            normalizer,
            next_id,
            control_tx,
            delta_tx,
            fault_tx,
            _startup_done_tx: startup_done_tx,
            reader_cancel_tx,
            pub_mark_faulted: pub_queue_fault_cb,
            closed_threads,
            thread_closed_notify,
            turn_started_notify,
            turn_settled_notify,
            process_handle: Arc::new(Mutex::new(process_handle)),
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

/// Optional OS process ownership held by a live `CodexSession` (`None` in duplex replay tests).
pub struct CodexProcessHandle {
    pub child: SupervisedChild,
    pub tree_guard: ProcessTreeGuard,
    pub stderr_ring: StderrRing,
    pub stderr_task: JoinHandle<bool>,
}

#[async_trait]
impl AgentDriver for CodexDriver {
    fn manifest(&self) -> &DriverManifest {
        &self.manifest
    }

    async fn probe_compatibility(&self) -> DriverResult<SchemaCompatibility> {
        let resolved = self.resolve_executable()?;
        let banner = probe_cli_version(&resolved).await?;
        let observed_schema = qualify_observed_schema_hash(HarnessKind::Codex, &banner);
        Ok(self.version_policy.evaluate(&banner, &observed_schema))
    }

    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan> {
        let resolved = self.resolve_executable()?;
        let banner = probe_cli_version(&resolved).await?;
        let observed_schema = qualify_observed_schema_hash(HarnessKind::Codex, &banner);
        let compat = self.version_policy.evaluate(&banner, &observed_schema);
        match compat {
            SchemaCompatibility::Verified {
                cli_version,
                schema_hash,
            } => {
                if let Some(resume) = &request.resume_binding {
                    if resume.canonical_cwd != request.canonical_cwd {
                        return Err(DriverError::VerificationFailed(format!(
                            "resume canonical_cwd mismatch: expected `{}`, got `{}`",
                            resume.canonical_cwd, request.canonical_cwd
                        )));
                    }
                }
                let policy_revision = derive_launch_policy_revision(&request);
                Ok(VerifiedLaunchPlan::new_verified(
                    self.manifest.driver_id.clone(),
                    resolved.canonical_path.to_string_lossy().into_owned(),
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
            } => Err(DriverError::SchemaDrift {
                cli_version,
                reason,
            }),
            SchemaCompatibility::Refused { reason, .. } => {
                Err(DriverError::VerificationFailed(reason))
            }
        }
    }

    async fn spawn_session(
        &self,
        plan: VerifiedLaunchPlan,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)> {
        plan.verify_for_driver(&self.manifest.driver_id)?;
        let cwd = PathBuf::from(&plan.request.canonical_cwd);
        let args = vec![
            "app-server".to_string(),
            "--stdio".to_string(),
            "-c".to_string(),
            "thread_unload_delay_secs=0".to_string(),
            "-c".to_string(),
            "shell_environment_policy.exclude=[\"ACR_*\"]".to_string(),
        ];

        let proc = spawn_supervised_stdio(
            plan.request.connection_id.clone(),
            &PathBuf::from(&plan.executable_path),
            &args,
            &cwd,
            plan.request.port_base,
            &plan.request.env_allowlist,
        )?;

        let handle = CodexProcessHandle {
            child: proc.child,
            tree_guard: proc.tree_guard,
            stderr_ring: proc.stderr_ring,
            stderr_task: proc.stderr_task,
        };

        self.spawn_with_duplex(
            plan.request,
            plan.verified_cli_version,
            plan.proof.policy_revision,
            proc.stdout,
            proc.stdin,
            Some(handle),
        )
        .await
    }
}

/// Snapshots ALL prior root-thread turn IDs (active, queued `startedAt: null`, and settled)
/// before dispatching `/review` or `/compact` so a prior turn starting or completing can NEVER be
/// misattributed as the new mapped-RPC turn ID (R11/R12 P1 #3).
fn snapshot_prior_root_turn_ids(
    norm: &CodexNormalizerState,
    root_thread_id: &str,
) -> std::collections::HashSet<String> {
    let mut set: std::collections::HashSet<String> = norm
        .settled_turns
        .iter()
        .filter(|(tid, _)| tid == root_thread_id)
        .map(|(_, turn_id)| turn_id.clone())
        .collect();
    if let Some(active) = norm.active_turn_by_thread.get(root_thread_id) {
        set.insert(active.clone());
    }
    if let Some(queued_set) = norm.queued_turns_by_thread.get(root_thread_id) {
        for qid in queued_set {
            set.insert(qid.clone());
        }
    }
    set
}

/// Extracts an authoritative native turn ID from a Codex turn-producing RPC response
/// (`review/start`, `thread/compact/start`) or from a NEWLY-started staged lifecycle notification
/// that does NOT belong to any prior/settled root turn (R9/R10/R11 P1 #4).
fn extract_codex_rpc_turn_id(
    resp: &Value,
    staged_ctrl: &[FencedDriverEvent],
    prior_root_turn_ids: &std::collections::HashSet<String>,
) -> Option<String> {
    resp.get("turn")
        .and_then(|t| t.get("id"))
        .and_then(Value::as_str)
        .or_else(|| resp.get("reviewTurnId").and_then(Value::as_str))
        .or_else(|| resp.get("turnId").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            // Prefer an explicit `TurnStarted` for a fresh turn ID not seen on prior root turns.
            staged_ctrl
                .iter()
                .find_map(|ev| match &ev.event {
                    DriverEvent::TurnStarted { turn_id }
                        if !turn_id.is_empty() && !prior_root_turn_ids.contains(turn_id) =>
                    {
                        Some(turn_id.clone())
                    }
                    _ => None,
                })
                .or_else(|| {
                    // Fallback: only accept a staged `TurnTerminal` whose turn ID is strictly new
                    // (not matching any prior active or settled root turn!).
                    staged_ctrl.iter().find_map(|ev| match &ev.event {
                        DriverEvent::TurnTerminal { turn_id, .. }
                            if !turn_id.is_empty() && !prior_root_turn_ids.contains(turn_id) =>
                        {
                            Some(turn_id.clone())
                        }
                        _ => None,
                    })
                })
        })
}

/// Per-thread provisional ACK staging buffer with separate control vs lossy-delta count AND
/// retained-byte budgets so bursts of large streaming deltas can NEVER crowd out `TurnTerminal`
/// or retain unbounded heap memory while awaiting ACK (R8 P1 #1, R9 P2 #1).
#[derive(Default)]
struct ProvisionalAckBuffer {
    control: Vec<FencedDriverEvent>,
    control_bytes: usize,
    deltas: Vec<FencedDriverEvent>,
    delta_bytes: usize,
}

struct CodexSession {
    fence: SessionFence,
    root_thread_id: String,
    canonical_cwd: String,
    model_slug: Arc<Mutex<String>>,
    approval_mode: Arc<Mutex<ApprovalMode>>,
    /// Set when the thread was downgraded from `FullControl`; refuses `review/start` (which cannot
    /// carry a replacement policy) until a thread rebind occurs (`P0.6`).
    downgraded_from_full_control: Arc<std::sync::atomic::AtomicBool>,
    /// Serializes live policy transitions (`SetApprovalMode`) with turn & review dispatch (`P0.6`).
    policy_dispatch_lock: Arc<Mutex<()>>,
    /// Per-thread provisional event staging so early notifications never precede `TurnAcknowledged` (`P1.5`, R8 P1 #1).
    pending_ack_gate: Arc<Mutex<HashMap<String, ProvisionalAckBuffer>>>,
    writer: NdjsonWriterHandle,
    pending_rpcs: PendingRpcTable<CodexRequestId>,
    normalizer: Arc<Mutex<CodexNormalizerState>>,
    next_id: Arc<AtomicI64>,
    control_tx: mpsc::Sender<FencedDriverEvent>,
    delta_tx: mpsc::Sender<FencedDriverEvent>,
    fault_tx: watch::Sender<Option<String>>,
    _startup_done_tx: watch::Sender<bool>,
    reader_cancel_tx: watch::Sender<bool>,
    pub_mark_faulted: Arc<dyn Fn() + Send + Sync>,
    closed_threads: Arc<Mutex<std::collections::HashSet<String>>>,
    thread_closed_notify: Arc<Notify>,
    turn_started_notify: Arc<Notify>,
    turn_settled_notify: Arc<Notify>,
    process_handle: Arc<Mutex<Option<CodexProcessHandle>>>,
    reader_task: Mutex<AbortOnDrop>,
    writer_task: Mutex<AbortOnDrop>,
    publisher_task: Mutex<AbortOnDrop>,
}

impl CodexSession {
    fn next_rpc_id(&self) -> CodexRequestId {
        CodexRequestId::Int(self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    /// Emits a direct ACK or staged control event; on control backpressure/close failure,
    /// immediately fences the entire session (cancelling `reader_task`, stopping `publisher_task`,
    /// closing `writer`, failing pending RPCs, and signaling persistent `fault_tx`) so an idle
    /// stdout pipe can never strand the caller (`R10 P1 #5`).
    async fn emit_control_or_fence(&self, ev: FencedDriverEvent) -> DriverResult<()> {
        match emit_fenced_event(&self.control_tx, &self.delta_tx, true, ev).await {
            Ok(()) => Ok(()),
            Err(err) => {
                let reason = format!("codex direct control/ACK publish failed: {err}");
                (self.pub_mark_faulted)();
                let _ = self.reader_cancel_tx.send(true);
                self.writer.close();
                self.pending_rpcs.fail_all(&reason).await;
                emit_fault_bounded(&self.control_tx, self.fence.clone(), reason.clone(), true)
                    .await;
                let _ = self.fault_tx.send(Some(reason));
                Err(err)
            }
        }
    }

    /// Resolves target thread strictly against authoritative live lineage (`P1.6`).
    async fn resolve_authoritative_thread_id(
        &self,
        scope: &ThreadScope,
        child_handle: &Option<ChildAddressHandle>,
    ) -> DriverResult<String> {
        match scope {
            ThreadScope::Lead => {
                if child_handle.is_some() {
                    return Err(DriverError::Unsupported(
                        "Lead scope cannot carry a child address handle".into(),
                    ));
                }
                Ok(self.root_thread_id.clone())
            }
            ThreadScope::Child {
                child_id,
                native_thread_id,
            } => {
                // P1.6: Require ALL three identifiers (`child_id`, `native_thread_id`, `child_handle`)
                // to agree strictly!
                let candidate = match (native_thread_id, child_handle) {
                    (Some(scope_tid), Some(ChildAddressHandle::CodexThread { thread_id })) => {
                        if scope_tid != thread_id || child_id != thread_id {
                            return Err(DriverError::VerificationFailed(format!(
                                "contradictory child thread identifiers (child_id=`{child_id}`, scope=`{scope_tid}`, handle=`{thread_id}`)"
                            )));
                        }
                        thread_id.clone()
                    }
                    (None, Some(ChildAddressHandle::CodexThread { thread_id })) => {
                        if child_id != thread_id {
                            return Err(DriverError::VerificationFailed(format!(
                                "contradictory child_id `{child_id}` vs CodexThread handle `{thread_id}`"
                            )));
                        }
                        thread_id.clone()
                    }
                    (Some(tid), None) => {
                        if child_id != tid {
                            return Err(DriverError::VerificationFailed(format!(
                                "contradictory child_id `{child_id}` vs native_thread_id `{tid}`"
                            )));
                        }
                        tid.clone()
                    }
                    _ => {
                        return Err(DriverError::Unsupported(
                            "Codex child routing requires a verified CodexThread handle".into(),
                        ));
                    }
                };
                let known = self
                    .normalizer
                    .lock()
                    .await
                    .is_known_lineage_thread(&candidate);
                if !known || candidate == self.root_thread_id {
                    return Err(DriverError::VerificationFailed(format!(
                        "child thread `{candidate}` is not in this session's verified active Codex lineage"
                    )));
                }
                Ok(candidate)
            }
        }
    }
}

#[async_trait]
impl DriverSession for CodexSession {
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
        if self.writer.is_draining() && !matches!(request, DriverRequest::Shutdown) {
            return Err(DriverError::Closed);
        }

        match request {
            DriverRequest::StartTurn {
                client_request_id,
                prompt_text,
                attributed_context,
                target_thread,
                child_handle,
            } => {
                let target_tid = self
                    .resolve_authoritative_thread_id(&target_thread, &child_handle)
                    .await?;
                let composed = compose_literal_prompt(&prompt_text, attributed_context.as_deref());
                let input = vec![CodexUserInput::Text {
                    text: composed,
                    text_elements: Vec::new(),
                }];

                // P0.6: Serialize StartTurn with SetApprovalMode so policy downgrade cannot race dispatch!
                let _policy_guard = self.policy_dispatch_lock.lock().await;
                let mode = *self.approval_mode.lock().await;
                let (approval_policy, _sandbox, reviewer) = map_approval_mode(mode);
                // Always send explicit worktree-bounded `sandboxPolicy` on every turn (`P0.6`)!
                let sandbox_policy = build_turn_sandbox_policy(mode, &self.canonical_cwd);
                let model = self.model_slug.lock().await.clone();

                // Register provisional client request + ack-ordering gate BEFORE writing (`P1.5`, `R13 P1 #4`).
                self.normalizer
                    .lock()
                    .await
                    .provisional_requests_by_thread
                    .entry(target_tid.clone())
                    .or_default()
                    .insert(client_request_id.clone());
                self.pending_ack_gate
                    .lock()
                    .await
                    .entry(target_tid.clone())
                    .or_default();

                let id = self.next_rpc_id();
                let resp = call_rpc_with_timeout(
                    &self.writer,
                    &self.pending_rpcs,
                    id.clone(),
                    &CodexOutboundRequest {
                        id,
                        method: "turn/start",
                        params: Some(TurnStartParams {
                            thread_id: target_tid.clone(),
                            input,
                            client_user_message_id: Some(client_request_id.clone()),
                            cwd: Some(self.canonical_cwd.clone()),
                            model: Some(model),
                            effort: None,
                            approval_policy: Some(approval_policy),
                            approvals_reviewer: reviewer.map(String::from),
                            sandbox_policy: Some(sandbox_policy),
                        }),
                    },
                    RPC_TIMEOUT,
                    false,
                    "turn/start",
                )
                .await;

                let resp = match resp {
                    Ok(v) => v,
                    Err(err) => {
                        self.pending_ack_gate.lock().await.remove(&target_tid);
                        let mut norm = self.normalizer.lock().await;
                        if let Some(pset) = norm.provisional_requests_by_thread.get_mut(&target_tid)
                        {
                            pset.remove(&client_request_id);
                            if pset.is_empty() {
                                norm.provisional_requests_by_thread.remove(&target_tid);
                            }
                        }
                        return Err(err);
                    }
                };

                let turn = resp.get("turn").unwrap_or(&Value::Null);
                let turn_id = turn
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or(&client_request_id)
                    .to_string();
                // Distinguish explicit `startedAt: null` (queued ACK) from missing field (`P1.5`).
                let queued = matches!(turn.get("startedAt"), Some(Value::Null));
                {
                    let mut norm = self.normalizer.lock().await;
                    if let Some(pset) = norm.provisional_requests_by_thread.get_mut(&target_tid) {
                        pset.remove(&client_request_id);
                        if pset.is_empty() {
                            norm.provisional_requests_by_thread.remove(&target_tid);
                        }
                    }
                    // P1.5 + R13 P1 #4: Never resurrect a turn if an early `turn/completed` already
                    // settled it, and NEVER erase other queued native turn IDs on the same thread!
                    let already_settled = norm
                        .settled_turns
                        .contains(&(target_tid.clone(), turn_id.clone()));
                    if already_settled {
                        if let Some(qset) = norm.queued_turns_by_thread.get_mut(&target_tid) {
                            qset.remove(&turn_id);
                            if qset.is_empty() {
                                norm.queued_turns_by_thread.remove(&target_tid);
                            }
                        }
                        if norm
                            .active_turn_by_thread
                            .get(&target_tid)
                            .map(String::as_str)
                            == Some(turn_id.as_str())
                        {
                            norm.active_turn_by_thread.remove(&target_tid);
                        }
                    } else if queued {
                        if norm
                            .active_turn_by_thread
                            .get(&target_tid)
                            .map(String::as_str)
                            != Some(turn_id.as_str())
                        {
                            norm.queued_turns_by_thread
                                .entry(target_tid.clone())
                                .or_default()
                                .insert(turn_id.clone());
                        }
                    } else {
                        if let Some(qset) = norm.queued_turns_by_thread.get_mut(&target_tid) {
                            qset.remove(&turn_id);
                            if qset.is_empty() {
                                norm.queued_turns_by_thread.remove(&target_tid);
                            }
                        }
                        norm.active_turn_by_thread
                            .insert(target_tid.clone(), turn_id.clone());
                    }
                }
                // P1.5 + R10 P1 #5: Publish `TurnAcknowledged` and flush any early staged
                // notifications in ONE ordered transition while holding `pending_ack_gate`,
                // fencing the entire transport on any control send failure!
                let mut ag = self.pending_ack_gate.lock().await;
                let staged = ag.remove(&target_tid).unwrap_or_default();
                self.emit_control_or_fence(FencedDriverEvent {
                    fence: self.fence.clone(),
                    thread_scope: target_thread,
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::TurnAcknowledged {
                        client_request_id: Some(client_request_id),
                        turn_id,
                        queued,
                    },
                })
                .await?;
                for ev in staged.control {
                    self.emit_control_or_fence(ev).await?;
                }
                for ev in staged.deltas {
                    emit_fenced_event(&self.control_tx, &self.delta_tx, false, ev).await?;
                }
                drop(ag);
            }
            DriverRequest::SteerTurn {
                client_request_id,
                expected_turn_id,
                input_text,
                target_thread,
                child_handle,
            } => {
                let target_tid = self
                    .resolve_authoritative_thread_id(&target_thread, &child_handle)
                    .await?;
                let id = self.next_rpc_id();
                call_rpc_with_timeout(
                    &self.writer,
                    &self.pending_rpcs,
                    id.clone(),
                    &CodexOutboundRequest {
                        id,
                        method: "turn/steer",
                        params: Some(TurnSteerParams {
                            thread_id: target_tid,
                            expected_turn_id,
                            // P1.15: Apply `compose_literal_prompt` on steer paths too!
                            input: vec![CodexUserInput::Text {
                                text: compose_literal_prompt(&input_text, None),
                                text_elements: Vec::new(),
                            }],
                            client_user_message_id: Some(client_request_id),
                        }),
                    },
                    RPC_TIMEOUT,
                    false,
                    "turn/steer",
                )
                .await?;
            }
            DriverRequest::InterruptTurn {
                correlation_id,
                turn_id,
                target_thread,
                ..
            } => {
                let target_tid = self
                    .resolve_authoritative_thread_id(&target_thread, &None)
                    .await?;

                // If Lead interrupt, walk authoritative live descendant tree and propagate failures (`P1.6`).
                let mut child_interrupt_error: Option<String> = None;
                if matches!(target_thread, ThreadScope::Lead) {
                    let descendants: Vec<(String, String)> = {
                        let norm = self.normalizer.lock().await;
                        norm.collect_descendants(&self.root_thread_id)
                            .into_iter()
                            .filter_map(|cid| {
                                norm.active_turn_by_thread
                                    .get(&cid)
                                    .cloned()
                                    .map(|tid| (cid, tid))
                            })
                            .collect()
                    };
                    for (child_tid, child_turn_id) in descendants {
                        let id = self.next_rpc_id();
                        if let Err(err) = call_rpc_with_timeout(
                            &self.writer,
                            &self.pending_rpcs,
                            id.clone(),
                            &CodexOutboundRequest {
                                id,
                                method: "turn/interrupt",
                                params: Some(TurnInterruptParams {
                                    thread_id: child_tid.clone(),
                                    turn_id: child_turn_id,
                                }),
                            },
                            Duration::from_secs(5),
                            false,
                            "turn/interrupt(child)",
                        )
                        .await
                        {
                            child_interrupt_error = Some(format!(
                                "descendant thread `{child_tid}` interrupt failed: {err}"
                            ));
                        }
                    }
                }

                // If target turn is still queued (`startedAt: null`), wait briefly for `turn/started` (`P1.5`).
                let resolved_turn_id = {
                    let started_waiter = self.turn_started_notify.notified();
                    tokio::pin!(started_waiter);
                    started_waiter.as_mut().enable();
                    let is_queued = {
                        let norm = self.normalizer.lock().await;
                        norm.queued_turns_by_thread
                            .get(&target_tid)
                            .is_some_and(|s| !s.is_empty())
                            || norm
                                .provisional_requests_by_thread
                                .get(&target_tid)
                                .is_some_and(|s| !s.is_empty())
                    };
                    if is_queued {
                        let _ = tokio::time::timeout(Duration::from_secs(2), started_waiter).await;
                    }
                    let norm = self.normalizer.lock().await;
                    turn_id
                        .or_else(|| norm.active_turn_by_thread.get(&target_tid).cloned())
                        .or_else(|| {
                            norm.queued_turns_by_thread
                                .get(&target_tid)
                                .and_then(|s| s.iter().next().cloned())
                        })
                        .or_else(|| {
                            norm.provisional_requests_by_thread
                                .get(&target_tid)
                                .and_then(|s| s.iter().next().cloned())
                        })
                };

                let settle_outcome = if let Some(tid) = resolved_turn_id.clone() {
                    // Register native `turn/completed` settlement waiter BEFORE sending `turn/interrupt` (`P1.2`).
                    let settled = self.interrupt_and_await_settlement(&target_tid, &tid).await;
                    self.normalizer
                        .lock()
                        .await
                        .invalidate_approvals_for_turn(&target_tid, &tid);
                    match (settled, child_interrupt_error) {
                        (TurnOutcome::Interrupted, Some(child_err)) => TurnOutcome::Failed {
                            error_message: child_err,
                        },
                        (other, _) => other,
                    }
                } else if let Some(child_err) = child_interrupt_error {
                    TurnOutcome::Failed {
                        error_message: child_err,
                    }
                } else {
                    TurnOutcome::Interrupted
                };

                if let Some(corr) = correlation_id {
                    emit_fenced_event(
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
                                turn_id: resolved_turn_id,
                                outcome: settle_outcome,
                            },
                        },
                    )
                    .await?;
                }
            }
            DriverRequest::InvokeMappedRpc {
                command_id,
                args,
                client_request_id,
            } => match command_id.as_str() {
                "codex:review" | "/review" => {
                    // P0.6: Serialize `review/start` under `policy_dispatch_lock` AND refuse if
                    // this thread was downgraded from `FullControl` (since `review/start` carries
                    // no replacement approval/sandbox policy — require thread rebind!).
                    let _policy_guard = self.policy_dispatch_lock.lock().await;
                    if self.downgraded_from_full_control.load(Ordering::Acquire) {
                        return Err(DriverError::PolicyViolation(
                            "Codex review/start is refused after FullControl downgrade until thread rebind"
                                .into(),
                        ));
                    }
                    let target = if args.trim().is_empty() {
                        ReviewTarget::UncommittedChanges
                    } else if let Some(branch) = args.trim().strip_prefix("base:") {
                        ReviewTarget::BaseBranch {
                            branch: branch.trim().to_string(),
                        }
                    } else {
                        ReviewTarget::Custom {
                            instructions: sanitize_outbound_text(args.trim()),
                        }
                    };
                    // R9 P1 #2: Stage early lifecycle notifications on `root_thread_id`, extract
                    // the authoritative review turn ID from `review/start`, emit correlated
                    // `TurnAcknowledged`, and flush staged events in order!
                    // R11/R12 P1 #3: Snapshot all prior root turn IDs (active, queued, settled)
                    // BEFORE dispatching `review/start`!
                    let prior_root_turn_ids = {
                        let norm = self.normalizer.lock().await;
                        snapshot_prior_root_turn_ids(&norm, &self.root_thread_id)
                    };
                    self.pending_ack_gate
                        .lock()
                        .await
                        .entry(self.root_thread_id.clone())
                        .or_default();
                    let id = self.next_rpc_id();
                    let resp = match call_rpc_with_timeout(
                        &self.writer,
                        &self.pending_rpcs,
                        id.clone(),
                        &CodexOutboundRequest {
                            id,
                            method: "review/start",
                            params: Some(ReviewStartParams {
                                thread_id: self.root_thread_id.clone(),
                                target,
                                delivery: Some("inline".to_string()),
                            }),
                        },
                        RPC_TIMEOUT,
                        false,
                        "review/start",
                    )
                    .await
                    {
                        Ok(v) => v,
                        Err(err) => {
                            self.pending_ack_gate
                                .lock()
                                .await
                                .remove(&self.root_thread_id);
                            return Err(err);
                        }
                    };

                    let mut ag = self.pending_ack_gate.lock().await;
                    let staged = ag.remove(&self.root_thread_id).unwrap_or_default();
                    // R10/R11 P1 #4: Require an authoritative native review turn ID — NEVER
                    // substitute `client_request_id` or a stale prior root turn ID!
                    let Some(review_turn_id) =
                        extract_codex_rpc_turn_id(&resp, &staged.control, &prior_root_turn_ids)
                    else {
                        drop(ag);
                        for ev in staged.control {
                            self.emit_control_or_fence(ev).await?;
                        }
                        for ev in staged.deltas {
                            emit_fenced_event(&self.control_tx, &self.delta_tx, false, ev).await?;
                        }
                        return Err(DriverError::Protocol(
                            "codex review/start response missing authoritative native turn id"
                                .into(),
                        ));
                    };
                    {
                        let mut norm = self.normalizer.lock().await;
                        let already_settled = norm
                            .settled_turns
                            .contains(&(self.root_thread_id.clone(), review_turn_id.clone()));
                        if !already_settled {
                            norm.active_turn_by_thread
                                .insert(self.root_thread_id.clone(), review_turn_id.clone());
                        }
                    }
                    self.emit_control_or_fence(FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::TurnAcknowledged {
                            client_request_id: Some(client_request_id),
                            turn_id: review_turn_id,
                            queued: false,
                        },
                    })
                    .await?;
                    for ev in staged.control {
                        self.emit_control_or_fence(ev).await?;
                    }
                    for ev in staged.deltas {
                        emit_fenced_event(&self.control_tx, &self.delta_tx, false, ev).await?;
                    }
                    drop(ag);
                }
                "codex:compact" | "/compact" => {
                    // R11/R12/R14 P1 #3: Serialize `/compact` under `policy_dispatch_lock`
                    // (matching `StartTurn` and `/review`) BEFORE snapshotting prior root turn
                    // IDs so an overlapping provisional `StartTurn` can NEVER share the per-thread
                    // ACK gate or be bound by `/compact`!
                    let _dispatch_guard = self.policy_dispatch_lock.lock().await;
                    let prior_root_turn_ids = {
                        let norm = self.normalizer.lock().await;
                        snapshot_prior_root_turn_ids(&norm, &self.root_thread_id)
                    };
                    self.pending_ack_gate
                        .lock()
                        .await
                        .entry(self.root_thread_id.clone())
                        .or_default();
                    let id = self.next_rpc_id();
                    let resp = match call_rpc_with_timeout(
                        &self.writer,
                        &self.pending_rpcs,
                        id.clone(),
                        &CodexOutboundRequest {
                            id,
                            method: "thread/compact/start",
                            params: Some(ThreadIdOnlyParams {
                                thread_id: self.root_thread_id.clone(),
                            }),
                        },
                        RPC_TIMEOUT,
                        false,
                        "thread/compact/start",
                    )
                    .await
                    {
                        Ok(v) => v,
                        Err(err) => {
                            self.pending_ack_gate
                                .lock()
                                .await
                                .remove(&self.root_thread_id);
                            return Err(err);
                        }
                    };
                    // R10/R11 P1 #4: Pinned Codex `thread/compact/start` returns `{}` BEFORE
                    // emitting `turn/started` / `turn/completed`. Keep `pending_ack_gate` open
                    // under a 10s deadline until a NEW native turn ID is staged, then publish
                    // `TurnAcknowledged` + staged events WHILE STILL HOLDING `ag`!
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
                    let mut fault_rx = self.fault_tx.subscribe();
                    loop {
                        let started_notified = self.turn_started_notify.notified();
                        let settled_notified = self.turn_settled_notify.notified();
                        tokio::pin!(started_notified);
                        tokio::pin!(settled_notified);
                        started_notified.as_mut().enable();
                        settled_notified.as_mut().enable();

                        {
                            let mut ag = self.pending_ack_gate.lock().await;
                            let found_tid = ag.get(&self.root_thread_id).and_then(|buf| {
                                extract_codex_rpc_turn_id(&resp, &buf.control, &prior_root_turn_ids)
                            });
                            if let Some(compact_turn_id) = found_tid {
                                let staged = ag.remove(&self.root_thread_id).unwrap_or_default();
                                {
                                    let mut norm = self.normalizer.lock().await;
                                    let already_settled = norm.settled_turns.contains(&(
                                        self.root_thread_id.clone(),
                                        compact_turn_id.clone(),
                                    ));
                                    if !already_settled {
                                        norm.active_turn_by_thread.insert(
                                            self.root_thread_id.clone(),
                                            compact_turn_id.clone(),
                                        );
                                    }
                                }
                                self.emit_control_or_fence(FencedDriverEvent {
                                    fence: self.fence.clone(),
                                    thread_scope: ThreadScope::Lead,
                                    origin: EventOrigin::LiveTurn,
                                    emitted_at: Utc::now(),
                                    event: DriverEvent::TurnAcknowledged {
                                        client_request_id: Some(client_request_id),
                                        turn_id: compact_turn_id,
                                        queued: false,
                                    },
                                })
                                .await?;
                                for ev in staged.control {
                                    self.emit_control_or_fence(ev).await?;
                                }
                                for ev in staged.deltas {
                                    emit_fenced_event(&self.control_tx, &self.delta_tx, false, ev)
                                        .await?;
                                }
                                drop(ag);
                                break;
                            }
                        }

                        let fault_now = fault_rx.borrow().clone();
                        if let Some(reason) = fault_now {
                            self.pending_ack_gate
                                .lock()
                                .await
                                .remove(&self.root_thread_id);
                            return Err(DriverError::Transport(reason));
                        }
                        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                        if rem.is_zero() {
                            let staged = self
                                .pending_ack_gate
                                .lock()
                                .await
                                .remove(&self.root_thread_id)
                                .unwrap_or_default();
                            for ev in staged.control {
                                self.emit_control_or_fence(ev).await?;
                            }
                            return Err(DriverError::Timeout(
                                "codex thread/compact/start did not emit a native turn id before deadline"
                                    .into(),
                            ));
                        }
                        tokio::select! {
                            _ = started_notified => {}
                            _ = settled_notified => {}
                            _ = fault_rx.changed() => {}
                            _ = tokio::time::sleep(rem) => {}
                        }
                    }
                }
                "codex:fork" | "/fork" => {
                    let id = self.next_rpc_id();
                    call_rpc_with_timeout(
                        &self.writer,
                        &self.pending_rpcs,
                        id.clone(),
                        &CodexOutboundRequest {
                            id,
                            method: "thread/fork",
                            params: Some(ThreadIdOnlyParams {
                                thread_id: self.root_thread_id.clone(),
                            }),
                        },
                        RPC_TIMEOUT,
                        false,
                        "thread/fork",
                    )
                    .await?;
                }
                "codex:revert" | "/revert" => {
                    let num_turns = args.trim().parse::<u32>().unwrap_or(1).max(1);
                    let id = self.next_rpc_id();
                    call_rpc_with_timeout(
                        &self.writer,
                        &self.pending_rpcs,
                        id.clone(),
                        &CodexOutboundRequest {
                            id,
                            method: "thread/revert",
                            params: Some(ThreadRevertParams {
                                thread_id: self.root_thread_id.clone(),
                                num_turns,
                            }),
                        },
                        RPC_TIMEOUT,
                        false,
                        "thread/revert",
                    )
                    .await?;
                }
                "codex:model" | "/model" => {
                    let next_model = args.trim();
                    if next_model.is_empty()
                        || !next_model
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
                    {
                        return Err(DriverError::Protocol(format!(
                            "invalid Codex model slug `{next_model}`"
                        )));
                    }
                    *self.model_slug.lock().await = next_model.to_string();
                    self.normalizer.lock().await.model_slug = next_model.to_string();
                }
                "codex:stop" | "/stop" => {
                    let active = self
                        .normalizer
                        .lock()
                        .await
                        .active_turn_by_thread
                        .get(&self.root_thread_id)
                        .cloned();
                    if let Some(tid) = active {
                        let id = self.next_rpc_id();
                        call_rpc_with_timeout(
                            &self.writer,
                            &self.pending_rpcs,
                            id.clone(),
                            &CodexOutboundRequest {
                                id,
                                method: "turn/interrupt",
                                params: Some(TurnInterruptParams {
                                    thread_id: self.root_thread_id.clone(),
                                    turn_id: tid,
                                }),
                            },
                            RPC_TIMEOUT,
                            false,
                            "turn/interrupt",
                        )
                        .await?;
                    }
                }
                other => {
                    return Err(DriverError::Unsupported(format!(
                        "unsupported Codex MappedRpc `{other}` (req {client_request_id})"
                    )));
                }
            },
            DriverRequest::ResolveApproval {
                native_request_id,
                choice_id,
                choice,
            } => {
                // Claim live pending record with RAII drop guard + writer-boundary revocation check (`P0.4`).
                let (result_val, revoked_flag, deadline_at) = {
                    let mut norm = self.normalizer.lock().await;
                    let expired = norm
                        .pending_server_requests
                        .get(&native_request_id)
                        .and_then(|p| p.deadline_at)
                        .map(|d| Utc::now() > d)
                        .unwrap_or(false);
                    if expired {
                        if let Some(p) = norm.pending_server_requests.remove(&native_request_id) {
                            p.revoked.store(true, Ordering::Release);
                        }
                        return Err(DriverError::ApprovalRejected(
                            "Codex approval request has expired".into(),
                        ));
                    }
                    let pending = norm
                        .pending_server_requests
                        .get_mut(&native_request_id)
                        .ok_or_else(|| {
                            DriverError::ApprovalRejected(format!(
                                "no live pending Codex request for {:?}",
                                native_request_id
                            ))
                        })?;
                    if pending.claimed {
                        return Err(DriverError::ApprovalRejected(
                            "Codex approval request already claimed".into(),
                        ));
                    }
                    let val = build_validated_codex_approval_response(
                        pending,
                        choice_id.as_deref(),
                        choice,
                    )?;
                    pending.claimed = true;
                    (val, Arc::clone(&pending.revoked), pending.deadline_at)
                };

                let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
                let mut claim_guard = CodexClaimGuard {
                    normalizer: Arc::clone(&self.normalizer),
                    id: Some(native_request_id.clone()),
                    write_state: Arc::clone(&write_state),
                };

                let write_res = self
                    .writer
                    .send_json_authorized_tracked(
                        &CodexOutboundResponse {
                            id: CodexRequestId::from(&native_request_id),
                            result: result_val,
                        },
                        Arc::clone(&write_state),
                        move || {
                            if revoked_flag.load(Ordering::Acquire) {
                                return Err(DriverError::ApprovalRejected(
                                    "Codex approval invalidated before OS pipe write".into(),
                                ));
                            }
                            if let Some(d) = deadline_at {
                                if Utc::now() > d {
                                    return Err(DriverError::ApprovalRejected(
                                        "Codex approval expired before OS pipe write".into(),
                                    ));
                                }
                            }
                            Ok(())
                        },
                    )
                    .await;
                let mut norm = self.normalizer.lock().await;
                match write_res {
                    Ok(()) => {
                        claim_guard.disarm();
                        if let Some(p) = norm.pending_server_requests.remove(&native_request_id) {
                            p.revoked.store(true, Ordering::Release);
                        }
                    }
                    Err(err) => {
                        claim_guard.disarm();
                        // P0.4: Fence indeterminate delivery against retry whenever `write_all`
                        // already started (`FRAME_WRITING`) OR on Timeout!
                        let write_started = write_state.load(Ordering::Acquire) == FRAME_WRITING;
                        if !write_started && !matches!(err, DriverError::Timeout(_)) {
                            if let Some(p) =
                                norm.pending_server_requests.get_mut(&native_request_id)
                            {
                                p.claimed = false;
                            }
                        }
                        return Err(err);
                    }
                }
            }
            DriverRequest::SubmitUserInput {
                native_request_id,
                answers,
                ..
            } => {
                let (response_body, revoked_flag, deadline_at) = {
                    let mut norm = self.normalizer.lock().await;
                    let expired = norm
                        .pending_server_requests
                        .get(&native_request_id)
                        .and_then(|p| p.deadline_at)
                        .map(|d| Utc::now() > d)
                        .unwrap_or(false);
                    if expired {
                        if let Some(p) = norm.pending_server_requests.remove(&native_request_id) {
                            p.revoked.store(true, Ordering::Release);
                        }
                        return Err(DriverError::ApprovalRejected(
                            "Codex user-input request has expired".into(),
                        ));
                    }
                    let pending = norm
                        .pending_server_requests
                        .get_mut(&native_request_id)
                        .ok_or_else(|| {
                            DriverError::ApprovalRejected(format!(
                                "no live pending Codex UserInput request for {:?}",
                                native_request_id
                            ))
                        })?;
                    if pending.claimed {
                        return Err(DriverError::ApprovalRejected(
                            "Codex UserInput request already claimed".into(),
                        ));
                    }
                    let resp = build_validated_codex_user_input_response(pending, answers)?;
                    pending.claimed = true;
                    (resp, Arc::clone(&pending.revoked), pending.deadline_at)
                };

                let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
                let mut claim_guard = CodexClaimGuard {
                    normalizer: Arc::clone(&self.normalizer),
                    id: Some(native_request_id.clone()),
                    write_state: Arc::clone(&write_state),
                };

                let write_res = self
                    .writer
                    .send_json_authorized_tracked(
                        &CodexOutboundResponse {
                            id: CodexRequestId::from(&native_request_id),
                            result: response_body,
                        },
                        Arc::clone(&write_state),
                        move || {
                            if revoked_flag.load(Ordering::Acquire) {
                                return Err(DriverError::ApprovalRejected(
                                    "Codex user-input invalidated before OS pipe write".into(),
                                ));
                            }
                            if let Some(d) = deadline_at {
                                if Utc::now() > d {
                                    return Err(DriverError::ApprovalRejected(
                                        "Codex user-input expired before OS pipe write".into(),
                                    ));
                                }
                            }
                            Ok(())
                        },
                    )
                    .await;
                let mut norm = self.normalizer.lock().await;
                match write_res {
                    Ok(()) => {
                        claim_guard.disarm();
                        if let Some(p) = norm.pending_server_requests.remove(&native_request_id) {
                            p.revoked.store(true, Ordering::Release);
                        }
                    }
                    Err(err) => {
                        claim_guard.disarm();
                        // P0.4: Fence indeterminate delivery against retry whenever `write_all`
                        // already started (`FRAME_WRITING`) OR on Timeout!
                        let write_started = write_state.load(Ordering::Acquire) == FRAME_WRITING;
                        if !write_started && !matches!(err, DriverError::Timeout(_)) {
                            if let Some(p) =
                                norm.pending_server_requests.get_mut(&native_request_id)
                            {
                                p.claimed = false;
                            }
                        }
                        return Err(err);
                    }
                }
            }
            DriverRequest::SetApprovalMode { approval_mode } => {
                // P0.6: Hold `policy_dispatch_lock` across full cutover; settle ALL active AND
                // queued turns across root AND ALL verified descendants! Fail downgrade if ANY
                // old-policy turn fails to settle, and mark `downgraded_from_full_control` so
                // native `review/start` is refused until thread rebind!
                let _policy_guard = self.policy_dispatch_lock.lock().await;
                let prev_mode = *self.approval_mode.lock().await;
                if prev_mode == ApprovalMode::FullControl
                    && approval_mode != ApprovalMode::FullControl
                {
                    let started_waiter = self.turn_started_notify.notified();
                    tokio::pin!(started_waiter);
                    started_waiter.as_mut().enable();
                    let any_queued = {
                        let norm = self.normalizer.lock().await;
                        !norm.queued_turns_by_thread.is_empty()
                            || !norm.provisional_requests_by_thread.is_empty()
                    };
                    if any_queued {
                        let _ = tokio::time::timeout(Duration::from_secs(2), started_waiter).await;
                    }
                    let threads_to_settle: Vec<(String, String)> = {
                        let norm = self.normalizer.lock().await;
                        let mut all_threads = vec![self.root_thread_id.clone()];
                        all_threads.extend(norm.collect_descendants(&self.root_thread_id));
                        let mut out = Vec::new();
                        for t in all_threads {
                            if let Some(tid) = norm.active_turn_by_thread.get(&t) {
                                out.push((t.clone(), tid.clone()));
                            }
                            if let Some(qset) = norm.queued_turns_by_thread.get(&t) {
                                for qid in qset {
                                    out.push((t.clone(), qid.clone()));
                                }
                            }
                        }
                        out
                    };
                    for (thread_id, tid) in threads_to_settle {
                        let outcome = self.interrupt_and_await_settlement(&thread_id, &tid).await;
                        if matches!(outcome, TurnOutcome::Failed { .. }) {
                            return Err(DriverError::PolicyViolation(
                                "FullControl downgrade could not verify all active Codex turns settled"
                                    .into(),
                            ));
                        }
                    }
                    self.downgraded_from_full_control
                        .store(true, Ordering::Release);
                }
                *self.approval_mode.lock().await = approval_mode;
            }
            DriverRequest::ReconcileHistory {
                correlation_id,
                scope,
            } => {
                let target_tid = match &scope {
                    ReconcileScope::Thread { thread_id } => thread_id.clone(),
                    ReconcileScope::ChildTurn {
                        native_thread_id,
                        child_id,
                        ..
                    } => native_thread_id.clone().unwrap_or_else(|| child_id.clone()),
                    _ => self.root_thread_id.clone(),
                };
                // P1.2: Verify target_tid belongs to this session's verified lineage!
                let known = self
                    .normalizer
                    .lock()
                    .await
                    .is_known_lineage_thread(&target_tid);
                let outcome = if !known {
                    ReconcileOutcome::UnresolvedIndeterminate {
                        reason: format!(
                            "reconcile target thread `{target_tid}` is not in verified Codex lineage"
                        ),
                    }
                } else {
                    let id = self.next_rpc_id();
                    match call_rpc_with_timeout(
                        &self.writer,
                        &self.pending_rpcs,
                        id.clone(),
                        &CodexOutboundRequest {
                            id,
                            method: "thread/read",
                            params: Some(ThreadReadParams {
                                thread_id: target_tid.clone(),
                                include_turns: Some(true),
                            }),
                        },
                        RPC_TIMEOUT,
                        false,
                        "thread/read",
                    )
                    .await
                    {
                        Ok(resp) => evaluate_reconcile_response(&target_tid, &scope, &resp),
                        Err(err) => ReconcileOutcome::UnresolvedIndeterminate {
                            reason: format!("thread/read reconciliation failed: {err}"),
                        },
                    }
                };
                emit_fenced_event(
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
                            outcome,
                        },
                    },
                )
                .await?;
            }
            DriverRequest::Shutdown => {
                self.writer.enter_draining();
                let _ = self.unsubscribe_root_and_wait().await;
            }
        }
        Ok(())
    }

    async fn release_for_pty(&self) -> DriverResult<SessionReleaseReceipt> {
        self.writer.enter_draining();
        let closed_ok = self.unsubscribe_root_and_wait().await;
        // P1.7: Verify writer-tree death before certifying same-session PTY resumability!
        let proof = self.kill_process_tree().await?;
        Ok(SessionReleaseReceipt {
            connection_id: self.fence.connection_id.clone(),
            harness_session_id: Some(self.root_thread_id.clone()),
            fence: Some(self.fence.clone()),
            same_session_resumable: closed_ok && proof.verified_dead,
            released_at: Utc::now(),
        })
    }

    async fn kill_process_tree(&self) -> DriverResult<ProcessTreeTerminationProof> {
        let _ = self.reader_cancel_tx.send(true);
        self.writer.close();
        self.normalizer.lock().await.revoke_all_pending_requests();
        self.pending_rpcs.fail_all("session killed").await;
        // R8 P2: Keep AbortOnDrop guards armed across every await and join all 3 tasks cleanly!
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
        let mut guard = self.process_handle.lock().await;
        if let Some(handle) = guard.as_mut() {
            let proof = handle
                .tree_guard
                .terminate_and_verify(&mut handle.child, Some(self.fence.clone()))
                .await;
            handle.stderr_task.abort();
            Ok(proof)
        } else {
            Ok(ProcessTreeTerminationProof {
                connection_id: self.fence.connection_id.clone(),
                fence: Some(self.fence.clone()),
                process_tree_id: None,
                verified_dead: true,
                verified_at: Utc::now(),
            })
        }
    }
}

struct CodexClaimGuard {
    normalizer: Arc<Mutex<CodexNormalizerState>>,
    id: Option<NativeRequestId>,
    write_state: Arc<AtomicU8>,
}

impl CodexClaimGuard {
    fn disarm(&mut self) {
        self.id = None;
    }
}

impl Drop for CodexClaimGuard {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            // P0.4: Only reopen `claimed = false` if the frame was definitively cancelled BEFORE
            // entering `write_all`! If `FRAME_WRITING` already started, keep `claimed = true` fenced.
            if !cancel_frame_if_not_writing(&self.write_state) {
                return;
            }
            if let Ok(mut norm) = self.normalizer.try_lock() {
                if let Some(p) = norm.pending_server_requests.get_mut(&id) {
                    p.claimed = false;
                }
            } else {
                let norm = Arc::clone(&self.normalizer);
                tokio::spawn(async move {
                    if let Some(p) = norm.lock().await.pending_server_requests.get_mut(&id) {
                        p.claimed = false;
                    }
                });
            }
        }
    }
}

impl CodexSession {
    /// Sends `turn/interrupt` and awaits native `turn/completed` settlement, propagating the
    /// ACTUAL observed native `TurnOutcome` (`P1.2`).
    async fn interrupt_and_await_settlement(&self, thread_id: &str, turn_id: &str) -> TurnOutcome {
        let key = (thread_id.to_string(), turn_id.to_string());
        let id = self.next_rpc_id();
        if let Err(err) = call_rpc_with_timeout(
            &self.writer,
            &self.pending_rpcs,
            id.clone(),
            &CodexOutboundRequest {
                id,
                method: "turn/interrupt",
                params: Some(TurnInterruptParams {
                    thread_id: thread_id.to_string(),
                    turn_id: turn_id.to_string(),
                }),
            },
            RPC_TIMEOUT,
            false,
            "turn/interrupt",
        )
        .await
        {
            return TurnOutcome::Failed {
                error_message: err.to_string(),
            };
        }

        // Wait for native `turn/completed` with persistent predicate check (zero lost wakeup!).
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let notified = self.turn_settled_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let norm = self.normalizer.lock().await;
                if let Some(outcome) = norm.settled_turn_outcomes.get(&key) {
                    return outcome.clone();
                }
                if norm.settled_turns.contains(&key) {
                    return TurnOutcome::Interrupted;
                }
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return TurnOutcome::Failed {
                    error_message: format!(
                        "timed out waiting for native turn/completed after interrupt of `{turn_id}`"
                    ),
                };
            }
            if tokio::time::timeout(remaining, notified).await.is_err() {
                return TurnOutcome::Failed {
                    error_message: format!(
                        "timed out waiting for native turn/completed after interrupt of `{turn_id}`"
                    ),
                };
            }
        }
    }

    /// Unsubscribes active child threads + root thread and waits with persistent pinned `Notify`
    /// for exact `thread/closed` confirmation across root AND all descendants (`P1.7`).
    async fn unsubscribe_root_and_wait(&self) -> bool {
        let descendants = self
            .normalizer
            .lock()
            .await
            .collect_descendants(&self.root_thread_id);
        let mut all_ok = true;
        for child_tid in &descendants {
            let id = self.next_rpc_id();
            if call_rpc_with_timeout(
                &self.writer,
                &self.pending_rpcs,
                id.clone(),
                &CodexOutboundRequest {
                    id,
                    method: "thread/unsubscribe",
                    params: Some(ThreadIdOnlyParams {
                        thread_id: child_tid.clone(),
                    }),
                },
                Duration::from_secs(3),
                true,
                "thread/unsubscribe(child)",
            )
            .await
            .is_err()
            {
                all_ok = false;
            }
        }

        let id = self.next_rpc_id();
        let rpc_ok = call_rpc_with_timeout(
            &self.writer,
            &self.pending_rpcs,
            id.clone(),
            &CodexOutboundRequest {
                id,
                method: "thread/unsubscribe",
                params: Some(ThreadIdOnlyParams {
                    thread_id: self.root_thread_id.clone(),
                }),
            },
            Duration::from_secs(5),
            true,
            "thread/unsubscribe",
        )
        .await
        .is_ok();
        if !rpc_ok || !all_ok {
            return false;
        }

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let notified = self.thread_closed_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let closed = self.closed_threads.lock().await;
                if closed.contains(&self.root_thread_id)
                    && descendants.iter().all(|c| closed.contains(c))
                {
                    return true;
                }
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            if tokio::time::timeout(remaining, notified).await.is_err() {
                return false;
            }
        }
    }
}

/// Loads and verifies `world_prompt.txt` from an out-of-repo World Skill directory for Codex
/// `developer_instructions` (no-follow open + bounded 64 KiB read on the same handle, `#16`).
pub fn load_world_prompt_instructions(
    world_skill_dir: Option<&str>,
) -> DriverResult<Option<String>> {
    let Some(dir) = world_skill_dir else {
        return Ok(None);
    };
    let dir_path = Path::new(dir);
    acr_core::artifact_fs::reject_symlink_or_reparse_ancestors_existing(dir_path).map_err(
        |err| DriverError::VerificationFailed(format!("world_skill_dir rejected: {err}")),
    )?;
    let dir_meta = std::fs::symlink_metadata(dir_path).map_err(|err| {
        DriverError::VerificationFailed(format!("failed inspecting world_skill_dir: {err}"))
    })?;
    if acr_core::artifact_fs::is_symlink_or_reparse(&dir_meta) || !dir_meta.is_dir() {
        return Err(DriverError::VerificationFailed(
            "world_skill_dir must be a non-reparse directory".into(),
        ));
    }
    let prompt_path = dir_path.join("world_prompt.txt");
    let bytes = match acr_core::artifact_fs::read_no_follow_bounded(&prompt_path, 64 * 1024) {
        Ok(b) => b,
        Err(acr_core::error::CoreError::NotFound(_)) => return Ok(None),
        Err(err) => {
            return Err(DriverError::VerificationFailed(format!(
                "failed reading world_prompt.txt safely: {err}"
            )));
        }
    };
    let text = String::from_utf8(bytes).map_err(|err| {
        DriverError::VerificationFailed(format!("world_prompt.txt is not valid UTF-8: {err}"))
    })?;
    if text.trim().is_empty() {
        Ok(None)
    } else {
        Ok(Some(text))
    }
}

pub fn load_acr_world_codex_config(
    mcp_config_path: Option<&str>,
) -> DriverResult<Option<HashMap<String, Value>>> {
    let Some(path) = mcp_config_path else {
        return Ok(None);
    };
    let raw = acr_core::artifact_fs::read_no_follow_bounded(Path::new(path), 256 * 1024).map_err(
        |err| DriverError::VerificationFailed(format!("failed reading Codex MCP config: {err}")),
    )?;
    let text = String::from_utf8(raw).map_err(|err| {
        DriverError::VerificationFailed(format!("Codex MCP config is not valid UTF-8: {err}"))
    })?;
    let doc: Value = serde_json::from_str(&text).map_err(|err| {
        DriverError::VerificationFailed(format!("malformed Codex MCP config JSON: {err}"))
    })?;
    let Some(servers) = doc.get("mcpServers").and_then(Value::as_object) else {
        return Err(DriverError::VerificationFailed(
            "Codex MCP config missing `mcpServers` object".into(),
        ));
    };
    for name in servers.keys() {
        if name != "acr_world" {
            return Err(DriverError::VerificationFailed(format!(
                "undeclared MCP server `{name}` in Codex MCP config (only `acr_world` is permitted)"
            )));
        }
    }
    let Some(world_entry) = servers.get("acr_world").cloned() else {
        return Ok(None);
    };
    let cmd = world_entry
        .get("command")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            DriverError::VerificationFailed("Codex `acr_world` MCP entry missing `command`".into())
        })?;
    crate::discovery::validate_verified_native_binary(Path::new(cmd))?;
    let mut cfg = HashMap::new();
    cfg.insert(
        "mcp_servers".to_string(),
        json!({ "acr_world": world_entry }),
    );
    Ok(Some(cfg))
}

fn evaluate_reconcile_response(
    expected_thread_id: &str,
    scope: &ReconcileScope,
    resp: &Value,
) -> ReconcileOutcome {
    let returned_tid = resp
        .get("thread")
        .and_then(|t| t.get("id"))
        .and_then(Value::as_str);
    if returned_tid != Some(expected_thread_id) {
        return ReconcileOutcome::UnresolvedIndeterminate {
            reason: format!(
                "thread/read returned mismatched thread.id `{returned_tid:?}` (expected `{expected_thread_id}`)"
            ),
        };
    }
    let turns = resp
        .get("thread")
        .and_then(|t| t.get("turns"))
        .and_then(Value::as_array);
    let Some(turns) = turns else {
        return ReconcileOutcome::UnresolvedIndeterminate {
            reason: "thread/read returned no turns array".to_string(),
        };
    };
    let target = match scope {
        ReconcileScope::Turn { turn_id } | ReconcileScope::ChildTurn { turn_id, .. } => turns
            .iter()
            .find(|t| t.get("id").and_then(Value::as_str) == Some(turn_id.as_str())),
        _ => turns.last(),
    };
    let Some(turn) = target else {
        return ReconcileOutcome::UnresolvedIndeterminate {
            reason: "target turn absent from Codex thread history".to_string(),
        };
    };
    let tid = turn
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    match turn.get("status").and_then(Value::as_str) {
        Some("completed") => ReconcileOutcome::TurnConfirmedTerminal {
            turn_id: tid,
            outcome: TurnOutcome::Completed,
        },
        Some("interrupted") => ReconcileOutcome::TurnConfirmedTerminal {
            turn_id: tid,
            outcome: TurnOutcome::Interrupted,
        },
        Some("failed") => ReconcileOutcome::TurnConfirmedTerminal {
            turn_id: tid,
            outcome: TurnOutcome::Failed {
                // P0.7: Safe static category (never copy raw provider error prose).
                error_message: "codex reconciled turn failed".to_string(),
            },
        },
        Some("inProgress") => ReconcileOutcome::TurnStillRunning { turn_id: tid },
        _ => ReconcileOutcome::UnresolvedIndeterminate {
            reason: format!("unrecognized turn status for `{tid}`"),
        },
    }
}

pub fn default_codex_commands() -> Vec<CommandEntry> {
    vec![
        CommandEntry {
            command_id: "codex:review".to_string(),
            display_name: "/review".to_string(),
            native_spelling: "/review".to_string(),
            description: Some("Run Codex native code review via review/start".to_string()),
            source: CommandSource::Codex,
            exec_class: CommandExecClass::MappedRpc,
            availability: CommandAvailability::Available,
            arg_hint: Some("[base:<branch> | instructions]".to_string()),
            arg_schema: CommandArgSchema::Freeform {
                hint: "Optional base:<branch> or custom review instructions".to_string(),
            },
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::QueueOnTurnSlot,
        },
        CommandEntry {
            command_id: "codex:compact".to_string(),
            display_name: "/compact".to_string(),
            native_spelling: "/compact".to_string(),
            description: Some("Compact thread context via thread/compact/start".to_string()),
            source: CommandSource::Codex,
            exec_class: CommandExecClass::MappedRpc,
            availability: CommandAvailability::Available,
            arg_hint: None,
            arg_schema: CommandArgSchema::None,
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::QueueOnTurnSlot,
        },
        CommandEntry {
            command_id: "codex:fork".to_string(),
            display_name: "/fork".to_string(),
            native_spelling: "/fork".to_string(),
            description: Some("Fork thread via thread/fork".to_string()),
            source: CommandSource::Codex,
            exec_class: CommandExecClass::MappedRpc,
            availability: CommandAvailability::Available,
            arg_hint: None,
            arg_schema: CommandArgSchema::None,
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::ImmediateControl,
        },
        CommandEntry {
            command_id: "codex:revert".to_string(),
            display_name: "/revert".to_string(),
            native_spelling: "/revert".to_string(),
            description: Some("Revert recent Codex turns via thread/revert".to_string()),
            source: CommandSource::Codex,
            exec_class: CommandExecClass::MappedRpc,
            availability: CommandAvailability::Available,
            arg_hint: Some("[num_turns]".to_string()),
            arg_schema: CommandArgSchema::Freeform {
                hint: "Number of turns to revert (default 1)".to_string(),
            },
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::ImmediateControl,
        },
        CommandEntry {
            command_id: "codex:model".to_string(),
            display_name: "/model".to_string(),
            native_spelling: "/model".to_string(),
            description: Some("Switch active Codex model for subsequent turns".to_string()),
            source: CommandSource::Codex,
            exec_class: CommandExecClass::MappedRpc,
            availability: CommandAvailability::Available,
            arg_hint: Some("<model-slug>".to_string()),
            arg_schema: CommandArgSchema::Freeform {
                hint: "Model slug from model/list".to_string(),
            },
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::ImmediateControl,
        },
        CommandEntry {
            command_id: "codex:stop".to_string(),
            display_name: "/stop".to_string(),
            native_spelling: "/stop".to_string(),
            description: Some("Interrupt active Codex turn & collab lineage".to_string()),
            source: CommandSource::Codex,
            exec_class: CommandExecClass::MappedRpc,
            availability: CommandAvailability::Available,
            arg_hint: None,
            arg_schema: CommandArgSchema::None,
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::ImmediateControl,
        },
    ]
}
