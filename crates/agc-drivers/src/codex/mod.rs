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
//!   & `/codex:skill`, and `agc_world` MCP config wiring.

pub mod wire;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use agc_core::commands::{
    CommandArgSchema, CommandAvailability, CommandEntry, CommandExecClass, CommandSchedulingPolicy,
    CommandSource,
};
use agc_core::domain::{ApprovalMode, ChildAddressHandle, HarnessKind, SubagentInteractionTier};
use agc_core::ids::NativeRequestId;
use agc_core::runtime::{SessionFence, ThreadScope};
use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, Mutex, Notify};
use tokio::task::JoinHandle;

use crate::discovery::{
    discover_binary, probe_cli_version, qualify_observed_schema_hash, validate_explicit_executable,
    verify_native_executable_magic, verify_vendor_artifact_identity, ResolvedBinary, SemVer,
    VersionPolicy,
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
    spawn_ndjson_reader, teardown_supervised_transport, NdjsonWriterHandle, PendingRpcTable,
    FRAME_QUEUED, FRAME_WRITING,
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
        let (control_tx, control_rx) = mpsc::channel(128);
        let (delta_tx, delta_rx) = mpsc::channel(512);
        let base_fence = SessionFence {
            connection_id: request.connection_id.clone(),
            seat_id: request.seat_id.clone(),
            daemon_epoch: request.daemon_epoch,
            conn_gen: request.conn_gen,
            harness_session_id: None,
        };
        let fence_shared = Arc::new(Mutex::new(base_fence.clone()));

        let pending_rpcs = PendingRpcTable::<CodexRequestId>::default();
        let fault_pending = pending_rpcs.clone();
        let fault_control_tx = control_tx.clone();
        let fault_fence = Arc::clone(&fence_shared);
        let (writer, writer_task) =
            NdjsonWriterHandle::spawn_with_fault_hook(stdin, move |reason| {
                // P1.1: Fail RPC waiters AND independently emit session TransportFaulted!
                fault_pending.fail_all_detached(reason.clone());
                tokio::spawn(async move {
                    let f = fault_fence.lock().await.clone();
                    emit_fault_bounded(&fault_control_tx, f, reason, true).await;
                });
            });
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
        let bind_gate = Arc::new(Mutex::new((false, Vec::<(bool, FencedDriverEvent)>::new())));
        // P1.5: Per-thread provisional ack gate staging early `turn/started` & `turn/completed`
        // notifications until `TurnAcknowledged` is published!
        let pending_ack_gate = Arc::new(Mutex::new(HashMap::<
            String,
            Vec<(bool, FencedDriverEvent)>,
        >::new()));

        let reader_pending = pending_rpcs.clone();
        let reader_pending_close = pending_rpcs.clone();
        let reader_norm = Arc::clone(&normalizer);
        let reader_fence = Arc::clone(&fence_shared);
        let reader_fence_close = Arc::clone(&fence_shared);
        let reader_control_tx = control_tx.clone();
        let reader_control_tx_close = control_tx.clone();
        let reader_delta_tx = delta_tx.clone();
        let reader_closed_threads = Arc::clone(&closed_threads);
        let reader_closed_notify = Arc::clone(&thread_closed_notify);
        let reader_turn_started = Arc::clone(&turn_started_notify);
        let reader_turn_settled = Arc::clone(&turn_settled_notify);
        let reader_bind_gate = Arc::clone(&bind_gate);
        let reader_ack_gate = Arc::clone(&pending_ack_gate);
        let reader_stderr = process_handle.as_ref().map(|p| p.stderr_ring.clone());
        let reader_writer_close = writer.clone();

        let reader_task = spawn_ndjson_reader(
            stdout,
            move |line| {
                let pending = reader_pending.clone();
                let norm_arc = Arc::clone(&reader_norm);
                let fence_arc = Arc::clone(&reader_fence);
                let c_tx = reader_control_tx.clone();
                let d_tx = reader_delta_tx.clone();
                let closed_set = Arc::clone(&reader_closed_threads);
                let closed_n = Arc::clone(&reader_closed_notify);
                let started_n = Arc::clone(&reader_turn_started);
                let settled_n = Arc::clone(&reader_turn_settled);
                let gate = Arc::clone(&reader_bind_gate);
                let ack_gate = Arc::clone(&reader_ack_gate);
                async move {
                    let frame = match serde_json::from_str::<CodexInboundFrame>(&line) {
                        Ok(f) => f,
                        Err(err) => {
                            // Never log raw frame text (`P0.7`).
                            tracing::debug!(
                                bytes = line.len(),
                                col = err.column(),
                                "ignoring unparseable codex jsonl frame"
                            );
                            return Ok(());
                        }
                    };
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
                    let fence_snap = fence_arc.lock().await.clone();
                    // Mutate normalizer state FIRST before waking any waiters (`P1.5`)!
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
                    // Single ordered bind gate (`P1.3`): no live event can overtake `SessionBound`.
                    {
                        let mut g = gate.lock().await;
                        if !g.0 {
                            if g.1.len() < 128 {
                                g.1.extend(events);
                            }
                            return Ok(());
                        }
                    }
                    // P1.5: Stage early turn notifications while `turn/start` ack is in-flight!
                    if let Some(ref tid) = frame_tid {
                        let mut ag = ack_gate.lock().await;
                        if let Some(staged) = ag.get_mut(tid) {
                            if staged.len() < 128 {
                                staged.extend(events);
                            }
                            return Ok(());
                        }
                    }
                    for (is_ctrl, ev) in events {
                        emit_fenced_event(&c_tx, &d_tx, is_ctrl, ev).await?;
                    }
                    Ok(())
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
                reader_pending_close.fail_all(&reason).await;
                let fence_snap = reader_fence_close.lock().await.clone();
                emit_fault_bounded(&reader_control_tx_close, fence_snap, reason, true).await;
            },
        );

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

            // 3. Build verified `agc_world` MCP thread config if supplied (`P1.13`).
            let thread_config = load_agc_world_codex_config(request.mcp_config_path.as_deref())?;

            // 4. Start or resume root thread (`P0.6`).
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
                            developer_instructions: None,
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
                let (mut child_opt, guard_opt, stderr_opt) = match process_handle {
                    Some(h) => (Some(h.child), Some(h.tree_guard), Some(h.stderr_task)),
                    None => (None, None, None),
                };
                let _ = teardown_supervised_transport(
                    &writer,
                    &pending_rpcs,
                    "codex bootstrap aborted",
                    Some(reader_task),
                    Some(writer_task),
                    child_opt.as_mut(),
                    guard_opt.as_ref(),
                    stderr_opt,
                    Some(base_fence),
                )
                .await;
                return Err(err);
            }
        };

        // Bind ONCE from authoritative provider identity and flush staged frames in ONE ordered
        // transition while holding `bind_gate` so live events can NEVER overtake `SessionBound` (`P1.3`).
        let bound_fence = SessionFence {
            harness_session_id: Some(thread_id.clone()),
            ..base_fence
        };
        *fence_shared.lock().await = bound_fence.clone();
        normalizer.lock().await.root_thread_id = Some(thread_id.clone());

        // Route post-handshake publication errors through shared teardown (`P2.1`)!
        let publish_res: DriverResult<()> = async {
            let mut g = bind_gate.lock().await;
            emit_fenced_event(
                &control_tx,
                &delta_tx,
                true,
                FencedDriverEvent {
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
                },
            )
            .await?;

            emit_fenced_event(
                &control_tx,
                &delta_tx,
                true,
                FencedDriverEvent {
                    fence: bound_fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::CommandCatalogDiscovered {
                        entries: default_codex_commands(),
                    },
                },
            )
            .await?;

            let buffered: Vec<_> = g.1.drain(..).collect();
            for (is_ctrl, mut ev) in buffered {
                ev.fence = bound_fence.clone();
                emit_fenced_event(&control_tx, &delta_tx, is_ctrl, ev).await?;
            }
            g.0 = true;
            Ok(())
        }
        .await;
        if let Err(err) = publish_res {
            let (mut child_opt, guard_opt, stderr_opt) = match process_handle {
                Some(h) => (Some(h.child), Some(h.tree_guard), Some(h.stderr_task)),
                None => (None, None, None),
            };
            let _ = teardown_supervised_transport(
                &writer,
                &pending_rpcs,
                "codex bind publication aborted",
                Some(reader_task),
                Some(writer_task),
                child_opt.as_mut(),
                guard_opt.as_ref(),
                stderr_opt,
                Some(bound_fence),
            )
            .await;
            return Err(err);
        }

        // 5. Optional zero-token account & rate-limit reads (best-effort).
        let rl_id = CodexRequestId::Int(next_id.fetch_add(1, Ordering::Relaxed));
        if let Ok(rl_val) = call_rpc_with_timeout(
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
            if let Ok(envelope) = serde_json::from_value::<CodexRateLimitsEnvelope>(rl_val) {
                let events = {
                    let mut norm = normalizer.lock().await;
                    let acct = norm.account_id.clone();
                    quota_events_from_codex_stateful(
                        &bound_fence,
                        acct.as_deref(),
                        &envelope,
                        Utc::now(),
                        &mut norm.bucket_exhausted,
                    )
                };
                for ev in events {
                    let _ = emit_fenced_event(&control_tx, &delta_tx, true, ev).await;
                }
            }
        }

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
            closed_threads,
            thread_closed_notify,
            turn_started_notify,
            turn_settled_notify,
            process_handle: Arc::new(Mutex::new(process_handle)),
            reader_task,
            writer_task,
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
            "shell_environment_policy.exclude=[\"AGC_*\"]".to_string(),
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
    /// Per-thread provisional event staging so early notifications never precede `TurnAcknowledged` (`P1.5`).
    pending_ack_gate: Arc<Mutex<HashMap<String, Vec<(bool, FencedDriverEvent)>>>>,
    writer: NdjsonWriterHandle,
    pending_rpcs: PendingRpcTable<CodexRequestId>,
    normalizer: Arc<Mutex<CodexNormalizerState>>,
    next_id: Arc<AtomicI64>,
    control_tx: mpsc::Sender<FencedDriverEvent>,
    delta_tx: mpsc::Sender<FencedDriverEvent>,
    closed_threads: Arc<Mutex<std::collections::HashSet<String>>>,
    thread_closed_notify: Arc<Notify>,
    turn_started_notify: Arc<Notify>,
    turn_settled_notify: Arc<Notify>,
    process_handle: Arc<Mutex<Option<CodexProcessHandle>>>,
    reader_task: JoinHandle<()>,
    writer_task: JoinHandle<()>,
}

