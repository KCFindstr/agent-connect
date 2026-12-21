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
//!   authoritative lineage interrupts, exact `thread/closed` handling, `/codex:revert`
//!   & `/codex:skill`, and `acr_world` MCP config wiring.

mod transcript;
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
use acr_core::ids::{NativeRequestId, RedactedSecret};
use acr_core::runtime::{SessionFence, ThreadScope};
use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, watch, Mutex, Notify};
use tokio::task::JoinHandle;

use crate::discovery::{
    discover_binary, validate_executable, verify_vendor_artifact_identity, ResolvedBinary, SemVer,
    VersionPolicy,
};
use crate::manifest::{DriverCapabilities, DriverManifest};
use crate::ndjson::{compose_literal_prompt, sanitize_outbound_text};
use crate::process::{
    spawn_supervised_stdio_with_harness_env, ProcessTreeGuard, StderrRing, SupervisedChild,
};
use crate::protocol::{
    derive_launch_policy_revision, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest,
    DriverResult, EventOrigin, FencedDriverEvent, ProcessTreeTerminationProof, ReconcileOutcome,
    ReconcileScope, TurnOutcome, VerifiedLaunchPlan,
};
use crate::trait_def::{AgentDriver, DriverDeltaSender, DriverEventChannels, DriverSession};
use crate::transport::{
    call_rpc_with_timeout, cancel_frame_if_not_writing, emit_fault_bounded, emit_fenced_event,
    estimate_fenced_event_bytes, spawn_ndjson_reader_cancellable, teardown_supervised_transport,
    AbortOnDrop, NdjsonWriterHandle, PendingRpcTable, FRAME_QUEUED, FRAME_WRITING,
};

use self::wire::{
    build_turn_sandbox_policy, build_validated_codex_approval_response, configured_network_access,
    build_validated_codex_user_input_response, map_approval_mode, normalize_codex_frame,
    ClientInfo, CodexInboundFrame, CodexNormalizerState, CodexOutboundNotification,
    CodexOutboundRequest, CodexOutboundResponse, CodexRateLimitsEnvelope, CodexRequestId,
    CodexUserInput, InitializeCapabilities, InitializeParams, InitializeResult, ReviewStartParams,
    ReviewTarget, SkillsExtraRootsSetParams, ThreadIdOnlyParams, ThreadReadParams,
    ThreadResumeParams, ThreadRevertParams, ThreadStartParams, TurnInterruptParams,
    TurnStartParams, TurnSteerParams,
};

pub const CODEX_PINNED_VERSION: &str = "0.177.1";
pub const CODEX_SCHEMA_HASH: &str = "codex-app-server-v2-0.177";
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
/// Asked on every turn so reasoning streams readable summaries ("**Planning the fix**").
const CODEX_REASONING_SUMMARY: &str = "auto";

