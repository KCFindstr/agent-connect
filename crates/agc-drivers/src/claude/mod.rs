//! Live native `ClaudeCodeDriver` speaking raw stdio `stream-json` over shared `transport.rs`.
//!
//! Resolves Sol R2/R3 findings:
//! - `P0.1`: Trusted binary discovery + full SHA-256 + supervised version probe + immutable plan.
//! - `P0.3`: Enforces pre-dispatch `initialize` + `mcp_status` Trust Oracle BEFORE `spawn_session`
//!   returns (and BEFORE any prompt can ever be written!), isolates Untrusted cwd, strict plugin
//!   allowlist in BOTH profiles (empty = ZERO plugins), and rechecks every `system:init`.
//! - `P0.4`: Requires live `PendingClaudeControlRequest` (never fabricates `allow`), enforces
//!   `NativeRequestId::Str`, validates `choice_id`, preserves multi-select arrays, restores `claimed`
//!   on write failure.
//! - `P1.1`, `P1.2`, `P1.3`, `P1.6`, `P1.7`, `P1.8`, `P1.16`, `P2.1`:
//!   Shared duplex transport (`spawn_with_duplex`), single immutable bound fence, explicit
//!   UUID-to-operation ledger + `expected_turn_id` verification, honest `SteerViaLead` relay only,
//!   correlated `InterruptSettled`, and draining PTY release.

pub mod wire;

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use agc_core::domain::{
    ApprovalMode, ChildAddressHandle, HarnessKind, SubagentInteractionTier, TrustProfile,
};
use agc_core::ids::NativeRequestId;
use agc_core::runtime::{SessionFence, ThreadScope};
use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, Mutex, Notify};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::discovery::{
    discover_binary, probe_cli_version, qualify_observed_schema_hash, validate_explicit_executable,
    verify_vendor_artifact_identity, ResolvedBinary, SemVer, VersionPolicy,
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
    spawn_ndjson_reader, teardown_supervised_transport, NdjsonWriterHandle, PendingRpcTable,
    FRAME_QUEUED, FRAME_WRITING,
};

use self::wire::{
    build_validated_claude_approval_reply, build_validated_claude_user_input_reply,
    claude_permission_mode_flag, compute_workspace_claude_trust_hash, normalize_claude_frame,
    prepare_verified_claude_trust_snapshot, quota_events_from_claude_get_usage,
    verify_pre_dispatch_controls_oracle, verify_untrusted_cwd_isolated, ClaudeControlBodyOut,
    ClaudeControlRequestOut, ClaudeInboundFrame, ClaudeNormalizerState, ClaudeUserInner,
    ClaudeUserMessageOut, ClaudeVerifiedSnapshot,
};

pub const CLAUDE_PINNED_VERSION: &str = "2.1.330";
pub const CLAUDE_SCHEMA_HASH: &str = "claude-stream-json-v2.1.330";
const CONTROL_TIMEOUT: Duration = Duration::from_secs(45);

/// Optional OS process ownership held by a live `ClaudeSession` (`None` in duplex replay tests).
pub struct ClaudeProcessHandle {
    pub child: SupervisedChild,
    pub tree_guard: ProcessTreeGuard,
    pub stderr_ring: StderrRing,
    pub stderr_task: JoinHandle<bool>,
    pub _verified_snapshot: Option<ClaudeVerifiedSnapshot>,
}

/// Pure-Rust `ClaudeCodeDriver` adapter implementing `AgentDriver`.
pub struct ClaudeCodeDriver {
    manifest: DriverManifest,
    version_policy: VersionPolicy,
    executable_override: Option<PathBuf>,
}