impl CodexSession {
    fn next_rpc_id(&self) -> CodexRequestId {
        CodexRequestId::Int(self.next_id.fetch_add(1, Ordering::Relaxed))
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

                // Register provisional turn state + ack-ordering gate BEFORE writing (`P1.5`).
                self.normalizer
                    .lock()
                    .await
                    .queued_turn_by_thread
                    .insert(target_tid.clone(), client_request_id.clone());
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
                        self.normalizer
                            .lock()
                            .await
                            .queued_turn_by_thread
                            .remove(&target_tid);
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
                    // P1.5: Never resurrect a turn if an early `turn/completed` already settled it!
                    let already_settled = norm
                        .settled_turns
                        .contains(&(target_tid.clone(), turn_id.clone()));
                    if already_settled {
                        norm.queued_turn_by_thread.remove(&target_tid);
                        norm.active_turn_by_thread.remove(&target_tid);
                    } else if queued {
                        if norm
                            .active_turn_by_thread
                            .get(&target_tid)
                            .map(String::as_str)
                            != Some(turn_id.as_str())
                        {
                            norm.queued_turn_by_thread
                                .insert(target_tid.clone(), turn_id.clone());
                        }
                    } else {
                        norm.queued_turn_by_thread.remove(&target_tid);
                        norm.active_turn_by_thread
                            .insert(target_tid.clone(), turn_id.clone());
                    }
                }
                // P1.5: Publish `TurnAcknowledged` and flush any early staged notifications in ONE
                // ordered transition while holding `pending_ack_gate`!
                let mut ag = self.pending_ack_gate.lock().await;
                let staged = ag.remove(&target_tid).unwrap_or_default();
                emit_fenced_event(
                    &self.control_tx,
                    &self.delta_tx,
                    true,
                    FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: target_thread,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::TurnAcknowledged {
                            client_request_id: Some(client_request_id),
                            turn_id,
                            queued,
                        },
                    },
                )
                .await?;
                for (is_ctrl, ev) in staged {
                    emit_fenced_event(&self.control_tx, &self.delta_tx, is_ctrl, ev).await?;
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
                    let is_queued = self
                        .normalizer
                        .lock()
                        .await
                        .queued_turn_by_thread
                        .contains_key(&target_tid);
                    if is_queued {
                        let _ = tokio::time::timeout(Duration::from_secs(2), started_waiter).await;
                    }
                    let norm = self.normalizer.lock().await;
                    turn_id
                        .or_else(|| norm.active_turn_by_thread.get(&target_tid).cloned())
                        .or_else(|| norm.queued_turn_by_thread.get(&target_tid).cloned())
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
                    let id = self.next_rpc_id();
                    call_rpc_with_timeout(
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
                    .await?;
                }
                "codex:compact" | "/compact" => {
                    let id = self.next_rpc_id();
                    call_rpc_with_timeout(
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
                    .await?;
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
                    let any_queued = !self
                        .normalizer
                        .lock()
                        .await
                        .queued_turn_by_thread
                        .is_empty();
                    if any_queued {
                        let _ = tokio::time::timeout(Duration::from_secs(2), started_waiter).await;
                    }
                    let threads_to_settle: Vec<(String, String)> = {
                        let norm = self.normalizer.lock().await;
                        let mut all_threads = vec![self.root_thread_id.clone()];
                        all_threads.extend(norm.collect_descendants(&self.root_thread_id));
                        all_threads
                            .into_iter()
                            .filter_map(|t| {
                                norm.active_turn_by_thread
                                    .get(&t)
                                    .cloned()
                                    .or_else(|| norm.queued_turn_by_thread.get(&t).cloned())
                                    .map(|turn_id| (t, turn_id))
                            })
                            .collect()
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
        self.writer.close();
        self.normalizer.lock().await.revoke_all_pending_requests();
        self.pending_rpcs.fail_all("session killed").await;
        self.reader_task.abort();
        self.writer_task.abort();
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

fn load_agc_world_codex_config(
    mcp_config_path: Option<&str>,
) -> DriverResult<Option<HashMap<String, Value>>> {
    let Some(path) = mcp_config_path else {
        return Ok(None);
    };
    let meta = std::fs::symlink_metadata(Path::new(path)).map_err(|err| {
        DriverError::VerificationFailed(format!("failed inspecting Codex MCP config: {err}"))
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 256 * 1024 {
        return Err(DriverError::VerificationFailed(
            "Codex MCP config must be a regular non-symlink file <= 256 KiB".into(),
        ));
    }
    let text = std::fs::read_to_string(path).map_err(|err| {
        DriverError::VerificationFailed(format!("failed reading Codex MCP config: {err}"))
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
        if name != "agc_world" {
            return Err(DriverError::VerificationFailed(format!(
                "undeclared MCP server `{name}` in Codex MCP config (only `agc_world` is permitted)"
            )));
        }
    }
    let Some(world_entry) = servers.get("agc_world").cloned() else {
        return Ok(None);
    };
    let cmd = world_entry
        .get("command")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            DriverError::VerificationFailed("Codex `agc_world` MCP entry missing `command`".into())
        })?;
    let cmd_path = Path::new(cmd);
    if !cmd_path.is_absolute() || crate::discovery::is_windows_script_shim(cmd_path) {
        return Err(DriverError::VerificationFailed(
            "Codex `agc_world` MCP command must be an absolute non-shim executable path".into(),
        ));
    }
    if cmd_path.exists() {
        verify_native_executable_magic(cmd_path)?;
    }
    let mut cfg = HashMap::new();
    cfg.insert(
        "mcp_servers".to_string(),
        json!({ "agc_world": world_entry }),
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