/// Native `codex app-server` driver implementing `AgentDriver`.
pub struct CodexDriver {
    manifest: DriverManifest,
    version_policy: VersionPolicy,
    live_probe: crate::health::LiveProbeCache,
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
                    supports_mid_turn_prompt_steer: true,
                    supports_turn_interrupt: true,
                    supports_session_load: true,
                    supports_session_resume: true,
                    supports_native_slash_commands: true,
                    supports_rate_limit_events: true,
                    default_subagent_tier: SubagentInteractionTier::DirectNativeThread,
                },
            },
            version_policy: VersionPolicy {
                min_supported: SemVer::new(0, 167, 0),
            },
            executable_override: None,
            live_probe: Default::default(),
        }
    }

    pub fn with_executable_override(mut self, path: PathBuf) -> Self {
        self.executable_override = Some(path);
        self
    }

    fn resolve_executable(&self) -> DriverResult<ResolvedBinary> {
        let resolved = if let Some(overridden) = &self.executable_override {
            validate_executable(overridden)?
        } else {
            discover_binary(HarnessKind::Codex, &[])?
        };
        verify_vendor_artifact_identity(HarnessKind::Codex, None, &resolved)?;
        Ok(resolved)
    }

    /// Initializes the installed CLI in an empty temporary home without sending a model turn.
    pub async fn probe_live_handshake(
        &self,
    ) -> DriverResult<(InitializeResult, CodexRateLimitsEnvelope)> {
        let resolved = self.resolve_executable()?;
        let (init, quota, _, _) = self.probe_at(&resolved, true, false, None).await?;
        Ok((init, quota))
    }

    fn probe(&self) -> crate::health::HarnessProbe<'_> {
        crate::health::HarnessProbe {
            manifest: &self.manifest,
            policy: &self.version_policy,
            cache: &self.live_probe,
        }
    }

    async fn probe_at(
        &self,
        resolved: &ResolvedBinary,
        isolated: bool,
        usage_requested: bool,
        native_turn: Option<(&str, &str)>,
    ) -> DriverResult<(
        InitializeResult,
        CodexRateLimitsEnvelope,
        crate::health::ProbeDetails,
        Option<acr_core::transcript::TurnTranscript>,
    )> {
        let workspace = crate::health::ProbeWorkspace::new()?;
        let cwd = &workspace.0;
        let (codex_env, excluded_env) = if isolated {
            (BTreeMap::new(), CodexShellExclusions::default())
        } else {
            collect_codex_provider_env(&BTreeMap::new())
        };
        let args = codex_runtime_args_with_excluded_env(cwd, false, &excluded_env);
        let mut proc = if isolated {
            crate::process::spawn_isolated_handshake(
                "codex-probe".into(),
                &resolved.canonical_path,
                &args,
                cwd,
                4990,
            )?
        } else {
            spawn_supervised_stdio_with_harness_env(
                "codex-probe".into(),
                &resolved.canonical_path,
                &args,
                cwd,
                4990,
                &BTreeMap::new(),
                &codex_env,
            )?
        };

        let (writer, writer_task) = NdjsonWriterHandle::spawn(proc.stdin);
        let pending = PendingRpcTable::<CodexRequestId>::default();
        let pending_reader = pending.clone();
        let pending_close = pending.clone();

        let reader_task = crate::transport::spawn_ndjson_reader_bounded(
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
            if native_turn.is_some() {
                8 * 1024 * 1024
            } else {
                crate::ndjson::MAX_NDJSON_LINE_BYTES
            },
        );

        let _tasks = crate::health::ProbeTasks([
            reader_task.abort_handle(),
            writer_task.abort_handle(),
            proc.stderr_task.abort_handle(),
        ]);
        let result = async {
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

            if init.user_agent.trim().is_empty() {
                return Err(DriverError::Protocol(
                    "Codex initialize missing userAgent".into(),
                ));
            }

            writer
                .send_json(&CodexOutboundNotification::<Value> {
                    method: "initialized",
                    params: None,
                })
                .await?;

            let read = |id, method, params| {
                let writer = &writer;
                let pending = &pending;
                async move { read_probe_rpc(writer, pending, id, method, params).await }
            };
            if let Some((thread_id, turn_id)) = native_turn {
                let response = read(
                    2,
                    "thread/read",
                    json!({ "threadId": thread_id, "includeTurns": true }),
                )
                .await;
                let transcript = response
                    .as_ref()
                    .and_then(|data| transcript::parse(data, thread_id, turn_id));
                return Ok((
                    init,
                    CodexRateLimitsEnvelope {
                        ordinary_usage_allowed: None,
                        rate_limits: None,
                        rate_limits_by_limit_id: HashMap::new(),
                    },
                    Default::default(),
                    transcript,
                ));
            }
            let (account, quota, models, config, usage) = if isolated {
                (None, None, None, None, None)
            } else if usage_requested {
                let account = read(2, "account/read", json!({ "refreshToken": false })).await;
                if account
                    .as_ref()
                    .and_then(|data| data.get("account"))
                    .is_some_and(Value::is_object)
                {
                    let (quota, usage) = tokio::join!(
                        read(3, "account/rateLimits/read", json!({})),
                        read(4, "account/usage/read", json!({})),
                    );
                    (account, quota, None, None, usage)
                } else {
                    (account, None, None, None, None)
                }
            } else {
                let ((account, quota), models, config) = tokio::join!(
                    async {
                        let account =
                            read(2, "account/read", json!({ "refreshToken": false })).await;
                        let quota = if account
                            .as_ref()
                            .and_then(|data| data.get("account"))
                            .is_some_and(Value::is_object)
                        {
                            read(3, "account/rateLimits/read", json!({})).await
                        } else {
                            None
                        };
                        (account, quota)
                    },
                    read_codex_models(&writer, &pending),
                    read(6, "config/read", json!({ "includeLayers": false })),
                );
                (account, quota, models, config, None)
            };
            let quota: CodexRateLimitsEnvelope = quota
                .and_then(|value| serde_json::from_value(value).ok())
                .unwrap_or(CodexRateLimitsEnvelope {
                    ordinary_usage_allowed: None,
                    rate_limits: None,
                    rate_limits_by_limit_id: HashMap::new(),
                });
            let mut details = codex_probe_details_with_env(
                account.as_ref(),
                &quota,
                models.as_ref(),
                config.as_ref(),
                codex_child_has_env,
            );
            details.smart_approval = codex_smart_approval(&init.user_agent);
            if cfg!(windows) {
                let readiness = read(5, "windowsSandbox/readiness", json!({})).await;
                details.windows_sandbox = Some(codex_windows_readiness(readiness.as_ref()));
            }
            if usage_requested
                && account
                    .as_ref()
                    .and_then(|value| value.get("account"))
                    .is_some_and(Value::is_object)
            {
                details.provider_usage = Some(crate::provider_usage::codex_snapshot(
                    usage.as_ref(),
                    codex_usage_windows(&quota),
                ));
            }
            Ok((init, quota, details, None))
        }
        .await;

        let proof = proc
            .tree_guard
            .terminate_and_verify(&mut proc.child, None)
            .await;
        if cfg!(windows) && !proof.verified_dead {
            return Err(DriverError::VerificationFailed(
                "probe process tree did not confirm termination".into(),
            ));
        }
        result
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
        let (delta_tx, display) = DriverDeltaSender::channel(512);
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
            ) {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if g.faulted {
                    return;
                }
                g.startup_in_flight = true;
                g.queue.push_back(PublisherMsg::StartupFlush {
                    bound_fence,
                    staged_frames,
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
        // 3. `StartupFlush` (staged frames) always precedes any `LiveFrame`.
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
                                 d_tx: DriverDeltaSender,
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
                                } else {
                                    d_tx.mark_loss();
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
                    } => {
                        for frame in staged_frames {
                            let processed = process_frame(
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
                            .await;
                            if processed.is_ok() {
                                refuse_unhandled_codex_requests(&pub_norm, &pub_writer).await;
                            }
                            if let Err(err) = processed {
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
                        // Explicit startup completion boundary (R9/R10 P1 #2/#3): all staged
                        // pre-bind frames are now published into `control_tx`.
                        pub_queue_task.finish_startup();
                        let _ = pub_startup_done_tx.send(true);
                    }
                    PublisherMsg::LiveFrame { frame, .. } => {
                        let fence_snap = pub_fence.lock().await.clone();
                        let processed = process_frame(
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
                        .await;
                        if processed.is_ok() {
                            refuse_unhandled_codex_requests(&pub_norm, &pub_writer).await;
                        }
                        if let Err(err) = processed {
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
                    let frame = match wire::parse_codex_inbound_line(&line) {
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
                    // Resolve RPC responses immediately, NEVER blocked by `control_tx` backpressure!
                    if let (Some(id), None) = (&frame.id, &frame.method) {
                        let res = match frame.error {
                            Some(err)
                                if err.code == 401 || wire::codex_auth_error(err.data.as_ref()) =>
                            {
                                Err(DriverError::AuthRequired)
                            }
                            Some(err)
                                if err.code == -32600
                                    && err.message == "no active turn to steer" =>
                            {
                                Err(DriverError::StaleTurn {
                                    expected: String::new(),
                                    active: None,
                                })
                            }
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
        let bootstrap_res: DriverResult<_> = async {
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

            // 2. Out-of-repo World skill injection, propagate failures (`P1.13`).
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
            let mut smart = codex_smart_approval(&verified_cli_version);
            let mut effective_mode = request.approval_mode;
            if effective_mode == ApprovalMode::Smart && !smart.available {
                effective_mode = ApprovalMode::AutoWorkspace;
            }
            let (approval_policy, sandbox, reviewer) = map_approval_mode(effective_mode);
            let mut should_start_fresh = request.resume_binding.is_none();
            let mut forked_resp = None;
            let mut fork_fell_back = false;
            if let Some(resume) = &request.resume_binding {
                if resume.fork_session {
                    let fid = CodexRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
                    let fork_res = call_rpc_with_timeout(
                        &writer,
                        &pending_rpcs,
                        fid.clone(),
                        &CodexOutboundRequest {
                            id: fid,
                            method: "thread/fork",
                            params: Some(ThreadResumeParams {
                                thread_id: resume.harness_session_id.clone(),
                                cwd: Some(request.canonical_cwd.clone()),
                                model: (!request.model_slug.is_empty())
                                    .then(|| request.model_slug.clone()),
                                approval_policy: Some(approval_policy.clone()),
                                approvals_reviewer: reviewer.map(String::from),
                                sandbox: Some(sandbox.to_string()),
                                developer_instructions: world_instructions.clone(),
                                config: thread_config.clone(),
                                exclude_turns: Some(true),
                                ephemeral: None,
                            }),
                        },
                        RPC_TIMEOUT,
                        false,
                        "thread/fork",
                    )
                    .await;
                    match fork_res {
                        Ok(resp) => forked_resp = Some(resp),
                        Err(err) if is_codex_fork_fallback_error(&err) => {
                            tracing::warn!(
                                error = %err,
                                source_thread = %resume.harness_session_id,
                                "codex thread/fork unsupported or unavailable; falling back to thread/start"
                            );
                            fork_fell_back = true;
                            should_start_fresh = true;
                        }
                        Err(err) => return Err(err),
                    }
                }
            }

            let thread_resp = if let Some(resp) = forked_resp {
                resp
            } else if should_start_fresh {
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
                            model: (!request.model_slug.is_empty())
                                .then(|| request.model_slug.clone()),
                            approval_policy: Some(approval_policy),
                            approvals_reviewer: reviewer.map(String::from),
                            sandbox: Some(sandbox.to_string()),
                            developer_instructions: world_instructions,
                            config: thread_config,
                            ephemeral: None,
                        }),
                    },
                    RPC_TIMEOUT,
                    false,
                    "thread/start",
                )
                .await?
            } else {
                let resume = request
                    .resume_binding
                    .as_ref()
                    .expect("resume_binding present when not starting fresh");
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
                            model: (!request.model_slug.is_empty())
                                .then(|| request.model_slug.clone()),
                            approval_policy: Some(approval_policy),
                            approvals_reviewer: reviewer.map(String::from),
                            sandbox: Some(sandbox.to_string()),
                            developer_instructions: world_instructions,
                            config: thread_config,
                            exclude_turns: None,
                            ephemeral: None,
                        }),
                    },
                    RPC_TIMEOUT,
                    false,
                    "thread/resume",
                )
                .await?
            };

            let mut user_mcp_servers = Vec::new();
            let mut effective_config = None;
            if process_handle.is_some() {
                let id = CodexRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
                let config = call_rpc_with_timeout(
                    &writer,
                    &pending_rpcs,
                    id.clone(),
                    &CodexOutboundRequest {
                        id,
                        method: "config/read",
                        params: Some(json!({"cwd": request.canonical_cwd, "includeLayers": true})),
                    },
                    RPC_TIMEOUT,
                    false,
                    "config/read",
                )
                .await;
                if let Ok(config) = config {
                    user_mcp_servers = codex_user_mcp_servers(&config);
                    effective_config = Some(config);
                }
            }
            let network_access = configured_network_access(&thread_resp, effective_config.as_ref());

            let thread_id = thread_resp
                .get("thread")
                .and_then(|t| t.get("id"))
                .or_else(|| thread_resp.get("threadId"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    DriverError::Protocol("codex thread response missing thread.id".into())
                })?
                .to_string();
            if let Some(model) = crate::health::model_field(
                thread_resp.get("model").or_else(|| {
                    thread_resp
                        .get("thread")
                        .and_then(|thread| thread.get("model"))
                }),
                160,
            ) {
                normalizer
                    .lock()
                    .await
                    .reported_thread_models
                    .insert(thread_id.clone(), model);
            }
            if effective_mode == ApprovalMode::Smart
                && thread_resp.get("approvalsReviewer").and_then(Value::as_str)
                    != Some("auto_review")
            {
                smart = acr_core::approval_modes::SmartApproval::default();
                effective_mode = ApprovalMode::AutoWorkspace;
            }
            let downgraded = cfg!(windows)
                && effective_mode != ApprovalMode::FullControl
                && thread_resp.pointer("/sandbox/type").and_then(Value::as_str) == Some("readOnly");
            let skill_request = CodexRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
            let skills = match call_rpc_with_timeout(
                &writer,
                &pending_rpcs,
                skill_request.clone(),
                &CodexOutboundRequest {
                    id: skill_request,
                    method: "skills/list",
                    params: Some(json!({"cwds": [&request.canonical_cwd]})),
                },
                // The real app-server answers in about 1 s; a slow one only costs native skills,
                // so keep the launch wait short rather than holding every first prompt.
                Duration::from_secs(2),
                false,
                "skills/list",
            )
            .await
            {
                Ok(value) => codex_skills(&value, &request),
                Err(err) => {
                    tracing::warn!(error = %err, "codex skills/list failed; continuing without native skills");
                    Vec::new()
                }
            };
            Ok((
                thread_id,
                skills,
                user_mcp_servers,
                smart,
                effective_mode,
                downgraded,
                fork_fell_back,
                network_access,
            ))
        }
        .await;

        let (
            thread_id,
            skills,
            user_mcp_servers,
            smart_approval,
            effective_mode,
            codex_sandbox_downgraded,
            fork_fell_back,
            network_access,
        ) = match bootstrap_res {
            Ok(result) => result,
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
                        rejection_code: match err {
                            DriverError::HarnessRejected(
                                code @ acr_core::error::RejectionCode::CodexProjectConfigActive,
                            ) => Some(code),
                            _ => None,
                        },
                        termination_proof: proof,
                    });
                }
                return Err(err);
            }
        };

        // Bind authoritative provider identity before publishing staged notifications.
        let bound_fence = SessionFence {
            harness_session_id: Some(thread_id.clone()),
            ..base_fence
        };
        *fence_shared.lock().await = bound_fence.clone();
        normalizer.lock().await.root_thread_id = Some(thread_id.clone());

        // Atomically hold `bind_gate` once: verify no early transport fault or pre-bind overflow,
        // emit the 2 fixed startup events (`SessionBound` + `CommandCatalogDiscovered`) directly
        // into the empty 128-slot `control_tx`, enqueue staged frames into the bounded
        // publisher queue, and then flip `g.bound = true`.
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
                            entries: default_codex_commands()
                                .into_iter()
                                .chain([acr_core::command_registry::native_plan_command(false)])
                                .chain(skills.iter().map(|(entry, _)| entry.clone()))
                                .collect(),
                        },
                    })
                    .map_err(|_| DriverError::Closed)?;

                let raw_buffered: Vec<CodexInboundFrame> = std::mem::take(&mut g.frames);
                g.bytes = 0;
                if !raw_buffered.is_empty() {
                    pub_queue.push_startup(bound_fence.clone(), raw_buffered);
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
                    rejection_code: None,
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
            fork_fell_back,
            skills: skills
                .into_iter()
                .map(|(entry, path)| (entry.command_id, path))
                .collect(),
            canonical_cwd: request.canonical_cwd,
            model_slug: Arc::new(Mutex::new(request.model_slug)),
            effort: request.effort,
            approval_mode: Arc::new(Mutex::new(effective_mode)),
            network_access,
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
                launch_details: Some(acr_core::briefing::DriverLaunchDetails {
                    user_codex_mcp_servers: user_mcp_servers,
                    smart_approval,
                    codex_sandbox_downgraded,
                    ..Default::default()
                }),
                world_tools_available: request.mcp_config_path.is_some(),
                control: control_rx,
                deltas: display.deltas,
                snapshots: display.snapshots,
                fault: fault_rx,
                startup_done: startup_done_rx,
                delta_loss: display.loss,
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
    fn executable_override(&self) -> Option<&std::path::Path> {
        self.executable_override.as_deref()
    }

    fn manifest(&self) -> &DriverManifest {
        &self.manifest
    }

    async fn probe_health(&self) -> acr_core::harness_health::HarnessHealth {
        self.probe()
            .health(self.resolve_executable(), |resolved| async move {
                Ok(self.probe_at(&resolved, false, false, None).await?.2)
            })
            .await
    }

    async fn read_provider_usage(&self) -> acr_core::history::ProviderUsage {
        use acr_core::harness_health::HarnessAuth;
        use acr_core::history::ProviderUsage;
        let Ok(binary) = self.resolve_executable() else {
            return ProviderUsage::empty(HarnessKind::Codex, Some("DRIVER_UNAVAILABLE".into()));
        };
        match self.probe_at(&binary, false, true, None).await {
            Ok((_, _, details, _)) => details.provider_usage.unwrap_or_else(|| {
                ProviderUsage::empty(
                    HarnessKind::Codex,
                    Some(
                        if details.auth == HarnessAuth::SignedOut {
                            "HARNESS_SIGNED_OUT"
                        } else {
                            "PROVIDER_USAGE_UNAVAILABLE"
                        }
                        .into(),
                    ),
                )
            }),
            Err(_) => ProviderUsage::empty(
                HarnessKind::Codex,
                Some("PROVIDER_USAGE_UNAVAILABLE".into()),
            ),
        }
    }

    async fn read_native_transcript(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Option<acr_core::transcript::TurnTranscript> {
        if !acr_core::transcript::is_native_session_uuid(session_id) {
            return None;
        }
        let binary = self.resolve_executable().ok()?;
        self.probe_at(&binary, false, false, Some((session_id, turn_id)))
            .await
            .ok()?
            .3
    }

    fn preview_launch(
        &self,
        request: &DriverLaunchRequest,
    ) -> acr_core::briefing::DriverLaunchDetails {
        let executable = self
            .resolve_executable()
            .ok()
            .map(|path| path.path.to_string_lossy().into_owned());
        let (args, codex_env) = codex_session_launch(request);
        let environment = crate::process::sanitized_env_names_with_harness_extras(
            request.port_base,
            &request.env_allowlist,
            &codex_env,
        );
        codex_launch_details(request, executable.as_deref(), &args, Some(environment))
    }

    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan> {
        let resolved = self.resolve_executable()?;
        let (cli_version, schema_hash) = self
            .probe()
            .qualify(&resolved, || async {
                Ok(self.probe_at(&resolved, false, false, None).await?.2)
            })
            .await?;
        if let Some(resume) = &request.resume_binding {
            if resume.trust_profile != request.trust_profile
                || (!resume.fork_session && resume.canonical_cwd != request.canonical_cwd)
            {
                return Err(DriverError::VerificationFailed(format!(
                    "resume binding mismatch: expected cwd `{}` / {:?}, got `{}` / {:?}",
                    resume.canonical_cwd,
                    resume.trust_profile,
                    request.canonical_cwd,
                    request.trust_profile
                )));
            }
        }
        let policy_revision = derive_launch_policy_revision(&request);
        Ok(VerifiedLaunchPlan::new_verified(
            self.manifest.driver_id.clone(),
            resolved.canonical_path.to_string_lossy().into_owned(),
            Some(resolved.canonical_path.to_string_lossy().into_owned()),
            cli_version,
            schema_hash,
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
        let cwd = PathBuf::from(&plan.request.canonical_cwd);
        let (args, codex_env) = codex_session_launch(&plan.request);

        let proc = spawn_supervised_stdio_with_harness_env(
            plan.request.connection_id.clone(),
            &PathBuf::from(&plan.executable_path),
            &args,
            &cwd,
            plan.request.port_base,
            &plan.request.env_allowlist,
            &codex_env,
        )?;

        let mut launch_details = codex_launch_details(
            &plan.request,
            Some(plan.executable_path()),
            &args,
            Some(proc.environment_names),
        );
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
        .map(|(session, mut channels)| {
            if let Some(bootstrap) = channels.launch_details.take() {
                launch_details.user_codex_mcp_servers = bootstrap.user_codex_mcp_servers;
                launch_details.smart_approval = bootstrap.smart_approval;
                launch_details.codex_sandbox_downgraded = bootstrap.codex_sandbox_downgraded;
            }
            channels.launch_details = Some(launch_details);
            (session, channels)
        })
    }

    async fn run_btw(
        &self,
        req: crate::btw::BtwDriverRequest,
        events: mpsc::Sender<crate::btw::BtwDriverEvent>,
        mut cancel: tokio::sync::watch::Receiver<bool>,
    ) -> DriverResult<()> {
        use crate::btw::BtwDriverEvent;
        let resolved = self.resolve_executable()?;
        let cwd = PathBuf::from(&req.canonical_cwd);
        let (codex_env, excluded_env) = collect_codex_provider_env(&BTreeMap::new());
        let args = codex_btw_runtime_args_with_excluded_env(&cwd, &excluded_env);
        let mut proc = spawn_supervised_stdio_with_harness_env(
            format!("btw-codex-{}", req.btw_id),
            &resolved.canonical_path,
            &args,
            &cwd,
            req.port_base,
            &BTreeMap::new(),
            &codex_env,
        )?;

        let (writer, writer_task) = NdjsonWriterHandle::spawn(proc.stdin);
        let pending: PendingRpcTable<CodexRequestId> = PendingRpcTable::default();
        let pending_reader = pending.clone();
        let pending_close = pending.clone();
        let (notif_tx, mut notif_rx) = mpsc::channel::<CodexInboundFrame>(256);
        let writer_for_reader = writer.clone();

        let reader_task = crate::transport::spawn_ndjson_reader(
            proc.stdout,
            move |line| {
                let pending_reader = pending_reader.clone();
                let notif_tx = notif_tx.clone();
                let writer_for_reader = writer_for_reader.clone();
                async move {
                    if let Ok(frame) = serde_json::from_str::<CodexInboundFrame>(&line) {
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
                    .unwrap_or_else(|| "Codex /btw stdout closed".to_string());
                pending_close.fail_all(&reason).await;
            },
        );

        let _tasks = crate::health::ProbeTasks([
            reader_task.abort_handle(),
            writer_task.abort_handle(),
            proc.stderr_task.abort_handle(),
        ]);

        let result: DriverResult<()> = async {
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
            if init.user_agent.trim().is_empty() {
                return Err(DriverError::Protocol(
                    "Codex initialize missing userAgent".into(),
                ));
            }
            writer
                .send_json(&CodexOutboundNotification::<Value> {
                    method: "initialized",
                    params: None,
                })
                .await?;

            let mut next_id = 2i64;
            let cfg_id = CodexRequestId::Int(next_id);
            next_id += 1;
            let config_val = call_rpc_with_timeout(
                &writer,
                &pending,
                cfg_id.clone(),
                &CodexOutboundRequest {
                    id: cfg_id,
                    method: "config/read",
                    params: Some(json!({
                        "cwd": req.canonical_cwd,
                        "includeLayers": true,
                    })),
                },
                RPC_TIMEOUT,
                false,
                "config/read",
            )
            .await?;
            let disable_mcp_config = codex_btw_disable_mcp_config(&config_val)?;

            let mut forked_from_session = false;
            let mut thread_resp: Option<Value> = None;

            if let Some(source_tid) = req
                .source_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let fid = CodexRequestId::Int(next_id);
                next_id += 1;
                let fork_params = build_codex_btw_thread_fork_params(
                    &req,
                    source_tid,
                    disable_mcp_config.clone(),
                );
                match call_rpc_with_timeout(
                    &writer,
                    &pending,
                    fid.clone(),
                    &CodexOutboundRequest {
                        id: fid,
                        method: "thread/fork",
                        params: Some(fork_params),
                    },
                    RPC_TIMEOUT,
                    false,
                    "thread/fork",
                )
                .await
                {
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
                    let sid = CodexRequestId::Int(next_id);
                    next_id += 1;
                    call_rpc_with_timeout(
                        &writer,
                        &pending,
                        sid.clone(),
                        &CodexOutboundRequest {
                            id: sid,
                            method: "thread/start",
                            params: Some(build_codex_btw_thread_start_params(
                                &req,
                                disable_mcp_config,
                            )),
                        },
                        RPC_TIMEOUT,
                        false,
                        "thread/start",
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

            let tid = CodexRequestId::Int(next_id);
            next_id += 1;
            let turn_params = build_codex_btw_turn_start_params(&req, &thread_id);
            let turn_resp = call_rpc_with_timeout(
                &writer,
                &pending,
                tid.clone(),
                &CodexOutboundRequest {
                    id: tid,
                    method: "turn/start",
                    params: Some(turn_params),
                },
                RPC_TIMEOUT,
                false,
                "turn/start",
            )
            .await?;
            let active_turn_id = turn_resp
                .pointer("/turn/id")
                .and_then(Value::as_str)
                .or_else(|| turn_resp.get("turnId").and_then(Value::as_str))
                .map(str::to_owned);

            let mut accumulated = String::new();
            loop {
                if *cancel.borrow() {
                    break;
                }
                let maybe_frame = tokio::select! {
                    _ = cancel.changed() => break,
                    f = notif_rx.recv() => f,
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
                match method {
                    "item/agentMessage/delta" => {
                        if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                            if !delta.is_empty() {
                                accumulated.push_str(delta);
                                let _ = events
                                    .send(BtwDriverEvent::Delta {
                                        text: delta.to_string(),
                                    })
                                    .await;
                            }
                        }
                    }
                    "item/started" => {
                        if let Some(label) = codex_btw_tool_activity_label(params) {
                            let _ = events.send(BtwDriverEvent::ToolActivity { label }).await;
                        }
                    }
                    "item/completed" => {
                        if accumulated.is_empty() {
                            if params.pointer("/item/type").and_then(Value::as_str)
                                == Some("agentMessage")
                            {
                                if let Some(text) =
                                    params.pointer("/item/text").and_then(Value::as_str)
                                {
                                    if !text.is_empty() {
                                        accumulated.push_str(text);
                                        let _ = events
                                            .send(BtwDriverEvent::Delta {
                                                text: text.to_string(),
                                            })
                                            .await;
                                    }
                                }
                            }
                        }
                    }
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
                        let _ = events
                            .send(BtwDriverEvent::Completed {
                                final_text: Some(accumulated.clone()),
                            })
                            .await;
                        break;
                    }
                    _ => {}
                }
            }

            let uid = CodexRequestId::Int(next_id);
            let _ = call_rpc_with_timeout(
                &writer,
                &pending,
                uid.clone(),
                &CodexOutboundRequest {
                    id: uid,
                    method: "thread/unsubscribe",
                    params: Some(ThreadIdOnlyParams { thread_id }),
                },
                Duration::from_secs(3),
                true,
                "thread/unsubscribe",
            )
            .await;

            Ok(())
        }
        .await;

        let _ = proc.tree_guard.terminate_and_verify(&mut proc.child, None).await;
        result
    }
}

pub(crate) fn codex_btw_disable_mcp_config(
    config_read: &Value,
) -> DriverResult<Option<HashMap<String, Value>>> {
    let Some(servers) = config_read
        .pointer("/config/mcp_servers")
        .and_then(Value::as_object)
    else {
        return Ok(None);
    };
    let mut overrides = HashMap::new();
    for (name, entry) in servers {
        if entry.get("enabled").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        if name.is_empty() || name.contains('.') {
            return Err(DriverError::Protocol(format!(
                "Codex /btw cannot safely disable inherited MCP server `{name}`"
            )));
        }
        overrides.insert(format!("mcp_servers.{name}.enabled"), Value::Bool(false));
    }
    Ok((!overrides.is_empty()).then_some(overrides))
}

pub(crate) fn build_codex_btw_thread_fork_params(
    req: &crate::btw::BtwDriverRequest,
    source_thread_id: &str,
    config: Option<HashMap<String, Value>>,
) -> ThreadResumeParams {
    ThreadResumeParams {
        thread_id: source_thread_id.to_string(),
        cwd: Some(req.canonical_cwd.clone()),
        model: (!req.model_slug.is_empty()).then(|| req.model_slug.clone()),
        approval_policy: Some(self::wire::AskForApproval::Simple("never".to_string())),
        approvals_reviewer: None,
        sandbox: Some("read-only".to_string()),
        developer_instructions: None,
        config,
        exclude_turns: Some(true),
        ephemeral: Some(true),
    }
}

pub(crate) fn build_codex_btw_thread_start_params(
    req: &crate::btw::BtwDriverRequest,
    config: Option<HashMap<String, Value>>,
) -> ThreadStartParams {
    ThreadStartParams {
        cwd: Some(req.canonical_cwd.clone()),
        model: (!req.model_slug.is_empty()).then(|| req.model_slug.clone()),
        approval_policy: Some(self::wire::AskForApproval::Simple("never".to_string())),
        approvals_reviewer: None,
        sandbox: Some("read-only".to_string()),
        developer_instructions: None,
        config,
        ephemeral: Some(true),
    }
}

pub(crate) fn build_codex_btw_turn_start_params(
    req: &crate::btw::BtwDriverRequest,
    thread_id: &str,
) -> TurnStartParams {
    TurnStartParams {
        thread_id: thread_id.to_string(),
        input: vec![CodexUserInput::Text {
            text: crate::btw::format_btw_prompt(&req.prompt),
            text_elements: Vec::new(),
        }],
        client_user_message_id: None,
        cwd: Some(req.canonical_cwd.clone()),
        model: (!req.model_slug.is_empty()).then(|| req.model_slug.clone()),
        effort: req
            .effort
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty())
            .map(str::to_owned),
        summary: None,
        approval_policy: Some(self::wire::AskForApproval::Simple("never".to_string())),
        approvals_reviewer: None,
        sandbox_policy: Some(json!({
            "type": "readOnly",
            "networkAccess": false,
        })),
        collaboration_mode: None,
    }
}

fn codex_btw_frame_matches(
    params: &Value,
    expected_thread_id: &str,
    expected_turn_id: Option<&str>,
) -> bool {
    let thread_matches = params
        .get("threadId")
        .or_else(|| params.pointer("/thread/id"))
        .and_then(Value::as_str)
        == Some(expected_thread_id);
    if !thread_matches {
        return false;
    }
    let Some(expected_turn) = expected_turn_id else {
        return true;
    };
    let frame_turn = params
        .get("turnId")
        .or_else(|| params.pointer("/turn/id"))
        .and_then(Value::as_str);
    frame_turn == Some(expected_turn)
}

fn codex_btw_tool_activity_label(params: &Value) -> Option<String> {
    let item = params.get("item")?;
    let item_type = item.get("type").and_then(Value::as_str)?;
    match item_type {
        "commandExecution" => {
            let cmd = item
                .get("command")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            Some(match cmd {
                Some(c) => format!("Inspect: {c}"),
                None => "Inspect workspace".to_string(),
            })
        }
        "mcpToolCall" => {
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
            Some(format!("Tool {tool}"))
        }
        _ => None,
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
    fork_fell_back: bool,
    skills: std::collections::HashMap<String, String>,
    canonical_cwd: String,
    model_slug: Arc<Mutex<String>>,
    effort: Option<String>,
    approval_mode: Arc<Mutex<ApprovalMode>>,
    /// The user's own Codex `[sandbox_workspace_write] network_access`, as resolved at launch;
    /// Auto and Smart turns keep it (see `build_turn_sandbox_policy`).
    network_access: bool,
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
    delta_tx: DriverDeltaSender,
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
    fn fork_fell_back(&self) -> bool {
        self.fork_fell_back
    }

    async fn reported_model(&self) -> Option<String> {
        let state = self.normalizer.lock().await;
        let turn = state
            .active_turn_by_thread
            .get(&self.root_thread_id)
            .map(String::as_str)
            .unwrap_or_default();
        state.turn_model(&self.root_thread_id, turn)
    }
    fn fence(&self) -> &SessionFence {
        &self.fence
    }

    fn prompt_steer_options(&self) -> acr_core::runtime::PromptSteerOptions {
        acr_core::runtime::PromptSteerOptions {
            supported: true,
            files: true,
        }
    }

    async fn send_fenced(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
    ) -> DriverResult<()> {
        self.send_prompt_fenced(expected_fence, request, &[]).await
    }

    async fn child_turn_id(&self, scope: &ThreadScope) -> DriverResult<Option<String>> {
        let tid = self.resolve_authoritative_thread_id(scope, &None).await?;
        Ok(self
            .normalizer
            .lock()
            .await
            .active_turn_by_thread
            .get(&tid)
            .cloned())
    }

    async fn rewind_conversation(&self, fence: &SessionFence, turn_id: &str) -> DriverResult<()> {
        if fence != &self.fence {
            return Err(DriverError::FenceMismatch(
                "Codex rewind session changed".into(),
            ));
        }
        let _policy = self.policy_dispatch_lock.lock().await;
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
                    before_turn_id: turn_id.to_owned(),
                }),
            },
            RPC_TIMEOUT,
            false,
            "thread/revert",
        )
        .await?;
        Ok(())
    }

    async fn send_prompt_fenced(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
        mentions: &[acr_core::policy::FileMention],
    ) -> DriverResult<()> {
        self.send_prompt_with_files(expected_fence, request, mentions, &[])
            .await
    }

    async fn send_queued_steer_with_files(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
        mentions: &[acr_core::policy::FileMention],
        files: &[crate::PromptFile],
    ) -> DriverResult<()> {
        self.send_prompt_with_files(expected_fence, request, mentions, files)
            .await
    }

    async fn send_prompt_with_files(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
        mentions: &[acr_core::policy::FileMention],
        files: &[crate::PromptFile],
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

        let mut plan = false;
        let mut skill = None;
        let request = match request {
            DriverRequest::InvokeMappedRpc {
                command_id,
                args,
                client_request_id,
            } if command_id == "plan"
                || acr_core::command_registry::skill_name(&command_id).is_some() =>
            {
                plan = command_id == "plan";
                if plan && args.trim().is_empty() {
                    return Err(DriverError::Protocol("Plan mode requires a task".into()));
                }
                if !plan {
                    let path = self.skills.get(&command_id).ok_or_else(|| {
                        DriverError::Unsupported(
                            "Skill is absent from the current Codex catalog".into(),
                        )
                    })?;
                    let name = acr_core::command_registry::skill_name(&command_id)
                        .unwrap_or_default()
                        .to_owned();
                    skill = Some(CodexUserInput::Skill {
                        name,
                        path: path.clone(),
                    });
                }
                DriverRequest::StartTurn {
                    client_request_id,
                    prompt_text: args,
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                }
            }
            other => other,
        };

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
                let mut input = codex_prompt_input(composed, mentions, files);
                input.extend(skill);

                // P0.6: Serialize StartTurn with SetApprovalMode so policy downgrade cannot race dispatch!
                let _policy_guard = self.policy_dispatch_lock.lock().await;
                let mode = *self.approval_mode.lock().await;
                let (approval_policy, _sandbox, reviewer) = map_approval_mode(mode);
                // Always send explicit worktree-bounded `sandboxPolicy` on every turn (`P0.6`)!
                let sandbox_policy =
                    build_turn_sandbox_policy(mode, &self.canonical_cwd, self.network_access);
                let model = self.model_slug.lock().await.clone();
                let collaboration_mode = if plan {
                    let native_model = if model.is_empty() {
                        self.reported_model().await.ok_or_else(|| {
                            DriverError::Unsupported(
                                "Codex did not report a model for collaboration mode".into(),
                            )
                        })?
                    } else {
                        model.clone()
                    };
                    Some(json!({"mode": "plan", "settings": {"model": native_model,
                        "reasoning_effort": self.effort, "developer_instructions": null}}))
                } else {
                    None
                };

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
                            model: (!model.is_empty()).then_some(model),
                            effort: self.effort.clone(),
                            summary: Some(CODEX_REASONING_SUMMARY),
                            approval_policy: Some(approval_policy),
                            approvals_reviewer: reviewer.map(String::from),
                            sandbox_policy: Some(sandbox_policy),
                            collaboration_mode,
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
                let actual_model = {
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
                    let reported = crate::health::model_field(
                        turn.get("model").or_else(|| resp.get("model")),
                        160,
                    );
                    norm.remember_turn_model(&target_tid, &turn_id, reported)
                };
                // P1.5 + R10 P1 #5: Publish `TurnAcknowledged` and flush any early staged
                // notifications in ONE ordered transition while holding `pending_ack_gate`,
                // fencing the entire transport on any control send failure!
                let mut ag = self.pending_ack_gate.lock().await;
                let staged = ag.remove(&target_tid).unwrap_or_default();
                self.emit_control_or_fence(FencedDriverEvent {
                    fence: self.fence.clone(),
                    thread_scope: target_thread.clone(),
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::TurnAcknowledged {
                        client_request_id: Some(client_request_id),
                        turn_id: turn_id.clone(),
                        queued,
                    },
                })
                .await?;
                if let Some(actual_model) = actual_model {
                    self.emit_control_or_fence(FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: target_thread,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::TurnModelReported {
                            turn_id,
                            actual_model,
                        },
                    })
                    .await?;
                }
                for ev in staged.deltas {
                    emit_fenced_event(&self.control_tx, &self.delta_tx, false, ev).await?;
                }
                for ev in staged.control {
                    self.emit_control_or_fence(ev).await?;
                }
                drop(ag);
            }
            DriverRequest::SteerTurn {
                client_request_id,
                expected_turn_id,
                input_text,
                attributed_context,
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
                            expected_turn_id: expected_turn_id.clone(),
                            // P1.15: Apply `compose_literal_prompt` on steer paths too!
                            input: codex_prompt_input(
                                compose_literal_prompt(&input_text, attributed_context.as_deref()),
                                mentions,
                                files,
                            ),
                            client_user_message_id: Some(client_request_id),
                        }),
                    },
                    RPC_TIMEOUT,
                    false,
                    "turn/steer",
                )
                .await
                .map_err(|err| match err {
                    DriverError::StaleTurn { active, .. } => DriverError::StaleTurn {
                        expected: expected_turn_id,
                        active,
                    },
                    other => other,
                })?;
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

                if matches!(target_thread, ThreadScope::Child { .. }) {
                    if let TurnOutcome::Failed { error_message } = &settle_outcome {
                        return Err(DriverError::VerificationFailed(error_message.clone()));
                    }
                }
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
                    // no replacement approval/sandbox policy, require thread rebind!).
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
                    // R10/R11 P1 #4: Require an authoritative native review turn ID, NEVER
                    // substitute `client_request_id` or a stale prior root turn ID!
                    let Some(review_turn_id) =
                        extract_codex_rpc_turn_id(&resp, &staged.control, &prior_root_turn_ids)
                    else {
                        drop(ag);
                        for ev in staged.deltas {
                            emit_fenced_event(&self.control_tx, &self.delta_tx, false, ev).await?;
                        }
                        for ev in staged.control {
                            self.emit_control_or_fence(ev).await?;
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
                    for ev in staged.deltas {
                        emit_fenced_event(&self.control_tx, &self.delta_tx, false, ev).await?;
                    }
                    for ev in staged.control {
                        self.emit_control_or_fence(ev).await?;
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
                                for ev in staged.deltas {
                                    emit_fenced_event(&self.control_tx, &self.delta_tx, false, ev)
                                        .await?;
                                }
                                for ev in staged.control {
                                    self.emit_control_or_fence(ev).await?;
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
                            params: Some(json!({
                                "threadId": self.root_thread_id,
                                "excludeTurns": true,
                            })),
                        },
                        RPC_TIMEOUT,
                        false,
                        "thread/fork",
                    )
                    .await?;
                }
                "codex:revert" | "/revert" => {
                    let count = args.trim().parse::<usize>().unwrap_or(1).clamp(1, 200);
                    let mut remaining = count;
                    let mut cursor = None;
                    let before_turn_id = loop {
                        let id = self.next_rpc_id();
                        let page = call_rpc_with_timeout(
                            &self.writer,
                            &self.pending_rpcs,
                            id.clone(),
                            &CodexOutboundRequest {
                                id,
                                method: "thread/turns/list",
                                params: Some(json!({
                                    "threadId": self.root_thread_id,
                                    "sortDirection": "desc",
                                    "limit": remaining.min(50),
                                    "cursor": cursor,
                                })),
                            },
                            RPC_TIMEOUT,
                            false,
                            "thread/turns/list",
                        )
                        .await?;
                        let turns =
                            page.get("data").and_then(Value::as_array).ok_or_else(|| {
                                DriverError::Protocol("Codex returned an invalid turn page".into())
                            })?;
                        if let Some(turn) = turns.get(remaining - 1) {
                            break turn
                                .get("id")
                                .and_then(Value::as_str)
                                .ok_or_else(|| {
                                    DriverError::Protocol("Codex turn is missing its ID".into())
                                })?
                                .to_owned();
                        }
                        remaining -= turns.len();
                        let next = page.get("nextCursor").and_then(Value::as_str);
                        if turns.is_empty() || next.is_none() || next == cursor.as_deref() {
                            return Err(DriverError::Protocol(format!(
                                "Codex thread contains fewer than {count} turns"
                            )));
                        }
                        cursor = next.map(str::to_owned);
                    };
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
                                before_turn_id,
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
                    let mut norm = self.normalizer.lock().await;
                    if norm.model_slug != next_model {
                        norm.reported_thread_models.clear();
                        norm.model_slug = next_model.to_string();
                    }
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
                ..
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

/// Reads the daemon's own MCP config. It may name `acr_world` only, and its command must be a
/// verified native binary.
pub(crate) fn load_verified_world_entry(
    mcp_config_path: Option<&str>,
) -> DriverResult<Option<serde_json::Map<String, Value>>> {
    let Some(path) = mcp_config_path else {
        return Ok(None);
    };
    let raw = acr_core::artifact_fs::read_no_follow_bounded(Path::new(path), 256 * 1024).map_err(
        |err| DriverError::VerificationFailed(format!("failed reading world MCP config: {err}")),
    )?;
    let text = String::from_utf8(raw).map_err(|err| {
        DriverError::VerificationFailed(format!("world MCP config is not valid UTF-8: {err}"))
    })?;
    let doc: Value = serde_json::from_str(&text).map_err(|err| {
        DriverError::VerificationFailed(format!("malformed world MCP config JSON: {err}"))
    })?;
    let Some(servers) = doc.get("mcpServers").and_then(Value::as_object) else {
        return Err(DriverError::VerificationFailed(
            "world MCP config missing `mcpServers` object".into(),
        ));
    };
    for name in servers.keys() {
        if name != "acr_world" {
            return Err(DriverError::VerificationFailed(format!(
                "undeclared MCP server `{name}` in world MCP config (only `acr_world` is permitted)"
            )));
        }
    }
    let Some(entry) = servers.get("acr_world") else {
        return Ok(None);
    };
    let entry = entry.as_object().cloned().ok_or_else(|| {
        DriverError::VerificationFailed("`acr_world` MCP entry is not an object".into())
    })?;
    let cmd = entry
        .get("command")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            DriverError::VerificationFailed("`acr_world` MCP entry missing `command`".into())
        })?;
    crate::discovery::validate_executable(Path::new(cmd))?;
    Ok(Some(entry))
}