impl Default for ClaudeCodeDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl ClaudeCodeDriver {
    pub fn new() -> Self {
        Self {
            manifest: DriverManifest {
                driver_id: "claude-code-stream-json".to_string(),
                harness: HarnessKind::ClaudeCode,
                display_name: "Claude Code (Native Stream-JSON)".to_string(),
                pinned_cli_version: CLAUDE_PINNED_VERSION.to_string(),
                schema_hash: CLAUDE_SCHEMA_HASH.to_string(),
                executable_candidates_windows: vec![
                    r"%USERPROFILE%\.local\bin\claude.exe".to_string()
                ],
                executable_candidates_macos: vec![
                    "~/.local/bin/claude".to_string(),
                    "/usr/local/bin/claude".to_string(),
                ],
                executable_candidates_linux: vec![
                    "~/.local/bin/claude".to_string(),
                    "/usr/local/bin/claude".to_string(),
                ],
                capabilities: DriverCapabilities {
                    supports_structured_approvals: true,
                    supports_concurrent_approvals: true,
                    supports_turn_steer: true,
                    supports_mid_turn_prompt_steer: true,
                    supports_turn_interrupt: true,
                    supports_session_load: false,
                    supports_session_resume: true,
                    supports_native_slash_commands: true,
                    supports_pty_handoff: true,
                    supports_rate_limit_events: true,
                    default_subagent_tier: SubagentInteractionTier::SteerViaLead,
                },
            },
            version_policy: VersionPolicy {
                min_supported: SemVer::new(2, 1, 330),
                max_tested_minor: (2, 1),
                expected_schema_hash: CLAUDE_SCHEMA_HASH.to_string(),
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
            discover_binary(HarnessKind::ClaudeCode, &[])?
        };
        verify_vendor_artifact_identity(HarnessKind::ClaudeCode, None, &resolved)?;
        Ok(resolved)
    }

    /// Safe zero-token live probe that spawns `claude.exe -p --input-format stream-json`,
    /// runs `initialize` + `get_usage` control requests over shared `transport.rs`, and exits cleanly.
    pub async fn probe_live_handshake(&self) -> DriverResult<(Value, Value)> {
        let resolved = self.resolve_executable()?;
        let cwd = std::env::temp_dir();
        let args = vec![
            "-p".to_string(),
            "--input-format".to_string(),
            "stream-json".to_string(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--verbose".to_string(),
            "--permission-mode".to_string(),
            "manual".to_string(),
            "--permission-prompts".to_string(),
            "host".to_string(),
            "--safe-mode".to_string(),
            "--setting-sources".to_string(),
            String::new(),
            "--strict-mcp-config".to_string(),
            "--no-session-persistence".to_string(),
        ];

        let mut proc = spawn_supervised_stdio(
            "claude-probe".to_string(),
            &resolved.canonical_path,
            &args,
            &cwd,
            4991,
            &BTreeMap::new(),
        )?;

        let (writer, writer_task) = NdjsonWriterHandle::spawn(proc.stdin);
        let pending = PendingRpcTable::<String>::default();
        let pending_reader = pending.clone();
        let pending_close = pending.clone();

        let reader_task = spawn_ndjson_reader(
            proc.stdout,
            move |line| {
                let p = pending_reader.clone();
                async move {
                    if let Ok(ClaudeInboundFrame::ControlResponse { response }) =
                        serde_json::from_str::<ClaudeInboundFrame>(&line)
                    {
                        let res = if response.subtype == "success" {
                            Ok(response.response.unwrap_or(Value::Null))
                        } else {
                            Err(DriverError::Protocol(
                                response
                                    .error
                                    .unwrap_or_else(|| "claude control error".to_string()),
                            ))
                        };
                        p.resolve(&response.request_id, res).await;
                    }
                    Ok(())
                }
            },
            move |_| async move {
                pending_close.fail_all("claude probe closed").await;
            },
        );

        let init = send_claude_control(
            &writer,
            &pending,
            "probe-init".to_string(),
            ClaudeControlBodyOut::Initialize,
            false,
        )
        .await?;
        let usage = send_claude_control(
            &writer,
            &pending,
            "probe-usage".to_string(),
            ClaudeControlBodyOut::GetUsage,
            false,
        )
        .await?;

        let _ = proc
            .tree_guard
            .terminate_and_verify(&mut proc.child, None)
            .await;
        reader_task.abort();
        writer_task.abort();
        proc.stderr_task.abort();
        Ok((init, usage))
    }

    /// Duplex I/O seam driving the EXACT production `ClaudeSession` over any `AsyncRead`/`AsyncWrite`
    /// (used both by `spawn_session` and M0 duplex replay suites, `P1.16`).
    pub async fn spawn_with_duplex<R, W>(
        &self,
        request: DriverLaunchRequest,
        verified_cli_version: String,
        policy_revision: i64,
        stdout: R,
        stdin: W,
        process_handle: Option<ClaudeProcessHandle>,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (control_tx, control_rx) = mpsc::channel::<FencedDriverEvent>(128);
        let (delta_tx, delta_rx) = mpsc::channel::<FencedDriverEvent>(512);
        let pending_controls = PendingRpcTable::<String>::default();

        let initial_fence = SessionFence {
            connection_id: request.connection_id.clone(),
            seat_id: request.seat_id.clone(),
            daemon_epoch: request.daemon_epoch,
            conn_gen: request.conn_gen,
            harness_session_id: request
                .resume_binding
                .as_ref()
                .map(|r| r.harness_session_id.clone()),
        };
        let fence_shared = Arc::new(Mutex::new(initial_fence.clone()));

        let fault_pending = pending_controls.clone();
        let fault_control_tx = control_tx.clone();
        let fault_fence = Arc::clone(&fence_shared);
        let (writer, writer_task) =
            NdjsonWriterHandle::spawn_with_fault_hook(stdin, move |reason| {
                // P1.1: Fail RPC waiters AND independently emit session TransportFaulted!
                fault_pending.fail_all_detached(reason.clone());
                tokio::spawn(async move {
                    let f = fault_fence.lock().await.clone();
                    emit_fault_bounded(&fault_control_tx, f, reason, false).await;
                });
            });

        let mut approved_mcps = HashSet::new();
        approved_mcps.insert("agc_world".to_string());
        // Strict plugin allowlist: empty by default (ZERO plugins permitted); if `world_skill_dir`
        // is explicitly mounted via `--plugin-dir`, approve ONLY that directory's basename (`P0.3`, `P1.13`).
        let mut approved_plugins = HashSet::new();
        if let Some(ref skill_dir) = request.world_skill_dir {
            if let Some(name) = Path::new(skill_dir).file_name().and_then(|s| s.to_str()) {
                if !name.is_empty() {
                    approved_plugins.insert(name.to_string());
                }
            }
        }
        let normalizer = Arc::new(Mutex::new(ClaudeNormalizerState {
            trust_profile: request.trust_profile,
            expected_cwd: Some(request.canonical_cwd.clone()),
            expected_version: Some(CLAUDE_PINNED_VERSION.to_string()),
            expected_permission_mode: Some(
                claude_permission_mode_flag(request.approval_mode).to_string(),
            ),
            approved_mcp_servers: approved_mcps.clone(),
            approved_plugins: approved_plugins.clone(),
            policy_revision,
            model_slug: request.model_slug.clone(),
            ..Default::default()
        }));

        // Atomic bind gate (`P1.3`): stages pre-bind reader events until bootstrap finishes.
        let bind_gate = Arc::new(Mutex::new((false, Vec::<(bool, FencedDriverEvent)>::new())));
        let turn_settled_notify = Arc::new(Notify::new());

        let process_shared = Arc::new(Mutex::new(process_handle));
        let reader_pending = pending_controls.clone();
        let reader_pending_close = pending_controls.clone();
        let reader_norm = Arc::clone(&normalizer);
        let reader_fence = Arc::clone(&fence_shared);
        let reader_fence_close = Arc::clone(&fence_shared);
        let reader_bind_gate = Arc::clone(&bind_gate);
        let reader_control_tx = control_tx.clone();
        let reader_control_tx_close = control_tx.clone();
        let reader_delta_tx = delta_tx.clone();
        let reader_writer_abort = writer.clone();
        let reader_writer_close = writer.clone();
        let reader_process_kill = Arc::clone(&process_shared);
        let reader_turn_settled = Arc::clone(&turn_settled_notify);
        let reader_stderr = process_shared
            .lock()
            .await
            .as_ref()
            .map(|p| p.stderr_ring.clone());

        let reader_task = spawn_ndjson_reader(
            stdout,
            move |line| {
                let pending = reader_pending.clone();
                let norm_arc = Arc::clone(&reader_norm);
                let fence_arc = Arc::clone(&reader_fence);
                let gate_arc = Arc::clone(&reader_bind_gate);
                let c_tx = reader_control_tx.clone();
                let d_tx = reader_delta_tx.clone();
                let w_abort = reader_writer_abort.clone();
                let proc_kill = Arc::clone(&reader_process_kill);
                let settled_n = Arc::clone(&reader_turn_settled);
                async move {
                    let frame = match serde_json::from_str::<ClaudeInboundFrame>(&line) {
                        Ok(f) => f,
                        Err(err) => {
                            // P0.3: Malformed `system:init` frames MUST FAIL CLOSED (close writer + kill tree)!
                            if let Ok(raw) = serde_json::from_str::<Value>(&line) {
                                if raw.get("type").and_then(Value::as_str) == Some("system")
                                    && raw.get("subtype").and_then(Value::as_str) == Some("init")
                                {
                                    w_abort.close();
                                    let fence_snap = fence_arc.lock().await.clone();
                                    if let Some(handle) = proc_kill.lock().await.as_mut() {
                                        let _ = handle
                                            .tree_guard
                                            .terminate_and_verify(
                                                &mut handle.child,
                                                Some(fence_snap),
                                            )
                                            .await;
                                        handle.stderr_task.abort();
                                    }
                                    return Err(DriverError::VerificationFailed(
                                        "malformed Claude system:init frame rejected fail-closed"
                                            .into(),
                                    ));
                                }
                            }
                            // Never log raw malformed frame text (`P0.7`).
                            tracing::debug!(
                                bytes = line.len(),
                                col = err.column(),
                                "ignoring unparseable claude stream-json frame"
                            );
                            return Ok(());
                        }
                    };
                    if let ClaudeInboundFrame::ControlResponse { response } = frame {
                        let res = if response.subtype == "success" {
                            Ok(response.response.unwrap_or(Value::Null))
                        } else {
                            Err(DriverError::Protocol(
                                "claude control request failed".into(),
                            ))
                        };
                        pending.resolve(&response.request_id, res).await;
                        return Ok(());
                    }

                    let is_result = matches!(frame, ClaudeInboundFrame::Result(_));
                    let fence_snap = fence_arc.lock().await.clone();
                    let normalized = {
                        let mut norm = norm_arc.lock().await;
                        normalize_claude_frame(&fence_snap, &mut norm, frame)
                    };
                    if is_result {
                        settled_n.notify_waiters();
                    }
                    match normalized {
                        Ok(events) => {
                            let mut to_emit = Vec::new();
                            {
                                let mut gate = gate_arc.lock().await;
                                if !gate.0 {
                                    for item in events {
                                        if gate.1.len() < 256 {
                                            gate.1.push(item);
                                        }
                                    }
                                } else {
                                    to_emit = events;
                                }
                            }
                            for (is_ctrl, ev) in to_emit {
                                emit_fenced_event(&c_tx, &d_tx, is_ctrl, ev).await?;
                            }
                            Ok(())
                        }
                        Err(oracle_err) => {
                            // P0.3: On live post-init drift, immediately close writer AND kill child tree!
                            w_abort.close();
                            if let Some(handle) = proc_kill.lock().await.as_mut() {
                                let _ = handle
                                    .tree_guard
                                    .terminate_and_verify(&mut handle.child, Some(fence_snap))
                                    .await;
                                handle.stderr_task.abort();
                            }
                            Err(oracle_err)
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
                            "claude stdout closed".to_string()
                        } else {
                            format!("claude exited: {}", tail.trim())
                        }
                    }
                };
                reader_pending_close.fail_all(&reason).await;
                let fence_snap = reader_fence_close.lock().await.clone();
                emit_fault_bounded(&reader_control_tx_close, fence_snap, reason, false).await;
            },
        );

        let next_ctrl_id = Arc::new(AtomicU64::new(1));

        // 1. Pre-dispatch zero-token controls: `initialize` + `mcp_status` + oracle (`P0.3`, `P2.1`).
        // Route EVERY bootstrap failure through unified `teardown_supervised_transport` so no child
        // process tree can ever leak on control-RPC error or oracle drift!
        let bootstrap_res: DriverResult<(Value, Value)> = async {
            let init_id = format!("ctrl_{}", next_ctrl_id.fetch_add(1, Ordering::Relaxed));
            let init_resp = send_claude_control(
                &writer,
                &pending_controls,
                init_id,
                ClaudeControlBodyOut::Initialize,
                false,
            )
            .await?;

            let mcp_id = format!("ctrl_{}", next_ctrl_id.fetch_add(1, Ordering::Relaxed));
            let mcp_resp = send_claude_control(
                &writer,
                &pending_controls,
                mcp_id,
                ClaudeControlBodyOut::McpStatus,
                false,
            )
            .await?;

            verify_pre_dispatch_controls_oracle(
                request.trust_profile,
                claude_permission_mode_flag(request.approval_mode),
                &approved_mcps,
                &approved_plugins,
                &init_resp,
                &mcp_resp,
            )?;

            Ok((init_resp, mcp_resp))
        }
        .await;

        let (init_resp, _mcp_resp) = match bootstrap_res {
            Ok(pair) => pair,
            Err(err) => {
                let mut proc_guard = process_shared.lock().await;
                let handle = proc_guard.take();
                let (mut child_opt, guard_opt, stderr_opt) = match handle {
                    Some(h) => (Some(h.child), Some(h.tree_guard), Some(h.stderr_task)),
                    None => (None, None, None),
                };
                let _ = teardown_supervised_transport(
                    &writer,
                    &pending_controls,
                    "claude bootstrap aborted",
                    Some(reader_task),
                    Some(writer_task),
                    child_opt.as_mut(),
                    guard_opt.as_ref(),
                    stderr_opt,
                    Some(initial_fence),
                )
                .await;
                return Err(err);
            }
        };

        // P1.3: NEVER substitute `connection_id` for a missing provider session ID!
        // Use only verified provider session identity from `resume_binding` or `initialize`.
        let verified_session_id = request
            .resume_binding
            .as_ref()
            .map(|r| r.harness_session_id.clone())
            .or_else(|| {
                init_resp
                    .get("session_id")
                    .or_else(|| init_resp.get("sessionId"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            });
        let immutable_fence = SessionFence {
            harness_session_id: verified_session_id.clone(),
            ..initial_fence
        };
        *fence_shared.lock().await = immutable_fence.clone();

        let observed_version = init_resp
            .get("claude_code_version")
            .and_then(Value::as_str)
            .unwrap_or(&verified_cli_version)
            .to_string();

        {
            let mut norm = normalizer.lock().await;
            norm.pre_dispatch_verified = true;
            norm.observed_session_id = verified_session_id.clone();
            // If provider already gave an authoritative session_id (or resume_binding), mark
            // initial_init_verified and emit SessionBound now; otherwise wait for real `system:init`.
            norm.initial_init_verified = verified_session_id.is_some();
        }

        // Atomically open bind_gate and emit SessionBound (if bound) + command catalog BEFORE
        // flushing any staged early frames (`P1.3`).
        let staged = {
            let mut gate = bind_gate.lock().await;
            if let Some(ref sid) = verified_session_id {
                emit_fenced_event(
                    &control_tx,
                    &delta_tx,
                    true,
                    FencedDriverEvent {
                        fence: immutable_fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::SessionBound {
                            harness_session_id: sid.clone(),
                            cli_version: observed_version,
                            canonical_cwd: request.canonical_cwd.clone(),
                            policy_revision,
                        },
                    },
                )
                .await?;
            }
            if let Some(cmds) = init_resp.get("commands").and_then(Value::as_array) {
                let slash_names: Vec<String> = cmds
                    .iter()
                    .filter_map(|c| {
                        c.get("name")
                            .and_then(Value::as_str)
                            .or_else(|| c.as_str())
                            .map(String::from)
                    })
                    .collect();
                if !slash_names.is_empty() {
                    let entries = self::wire::build_claude_command_catalog(&slash_names, &[], &[]);
                    let _ = emit_fenced_event(
                        &control_tx,
                        &delta_tx,
                        true,
                        FencedDriverEvent {
                            fence: immutable_fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: EventOrigin::LiveTurn,
                            emitted_at: Utc::now(),
                            event: DriverEvent::CommandCatalogDiscovered { entries },
                        },
                    )
                    .await;
                }
            }
            gate.0 = true;
            std::mem::take(&mut gate.1)
        };
        for (is_ctrl, mut ev) in staged {
            ev.fence = immutable_fence.clone();
            let _ = emit_fenced_event(&control_tx, &delta_tx, is_ctrl, ev).await;
        }

        // 2. Zero-token `get_usage` quota read (best-effort).
        let usage_id = format!("ctrl_{}", next_ctrl_id.fetch_add(1, Ordering::Relaxed));
        if let Ok(usage_resp) = send_claude_control(
            &writer,
            &pending_controls,
            usage_id,
            ClaudeControlBodyOut::GetUsage,
            false,
        )
        .await
        {
            for ev in quota_events_from_claude_get_usage(&immutable_fence, &usage_resp, Utc::now())
            {
                let _ = emit_fenced_event(&control_tx, &delta_tx, true, ev).await;
            }
        }

        let session = ClaudeSession {
            fence: immutable_fence,
            writer,
            pending_controls,
            normalizer,
            turn_dispatch_lock: Arc::new(Mutex::new(())),
            next_ctrl_id,
            control_tx,
            delta_tx,
            turn_settled_notify,
            process_handle: process_shared,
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

/// Constructs exact Two-Profile launch argv for `claude.exe 2.1.330` (§3.6, `P0.3`).
pub fn build_claude_launch_args(request: &DriverLaunchRequest) -> Vec<String> {
    build_claude_launch_args_with_snapshot(request, None)
}

/// Constructs hardened Two-Profile launch argv backed by an optional hash-verified read-only
/// configuration snapshot (`P0.3`) so Claude NEVER re-opens mutable workspace `.claude/` or
/// `.mcp.json` files independently after verification!
pub fn build_claude_launch_args_with_snapshot(
    request: &DriverLaunchRequest,
    snapshot: Option<&ClaudeVerifiedSnapshot>,
) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        "--input-format".to_string(),
        "stream-json".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
        "--include-partial-messages".to_string(),
        "--forward-subagent-text".to_string(),
        "--replay-user-messages".to_string(),
        "--permission-mode".to_string(),
        claude_permission_mode_flag(request.approval_mode).to_string(),
        "--permission-prompts".to_string(),
        "host".to_string(),
    ];

    if request.approval_mode == ApprovalMode::FullControl {
        args.push("--allow-dangerously-skip-permissions".to_string());
    }

    if !request.model_slug.is_empty() {
        args.push("--model".to_string());
        args.push(request.model_slug.clone());
    }

    match request.trust_profile {
        TrustProfile::Untrusted => {
            // P0.3: `--safe-mode` + empty `--setting-sources ""` + `--strict-mcp-config` disables
            // ALL ambient user/project plugins, hooks, CLAUDE.md, skills, and MCP servers!
            args.push("--safe-mode".to_string());
            args.push("--setting-sources".to_string());
            args.push(String::new());
            args.push("--strict-mcp-config".to_string());
            if let Some(mcp_cfg) = &request.mcp_config_path {
                args.push("--mcp-config".to_string());
                args.push(mcp_cfg.clone());
            }
        }
        TrustProfile::UserTrusted => {
            // P0.3: NEVER let Claude independently re-read mutable `project,local` workspace files!
            // Pass empty `--setting-sources ""` and load strictly from the hash-verified read-only
            // snapshot files (`--settings` + `--strict-mcp-config --mcp-config`)!
            args.push("--setting-sources".to_string());
            args.push(String::new());
            args.push("--strict-mcp-config".to_string());
            if let Some(snap) = snapshot {
                if let Some(settings_path) = &snap.settings_path {
                    args.push("--settings".to_string());
                    args.push(settings_path.to_string_lossy().into_owned());
                }
                if let Some(mcp_path) = &snap.mcp_config_path {
                    args.push("--mcp-config".to_string());
                    args.push(mcp_path.to_string_lossy().into_owned());
                }
            } else if let Some(mcp_cfg) = &request.mcp_config_path {
                args.push("--mcp-config".to_string());
                args.push(mcp_cfg.clone());
            }
        }
    }

    if let Some(skill_dir) = &request.world_skill_dir {
        args.push("--plugin-dir".to_string());
        args.push(skill_dir.clone());
        let prompt_file = Path::new(skill_dir).join("world_prompt.txt");
        if prompt_file.is_file() {
            args.push("--append-system-prompt-file".to_string());
            args.push(prompt_file.to_string_lossy().into_owned());
        }
    }

    if let Some(resume) = &request.resume_binding {
        args.push("--resume".to_string());
        args.push(resume.harness_session_id.clone());
    }

    args
}

#[async_trait]
impl AgentDriver for ClaudeCodeDriver {
    fn manifest(&self) -> &DriverManifest {
        &self.manifest
    }

    async fn probe_compatibility(&self) -> DriverResult<SchemaCompatibility> {
        let resolved = self.resolve_executable()?;
        let banner = probe_cli_version(&resolved).await?;
        let observed_schema = qualify_observed_schema_hash(HarnessKind::ClaudeCode, &banner);
        Ok(self.version_policy.evaluate(&banner, &observed_schema))
    }

    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan> {
        let resolved = self.resolve_executable()?;
        let banner = probe_cli_version(&resolved).await?;
        let observed_schema = qualify_observed_schema_hash(HarnessKind::ClaudeCode, &banner);
        let compat = self.version_policy.evaluate(&banner, &observed_schema);
        let (cli_version, schema_hash) = match compat {
            SchemaCompatibility::Verified {
                cli_version,
                schema_hash,
            } => (cli_version, schema_hash),
            SchemaCompatibility::ReadOnlyDrift {
                cli_version,
                reason,
            } => {
                return Err(DriverError::SchemaDrift {
                    cli_version,
                    reason,
                });
            }
            SchemaCompatibility::Refused { reason, .. } => {
                return Err(DriverError::VerificationFailed(reason));
            }
        };

        // Two-Profile Trust Matrix validation (`P0.3`, §3.6, Gate G7).
        match request.trust_profile {
            TrustProfile::Untrusted => {
                verify_untrusted_cwd_isolated(Path::new(&request.canonical_cwd))?;
            }
            TrustProfile::UserTrusted => {
                let expected_hash =
                    request
                        .approved_trust_settings_hash
                        .as_deref()
                        .ok_or_else(|| {
                            DriverError::VerificationFailed(
                                "UserTrusted profile requires approved_trust_settings_hash".into(),
                            )
                        })?;
                let actual_hash =
                    compute_workspace_claude_trust_hash(Path::new(&request.canonical_cwd))?;
                if actual_hash != expected_hash {
                    return Err(DriverError::VerificationFailed(format!(
                        "workspace Claude hooks/MCP hash drifted (expected `{expected_hash}`, observed `{actual_hash}`) — revert to Untrusted for review"
                    )));
                }
            }
        }

        if let Some(resume) = &request.resume_binding {
            if resume.canonical_cwd != request.canonical_cwd {
                return Err(DriverError::VerificationFailed(format!(
                    "Claude --resume canonical_cwd mismatch: expected `{}`, got `{}`",
                    resume.canonical_cwd, request.canonical_cwd
                )));
            }
            if let Some(expected_hash) = &request.approved_trust_settings_hash {
                if &resume.trust_settings_hash != expected_hash {
                    return Err(DriverError::VerificationFailed(
                        "Claude --resume trust hash mismatch".into(),
                    ));
                }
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

    async fn spawn_session(
        &self,
        plan: VerifiedLaunchPlan,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)> {
        plan.verify_for_driver(&self.manifest.driver_id)?;
        // P0.3: Verify workspace trust AND materialize immutable read-only verified snapshots for
        // `UserTrusted` so Claude NEVER re-opens mutable workspace files independently after check!
        let cwd = PathBuf::from(&plan.request.canonical_cwd);
        let verified_snapshot = match plan.request.trust_profile {
            TrustProfile::Untrusted => {
                verify_untrusted_cwd_isolated(&cwd)?;
                None
            }
            TrustProfile::UserTrusted => {
                let expected = plan
                    .request
                    .approved_trust_settings_hash
                    .as_deref()
                    .ok_or_else(|| {
                        DriverError::VerificationFailed(
                            "UserTrusted profile requires approved_trust_settings_hash".into(),
                        )
                    })?;
                let snap = prepare_verified_claude_trust_snapshot(
                    &cwd,
                    expected,
                    plan.request.mcp_config_path.as_deref().map(Path::new),
                )?;
                Some(snap)
            }
        };
        let args =
            build_claude_launch_args_with_snapshot(&plan.request, verified_snapshot.as_ref());
        let proc = spawn_supervised_stdio(
            plan.request.connection_id.clone(),
            &PathBuf::from(&plan.executable_path),
            &args,
            &cwd,
            plan.request.port_base,
            &plan.request.env_allowlist,
        )?;

        let handle = ClaudeProcessHandle {
            child: proc.child,
            tree_guard: proc.tree_guard,
            stderr_ring: proc.stderr_ring,
            stderr_task: proc.stderr_task,
            _verified_snapshot: verified_snapshot,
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

struct ClaudeSession {
    fence: SessionFence,
    writer: NdjsonWriterHandle,
    pending_controls: PendingRpcTable<String>,
    normalizer: Arc<Mutex<ClaudeNormalizerState>>,
    /// Serializes `StartTurn` admission against `InterruptTurn` so a new turn cannot race
    /// between target check and interrupt write (`P1.2`).
    turn_dispatch_lock: Arc<Mutex<()>>,
    next_ctrl_id: Arc<AtomicU64>,
    control_tx: mpsc::Sender<FencedDriverEvent>,
    delta_tx: mpsc::Sender<FencedDriverEvent>,
    turn_settled_notify: Arc<Notify>,
    process_handle: Arc<Mutex<Option<ClaudeProcessHandle>>>,
    reader_task: JoinHandle<()>,
    writer_task: JoinHandle<()>,
}

impl ClaudeSession {
    fn next_request_id(&self) -> String {
        format!("ctrl_{}", self.next_ctrl_id.fetch_add(1, Ordering::Relaxed))
    }
}

#[async_trait]
impl DriverSession for ClaudeSession {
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
                // Pre-dispatch barrier: refuse prompt if oracle hasn't cleared (`P0.3`).
                if !self.normalizer.lock().await.pre_dispatch_verified {
                    return Err(DriverError::VerificationFailed(
                        "cannot dispatch prompt before Claude pre-dispatch Trust Oracle passes"
                            .into(),
                    ));
                }
                let mut prefix = String::new();
                match (&target_thread, &child_handle) {
                    (_, Some(ChildAddressHandle::ParentRelayOnly { tool_use_id })) => {
                        prefix.push_str(&format!(
                            "[Guild Master steer for subagent `{tool_use_id}`]: "
                        ));
                    }
                    (_, Some(ChildAddressHandle::ClaudeTeammate { .. })) => {
                        return Err(DriverError::Unsupported(
                            "direct Claude Agent Teams teammate transport is not yet wired; use SteerViaLead"
                                .into(),
                        ));
                    }
                    _ => {}
                }
                let literal = compose_literal_prompt(&prompt_text, attributed_context.as_deref());
                let content = if prefix.is_empty() {
                    literal
                } else {
                    format!("{prefix}{literal}")
                };

                // P1.2 + P1.8: Serialize StartTurn admission under `turn_dispatch_lock`!
                let _turn_guard = self.turn_dispatch_lock.lock().await;
                let msg_uuid = Uuid::new_v4().to_string();
                {
                    let mut norm = self.normalizer.lock().await;
                    if let Some(existing) = &norm.active_human_turn_uuid {
                        return Err(DriverError::Protocol(format!(
                            "Claude lead turn `{existing}` already active; use SteerTurn or wait for Result"
                        )));
                    }
                    norm.in_flight_human_uuids
                        .insert(msg_uuid.clone(), client_request_id.clone());
                    norm.acknowledged_human_uuids.insert(msg_uuid.clone());
                    norm.active_human_turn_uuid = Some(msg_uuid.clone());
                    norm.human_turn_started_on_wire = false;
                }

                if let Err(err) = self
                    .writer
                    .send_json(&ClaudeUserMessageOut {
                        kind: "user",
                        message: ClaudeUserInner {
                            role: "user",
                            content: json!(content),
                        },
                        parent_tool_use_id: None,
                        uuid: msg_uuid.clone(),
                    })
                    .await
                {
                    let mut norm = self.normalizer.lock().await;
                    norm.in_flight_human_uuids.remove(&msg_uuid);
                    norm.acknowledged_human_uuids.remove(&msg_uuid);
                    if norm.active_human_turn_uuid.as_deref() == Some(&msg_uuid) {
                        norm.active_human_turn_uuid = None;
                    }
                    return Err(err);
                }

                emit_fenced_event(
                    &self.control_tx,
                    &self.delta_tx,
                    true,
                    FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::TurnAcknowledged {
                            client_request_id: Some(client_request_id),
                            turn_id: msg_uuid,
                            queued: false,
                        },
                    },
                )
                .await?;
            }
            DriverRequest::SteerTurn {
                client_request_id,
                expected_turn_id,
                input_text,
                child_handle,
                ..
            } => {
                // Validate expected_turn_id against active human turn (`P1.8`).
                {
                    let norm = self.normalizer.lock().await;
                    if norm.active_human_turn_uuid.as_deref() != Some(expected_turn_id.as_str()) {
                        return Err(DriverError::StaleTurn {
                            expected: expected_turn_id,
                            active: norm.active_human_turn_uuid.clone(),
                        });
                    }
                }
                // P1.15: Apply `compose_literal_prompt` on steer paths too!
                let literal_steer = compose_literal_prompt(&input_text, None);
                let steer_text = match child_handle {
                    Some(ChildAddressHandle::ParentRelayOnly { tool_use_id }) => {
                        format!("[Steer subagent `{tool_use_id}`]: {literal_steer}")
                    }
                    _ => literal_steer,
                };
                let msg_uuid = Uuid::new_v4().to_string();
                self.normalizer
                    .lock()
                    .await
                    .in_flight_human_uuids
                    .insert(msg_uuid.clone(), client_request_id);
                if let Err(err) = self
                    .writer
                    .send_json(&ClaudeUserMessageOut {
                        kind: "user",
                        message: ClaudeUserInner {
                            role: "user",
                            content: json!(steer_text),
                        },
                        parent_tool_use_id: None,
                        uuid: msg_uuid.clone(),
                    })
                    .await
                {
                    self.normalizer
                        .lock()
                        .await
                        .in_flight_human_uuids
                        .remove(&msg_uuid);
                    return Err(err);
                }
            }
            DriverRequest::InterruptTurn {
                correlation_id,
                turn_id,
                target_thread,
                ..
            } => {
                // P1.6: Reject unsupported child-scope interrupts instead of interrupting the Lead!
                if !matches!(target_thread, ThreadScope::Lead) {
                    return Err(DriverError::Unsupported(
                        "Claude Code does not support direct child-thread interrupts; cancel via Lead"
                            .into(),
                    ));
                }
                // P1.2: Serialize stop target verification + interrupt dispatch under `turn_dispatch_lock`
                // so no new turn can slip in between checking `active_human_turn_uuid` and writing Interrupt!
                let _turn_guard = self.turn_dispatch_lock.lock().await;
                let target_active_uuid = {
                    let mut norm = self.normalizer.lock().await;
                    if let Some(ref requested_tid) = turn_id {
                        if norm.active_human_turn_uuid.as_deref() != Some(requested_tid.as_str()) {
                            return Err(DriverError::StaleTurn {
                                expected: requested_tid.clone(),
                                active: norm.active_human_turn_uuid.clone(),
                            });
                        }
                    }
                    // P0.4: Revoke ALL pending control requests atomically before sending interrupt.
                    norm.revoke_all_pending_requests();
                    norm.active_human_turn_uuid.clone()
                };

                let rpc_res = send_claude_control(
                    &self.writer,
                    &self.pending_controls,
                    self.next_request_id(),
                    ClaudeControlBodyOut::Interrupt,
                    false,
                )
                .await;

                // P1.2: Wait for native `Result` settlement and propagate the ACTUAL observed outcome!
                let outcome = match rpc_res {
                    Err(err) => TurnOutcome::Failed {
                        error_message: err.to_string(),
                    },
                    Ok(_) => match target_active_uuid {
                        None => TurnOutcome::Interrupted,
                        Some(target_uuid) => {
                            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                            loop {
                                let notified = self.turn_settled_notify.notified();
                                tokio::pin!(notified);
                                notified.as_mut().enable();
                                {
                                    let norm = self.normalizer.lock().await;
                                    if let Some((settled_id, settled_outcome)) =
                                        &norm.last_settled_turn
                                    {
                                        if settled_id == &target_uuid {
                                            break settled_outcome.clone();
                                        }
                                    }
                                    if norm.active_human_turn_uuid.as_deref()
                                        != Some(target_uuid.as_str())
                                    {
                                        break TurnOutcome::Interrupted;
                                    }
                                }
                                let rem =
                                    deadline.saturating_duration_since(tokio::time::Instant::now());
                                if rem.is_zero()
                                    || tokio::time::timeout(rem, notified).await.is_err()
                                {
                                    break TurnOutcome::Failed {
                                        error_message:
                                            "timed out awaiting Claude native Result after interrupt"
                                                .into(),
                                    };
                                }
                            }
                        }
                    },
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
                                turn_id,
                                outcome,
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
                "claude:model" | "/model" => {
                    send_claude_control(
                        &self.writer,
                        &self.pending_controls,
                        self.next_request_id(),
                        ClaudeControlBodyOut::SetModel {
                            model: args.trim().to_string(),
                        },
                        false,
                    )
                    .await?;
                }
                "claude:usage" | "/usage" => {
                    let usage_resp = send_claude_control(
                        &self.writer,
                        &self.pending_controls,
                        self.next_request_id(),
                        ClaudeControlBodyOut::GetUsage,
                        false,
                    )
                    .await?;
                    for ev in
                        quota_events_from_claude_get_usage(&self.fence, &usage_resp, Utc::now())
                    {
                        let _ = emit_fenced_event(&self.control_tx, &self.delta_tx, true, ev).await;
                    }
                }
                "claude:stop" | "/stop" => {
                    send_claude_control(
                        &self.writer,
                        &self.pending_controls,
                        self.next_request_id(),
                        ClaudeControlBodyOut::Interrupt,
                        false,
                    )
                    .await?;
                }
                other => {
                    return Err(DriverError::Unsupported(format!(
                        "unsupported Claude MappedRpc `{other}` (req {client_request_id})"
                    )));
                }
            },
            DriverRequest::ResolveApproval {
                native_request_id,
                choice_id,
                choice,
            } => {
                // Claude control requests use string IDs ONLY (`P0.4`).
                let NativeRequestId::Str { ref value } = native_request_id else {
                    return Err(DriverError::InvalidApprovalChoice(
                        "Claude control requests require string NativeRequestId".into(),
                    ));
                };
                let (reply, revoked_flag, expires_at) = {
                    let mut norm = self.normalizer.lock().await;
                    let expired = norm
                        .pending_control_requests
                        .get(&native_request_id)
                        .map(|p| Utc::now() > p.expires_at)
                        .unwrap_or(false);
                    if expired {
                        if let Some(p) = norm.pending_control_requests.remove(&native_request_id) {
                            p.revoked.store(true, Ordering::Release);
                        }
                        return Err(DriverError::ApprovalRejected(
                            "Claude approval request expired".into(),
                        ));
                    }
                    let pending = norm
                        .pending_control_requests
                        .get_mut(&native_request_id)
                        .ok_or_else(|| {
                            DriverError::ApprovalRejected(format!(
                                "no live pending Claude control request `{value}`"
                            ))
                        })?;
                    if pending.claimed {
                        return Err(DriverError::ApprovalRejected(
                            "Claude approval request already claimed".into(),
                        ));
                    }
                    let r = build_validated_claude_approval_reply(
                        value.clone(),
                        pending,
                        choice_id.as_deref(),
                        choice,
                    )?;
                    pending.claimed = true;
                    (r, Arc::clone(&pending.revoked), pending.expires_at)
                };

                // RAII cancellation-safe claim guard (`P0.4`): restores `claimed = false` ONLY if
                // cancelled BEFORE `FRAME_WRITING` (`write_all` started)!
                let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
                let mut claim_guard = ClaudeClaimGuard {
                    normalizer: Arc::clone(&self.normalizer),
                    id: Some(native_request_id.clone()),
                    write_state: Arc::clone(&write_state),
                };

                // Authorize AT THE WRITER BOUNDARY against lock-free revocation + expiry (`P0.4`)!
                let write_res = self
                    .writer
                    .send_json_authorized_tracked(&reply, Arc::clone(&write_state), move || {
                        if revoked_flag.load(Ordering::Acquire) {
                            return Err(DriverError::ApprovalRejected(
                                "Claude approval invalidated before OS pipe write".into(),
                            ));
                        }
                        if Utc::now() > expires_at {
                            return Err(DriverError::ApprovalRejected(
                                "Claude approval expired before OS pipe write".into(),
                            ));
                        }
                        Ok(())
                    })
                    .await;
                let mut norm = self.normalizer.lock().await;
                match write_res {
                    Ok(()) => {
                        claim_guard.disarm();
                        if let Some(p) = norm.pending_control_requests.remove(&native_request_id) {
                            p.revoked.store(true, Ordering::Release);
                        }
                    }
                    Err(err) => {
                        claim_guard.disarm();
                        // P0.4: Fence indeterminate delivery whenever `FRAME_WRITING` started OR Timeout!
                        let write_started = write_state.load(Ordering::Acquire) == FRAME_WRITING;
                        if !write_started && !matches!(err, DriverError::Timeout(_)) {
                            if let Some(p) =
                                norm.pending_control_requests.get_mut(&native_request_id)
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
                let NativeRequestId::Str { ref value } = native_request_id else {
                    return Err(DriverError::InvalidApprovalChoice(
                        "Claude AskUserQuestion requires string NativeRequestId".into(),
                    ));
                };
                let (reply, revoked_flag, expires_at) = {
                    let mut norm = self.normalizer.lock().await;
                    let expired = norm
                        .pending_control_requests
                        .get(&native_request_id)
                        .map(|p| Utc::now() > p.expires_at)
                        .unwrap_or(false);
                    if expired {
                        if let Some(p) = norm.pending_control_requests.remove(&native_request_id) {
                            p.revoked.store(true, Ordering::Release);
                        }
                        return Err(DriverError::ApprovalRejected(
                            "Claude AskUserQuestion expired".into(),
                        ));
                    }
                    let pending = norm
                        .pending_control_requests
                        .get_mut(&native_request_id)
                        .ok_or_else(|| {
                            DriverError::ApprovalRejected(format!(
                                "no live pending Claude AskUserQuestion `{value}`"
                            ))
                        })?;
                    if pending.claimed {
                        return Err(DriverError::ApprovalRejected(
                            "Claude AskUserQuestion already claimed".into(),
                        ));
                    }
                    let r =
                        build_validated_claude_user_input_reply(value.clone(), pending, answers)?;
                    pending.claimed = true;
                    (r, Arc::clone(&pending.revoked), pending.expires_at)
                };

                let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
                let mut claim_guard = ClaudeClaimGuard {
                    normalizer: Arc::clone(&self.normalizer),
                    id: Some(native_request_id.clone()),
                    write_state: Arc::clone(&write_state),
                };

                let write_res = self
                    .writer
                    .send_json_authorized_tracked(&reply, Arc::clone(&write_state), move || {
                        if revoked_flag.load(Ordering::Acquire) {
                            return Err(DriverError::ApprovalRejected(
                                "Claude AskUserQuestion invalidated before OS pipe write".into(),
                            ));
                        }
                        if Utc::now() > expires_at {
                            return Err(DriverError::ApprovalRejected(
                                "Claude AskUserQuestion expired before OS pipe write".into(),
                            ));
                        }
                        Ok(())
                    })
                    .await;
                let mut norm = self.normalizer.lock().await;
                match write_res {
                    Ok(()) => {
                        claim_guard.disarm();
                        if let Some(p) = norm.pending_control_requests.remove(&native_request_id) {
                            p.revoked.store(true, Ordering::Release);
                        }
                    }
                    Err(err) => {
                        claim_guard.disarm();
                        // P0.4: Fence indeterminate delivery whenever `FRAME_WRITING` started OR Timeout!
                        let write_started = write_state.load(Ordering::Acquire) == FRAME_WRITING;
                        if !write_started && !matches!(err, DriverError::Timeout(_)) {
                            if let Some(p) =
                                norm.pending_control_requests.get_mut(&native_request_id)
                            {
                                p.claimed = false;
                            }
                        }
                        return Err(err);
                    }
                }
            }
            DriverRequest::SetApprovalMode { approval_mode } => {
                send_claude_control(
                    &self.writer,
                    &self.pending_controls,
                    self.next_request_id(),
                    ClaudeControlBodyOut::SetPermissionMode {
                        mode: claude_permission_mode_flag(approval_mode).to_string(),
                    },
                    false,
                )
                .await?;
            }
            DriverRequest::ReconcileHistory {
                correlation_id,
                scope,
            } => {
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
                            outcome: ReconcileOutcome::UnresolvedIndeterminate {
                                reason:
                                    "Claude Code requires explicit user decision on crash recovery"
                                        .to_string(),
                            },
                        },
                    },
                )
                .await?;
            }
            DriverRequest::Shutdown => {
                self.writer.enter_draining();
                let _ = send_claude_control(
                    &self.writer,
                    &self.pending_controls,
                    self.next_request_id(),
                    ClaudeControlBodyOut::Interrupt,
                    true,
                )
                .await;
            }
        }
        Ok(())
    }

    async fn release_for_pty(&self) -> DriverResult<SessionReleaseReceipt> {
        self.writer.enter_draining();
        let was_active = self
            .normalizer
            .lock()
            .await
            .active_human_turn_uuid
            .is_some();
        let interrupt_ok = send_claude_control(
            &self.writer,
            &self.pending_controls,
            self.next_request_id(),
            ClaudeControlBodyOut::Interrupt,
            true,
        )
        .await
        .is_ok();
        let settled_idle = if !was_active {
            true
        } else {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            loop {
                let notified = self.turn_settled_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self
                    .normalizer
                    .lock()
                    .await
                    .active_human_turn_uuid
                    .is_none()
                {
                    break true;
                }
                let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                if rem.is_zero() || tokio::time::timeout(rem, notified).await.is_err() {
                    break false;
                }
            }
        };
        // P1.7: Only certify same_session_resumable after verified idle settlement + tree release
        // + real provider session ID!
        let observed_sid = self
            .normalizer
            .lock()
            .await
            .observed_session_id
            .clone()
            .or_else(|| self.fence.harness_session_id.clone());
        let proof = self.kill_process_tree().await?;
        Ok(SessionReleaseReceipt {
            connection_id: self.fence.connection_id.clone(),
            harness_session_id: observed_sid.clone(),
            fence: Some(self.fence.clone()),
            same_session_resumable: interrupt_ok
                && settled_idle
                && proof.verified_dead
                && observed_sid.is_some(),
            released_at: Utc::now(),
        })
    }

    async fn kill_process_tree(&self) -> DriverResult<ProcessTreeTerminationProof> {
        self.writer.close();
        self.normalizer.lock().await.revoke_all_pending_requests();
        self.pending_controls.fail_all("session killed").await;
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

struct ClaudeClaimGuard {
    normalizer: Arc<Mutex<ClaudeNormalizerState>>,
    id: Option<NativeRequestId>,
    write_state: Arc<AtomicU8>,
}

impl ClaudeClaimGuard {
    fn disarm(&mut self) {
        self.id = None;
    }
}

impl Drop for ClaudeClaimGuard {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            // P0.4: Only reopen `claimed = false` if definitively cancelled BEFORE `FRAME_WRITING`!
            if !cancel_frame_if_not_writing(&self.write_state) {
                return;
            }
            if let Ok(mut norm) = self.normalizer.try_lock() {
                if let Some(p) = norm.pending_control_requests.get_mut(&id) {
                    p.claimed = false;
                }
            } else {
                let norm = Arc::clone(&self.normalizer);
                tokio::spawn(async move {
                    if let Some(p) = norm.lock().await.pending_control_requests.get_mut(&id) {
                        p.claimed = false;
                    }
                });
            }
        }
    }
}

async fn send_claude_control(
    writer: &NdjsonWriterHandle,
    pending: &PendingRpcTable<String>,
    request_id: String,
    body: ClaudeControlBodyOut,
    allow_while_draining: bool,
) -> DriverResult<Value> {
    call_rpc_with_timeout(
        writer,
        pending,
        request_id.clone(),
        &ClaudeControlRequestOut {
            kind: "control_request",
            request_id,
            request: body,
        },
        CONTROL_TIMEOUT,
        allow_while_draining,
        "claude.control_request",
    )
    .await
}