pub fn load_acr_world_codex_config(
    mcp_config_path: Option<&str>,
) -> DriverResult<Option<HashMap<String, Value>>> {
    let Some(mut world_entry) = load_verified_world_entry(mcp_config_path)? else {
        return Ok(None);
    };
    // Set permission only on the exact application tool allowlist.
    world_entry.remove("default_tools_approval_mode");
    let tools: serde_json::Map<String, Value> = acr_core::ids::PREAPPROVED_WORLD_TOOL_NAMES
        .iter()
        .map(|tool| ((*tool).to_owned(), json!({ "approval_mode": "approve" })))
        .collect();
    world_entry.insert("tools".to_owned(), Value::Object(tools));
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
            description: Some("Review code changes".to_string()),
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
            description: Some("Compact the thread's context".to_string()),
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
            description: Some("Fork the thread".to_string()),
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
            description: Some(
                "Removes the last turns from the conversation; files stay as they are".to_string(),
            ),
            source: CommandSource::Codex,
            exec_class: CommandExecClass::MappedRpc,
            availability: CommandAvailability::DesktopOnly,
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

async fn read_probe_rpc(
    writer: &NdjsonWriterHandle,
    pending: &PendingRpcTable<CodexRequestId>,
    id: i64,
    method: &'static str,
    params: Value,
) -> Option<Value> {
    let timeout = std::time::Duration::from_secs(if method == "thread/read" {
        10
    } else if matches!(
        method,
        "account/read" | "account/rateLimits/read" | "account/usage/read"
    ) {
        4
    } else {
        2
    });
    call_rpc_with_timeout(
        writer,
        pending,
        CodexRequestId::Int(id),
        &CodexOutboundRequest {
            id: CodexRequestId::Int(id),
            method,
            params: Some(params),
        },
        timeout,
        false,
        method,
    )
    .await
    .ok()
}

async fn read_codex_models(
    writer: &NdjsonWriterHandle,
    pending: &PendingRpcTable<CodexRequestId>,
) -> Option<Value> {
    let mut cursor = None;
    let mut seen = std::collections::HashSet::new();
    let mut models = Vec::new();
    for page_id in 100..300 {
        let page = read_probe_rpc(
            writer,
            pending,
            page_id,
            "model/list",
            json!({
                "limit": (200 - models.len()).min(64),
                "includeHidden": false,
                "cursor": cursor,
            }),
        )
        .await?;
        models.extend(
            page.get("data")?
                .as_array()?
                .iter()
                .take(200 - models.len())
                .cloned(),
        );
        cursor = page
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if models.len() == 200
            || !cursor
                .as_ref()
                .is_some_and(|next| seen.insert(next.clone()))
        {
            break;
        }
    }
    Some(json!({ "data": models }))
}

#[cfg(test)]
fn codex_probe_details(
    account: Option<&Value>,
    limits: &CodexRateLimitsEnvelope,
    models: Option<&Value>,
    config: Option<&Value>,
) -> crate::health::ProbeDetails {
    codex_probe_details_with_env(account, limits, models, config, |_| true)
}

fn codex_probe_details_with_env<F>(
    account: Option<&Value>,
    limits: &CodexRateLimitsEnvelope,
    models: Option<&Value>,
    config: Option<&Value>,
    has_env_key: F,
) -> crate::health::ProbeDetails
where
    F: Fn(&str) -> bool,
{
    use crate::health::{model_field, model_option, plan_label};
    use acr_core::harness_health::{HarnessAuth, HarnessQuotaWindow};

    let requires_openai_auth = account
        .and_then(|response| response.get("requiresOpenaiAuth"))
        .and_then(Value::as_bool);
    let auth = match account.and_then(|response| response.get("account")) {
        Some(Value::Null) if requires_openai_auth != Some(false) => HarnessAuth::SignedOut,
        Some(Value::Object(_)) => HarnessAuth::SignedIn,
        _ => HarnessAuth::Unknown,
    };
    let mut account_label = account
        .and_then(|response| response.pointer("/account/planType"))
        .and_then(Value::as_str)
        .and_then(|plan| plan_label("ChatGPT", plan));
    if account_label.is_none() && requires_openai_auth == Some(false) {
        if let Some(provider_id) =
            model_field(config.and_then(|response| response.pointer("/config/model_provider")), 80)
        {
            let provider = config
                .and_then(|response| response.get("config"))
                .and_then(|cfg| cfg.get("model_providers"))
                .and_then(|providers| providers.get(&provider_id));
            let display_name = model_field(provider.and_then(|entry| entry.get("name")), 80)
                .unwrap_or_else(|| provider_id.clone());
            let missing_env_key = model_field(provider.and_then(|entry| entry.get("env_key")), 128)
                .filter(|key| !has_env_key(key));
            if let Some(missing_key) = missing_env_key {
                tracing::warn!(
                    provider = %provider_id,
                    env_key = %missing_key,
                    "Codex custom model_provider env_key is not set in host environment"
                );
                account_label = Some(format!("{display_name} ({missing_key} not set)"));
            } else {
                account_label = Some(display_name);
            }
        }
    }
    let primary = limits
        .rate_limits
        .as_ref()
        .or_else(|| limits.rate_limits_by_limit_id.get("codex"));
    let primary_id = primary
        .and_then(|rates| rates.limit_id.as_deref())
        .unwrap_or("codex");
    let mut keyed: Vec<_> = limits
        .rate_limits_by_limit_id
        .iter()
        .filter(|(id, _)| id.as_str() != primary_id && crate::provider_usage::safe_name(id))
        .collect();
    keyed.sort_unstable_by_key(|(id, _)| *id);
    let quota = primary
        .into_iter()
        .map(|rates| (None, rates))
        .chain(
            keyed
                .into_iter()
                .map(|(id, rates)| (Some(id.as_str()), rates)),
        )
        .flat_map(|(id, rates)| {
            let mut gate = rates.quota_gate(
                if id.is_none() {
                    limits.ordinary_usage_allowed
                } else {
                    None
                },
                id,
            );
            gate.using_overage |=
                primary.is_some_and(|rates| rates.quota_gate(None, None).using_overage);
            [
                ("primary", rates.primary.as_ref()),
                ("secondary", rates.secondary.as_ref()),
            ]
            .into_iter()
            .filter_map(move |(slot, window)| {
                let window = window?;
                Some(HarnessQuotaWindow {
                    gate: gate.clone(),
                    label: id.map_or_else(|| slot.into(), |id| format!("{id}:{slot}")),
                    used_percent: crate::health::used_percent(window.used_percent),
                    window_minutes: window.window_duration_mins,
                    resets_at: window
                        .resets_at
                        .and_then(|seconds| chrono::DateTime::from_timestamp(seconds, 0)),
                })
            })
        })
        .take(16)
        .collect();
    let mut models: Vec<acr_core::harness_health::HarnessModelOption> = models
        .and_then(|response| response.get("data"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(200)
        .filter_map(|model| {
            let efforts = model
                .get("supportedReasoningEfforts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(16)
                .filter_map(|effort| model_field(effort.get("reasoningEffort"), 80))
                .collect();
            model_option(
                model,
                "model",
                "displayName",
                model.get("isDefault").and_then(Value::as_bool) == Some(true),
                efforts,
            )
        })
        .collect();
    let configured_model = model_field(
        config.and_then(|response| response.pointer("/config/model")),
        160,
    );
    let configured_effort = model_field(
        config.and_then(|response| response.pointer("/config/model_reasoning_effort")),
        80,
    );
    if let Some(configured_id) = configured_model {
        let mut matched_idx = models
            .iter()
            .position(|option| option.id == configured_id)
            .or_else(|| {
                models
                    .iter()
                    .position(|option| option.id.eq_ignore_ascii_case(&configured_id))
            });
        for option in &mut models {
            option.is_default = false;
        }
        if let Some(idx) = matched_idx.take() {
            models[idx].is_default = true;
            if let Some(effort) = configured_effort {
                if !models[idx].efforts.is_empty()
                    && !models[idx].efforts.iter().any(|item| item == &effort)
                {
                    models[idx].efforts.push(effort.clone());
                }
                models[idx].default_effort = Some(effort);
            }
        } else {
            let efforts = codex_catalog_efforts(&models, configured_effort.as_deref());
            models.insert(
                0,
                acr_core::harness_health::HarnessModelOption {
                    id: configured_id.clone(),
                    label: configured_id,
                    is_default: true,
                    efforts,
                    efforts_unverified: true,
                    default_effort: configured_effort,
                    description: None,
                    quota_model_slug: None,
                    attachment_support: None,
                    smart_approval: None,
                    inputs: None,
                },
            );
        }
    } else if let Some(effort) = configured_effort {
        if let Some(default_model) = models.iter_mut().find(|option| option.is_default) {
            if !default_model.efforts.is_empty()
                && !default_model.efforts.iter().any(|item| item == &effort)
            {
                default_model.efforts.push(effort.clone());
            }
            default_model.default_effort = Some(effort);
        }
    }
    crate::health::ProbeDetails {
        auth,
        account_label,
        quota,
        models,
        provider_usage: None,
        ..Default::default()
    }
}

/// Union of reasoning efforts advertised across the live Codex `model/list` catalog, ordered from
/// lightest to deepest, so a configured preview/custom model absent from `model/list` (e.g.
/// `gpt-6.3-astra` in `~/.codex/config.toml`) still offers every effort level Codex supports.
fn codex_catalog_efforts(
    models: &[acr_core::harness_health::HarnessModelOption],
    configured_effort: Option<&str>,
) -> Vec<String> {
    const CANONICAL_ORDER: &[&str] = &[
        "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
    ];
    let mut efforts = Vec::new();
    for model in models {
        for effort in &model.efforts {
            if !efforts.iter().any(|existing| existing == effort) {
                efforts.push(effort.clone());
            }
        }
    }
    if efforts.is_empty() {
        efforts.extend(
            ["low", "medium", "high", "xhigh", "max"]
                .into_iter()
                .map(str::to_string),
        );
    }
    if let Some(effort) = configured_effort {
        if !efforts.iter().any(|existing| existing == effort) {
            efforts.push(effort.to_string());
        }
    }
    efforts.sort_by_key(|effort| {
        CANONICAL_ORDER
            .iter()
            .position(|known| known.eq_ignore_ascii_case(effort))
            .unwrap_or(CANONICAL_ORDER.len())
    });
    efforts
}

fn codex_usage_windows(
    quota: &CodexRateLimitsEnvelope,
) -> Vec<acr_core::history::ProviderUsageWindow> {
    let fence = SessionFence {
        connection_id: String::new(),
        daemon_epoch: 0,
        conn_gen: 0,
        seat_id: String::new(),
        harness_session_id: None,
    };
    let mut windows: Vec<_> =
        wire::quota_events_from_codex(&fence, Some("local"), quota, Utc::now())
            .into_iter()
            .filter_map(|event| {
                let DriverEvent::AccountQuotaUpdated { quota } = event.event else {
                    return None;
                };
                if !crate::provider_usage::safe_name(&quota.limit_bucket) {
                    return None;
                }
                let window_minutes = match quota.limit_bucket.rsplit(':').next() {
                    Some("five_hour") => Some(300),
                    Some("seven_day") => Some(10080),
                    Some(value) => value
                        .strip_suffix('m')
                        .and_then(|minutes| minutes.parse().ok()),
                    None => None,
                };
                Some(acr_core::history::ProviderUsageWindow {
                    bucket: quota.limit_bucket,
                    utilization: quota.utilization,
                    resets_at: quota.resets_at,
                    window_minutes,
                    confidence: quota.confidence,
                })
            })
            .collect();
    windows.sort_by(|a, b| a.bucket.cmp(&b.bucket));
    windows.truncate(64);
    windows
}

fn codex_launch_details(
    request: &DriverLaunchRequest,
    executable: Option<&str>,
    args: &[String],
    environment: Option<Vec<String>>,
) -> acr_core::briefing::DriverLaunchDetails {
    let (policy, sandbox, reviewer) = map_approval_mode(request.approval_mode);
    let mut settings = BTreeMap::new();
    if let Ok(Value::String(policy)) = serde_json::to_value(policy) {
        settings.insert("approvalPolicy".into(), policy);
    }
    if let Some(reviewer) = reviewer {
        settings.insert("approvalsReviewer".into(), reviewer.into());
    }
    settings.insert(
        "sandboxPolicy.type".into(),
        if request.approval_mode == ApprovalMode::FullControl {
            "dangerFullAccess".into()
        } else {
            "workspaceWrite".into()
        },
    );
    crate::launch_inspection::build_details(
        executable,
        args,
        environment,
        request,
        settings,
        Some(sandbox),
    )
}

fn codex_windows_readiness(response: Option<&Value>) -> acr_core::approval_modes::WindowsSandbox {
    use acr_core::approval_modes::WindowsSandbox;
    match response
        .and_then(|value| value.get("status"))
        .and_then(Value::as_str)
    {
        Some("ready") => WindowsSandbox::Ready,
        Some("notConfigured" | "updateRequired") => WindowsSandbox::Missing,
        _ => WindowsSandbox::Unknown,
    }
}

fn codex_smart_approval(user_agent: &str) -> acr_core::approval_modes::SmartApproval {
    use acr_core::approval_modes::{SmartApproval, SmartUnavailableReason};
    let version = user_agent
        .split(|ch: char| ch.is_whitespace() || ch == '/')
        .find_map(|part| {
            let mut bits = part.split('.');
            Some((
                bits.next()?.parse::<u32>().ok()?,
                bits.next()?.parse::<u32>().ok()?,
            ))
        });
    if version.is_some_and(|v| v >= (0, 167)) {
        SmartApproval::AVAILABLE
    } else {
        SmartApproval::unavailable(SmartUnavailableReason::CliVersion)
    }
}

fn codex_user_mcp_servers(response: &Value) -> Vec<String> {
    let Some(servers) = response
        .pointer("/config/mcp_servers")
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let Some(origins) = response.get("origins").and_then(Value::as_object) else {
        return Vec::new();
    };
    servers
        .iter()
        .filter(|(name, settings)| {
            let prefix = format!("mcp_servers.{name}.");
            settings.get("enabled").and_then(Value::as_bool) != Some(false)
                && origins.iter().any(|(key, origin)| {
                    key.starts_with(&prefix)
                        && origin.pointer("/name/type").and_then(Value::as_str) == Some("user")
                })
        })
        .filter_map(|(name, _)| crate::health::model_field(Some(&Value::String(name.clone())), 160))
        .take(256)
        .collect()
}

#[cfg(test)]
fn verified_untrusted_config(response: &Value) -> bool {
    let Some(layers) = response.get("layers").and_then(Value::as_array) else {
        return false;
    };
    let Some(origins) = response.get("origins").and_then(Value::as_object) else {
        return false;
    };
    let source =
        |value: &Value| value.pointer("/name/type").and_then(Value::as_str) == Some("project");
    layers.iter().all(|layer| {
        layer
            .pointer("/name/type")
            .and_then(Value::as_str)
            .is_some()
            && (!source(layer)
                || layer
                    .get("disabledReason")
                    .and_then(Value::as_str)
                    .is_some_and(|reason| !reason.is_empty()))
    }) && origins.values().all(|origin| !source(origin))
}

/// Answers the server requests the last frame left unhandled with "method not found", so Codex
/// doesn't wait on a reply that never comes.
async fn refuse_unhandled_codex_requests(
    norm: &Arc<Mutex<CodexNormalizerState>>,
    writer: &NdjsonWriterHandle,
) {
    let ids: Vec<NativeRequestId> = norm.lock().await.unhandled_server_requests.drain(..).collect();
    for id in ids {
        tracing::debug!(request_id = ?id, "refusing unhandled Codex server request");
        if let Err(err) = writer.try_send_json(&wire::codex_method_not_found_reply(&id)) {
            tracing::debug!("codex method-not-found reply not sent: {err}");
        }
    }
}

/// The built-in OpenAI provider's credential, read by Codex from its inherited environment.
const CODEX_OPENAI_API_KEY_ENV: &str = "OPENAI_API_KEY";
const MAX_USER_CODEX_CONFIG_BYTES: usize = 256 * 1024;

/// Resolves a Codex home: an absolute, non-empty host `CODEX_HOME`, otherwise the OS account
/// home's `.codex`. A relative `CODEX_HOME` would resolve against the daemon's working directory,
/// so it is ignored. Shared with peer transcript discovery so both look where Codex writes.
pub(crate) fn resolve_codex_home_from(
    host_codex_home: Option<&std::ffi::OsStr>,
    os_home: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    host_codex_home
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty() && path.is_absolute())
        .or_else(|| os_home().map(|home| home.join(".codex")))
}

/// The seat's own `CODEX_HOME` from `env_allowlist`, matched the way the override filter matches:
/// case-insensitively on Windows, where the last spelling is the one applied, exactly elsewhere.
fn seat_codex_home(env_allowlist: &BTreeMap<String, RedactedSecret>) -> Option<&str> {
    env_allowlist
        .iter()
        .rfind(|(key, _)| {
            if cfg!(windows) {
                key.eq_ignore_ascii_case("CODEX_HOME")
            } else {
                key.as_str() == "CODEX_HOME"
            }
        })
        .map(|(_, value)| value.expose_secret())
}

/// The Codex home a launch reads `config.toml` from, plus the `CODEX_HOME` harness extra the
/// launch must force so Codex uses that same home (harness extras win over seat overrides).
/// An absolute seat value wins and is never overwritten. A relative or empty seat or host value
/// is ignored and replaced with the resolved home; `None` means what Codex already gets (an
/// absolute host value, or nothing) matches, and with no resolvable home nothing is forced.
fn resolve_launch_codex_home(
    seat_codex_home: Option<&str>,
    host_codex_home: Option<&std::ffi::OsStr>,
    os_home: impl FnOnce() -> Option<PathBuf>,
) -> (Option<PathBuf>, Option<String>) {
    if let Some(seat) = seat_codex_home.filter(|v| !v.is_empty() && Path::new(v).is_absolute()) {
        return (Some(PathBuf::from(seat)), None);
    }
    let home = resolve_codex_home_from(host_codex_home, os_home);
    let host_matches = host_codex_home.is_none_or(|v| !v.is_empty() && Path::new(v).is_absolute());
    let forced = if seat_codex_home.is_some() || !host_matches {
        home.as_deref().and_then(Path::to_str).map(str::to_owned)
    } else {
        None
    };
    (home, forced)
}

/// Reads ONLY the user's own `<codex_home>/config.toml` (never a repo `.codex/`), refusing
/// symlinks and reparse points anywhere on the path. `Ok(None)` when it does not exist; `Err(())`
/// when it exists but cannot be safely read (symlink or reparse point, oversized, not UTF-8, I/O
/// error) or is not valid TOML, so its custom provider keys are unknown.
fn read_user_codex_config_toml(codex_home: &Path) -> Result<Option<String>, ()> {
    let path = codex_home.join("config.toml");
    let bytes =
        match acr_core::artifact_fs::read_no_follow_bounded(&path, MAX_USER_CODEX_CONFIG_BYTES) {
            Ok(bytes) => bytes,
            Err(acr_core::error::CoreError::NotFound(_)) => return Ok(None),
            Err(err) => {
                tracing::warn!(error = %err, "could not safely read the user's Codex config.toml");
                return Err(());
            }
        };
    let text = String::from_utf8(bytes).map_err(|_| ())?;
    if toml::from_str::<toml::Value>(&text).is_err() {
        tracing::warn!("the user's Codex config.toml is not valid TOML");
        return Err(());
    }
    Ok(Some(text))
}

/// What a Codex launch hides from its tool shells: the provider credential names set in the
/// child's environment, the user's own `shell_environment_policy.exclude` globs (our `-c`
/// override replaces that list, so they are carried over), and whether to restrict tool shells
/// to Codex's `core` env (`HOME`, `PATH`, ...) because the user's `config.toml` exists but could
/// not be read, so its custom provider keys (any name, e.g. `PROXY_AUTH`) are unknown (fail
/// closed).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct CodexShellExclusions {
    names: Vec<String>,
    user_globs: Vec<String>,
    force_default_excludes: bool,
}

/// The user's own `shell_environment_policy.exclude` globs from their Codex `config.toml`, kept
/// verbatim (they are patterns such as `AWS_*` or `*TOKEN*`, not variable names). Empty entries,
/// entries containing NUL, and non-string entries are dropped.
pub(crate) fn parse_codex_shell_exclude_globs(config_toml: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let Ok(config) = toml::from_str::<toml::Value>(config_toml) else {
        return out;
    };
    let Some(entries) = config
        .get("shell_environment_policy")
        .and_then(|policy| policy.get("exclude"))
        .and_then(toml::Value::as_array)
    else {
        return out;
    };
    for glob in entries.iter().filter_map(toml::Value::as_str) {
        if !glob.is_empty() && !glob.contains('\0') && !out.iter().any(|g| g == glob) {
            out.push(glob.to_owned());
        }
    }
    out
}

/// Extracts validated `env_key` and `env_http_headers` environment variable names from the
/// top-level `model_providers` table of a user's Codex `config.toml`.
pub(crate) fn parse_codex_provider_env_keys(config_toml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(config) = toml::from_str::<toml::Value>(config_toml) else {
        return out;
    };
    let Some(providers) = config.get("model_providers").and_then(toml::Value::as_table) else {
        return out;
    };
    let mut push_valid = |candidate: &str| {
        if crate::process::is_valid_env_var_name(candidate) && !out.iter().any(|k| k == candidate)
        {
            out.push(candidate.to_owned());
        }
    };
    for provider in providers.values().filter_map(toml::Value::as_table) {
        if let Some(key) = provider.get("env_key").and_then(toml::Value::as_str) {
            push_valid(key);
        }
        if let Some(headers) = provider
            .get("env_http_headers")
            .and_then(toml::Value::as_table)
        {
            for key in headers.values().filter_map(toml::Value::as_str) {
                push_valid(key);
            }
        }
    }
    out
}

/// Names of the provider credentials Codex reads from its inherited environment that are set
/// (non-empty) for this launch: `OPENAI_API_KEY` plus every validated `env_key` /
/// `env_http_headers` name in the user's own `config.toml`. Host provider variables reach Codex
/// by default; Codex itself needs these, its tool shells never do, so every launch lists them in
/// `shell_environment_policy.exclude`.
pub(crate) fn collect_codex_provider_secret_names_from<F>(
    config_toml: Option<&str>,
    lookup: F,
) -> Vec<String>
where
    F: Fn(&str) -> Option<String>,
{
    let mut names = vec![CODEX_OPENAI_API_KEY_ENV.to_string()];
    if let Some(toml_text) = config_toml {
        for key in parse_codex_provider_env_keys(toml_text) {
            if !names.contains(&key) {
                names.push(key);
            }
        }
    }
    names.retain(|key| lookup(key).is_some_and(|value| !value.is_empty()));
    names
}

/// The Codex launch's harness extras and tool-shell exclusions. Provider variables are inherited,
/// so the only extra is a forced, absolute `CODEX_HOME` when the seat's or host's value would not
/// resolve to the home whose `config.toml` was read. `env_allowlist` is the seat's own overrides
/// (empty for probes and `/btw`, which have none); which credentials are set is judged from the
/// deduplicated environment the child really gets.
fn collect_codex_provider_env(
    env_allowlist: &BTreeMap<String, RedactedSecret>,
) -> (BTreeMap<String, RedactedSecret>, CodexShellExclusions) {
    let (codex_home, forced_home) = resolve_launch_codex_home(
        seat_codex_home(env_allowlist),
        std::env::var_os("CODEX_HOME").as_deref(),
        crate::home::os_home_dir,
    );
    let config_toml = codex_home
        .as_deref()
        .map_or(Ok(None), read_user_codex_config_toml);
    let effective = crate::process::build_sanitized_env(0, env_allowlist);
    let user_toml = config_toml.as_ref().ok().and_then(Option::as_deref);
    let names = collect_codex_provider_secret_names_from(user_toml, |key| {
        crate::process::child_env_value(&effective, key).map(str::to_owned)
    });
    let user_globs = user_toml
        .map(parse_codex_shell_exclude_globs)
        .unwrap_or_default();
    let mut env = BTreeMap::new();
    if let Some(home) = forced_home {
        env.insert("CODEX_HOME".to_string(), RedactedSecret::new(home));
    }
    let exclusions = CodexShellExclusions {
        names,
        user_globs,
        force_default_excludes: config_toml.is_err(),
    };
    (env, exclusions)
}

/// Whether a probe's Codex child has `key` set: inherited from the daemon, non-empty, and not
/// dropped by the child-environment blocklist.
fn codex_child_has_env(key: &str) -> bool {
    !crate::process::is_blocked_env_key(key) && std::env::var(key).is_ok_and(|v| !v.is_empty())
}

/// The session launch's app-server args plus the provider env it forwards, shared by
/// `preview_launch` and `spawn_session` so the preview shows exactly what the session gets.
fn codex_session_launch(
    request: &DriverLaunchRequest,
) -> (Vec<String>, BTreeMap<String, RedactedSecret>) {
    let (codex_env, excluded_env) = collect_codex_provider_env(&request.env_allowlist);
    let args = codex_runtime_args_with_excluded_env(
        std::path::Path::new(&request.canonical_cwd),
        request.trust_profile == acr_core::domain::TrustProfile::UserTrusted,
        &excluded_env,
    );
    (args, codex_env)
}

#[cfg(test)]
fn codex_btw_runtime_args(cwd: &std::path::Path) -> Vec<String> {
    codex_btw_runtime_args_with_excluded_env(cwd, &CodexShellExclusions::default())
}

fn codex_btw_runtime_args_with_excluded_env(
    cwd: &std::path::Path,
    extra_excluded_env: &CodexShellExclusions,
) -> Vec<String> {
    // Force project trust to `untrusted` across all ancestors so repo `.codex/` configs cannot
    // run, and disable user-level hooks and plugins. Inherited MCP servers are read via
    // `config/read` and explicitly disabled via dotted `mcp_servers.<name>.enabled=false`
    // overrides on `thread/fork` and `thread/start`.
    let mut args = codex_runtime_args_with_excluded_env(cwd, false, extra_excluded_env);
    args.extend([
        "-c".into(),
        "features.hooks=false".into(),
        "-c".into(),
        "features.plugins=false".into(),
    ]);
    args
}

#[cfg(test)]
fn codex_runtime_args(cwd: &std::path::Path, trusted: bool) -> Vec<String> {
    codex_runtime_args_with_excluded_env(cwd, trusted, &CodexShellExclusions::default())
}

fn codex_runtime_args_with_excluded_env(
    cwd: &std::path::Path,
    trusted: bool,
    extra_excluded_env: &CodexShellExclusions,
) -> Vec<String> {
    let mut exclude_entries = vec![toml_basic_string("ACR_*")];
    for key in &extra_excluded_env.names {
        if crate::process::is_valid_env_var_name(key) && !key.eq_ignore_ascii_case("ACR_*") {
            let encoded = toml_basic_string(key);
            if !exclude_entries.contains(&encoded) {
                exclude_entries.push(encoded);
            }
        }
    }
    // Our `-c` override replaces the user's own exclude list, so carry their globs over.
    for glob in &extra_excluded_env.user_globs {
        if !glob.is_empty() && !glob.contains('\0') {
            let encoded = toml_basic_string(glob);
            if !exclude_entries.contains(&encoded) {
                exclude_entries.push(encoded);
            }
        }
    }
    let exclude_arg = format!(
        "shell_environment_policy.exclude=[{}]",
        exclude_entries.join(",")
    );
    let mut args = vec![
        "app-server".into(),
        "--stdio".into(),
        "-c".into(),
        "thread_unload_delay_secs=0".into(),
        "-c".into(),
        exclude_arg,
    ];
    if extra_excluded_env.force_default_excludes {
        args.extend(["-c".into(), "shell_environment_policy.inherit=core".into()]);
    }
    // Preserve user-level hooks, plugins, and MCPs, while applying Codex's native project trust
    // level (`untrusted` for untrusted workspaces so repo `.codex/` configs cannot affect the
    // harness, and `trusted` for trusted workspaces).
    let selected = if trusted { "trusted" } else { "untrusted" };
    let projects = cwd
        .ancestors()
        .take(if trusted { 1 } else { usize::MAX })
        .filter(|p| !p.as_os_str().is_empty())
        .map(|path| {
            let name = path.to_string_lossy();
            let key = if let Some(remainder) = name.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{remainder}")
            } else {
                name.strip_prefix(r"\\?\").unwrap_or(&name).to_owned()
            };
            format!("{}={{trust_level=\"{selected}\"}}", toml_basic_string(&key))
        })
        .collect::<Vec<_>>()
        .join(",");
    if !projects.is_empty() {
        args.extend(["-c".into(), format!("projects={{{projects}}}")]);
    }
    args
}

fn toml_basic_string(value: &str) -> String {
    use std::fmt::Write;
    let mut escaped = String::from("\"");
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            ch if ch.is_control() => {
                let _ = write!(escaped, "\\u{:04x}", ch as u32);
            }
            ch => escaped.push(ch),
        }
    }
    escaped.push('"');
    escaped
}

#[cfg(test)]
mod probe_regressions {
    use super::*;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, BufReader};

    #[test]
    fn codex_scoped_quota_and_windows_readiness_use_vendor_status() {
        use acr_core::approval_modes::WindowsSandbox;
        let health = |has_credits| {
            let envelope = serde_json::from_value(json!({
                "rateLimits": {"limitId":"codex", "primary":{"usedPercent":100}, "credits":{"hasCredits":has_credits}},
                "rateLimitsByLimitId":{
                    "codex_spark":{"limitId":"codex_spark","normalModelSlug":"gpt-codex-spark",
                        "rateLimitReachedType":"rate_limit_reached","primary":{"usedPercent":100}}
                }
            })).unwrap();
            codex_probe_details(
                Some(&json!({"account":{"planType":"pro"}})),
                &envelope,
                None,
                None,
            )
        };
        let idle = health(false);
        assert!(!idle.quota[0].gate.blocked());
        assert!(idle.quota[1].gate.blocked());
        assert!(idle.quota[1].gate.applies_to(Some("gpt-codex-spark")));
        assert!(!idle.quota[1].gate.applies_to(Some("gpt-codex")));
        assert!(!health(true).quota[1].gate.blocked());
        assert_eq!(
            codex_windows_readiness(Some(&json!({"status":"ready"}))),
            WindowsSandbox::Ready
        );
        assert_eq!(
            codex_windows_readiness(Some(&json!({"status":"notConfigured"}))),
            WindowsSandbox::Missing
        );
        assert_eq!(codex_windows_readiness(None), WindowsSandbox::Unknown);
    }

    #[test]
    fn codex_probe_prefers_user_configured_default_model_and_effort() {
        let empty_limits = CodexRateLimitsEnvelope {
            ordinary_usage_allowed: None,
            rate_limits: None,
            rate_limits_by_limit_id: HashMap::new(),
        };
        let catalog = json!({
            "data": [
                {
                    "model": "gpt-6.2-sol",
                    "displayName": "GPT-6.2-Sol",
                    "isDefault": true,
                    "defaultReasoningEffort": "medium",
                    "supportedReasoningEfforts": [
                        {"reasoningEffort": "low"},
                        {"reasoningEffort": "medium"},
                        {"reasoningEffort": "high"}
                    ]
                },
                {
                    "model": "gpt-6-luna",
                    "displayName": "GPT-6-Luna",
                    "isDefault": false,
                    "defaultReasoningEffort": "medium",
                    "supportedReasoningEfforts": [
                        {"reasoningEffort": "low"},
                        {"reasoningEffort": "medium"},
                        {"reasoningEffort": "high"}
                    ]
                }
            ]
        });

        let configured = codex_probe_details(
            None,
            &empty_limits,
            Some(&catalog),
            Some(&json!({
                "config": {
                    "model": "gpt-6-luna",
                    "model_reasoning_effort": "low"
                }
            })),
        );
        let defaults: Vec<_> = configured.models.iter().filter(|m| m.is_default).collect();
        assert_eq!(defaults.len(), 1);
        assert_eq!(defaults[0].id, "gpt-6-luna");
        assert_eq!(defaults[0].label, "GPT-6-Luna");
        assert_eq!(defaults[0].default_effort.as_deref(), Some("low"));
        assert!(!defaults[0].efforts_unverified);

        let custom = codex_probe_details(
            None,
            &empty_limits,
            Some(&catalog),
            Some(&json!({
                "config": {
                    "model": "gpt-6.3-astra",
                    "model_reasoning_effort": "xhigh"
                }
            })),
        );
        let custom_defaults: Vec<_> = custom.models.iter().filter(|m| m.is_default).collect();
        assert_eq!(custom_defaults.len(), 1);
        assert_eq!(custom_defaults[0].id, "gpt-6.3-astra");
        assert_eq!(custom_defaults[0].default_effort.as_deref(), Some("xhigh"));
        assert!(custom_defaults[0].efforts_unverified);
        assert_eq!(
            custom_defaults[0].efforts,
            vec!["low", "medium", "high", "xhigh"]
        );

        let fallback = codex_probe_details(None, &empty_limits, Some(&catalog), None);
        let fallback_defaults: Vec<_> = fallback.models.iter().filter(|m| m.is_default).collect();
        assert_eq!(fallback_defaults.len(), 1);
        assert_eq!(fallback_defaults[0].id, "gpt-6.2-sol");
        assert_eq!(
            fallback_defaults[0].default_effort.as_deref(),
            Some("medium")
        );
    }

    #[test]
    fn codex_provider_env_parser_reads_real_toml_tables_only() {
        let toml = r#"
notes = """
[model_providers.fake]
env_key = "FAKE_FROM_MULTILINE"
"""
model_providers.proxy = { name = "Proxy", env_key = "PROXY_KEY" }
model_providers.headers = { name = "H", env_http_headers = { "X-Team" = "TEAM_TOKEN", "X-Bad" = "NODE_OPTIONS" } }

[profiles.other]
env_key = "NOT_A_PROVIDER_KEY"
"#;
        let mut keys = parse_codex_provider_env_keys(toml);
        keys.sort();
        assert_eq!(keys, vec!["PROXY_KEY", "TEAM_TOKEN"]);
        assert!(parse_codex_provider_env_keys("model_providers = [").is_empty());
        assert!(parse_codex_provider_env_keys("model_providers = \"oops\"").is_empty());
    }

    fn codex_home_env_override(
        host: Option<&std::ffi::OsStr>,
        os_home: impl FnOnce() -> Option<PathBuf>,
    ) -> Option<String> {
        resolve_launch_codex_home(None, host, os_home).1
    }

    #[test]
    fn explicit_absolute_seat_codex_home_wins_over_a_relative_host_value() {
        let home = std::env::temp_dir().join("acr-codex-home-seat");
        let seat = home.join("seat-codex").to_string_lossy().into_owned();
        let relative = Some(std::ffi::OsStr::new(".codex"));
        let allowlist =
            BTreeMap::from([("CODEX_HOME".to_string(), RedactedSecret::new(seat.clone()))]);
        assert_eq!(seat_codex_home(&allowlist), Some(seat.as_str()));
        // Config is read from the seat's home, and no fallback extra overwrites it.
        assert_eq!(
            resolve_launch_codex_home(seat_codex_home(&allowlist), relative, || Some(home.clone())),
            (Some(PathBuf::from(&seat)), None)
        );
        // A relative seat value is ignored: the resolved `<home>/.codex` is used and forced.
        let fallback = home.join(".codex");
        assert_eq!(
            resolve_launch_codex_home(Some("seat-rel"), relative, || Some(home.clone())),
            (
                Some(fallback.clone()),
                Some(fallback.to_string_lossy().into_owned())
            )
        );
    }

    #[test]
    fn relative_host_codex_home_is_replaced_with_the_resolved_absolute_home() {
        let home = std::env::temp_dir().join("acr-codex-home-user");
        let resolved = home.join(".codex").to_string_lossy().into_owned();
        let relative = std::ffi::OsStr::new(".codex");
        assert_eq!(
            codex_home_env_override(Some(relative), || Some(home.clone())),
            Some(resolved.clone())
        );
        assert_eq!(
            resolve_codex_home_from(Some(relative), || Some(home.clone())),
            Some(PathBuf::from(&resolved))
        );
        assert_eq!(
            codex_home_env_override(Some(std::ffi::OsStr::new("")), || Some(home.clone())),
            Some(resolved.clone())
        );
        assert_eq!(codex_home_env_override(Some(relative), || None), None);
        let absolute = home.join("custom-codex");
        assert_eq!(
            codex_home_env_override(Some(absolute.as_os_str()), || Some(home.clone())),
            None
        );
        assert_eq!(codex_home_env_override(None, || Some(home.clone())), None);

        // The Codex harness extra wins over whatever the base environment carried.
        let extras = BTreeMap::from([(
            "CODEX_HOME".to_string(),
            RedactedSecret::new(resolved.clone()),
        )]);
        let env = crate::process::build_sanitized_env_with_harness_extras(
            4990,
            &BTreeMap::new(),
            &extras,
        );
        let forwarded: Vec<_> = env
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case("CODEX_HOME"))
            .map(|(_, value)| value.as_str())
            .collect();
        assert_eq!(forwarded, [resolved.as_str()]);
    }

    #[test]
    fn codex_unreadable_user_config_fails_closed_on_tool_shell_excludes() {
        let temp =
            std::fs::canonicalize(std::env::temp_dir()).unwrap_or_else(|_| std::env::temp_dir());
        let home = temp.join(format!("acr-codex-config-{}", uuid::Uuid::new_v4()));
        // No home, or a home without `config.toml`: a normal OAuth user, nothing extra.
        assert_eq!(read_user_codex_config_toml(&home), Ok(None));
        std::fs::create_dir(&home).unwrap();
        assert_eq!(read_user_codex_config_toml(&home), Ok(None));

        let config = home.join("config.toml");
        std::fs::write(&config, "model = \"gpt-5\"\n").unwrap();
        assert_eq!(
            read_user_codex_config_toml(&home),
            Ok(Some("model = \"gpt-5\"\n".to_string()))
        );
        std::fs::write(&config, "[model_providers.deepseek\nenv_key = \"DS_KEY\"\n").unwrap();
        assert_eq!(read_user_codex_config_toml(&home), Err(()));
        std::fs::write(&config, vec![b'#'; MAX_USER_CODEX_CONFIG_BYTES + 1]).unwrap();
        assert_eq!(read_user_codex_config_toml(&home), Err(()));
        std::fs::remove_dir_all(&home).unwrap();

        let fail_closed = CodexShellExclusions {
            names: Vec::new(),
            user_globs: Vec::new(),
            force_default_excludes: true,
        };
        let policy = "shell_environment_policy.inherit=core";
        let session =
            codex_runtime_args_with_excluded_env(Path::new("/tmp/repo"), false, &fail_closed);
        assert!(session.iter().any(|a| a == policy));
        let btw = codex_btw_runtime_args_with_excluded_env(Path::new("/tmp/repo"), &fail_closed);
        assert!(btw.iter().any(|a| a == policy));
    }

    #[test]
    fn codex_inherited_openai_api_key_is_excluded_from_tool_shells() {
        let host = BTreeMap::from([
            ("OPENAI_API_KEY", "sk-openai-secret"),
            ("OPENAI_BASE_URL", "https://proxy.example/v1"),
        ]);
        let excluded = collect_codex_provider_secret_names_from(None, |k| {
            host.get(k).map(|v| (*v).to_string())
        });
        assert_eq!(excluded, vec!["OPENAI_API_KEY"]);
        // Codex itself inherits both by default; only tool shells lose the key.
        let child = crate::process::build_sanitized_env_from(
            host.iter().map(|(k, v)| ((*k).into(), (*v).into())),
            4990,
            &BTreeMap::new(),
        );
        assert_eq!(
            child.get("OPENAI_API_KEY").map(String::as_str),
            Some("sk-openai-secret")
        );
        assert_eq!(
            child.get("OPENAI_BASE_URL").map(String::as_str),
            Some("https://proxy.example/v1")
        );
        let exclude = r#"shell_environment_policy.exclude=["ACR_*","OPENAI_API_KEY"]"#;
        let excluded = CodexShellExclusions {
            names: excluded,
            user_globs: Vec::new(),
            force_default_excludes: false,
        };
        let session =
            codex_runtime_args_with_excluded_env(Path::new("/tmp/repo"), false, &excluded);
        assert!(session.iter().any(|a| a == exclude));
        let btw = codex_btw_runtime_args_with_excluded_env(Path::new("/tmp/repo"), &excluded);
        assert!(btw.iter().any(|a| a == exclude));
        assert!(!session
            .iter()
            .any(|a| a.contains("shell_environment_policy.inherit")));

        let none_excluded = collect_codex_provider_secret_names_from(None, |k| {
            (k == "OPENAI_BASE_URL").then(|| "https://proxy.example/v1".to_string())
        });
        assert!(none_excluded.is_empty());
        let blank = collect_codex_provider_secret_names_from(None, |k| {
            (k == "OPENAI_API_KEY").then(String::new)
        });
        assert!(blank.is_empty());

        // Judged from the deduplicated child env: on Windows the later spelling is the one Codex
        // gets, so a blank first spelling must not hide the key from the exclusion list.
        if cfg!(windows) {
            let seat = BTreeMap::from([
                ("OPENAI_API_KEY".to_string(), RedactedSecret::new("")),
                ("openai_api_key".to_string(), RedactedSecret::new("sk-seat")),
            ]);
            let (_, exclusions) = collect_codex_provider_env(&seat);
            assert!(exclusions.names.iter().any(|name| name == "OPENAI_API_KEY"));
        }
    }

    #[test]
    fn codex_user_shell_exclude_globs_are_kept_alongside_ours() {
        let toml = r#"
[shell_environment_policy]
exclude = ["AWS_*", "GITHUB_TOKEN", "", "AWS_*", 7, "ACR_*"]

[model_providers.deepseek]
env_key = "DEEPSEEK_API_KEY"
"#;
        let globs = parse_codex_shell_exclude_globs(toml);
        assert_eq!(globs, vec!["AWS_*", "GITHUB_TOKEN", "ACR_*"]);
        assert!(parse_codex_shell_exclude_globs("model = \"gpt-5\"\n").is_empty());

        let names = collect_codex_provider_secret_names_from(Some(toml), |k| {
            (k == "DEEPSEEK_API_KEY").then(|| "sk-ds".to_string())
        });
        let excluded = CodexShellExclusions {
            names,
            user_globs: globs,
            force_default_excludes: false,
        };
        let expected = r#"shell_environment_policy.exclude=["ACR_*","DEEPSEEK_API_KEY","AWS_*","GITHUB_TOKEN"]"#;
        let session =
            codex_runtime_args_with_excluded_env(Path::new("/tmp/repo"), false, &excluded);
        assert!(session.iter().any(|a| a == expected), "{session:?}");
        let btw = codex_btw_runtime_args_with_excluded_env(Path::new("/tmp/repo"), &excluded);
        assert!(btw.iter().any(|a| a == expected), "{btw:?}");
    }

    #[test]
    fn codex_third_party_provider_env_parser_and_probe_details_work_cleanly() {
        let toml = r#"
model = "deepseek-chat"
model_provider = "deepseek"

[model_providers.deepseek]
name = "DeepSeek"
base_url = "https://api.deepseek.com/v1"
env_key = "DEEPSEEK_API_KEY" # inline comment
env_http_headers = { "X-Org" = "DEEPSEEK_ORG_TOKEN", "X-Bad" = "ACR_LEAK" }

[model_providers."open-router".env_http_headers]
HTTP-Referer = 'OPENROUTER_REFERER'
Authorization = "LD_PRELOAD"
X-Invalid = "123_BAD"
"#;
        let keys = parse_codex_provider_env_keys(toml);
        assert_eq!(
            keys,
            vec!["DEEPSEEK_API_KEY", "DEEPSEEK_ORG_TOKEN", "OPENROUTER_REFERER"]
        );

        let host = BTreeMap::from([
            ("DEEPSEEK_API_KEY", "sk-ds-123"),
            ("OPENROUTER_REFERER", "https://example.com"),
            ("OPENAI_BASE_URL", "https://proxy.example/v1"),
            ("ANTHROPIC_API_KEY", "sk-ant-should-not-forward"),
        ]);
        let excluded = collect_codex_provider_secret_names_from(Some(toml), |k| {
            host.get(k).map(|v| (*v).to_string())
        });
        assert_eq!(excluded, vec!["DEEPSEEK_API_KEY", "OPENROUTER_REFERER"]);
        let child = crate::process::build_sanitized_env_from(
            host.iter().map(|(k, v)| ((*k).into(), (*v).into())),
            4990,
            &BTreeMap::new(),
        );
        assert_eq!(
            child.get("DEEPSEEK_API_KEY").map(String::as_str),
            Some("sk-ds-123")
        );
        assert_eq!(
            child.get("OPENROUTER_REFERER").map(String::as_str),
            Some("https://example.com")
        );

        let excluded = CodexShellExclusions {
            names: excluded,
            user_globs: Vec::new(),
            force_default_excludes: false,
        };
        let args = codex_runtime_args_with_excluded_env(Path::new("/tmp/repo"), false, &excluded);
        assert!(args.iter().any(|a| {
            a == r#"shell_environment_policy.exclude=["ACR_*","DEEPSEEK_API_KEY","OPENROUTER_REFERER"]"#
        }));

        let empty_limits = CodexRateLimitsEnvelope {
            ordinary_usage_allowed: None,
            rate_limits: None,
            rate_limits_by_limit_id: HashMap::new(),
        };
        let account = json!({ "account": null, "requiresOpenaiAuth": false });
        let config = json!({
            "config": {
                "model": "deepseek-chat",
                "model_provider": "deepseek",
                "model_providers": {
                    "deepseek": { "name": "DeepSeek", "env_key": "DEEPSEEK_API_KEY" }
                }
            }
        });
        let present = codex_probe_details_with_env(
            Some(&account),
            &empty_limits,
            None,
            Some(&config),
            |k| k == "DEEPSEEK_API_KEY",
        );
        assert_eq!(present.auth, acr_core::harness_health::HarnessAuth::Unknown);
        assert_eq!(present.account_label.as_deref(), Some("DeepSeek"));

        let missing = codex_probe_details_with_env(
            Some(&account),
            &empty_limits,
            None,
            Some(&config),
            |_| false,
        );
        assert_eq!(missing.auth, acr_core::harness_health::HarnessAuth::Unknown);
        assert_eq!(
            missing.account_label.as_deref(),
            Some("DeepSeek (DEEPSEEK_API_KEY not set)")
        );
    }

    #[test]
    fn codex_config_verification_distinguishes_disabled_projects_and_user_servers() {
        let mut config = json!({
            "config": {"mcp_servers": {"personal": {"enabled": true}}},
            "layers": [{"name": {"type": "project"}, "disabledReason": "untrusted"}],
            "origins": {"mcp_servers.personal.command": {"name": {"type": "user"}}}
        });
        assert!(verified_untrusted_config(&config));
        assert_eq!(codex_user_mcp_servers(&config), ["personal"]);
        config["origins"]["mcp_servers.project.command"] = json!({"name": {"type": "project"}});
        assert!(!verified_untrusted_config(&config));
        config["origins"] = json!({});
        config["layers"][0]["disabledReason"] = Value::Null;
        assert!(!verified_untrusted_config(&config));
        assert!(!verified_untrusted_config(&json!({"config": {}})));
    }

    #[test]
    fn codex_project_override_uses_native_trust_level_without_disabling_hooks_or_plugins() {
        let cwd = std::path::Path::new(if cfg!(windows) {
            r"C:\temp\项目"
        } else {
            "/tmp/项目"
        });
        let trusted_args = codex_runtime_args(cwd, true);
        let untrusted_args = codex_runtime_args(cwd, false);
        for args in [&trusted_args, &untrusted_args] {
            assert!(!args.iter().any(|arg| arg == "mcp_servers={}"));
            assert!(!args.iter().any(|arg| arg == "features.hooks=false"));
            assert!(!args.iter().any(|arg| arg == "features.plugins=false"));
        }
        let trusted_overrides = trusted_args
            .iter()
            .filter(|arg| arg.starts_with("projects="))
            .collect::<Vec<_>>();
        assert_eq!(trusted_overrides.len(), 1);
        assert_eq!(trusted_overrides[0].matches("trust_level").count(), 1);
        assert!(trusted_overrides[0].contains("trusted"));
        assert!(trusted_overrides[0].contains("项目"));

        let untrusted_overrides = untrusted_args
            .iter()
            .filter(|arg| arg.starts_with("projects="))
            .collect::<Vec<_>>();
        assert_eq!(untrusted_overrides.len(), 1);
        assert_eq!(untrusted_overrides[0].matches("trust_level").count(), 3);
        assert!(untrusted_overrides[0].contains("untrusted"));
        assert_eq!(toml_basic_string("a\"\n中"), "\"a\\\"\\u000a中\"");
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "offline native Codex probe, requires an installed binary"]
    async fn installed_codex_respects_folder_trust_without_a_turn() {
        use tokio::io::AsyncWriteExt;
        let Some(binary_dir) = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .map(|p| p.join("OpenAI/Codex/bin"))
        else {
            return;
        };
        let Some(binary) = std::fs::read_dir(binary_dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path().join("codex.exe"))
            .find(|path| path.is_file())
        else {
            return;
        };
        let temp = std::env::temp_dir().join(format!("acr-codex-trust-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&temp).unwrap();
        for trusted in [false, true] {
            let cwd = temp.join(format!("project-{trusted}"));
            let home = temp.join(format!("home-{trusted}"));
            std::fs::create_dir_all(cwd.join(".codex")).unwrap();
            std::fs::create_dir_all(cwd.join(".git")).unwrap();
            std::fs::create_dir(&home).unwrap();
            let hook_marker = home.join("project-hook-ran");
            std::fs::write(cwd.join(".codex/hooks.json"), json!({"hooks": {"SessionStart": [{"matcher": "", "hooks": [{"type": "command", "command": format!("cmd.exe /c echo ran > \"{}\"", hook_marker.display())}]}]}}).to_string()).unwrap();
            std::fs::write(cwd.join(".codex/config.toml"),
                "model = \"acr-be9a-offline\"\n[mcp_servers.acr_be9a_project]\ncommand = \"acr-be9a-nonexistent\"\n").unwrap();
            let mut command = tokio::process::Command::new(&binary);
            command
                .args(codex_runtime_args(&cwd, trusted))
                .current_dir(&cwd)
                .env_clear()
                .kill_on_drop(true);
            for name in ["SystemRoot", "SystemDrive", "ProgramData", "PATH", "WINDIR", "COMSPEC"] {
                if let Some(value) = std::env::var_os(name) {
                    command.env(name, value);
                }
            }
            for name in [
                "CODEX_HOME",
                "HOME",
                "USERPROFILE",
                "LOCALAPPDATA",
                "APPDATA",
                "TEMP",
                "TMP",
            ] {
                command.env(name, &home);
            }
            let mut child = command
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let mut stdin = child.stdin.take().unwrap();
            let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
            async fn rpc(
                stdin: &mut tokio::process::ChildStdin,
                lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
                id: i64,
                method: &str,
                params: Value,
            ) -> Value {
                stdin
                    .write_all(
                        format!(
                            "{}\n",
                            json!({"id": id, "method": method, "params": params})
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
                tokio::time::timeout(Duration::from_secs(10), async {
                    loop {
                        let frame: Value =
                            serde_json::from_str(&lines.next_line().await.unwrap().unwrap())
                                .unwrap();
                        if frame["id"] == id {
                            assert!(frame.get("error").is_none(), "{method} rejected");
                            return frame["result"].clone();
                        }
                    }
                })
                .await
                .unwrap()
            }
            rpc(&mut stdin, &mut lines, 1, "initialize", json!({"clientInfo": {"name": "acr-offline-test", "version": "0"}, "capabilities": {"experimentalApi": true}})).await;
            stdin
                .write_all(b"{\"method\":\"initialized\"}\n")
                .await
                .unwrap();
            let thread = rpc(&mut stdin, &mut lines, 2, "thread/start", json!({"cwd": cwd, "sandbox": "workspace-write", "approvalPolicy": "on-request", "ephemeral": true})).await;
            let config = rpc(
                &mut stdin,
                &mut lines,
                3,
                "config/read",
                json!({"cwd": cwd, "includeLayers": true}),
            )
            .await;
            assert_eq!(thread["model"] == "acr-be9a-offline", trusted);
            assert_eq!(
                config
                    .pointer("/config/mcp_servers/acr_be9a_project")
                    .is_some(),
                trusted
            );
            assert_eq!(verified_untrusted_config(&config), !trusted);
            if !trusted {
                assert!(
                    !hook_marker.exists(),
                    "untrusted Codex trust_level must not run project .codex/hooks.json"
                );
            }
            assert!(!home.join("config.toml").exists());
            drop(stdin);
            drop(lines);
            if tokio::time::timeout(Duration::from_secs(3), child.wait())
                .await
                .is_err()
            {
                child.kill().await.unwrap();
            }
        }
        for attempt in 0..25 {
            match std::fs::remove_dir_all(&temp) {
                Ok(()) => break,
                Err(error) if error.raw_os_error() == Some(32) && attempt < 24 => {
                    tokio::time::sleep(Duration::from_millis(40)).await;
                }
                Err(error) => panic!("could not remove offline probe workspace: {error}"),
            }
        }
    }

    #[test]
    fn repeated_primary_quota_windows_only_emit_different_values() {
        let mut envelope = json!({
            "rateLimits": {
                "limitId": "codex",
                "primary": {"usedPercent": 30, "windowDurationMins": 300, "resetsAt": 100},
                "secondary": {"usedPercent": 40, "windowDurationMins": 10080, "resetsAt": 200}
            },
            "rateLimitsByLimitId": {
                "codex": {
                    "primary": {"usedPercent": 30, "windowDurationMins": 300, "resetsAt": 100},
                    "secondary": {"usedPercent": 40, "windowDurationMins": 10080, "resetsAt": 200}
                }
            }
        });
        let buckets = |value: Value| {
            codex_usage_windows(&serde_json::from_value(value).unwrap())
                .into_iter()
                .map(|row| row.bucket)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            buckets(envelope.clone()),
            ["codex:five_hour", "codex:seven_day"]
        );
        envelope["rateLimitsByLimitId"]["codex"]["secondary"]["usedPercent"] = json!(41);
        assert_eq!(
            buckets(envelope),
            [
                "by_id:codex:seven_day",
                "codex:five_hour",
                "codex:seven_day"
            ]
        );
    }

    #[tokio::test]
    async fn transcript_rpc_accepts_a_reply_after_the_short_probe_deadline() {
        let (out, input) = tokio::io::duplex(4096);
        let (writer, task) = NdjsonWriterHandle::spawn(out);
        let pending = PendingRpcTable::<CodexRequestId>::default();
        let serve = async {
            let mut lines = BufReader::new(input).lines();
            let request: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(request["method"], "thread/read");
            assert_eq!(request["params"]["includeTurns"], true);
            tokio::time::sleep(Duration::from_millis(2200)).await;
            pending
                .resolve(
                    &CodexRequestId::Int(2),
                    Ok(json!({
                        "thread": { "id": "session", "turns": [{"id": "turn", "items": []}] }
                    })),
                )
                .await;
        };
        let (reply, ()) = tokio::join!(
            read_probe_rpc(
                &writer,
                &pending,
                2,
                "thread/read",
                json!({"threadId":"session","includeTurns":true})
            ),
            serve,
        );
        task.abort();
        assert!(reply
            .and_then(|reply| transcript::parse(&reply, "session", "turn"))
            .is_some());
    }
}

fn codex_prompt_input(
    mut text: String,
    mentions: &[acr_core::policy::FileMention],
    files: &[crate::PromptFile],
) -> Vec<CodexUserInput> {
    let mut native = Vec::new();
    for file in files {
        if file.handed_over == acr_core::attachments::HandedOver::Native
            && file.file.kind == acr_core::policy::AttachmentKind::Image
        {
            native.push(CodexUserInput::LocalImage {
                path: file.path.to_string_lossy().into_owned(),
            });
        } else {
            crate::trait_def::append_attachment_path(&mut text, file);
        }
    }
    crate::trait_def::append_file_mentions(&mut text, mentions);
    let mut input = vec![CodexUserInput::Text {
        text,
        text_elements: Vec::new(),
    }];
    input.extend(native);
    input
}

#[cfg(test)]
mod attachment_frame_tests {
    use super::*;
    use crate::trait_def::attachment_fixture::file_at;
    use acr_core::attachments::HandedOver;
    use serde_json::json;

    #[test]
    fn codex_uses_local_image_and_plain_fallback_lines() {
        let policy = build_turn_sandbox_policy(ApprovalMode::Manual, "/project", true);
        assert_eq!(
            policy,
            json!({"type":"workspaceWrite","writableRoots":["/project"],"networkAccess":false})
        );
        let files = [
            file_at(
                "/run/picture.gif".into(),
                "picture.gif",
                b"GIF89a",
                HandedOver::Native,
            ),
            file_at(
                "/run/notes.txt".into(),
                "notes.txt",
                b"notes",
                HandedOver::Path,
            ),
        ];
        let input =
            serde_json::to_value(codex_prompt_input("Read these".into(), &[], &files)).unwrap();
        assert_eq!(
            input,
            json!([
                {"type":"text","text":"Read these\nAttachment: notes.txt, text/plain, /run/notes.txt"},
                {"type":"localImage","path":"/run/picture.gif"}
            ])
        );
    }
}

fn paths_match_cwd(a: &std::path::Path, b: &std::path::Path) -> bool {
    let norm_a = acr_core::artifact_fs::normalize_windows_verbatim_prefix(a).ok();
    let norm_b = acr_core::artifact_fs::normalize_windows_verbatim_prefix(b).ok();
    match (norm_a, norm_b) {
        (Some(lhs), Some(rhs)) => {
            #[cfg(windows)]
            {
                lhs.to_string_lossy()
                    .eq_ignore_ascii_case(&rhs.to_string_lossy())
            }
            #[cfg(not(windows))]
            {
                lhs == rhs
            }
        }
        _ => false,
    }
}

fn codex_skills(response: &Value, request: &DriverLaunchRequest) -> Vec<(CommandEntry, String)> {
    use acr_core::command_registry::skill_command;
    let cwd = std::path::Path::new(&request.canonical_cwd);
    let data = response["data"].as_array();
    let Some(group) = data
        .into_iter()
        .flatten()
        .find(|row| {
            row["cwd"]
                .as_str()
                .is_some_and(|value| paths_match_cwd(std::path::Path::new(value), cwd))
        })
        .or_else(|| {
            data.filter(|rows| rows.len() == 1)
                .and_then(|rows| rows.first())
        })
    else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    group["skills"]
        .as_array()
        .into_iter()
        .flatten()
        .take(500)
        .filter_map(|row| {
            let name = row["name"].as_str()?;
            let path = row["path"].as_str()?;
            if row["enabled"].as_bool() != Some(true)
                || row["userInvocable"].as_bool() == Some(false)
                || row["user-invocable"].as_bool() == Some(false)
                || path.len() > 4096
                || !std::path::Path::new(path).is_absolute()
                || path.chars().any(char::is_control)
            {
                return None;
            }
            let skill = skill_command(
                name,
                row["description"].as_str(),
                row["argumentHint"].as_str(),
                row["pluginId"].as_str().is_some(),
                false,
            )?;
            seen.insert(skill.command_id.clone())
                .then(|| (skill, path.to_owned()))
        })
        .collect()
}

#[cfg(test)]
mod codex_skills_tests {
    use super::*;

    #[test]
    fn codex_skills_matches_case_and_falls_back_to_single_group() {
        let cwd = std::env::temp_dir();
        let skill_path = cwd.join("SKILL.md");
        let resp = json!({
            "data": [{
                "cwd": cwd.to_string_lossy().to_uppercase(),
                "skills": [{
                    "name": "unity-cli",
                    "description": "Control Unity Editor",
                    "path": skill_path.to_string_lossy(),
                    "enabled": true
                }]
            }]
        });
        let req = DriverLaunchRequest {
            connection_id: "conn-1".into(),
            seat_id: "seat-codex".into(),
            harness: HarnessKind::Codex,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: cwd.to_string_lossy().to_lowercase(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 44000,
            env_allowlist: BTreeMap::new(),
            resume_binding: None,
        };
        let parsed = codex_skills(&resp, &req);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0.command_id, "skill:unity-cli");
    }
}

fn is_codex_fork_fallback_error(err: &DriverError) -> bool {
    match err {
        DriverError::Unsupported(_) => true,
        DriverError::Protocol(msg) => {
            let lower = msg.to_ascii_lowercase();
            lower.contains("codex rpc error -32601")
                || lower.contains("codex rpc error -32602")
                || lower.contains("codex rpc error -320")
                || lower.contains("not found")
                || lower.contains("unsupported")
        }
        _ => false,
    }
}

#[cfg(test)]
mod fork_bootstrap_tests {
    use super::*;
    use crate::protocol::ResumeBinding;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    async fn run_codex_fork_bootstrap(
        fail_fork: bool,
    ) -> (SessionFence, Vec<String>, Option<String>, bool) {
        let (client_out, server_in) = tokio::io::duplex(65536);
        let (server_out, client_in) = tokio::io::duplex(65536);
        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_out).lines();
            let mut writer = server_in;
            let mut seen_methods = Vec::new();
            while let Ok(Some(line)) = reader.next_line().await {
                let frame: Value = serde_json::from_str(&line).unwrap();
                let Some(method) = frame.get("method").and_then(Value::as_str) else {
                    continue;
                };
                seen_methods.push(method.to_string());
                let Some(id) = frame.get("id").cloned() else {
                    continue;
                };
                let reply = match method {
                    "initialize" => json!({"id": id, "result": {"userAgent": "codex/test"}}),
                    "thread/fork" => {
                        assert_eq!(
                            frame.pointer("/params/threadId").and_then(Value::as_str),
                            Some("source-thread-1")
                        );
                        assert_eq!(
                            frame.pointer("/params/cwd").and_then(Value::as_str),
                            Some("/tmp/codex-fork-worktree")
                        );
                        assert_eq!(
                            frame
                                .pointer("/params/approvalPolicy")
                                .and_then(Value::as_str),
                            Some("untrusted")
                        );
                        assert_eq!(
                            frame.pointer("/params/sandbox").and_then(Value::as_str),
                            Some("workspace-write")
                        );
                        assert_eq!(
                            frame
                                .pointer("/params/excludeTurns")
                                .and_then(Value::as_bool),
                            Some(true)
                        );
                        if fail_fork {
                            json!({"id": id, "error": {"code": -32601, "message": "Method not found"}})
                        } else {
                            json!({"id": id, "result": {"thread": {"id": "forked-thread-2"}}})
                        }
                    }
                    "thread/start" => {
                        json!({"id": id, "result": {"thread": {"id": "fresh-thread-3"}}})
                    }
                    "skills/list" => json!({"id": id, "result": {"data": []}}),
                    _ => json!({"id": id, "result": {}}),
                };
                writer
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
                writer.flush().await.unwrap();
            }
            seen_methods
        });

        let req = DriverLaunchRequest {
            connection_id: "conn-codex-fork".into(),
            seat_id: "seat-codex-fork".into(),
            harness: HarnessKind::Codex,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/codex-fork-worktree".into(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            resume_binding: Some(ResumeBinding {
                claude_fork: None,
                harness_session_id: "source-thread-1".into(),
                canonical_cwd: "/tmp/codex-fork".into(),
                trust_profile: acr_core::domain::TrustProfile::UserTrusted,
                fork_session: true,
            }),
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 44100,
            env_allowlist: BTreeMap::new(),
        };
        let (session, mut channels) = CodexDriver::new()
            .spawn_with_duplex(req, "0.119.0".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn codex fork duplex");
        let fence = session.fence().clone();
        let fell_back = session.fork_fell_back();
        let mut bound_sid = None;
        while let Ok(Some(ev)) =
            tokio::time::timeout(Duration::from_millis(200), channels.control.recv()).await
        {
            if let DriverEvent::SessionBound {
                harness_session_id, ..
            } = ev.event
            {
                bound_sid = Some(harness_session_id);
                break;
            }
        }
        drop(session);
        let seen = server.await.unwrap();
        (fence, seen, bound_sid, fell_back)
    }

    #[tokio::test]
    async fn unhandled_server_requests_are_answered_with_method_not_found() {
        let (client_out, server_in) = tokio::io::duplex(65536);
        let (server_out, client_in) = tokio::io::duplex(65536);
        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_out).lines();
            let mut writer = server_in;
            while let Ok(Ok(Some(line))) =
                tokio::time::timeout(Duration::from_secs(5), reader.next_line()).await
            {
                let frame: Value = serde_json::from_str(&line).unwrap();
                let Some(method) = frame.get("method").and_then(Value::as_str) else {
                    // A reply from the driver: the answer to our own request.
                    if frame.get("id") == Some(&json!("srv-1")) {
                        return Some(frame);
                    }
                    continue;
                };
                let Some(id) = frame.get("id").cloned() else {
                    continue;
                };
                let reply = match method {
                    "initialize" => json!({"id": id, "result": {"userAgent": "codex/test"}}),
                    "thread/start" => {
                        json!({"id": id, "result": {"thread": {"id": "thread-1"}}})
                    }
                    "skills/list" => json!({"id": id, "result": {"data": []}}),
                    _ => json!({"id": id, "result": {}}),
                };
                writer
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
                if method == "thread/start" {
                    let ask = json!({"id": "srv-1", "method": "item/tool/call", "params": {"threadId": "thread-1"}});
                    writer
                        .write_all(format!("{ask}\n").as_bytes())
                        .await
                        .unwrap();
                }
                writer.flush().await.unwrap();
            }
            None
        });
        let req = DriverLaunchRequest {
            connection_id: "conn-codex-unknown".into(),
            seat_id: "seat-codex-unknown".into(),
            harness: HarnessKind::Codex,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/codex-unknown".into(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 44200,
            env_allowlist: BTreeMap::new(),
        };
        let (session, _channels) = CodexDriver::new()
            .spawn_with_duplex(req, "0.119.0".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn codex duplex");
        let answer = server.await.unwrap();
        drop(session);
        let answer = answer.expect("the driver answers the unknown request");
        assert_eq!(answer["error"]["code"], -32601);
    }

    #[tokio::test]
    async fn fork_session_calls_thread_fork_and_binds_new_thread_id() {
        let (fence, seen, bound_sid, fell_back) = run_codex_fork_bootstrap(false).await;
        assert!(seen.iter().any(|m| m == "thread/fork"));
        assert!(!seen.iter().any(|m| m == "thread/resume"));
        assert_eq!(fence.harness_session_id.as_deref(), Some("forked-thread-2"));
        assert_eq!(bound_sid.as_deref(), Some("forked-thread-2"));
        assert!(!fell_back);
    }

    #[tokio::test]
    async fn fork_session_falls_back_to_thread_start_when_unsupported() {
        let (fence, seen, bound_sid, fell_back) = run_codex_fork_bootstrap(true).await;
        assert!(seen.iter().any(|m| m == "thread/fork"));
        assert!(seen.iter().any(|m| m == "thread/start"));
        assert_eq!(fence.harness_session_id.as_deref(), Some("fresh-thread-3"));
        assert_eq!(bound_sid.as_deref(), Some("fresh-thread-3"));
        assert!(fell_back);
    }

    #[test]
    fn codex_btw_params_enforce_ephemeral_read_only_and_never_approval() {
        let req = crate::btw::BtwDriverRequest {
            btw_id: "btw-codex-1".into(),
            seat_id: "seat-1".into(),
            prompt: "Where is auth configured?".into(),
            canonical_cwd: "/tmp/repo".into(),
            model_slug: "gpt-5.4".into(),
            effort: Some("medium".into()),
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            source_session_id: Some("thread-parent".into()),
            claude_resume_at: None,
            port_base: 4301,
        };
        let disable_cfg = codex_btw_disable_mcp_config(&json!({
            "config": {
                "mcp_servers": {
                    "unity": { "command": "unity", "enabled": true },
                    "node_repl": { "command": "node_repl" },
                    "already_off": { "command": "off", "enabled": false }
                }
            }
        }))
        .unwrap()
        .expect("enabled MCP servers must be explicitly disabled");
        assert_eq!(disable_cfg.get("mcp_servers.unity.enabled"), Some(&json!(false)));
        assert_eq!(disable_cfg.get("mcp_servers.node_repl.enabled"), Some(&json!(false)));
        assert!(!disable_cfg.contains_key("mcp_servers.already_off.enabled"));
        assert!(codex_btw_disable_mcp_config(&json!({
            "config": { "mcp_servers": { "bad.dotted": { "enabled": true } } }
        }))
        .is_err());

        let fork = serde_json::to_value(build_codex_btw_thread_fork_params(
            &req,
            "thread-parent",
            Some(disable_cfg.clone()),
        ))
        .unwrap();
        assert_eq!(fork["threadId"], "thread-parent");
        assert_eq!(fork["ephemeral"], true);
        assert_eq!(fork["sandbox"], "read-only");
        assert_eq!(fork["approvalPolicy"], "never");
        assert_eq!(fork["excludeTurns"], true);
        assert_eq!(fork["config"]["mcp_servers.unity.enabled"], false);

        let start = serde_json::to_value(build_codex_btw_thread_start_params(
            &req,
            Some(disable_cfg),
        ))
        .unwrap();
        assert_eq!(start["ephemeral"], true);
        assert_eq!(start["sandbox"], "read-only");
        assert_eq!(start["approvalPolicy"], "never");
        assert_eq!(start["config"]["mcp_servers.node_repl.enabled"], false);

        let turn = serde_json::to_value(build_codex_btw_turn_start_params(&req, "thread-child"))
            .unwrap();
        assert_eq!(turn["threadId"], "thread-child");
        assert_eq!(turn["approvalPolicy"], "never");
        assert_eq!(
            turn["sandboxPolicy"],
            json!({ "type": "readOnly", "networkAccess": false })
        );

        let args = codex_btw_runtime_args(Path::new("/tmp/repo"));
        assert!(args.windows(2).any(|w| w == ["-c", "features.hooks=false"]));
        assert!(args.windows(2).any(|w| w == ["-c", "features.plugins=false"]));
        assert!(args
            .iter()
            .any(|arg| arg.starts_with("projects={") && arg.contains("trust_level=\"untrusted\"")));

        assert!(codex_btw_frame_matches(
            &json!({ "threadId": "t1", "turnId": "turn-1", "delta": "hi" }),
            "t1",
            Some("turn-1"),
        ));
        assert!(codex_btw_frame_matches(
            &json!({ "threadId": "t1", "turn": { "id": "turn-1", "status": "completed" } }),
            "t1",
            Some("turn-1"),
        ));
        assert!(!codex_btw_frame_matches(
            &json!({ "threadId": "t2", "turnId": "turn-1" }),
            "t1",
            Some("turn-1"),
        ));
        assert!(!codex_btw_frame_matches(
            &json!({ "threadId": "t1", "turnId": "turn-old" }),
            "t1",
            Some("turn-1"),
        ));
        assert!(!codex_btw_frame_matches(
            &json!({ "threadId": "t1" }),
            "t1",
            Some("turn-1"),
        ));
    }
}
