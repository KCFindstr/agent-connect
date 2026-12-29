//! Live native `ClaudeCodeDriver` speaking raw stdio `stream-json` over shared `transport.rs`.
//!
//! Resolves Sol R2/R3 findings:
//! - `P0.1`: Trusted binary discovery + full SHA-256 + supervised version probe + immutable plan.
//! - `P0.3`: Enforces pre-dispatch `initialize` + `mcp_status` Trust Oracle BEFORE `spawn_session`
//!   returns, isolates untrusted workspaces, and rechecks the session on every `system:init`.
//! - `P0.4`: Requires live `PendingClaudeControlRequest` (never fabricates `allow`), enforces
//!   `NativeRequestId::Str`, validates `choice_id`, preserves multi-select arrays, restores `claimed`
//!   on write failure.
//! - `P1.1`, `P1.2`, `P1.3`, `P1.6`, `P1.7`, `P1.8`, `P1.16`, `P2.1`:
//!   Shared duplex transport (`spawn_with_duplex`), single immutable bound fence, explicit
//!   UUID-to-operation ledger + `expected_turn_id` verification, honest `SteerViaLead` relay only,
//!   and correlated `InterruptSettled`.

mod catalog;
pub(crate) mod transcript;
pub mod wire;

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use acr_core::domain::{
    ApprovalMode, ChildAddressHandle, HarnessKind, SubagentInteractionTier, TrustProfile,
};
use acr_core::error::RejectionCode;
use acr_core::ids::{NativeRequestId, RedactedSecret};
use acr_core::runtime::{SessionFence, ThreadScope};
use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, watch, Mutex, Notify};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::discovery::{
    discover_binary_with_options, validate_executable, verify_vendor_artifact_identity,
    DiscoveryOptions, ResolvedBinary, SemVer, VersionPolicy,
};
use crate::manifest::{DriverCapabilities, DriverManifest};
use crate::ndjson::compose_literal_prompt;
use crate::process::{
    spawn_supervised_stdio_with_policy, ProcessTreeGuard, StderrRing, SupervisedChild,
};
use crate::protocol::{
    derive_launch_policy_revision, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest,
    DriverResult, EventOrigin, FencedDriverEvent, ProcessTreeTerminationProof, ReconcileOutcome,
    TurnOutcome, VerifiedLaunchPlan,
};
use crate::trait_def::{AgentDriver, DriverDeltaSender, DriverEventChannels, DriverSession};
use crate::transport::{
    call_rpc_with_timeout, cancel_frame_if_not_writing, emit_fault_bounded, emit_fenced_event,
    spawn_ndjson_reader, spawn_ndjson_reader_cancellable, teardown_supervised_transport,
    AbortOnDrop, BoundedEventPublisher, NdjsonWriterHandle, PendingRpcTable, ProvisionalAckBuffer,
    TryPushBatchErr, FRAME_QUEUED, FRAME_WRITING,
};

use self::wire::{
    build_claude_context_metrics, build_validated_claude_approval_reply,
    build_validated_claude_user_input_reply, claude_permission_mode_flag, normalize_claude_frame,
    parse_claude_context_usage, verify_pre_dispatch_controls_oracle, world_server_matches,
    ClaudeControlBodyOut, ClaudeControlRequestOut, ClaudeInboundFrame, ClaudeNormalizerState,
    ClaudeUserInner, ClaudeUserMessageOut, ClaudeVerifiedSnapshot,
};

pub const CLAUDE_PINNED_VERSION: &str = "2.1.346";
pub const CLAUDE_SCHEMA_HASH: &str = "claude-stream-json-v2.1.346";
const CONTROL_TIMEOUT: Duration = Duration::from_secs(45);
const CONTEXT_USAGE_TIMEOUT: Duration = Duration::from_secs(3);
/// Flag settings that ask Claude Code to stream readable thinking summaries.
const CLAUDE_THINKING_SETTINGS: &str = r#"{"showThinkingSummaries":true}"#;

/// Provider credentials Claude Code always reads from its inherited environment: direct API key,
/// gateway token, Microsoft Foundry key and OAuth token. When one is set, Claude Code must strip
/// them from its Bash, hook, and MCP subprocesses.
const CLAUDE_CREDENTIAL_ENV_KEYS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
];
/// Cloud credentials that are only Claude Code's when its provider switch is on, so ordinary
/// AWS / GCP shell credentials do not turn on the scrub for an OAuth session.
const CLAUDE_PROVIDER_SWITCHED_CREDENTIAL_ENV_KEYS: &[(&str, &[&str])] = &[
    (
        "CLAUDE_CODE_USE_BEDROCK",
        &[
            "AWS_SECRET_ACCESS_KEY",
            "AWS_SESSION_TOKEN",
            "AWS_BEARER_TOKEN_BEDROCK",
        ],
    ),
    (
        "CLAUDE_CODE_USE_VERTEX",
        &["GOOGLE_APPLICATION_CREDENTIALS"],
    ),
];
/// Newer models get Claude Code's to-do tools only when the session asks for them. The live task
/// list is built from their calls.
const CLAUDE_TODO_TOOLS_ENV: &str = "CLAUDE_CODE_ENABLE_TODO_TOOLS";
/// Claude Code removes provider credentials from the environment of every subprocess it spawns.
const CLAUDE_SUBPROCESS_ENV_SCRUB: &str = "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB";

/// Accepts a `CLAUDE_CONFIG_DIR` value only when it is an absolute path. A relative one would
/// resolve against each process's own working directory, so the CLI and the daemon would disagree.
fn valid_claude_config_dir(value: &std::ffi::OsStr) -> Option<PathBuf> {
    let path = PathBuf::from(value);
    (!path.as_os_str().is_empty() && path.is_absolute()).then_some(path)
}

/// The Claude Code config dir every launch and transcript lookup agrees on: an explicit
/// configured override (if absolute), then an absolute `CLAUDE_CONFIG_DIR`, otherwise
/// `<OS account home>/.claude`.
pub(crate) fn resolve_claude_config_dir() -> Option<PathBuf> {
    resolve_claude_config_dir_with_override(None)
}

pub(crate) fn resolve_claude_config_dir_with_override(
    override_dir: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(dir) = override_dir.and_then(|p| valid_claude_config_dir(p.as_os_str())) {
        return Some(dir);
    }
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .as_deref()
        .and_then(valid_claude_config_dir)
        .or_else(|| crate::home::os_home_dir().map(|home| home.join(".claude")))
}

/// The harness extras every Claude Code launch forces. Host provider variables (`ANTHROPIC_*`,
/// Bedrock, Vertex, Foundry) are already inherited by default, so this only adds:
/// - `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` whenever a provider credential is set and non-empty
///   (or always when `claude.scrubSecrets = "always"`), so Claude Code's own Bash, hook and MCP
///   subprocesses never see it;
/// - an absolute `CLAUDE_CONFIG_DIR` (configured override or host env), so the CLI reads the same
///   config dir every launch and transcript lookup agree on. A relative one is never forwarded.
///
/// `lookup` reads the child's effective environment (see [`collect_claude_provider_env_for`]).
#[cfg(test)]
pub(crate) fn collect_claude_provider_env_from<F>(lookup: F) -> BTreeMap<String, RedactedSecret>
where
    F: Fn(&str) -> Option<String>,
{
    collect_claude_provider_env_from_with_settings(
        lookup,
        None,
        crate::runtime_settings::ClaudeScrubSecrets::Auto,
    )
}

pub(crate) fn collect_claude_provider_env_from_with_settings<F>(
    lookup: F,
    config_dir_override: Option<&Path>,
    scrub_secrets: crate::runtime_settings::ClaudeScrubSecrets,
) -> BTreeMap<String, RedactedSecret>
where
    F: Fn(&str) -> Option<String>,
{
    let mut env = BTreeMap::new();
    if let Some(dir) = config_dir_override.and_then(|p| valid_claude_config_dir(p.as_os_str())) {
        let s = dir.to_string_lossy().into_owned();
        if !s.contains('\0') {
            env.insert("CLAUDE_CONFIG_DIR".to_string(), RedactedSecret::new(s));
        }
    } else if let Some(dir) = lookup("CLAUDE_CONFIG_DIR") {
        if !dir.contains('\0') && valid_claude_config_dir(dir.as_ref()).is_some() {
            env.insert("CLAUDE_CONFIG_DIR".to_string(), RedactedSecret::new(dir));
        }
    }
    let is_set = |key: &str| lookup(key).is_some_and(|value| !value.is_empty());
    let is_truthy = |key: &str| {
        lookup(key).is_some_and(|v| {
            let v = v.trim();
            v == "1" || v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("yes")
        })
    };
    let has_credentials = CLAUDE_CREDENTIAL_ENV_KEYS.iter().any(|key| is_set(key))
        || CLAUDE_PROVIDER_SWITCHED_CREDENTIAL_ENV_KEYS
            .iter()
            .any(|(switch, keys)| is_truthy(switch) && keys.iter().any(|key| is_set(key)));
    if has_credentials || scrub_secrets == crate::runtime_settings::ClaudeScrubSecrets::Always {
        env.insert(
            CLAUDE_SUBPROCESS_ENV_SCRUB.to_string(),
            RedactedSecret::new("1"),
        );
    }
    env
}

/// The harness extras for a launch with per-seat `overrides`, judged from the deduplicated
/// environment the child really gets, so a seat value (in whichever spelling wins on Windows)
/// decides exactly as it does for the CLI. Seats cannot set `CLAUDE_CONFIG_DIR`, so the one
/// forwarded is always the daemon's, which [`resolve_claude_config_dir`] reads too.
fn collect_claude_provider_env_for_with_settings(
    overrides: &BTreeMap<String, RedactedSecret>,
    settings: &crate::runtime_settings::DriverRuntimeSettings,
) -> BTreeMap<String, RedactedSecret> {
    let effective = crate::process::build_sanitized_env_with_policy(0, overrides, &settings.process);
    collect_claude_provider_env_from_with_settings(
        |key| crate::process::child_env_value(&effective, key).map(str::to_owned),
        settings.config_dir_for(HarnessKind::ClaudeCode),
        settings.claude.scrub_secrets,
    )
}

#[cfg(test)]
fn claude_session_env(
    request: &DriverLaunchRequest,
) -> (
    BTreeMap<String, RedactedSecret>,
    BTreeMap<String, RedactedSecret>,
) {
    claude_session_env_with_settings(
        request,
        &crate::runtime_settings::DriverRuntimeSettingsHandle::default(),
    )
}

/// The session's per-seat env plus the provider env it forwards, shared by `preview_launch` and
/// `spawn_session` so the preview lists exactly the variable names the session receives.
fn claude_session_env_with_settings(
    request: &DriverLaunchRequest,
    runtime_settings: &crate::runtime_settings::DriverRuntimeSettingsHandle,
) -> (
    BTreeMap<String, RedactedSecret>,
    BTreeMap<String, RedactedSecret>,
) {
    let snap = runtime_settings.snapshot();
    let mut environment =
        runtime_settings.merged_env_overrides(HarnessKind::ClaudeCode, &request.env_allowlist);
    if snap.claude.file_checkpoints {
        environment.insert(
            "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING".into(),
            RedactedSecret::new("1"),
        );
    }
    let inherited = crate::process::build_sanitized_env_with_policy(0, &environment, &snap.process);
    if crate::process::child_env_value(&inherited, CLAUDE_TODO_TOOLS_ENV).is_none() {
        environment.insert(CLAUDE_TODO_TOOLS_ENV.into(), RedactedSecret::new("1"));
    }
    let claude_env = collect_claude_provider_env_for_with_settings(&environment, &snap);
    (environment, claude_env)
}

fn should_probe_claude_usage(
    usage_requested: bool,
    status: Option<&Value>,
    anthropic_base_url: Option<&str>,
) -> bool {
    if !usage_requested && status.is_none() {
        return false;
    }
    if let Some(base_url) = anthropic_base_url {
        let trimmed = base_url.trim().trim_end_matches('/');
        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("https://api.anthropic.com") {
            return false;
        }
    }
    if let Some(status) = status {
        if status
            .get("authMethod")
            .and_then(Value::as_str)
            .is_some_and(|method| method.eq_ignore_ascii_case("api_key"))
        {
            return false;
        }
        let has_subscription = status
            .get("subscriptionType")
            .and_then(Value::as_str)
            .is_some_and(|sub| !sub.trim().is_empty());
        if !has_subscription {
            return false;
        }
    }
    true
}

/// Optional OS process ownership held by a live `ClaudeSession` (`None` in duplex replay tests).
pub struct ClaudeProcessHandle {
    pub child: SupervisedChild,
    pub tree_guard: ProcessTreeGuard,
    pub stderr_ring: StderrRing,
    pub stderr_task: JoinHandle<bool>,
    pub verified_snapshot: Option<ClaudeVerifiedSnapshot>,
}

/// Pure-Rust `ClaudeCodeDriver` adapter implementing `AgentDriver`.
pub struct ClaudeCodeDriver {
    manifest: DriverManifest,
    version_policy: VersionPolicy,
    live_probe: crate::health::LiveProbeCache,
    executable_override: Option<PathBuf>,
    peer_read_access: Option<crate::peer_access::PeerReadAccessRegistry>,
    runtime_settings: crate::runtime_settings::DriverRuntimeSettingsHandle,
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
                prediction: Some(crate::prediction::PredictionMode::NativePush),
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
                    supports_rate_limit_events: true,
                    default_subagent_tier: SubagentInteractionTier::SteerViaLead,
                },
            },
            version_policy: VersionPolicy {
                min_supported: SemVer::new(2, 1, 340),
            },
            executable_override: None,
            live_probe: Default::default(),
            peer_read_access: None,
            runtime_settings: crate::runtime_settings::DriverRuntimeSettingsHandle::default(),
        }
    }

    pub fn with_executable_override(mut self, path: PathBuf) -> Self {
        self.executable_override = Some(path);
        self
    }

    pub fn with_peer_read_access(
        mut self,
        registry: crate::peer_access::PeerReadAccessRegistry,
    ) -> Self {
        self.peer_read_access = Some(registry);
        self
    }

    pub fn with_runtime_settings(
        mut self,
        settings: crate::runtime_settings::DriverRuntimeSettingsHandle,
    ) -> Self {
        self.runtime_settings = settings;
        self
    }

    fn resolve_executable(&self) -> DriverResult<ResolvedBinary> {
        let snap = self.runtime_settings.snapshot();
        let common = snap.common_for(HarnessKind::ClaudeCode);
        let resolved = if let Some(overridden) = &self.executable_override {
            validate_executable(overridden)?
        } else {
            discover_binary_with_options(
                HarnessKind::ClaudeCode,
                &[],
                &DiscoveryOptions {
                    order: common.discovery_order,
                    search_dirs: common.search_dirs,
                },
            )?
        };
        verify_vendor_artifact_identity(HarnessKind::ClaudeCode, None, &resolved)?;
        Ok(resolved)
    }

    /// Initializes the installed CLI in an empty temporary home without sending a model turn.
    pub async fn probe_live_handshake(&self) -> DriverResult<(Value, Value)> {
        let resolved = self.resolve_executable()?;
        let (init, usage, _) = self.probe_at(&resolved, true, false).await?;
        Ok((init, usage))
    }

    fn probe(&self) -> crate::health::HarnessProbe<'_> {
        let probe_timeout = self
            .runtime_settings
            .snapshot()
            .common_for(HarnessKind::ClaudeCode)
            .probe_timeout;
        crate::health::HarnessProbe {
            manifest: &self.manifest,
            policy: &self.version_policy,
            cache: &self.live_probe,
            probe_timeout,
        }
    }

    async fn probe_at(
        &self,
        resolved: &ResolvedBinary,
        isolated: bool,
        usage_requested: bool,
    ) -> DriverResult<(Value, Value, crate::health::ProbeDetails)> {
        let workspace = crate::health::ProbeWorkspace::new()?;
        let cwd = &workspace.0;
        let snap = self.runtime_settings.snapshot();
        let cli_env = if isolated {
            BTreeMap::new()
        } else {
            self.runtime_settings.load_cli_env(HarnessKind::ClaudeCode)
        };
        let claude_env = if isolated {
            BTreeMap::new()
        } else {
            collect_claude_provider_env_for_with_settings(&cli_env, &snap)
        };
        // Both probe kinds inherit the host's `ANTHROPIC_BASE_URL` (or configured CLI env), so a
        // 3P endpoint skips the subscription usage request either way.
        let anthropic_base_url = cli_env
            .get("ANTHROPIC_BASE_URL")
            .map(|s| s.expose_secret().to_owned())
            .or_else(|| std::env::var("ANTHROPIC_BASE_URL").ok());
        let auth_args = ["auth", "status", "--json"];
        let verified_status = if !isolated {
            let status = crate::health::read_probe_json_with_env_and_policy(
                resolved,
                cwd,
                &auth_args,
                Duration::from_secs(5),
                &cli_env,
                &claude_env,
                &snap.process,
            )
            .await;
            match status
                .as_ref()
                .and_then(|value| value.get("loggedIn"))
                .and_then(Value::as_bool)
            {
                Some(true) => status,
                Some(false) => return Err(DriverError::AuthRequired),
                None if usage_requested => return Err(DriverError::Closed),
                None => None,
            }
        } else {
            None
        };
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
            "--setting-sources".to_string(),
            if isolated {
                String::new()
            } else {
                "user".to_string()
            },
            "--settings".to_string(),
            r#"{"disableAllHooks":true}"#.to_string(),
            "--strict-mcp-config".to_string(),
            "--no-session-persistence".to_string(),
        ];

        let mut proc = if isolated {
            crate::process::spawn_isolated_handshake(
                "claude-probe".into(),
                &resolved.canonical_path,
                &args,
                cwd,
                4991,
            )?
        } else {
            spawn_supervised_stdio_with_policy(
                "claude-probe".into(),
                &resolved.canonical_path,
                &args,
                cwd,
                4991,
                &cli_env,
                &claude_env,
                &snap.process,
            )?
        };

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

        let _tasks = crate::health::ProbeTasks([
            reader_task.abort_handle(),
            writer_task.abort_handle(),
            proc.stderr_task.abort_handle(),
        ]);
        let handshake = async {
            let mut init = send_claude_control(
                &writer,
                &pending,
                "probe-init".into(),
                ClaudeControlBodyOut::Initialize,
                false,
            )
            .await?;
            if !init.get("models").is_some_and(Value::is_array)
                || !init.get("commands").is_some_and(Value::is_array)
            {
                return Err(DriverError::Protocol(
                    "Claude initialize missing commands or models".into(),
                ));
            }
            let should_fetch_usage = should_probe_claude_usage(
                usage_requested,
                verified_status.as_ref(),
                anthropic_base_url.as_deref(),
            );
            if !should_fetch_usage {
                return Ok((init, Value::Null));
            }
            // Same condition: only a claude.ai subscription has the account's own catalog.
            catalog::add_cached_models(&mut init).await;
            let usage = tokio::time::timeout(
                std::time::Duration::from_secs(12),
                send_claude_control(
                    &writer,
                    &pending,
                    "probe-usage".into(),
                    ClaudeControlBodyOut::GetUsage,
                    false,
                ),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(Value::Null);
            Ok((init, usage))
        };
        let (result, status) = (handshake.await, verified_status);

        let proof = proc
            .tree_guard
            .terminate_and_verify(&mut proc.child, None)
            .await;
        if cfg!(windows) && !proof.verified_dead {
            return Err(DriverError::VerificationFailed(
                "probe process tree did not confirm termination".into(),
            ));
        }
        let (init, usage) = result.map_err(|err| {
            if status
                .as_ref()
                .and_then(|s| s.get("loggedIn"))
                .and_then(Value::as_bool)
                == Some(false)
            {
                DriverError::AuthRequired
            } else {
                err
            }
        })?;
        let mut details = claude_probe_details(&init, &usage, status.as_ref());
        if usage_requested {
            details.provider_usage = Some(crate::provider_usage::claude_snapshot(&usage));
        }
        Ok((init, usage, details))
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
        self.spawn_with_launch_profile(
            request,
            verified_cli_version,
            policy_revision,
            stdout,
            stdin,
            process_handle,
            false,
            true,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn spawn_with_launch_profile<R, W>(
        &self,
        mut request: DriverLaunchRequest,
        verified_cli_version: String,
        policy_revision: i64,
        stdout: R,
        stdin: W,
        process_handle: Option<ClaudeProcessHandle>,
        isolate_project_config: bool,
        prompt_suggestions: bool,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        if let Some(resume) = &mut request.resume_binding {
            if resume.fork_session && resume.claude_fork.is_none() {
                resume.claude_fork = Some(crate::protocol::ClaudeFork {
                    resume_at: None,
                    session_id: Uuid::new_v4().to_string(),
                });
            }
        }
        const MAX_PRE_BIND_EVENTS: usize = 256;

        let (control_tx, control_rx) = mpsc::channel::<FencedDriverEvent>(128);
        let (delta_tx, display) = DriverDeltaSender::channel(512);
        let (fault_tx, fault_rx) = watch::channel::<Option<String>>(None);
        let (startup_done_tx, startup_done_rx) = watch::channel(false);
        let (reader_cancel_tx, reader_cancel_rx) = watch::channel(false);
        let pending_controls = PendingRpcTable::<String>::default();

        let initial_fence = SessionFence {
            connection_id: request.connection_id.clone(),
            seat_id: request.seat_id.clone(),
            daemon_epoch: request.daemon_epoch,
            conn_gen: request.conn_gen,
            harness_session_id: request.resume_binding.as_ref().map(|r| {
                r.claude_fork.as_ref().map_or_else(
                    || r.harness_session_id.clone(),
                    |fork| fork.session_id.clone(),
                )
            }),
        };
        let fence_shared = Arc::new(Mutex::new(initial_fence.clone()));

        struct ClaudePreBind {
            bound: bool,
            bound_fence: Option<SessionFence>,
            events: Vec<(bool, FencedDriverEvent)>,
            bytes: usize,
            overflowed: bool,
            early_fault: Option<String>,
        }
        let bind_gate = Arc::new(std::sync::Mutex::new(ClaudePreBind {
            bound: false,
            bound_fence: None,
            events: Vec::new(),
            bytes: 0,
            overflowed: false,
            early_fault: None,
        }));
        let pub_queue = BoundedEventPublisher::new();
        let pending_ack_gate = Arc::new(Mutex::new(None::<ClaudePendingAck>));

        let fault_pending = pending_controls.clone();
        let fault_bind_gate = Arc::clone(&bind_gate);
        let fault_pub_queue = pub_queue.clone();
        let fault_base_fence = initial_fence.clone();
        let (writer, writer_task) =
            NdjsonWriterHandle::spawn_with_fault_hook(stdin, move |reason| {
                // P1.1 + R10 P1 #2: Route writer fault atomically through `bind_gate` +
                // bounded publisher queue, deferring RPC failure while `StartupFlush` is active!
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

        let mut approved_mcps = HashSet::new();
        approved_mcps.insert("acr_world".to_string());
        let expected_version = expected_claude_version(&verified_cli_version);
        let snap = self.runtime_settings.snapshot();
        let claude_common = snap.common_for(HarnessKind::ClaudeCode);
        let request_timeout = claude_common.request_timeout;
        // A resumed session goes on with its saved list; a fork starts with an empty one.
        let resumed = request
            .resume_binding
            .as_ref()
            .filter(|r| r.claude_fork.is_none());
        let config_dir =
            resolve_claude_config_dir_with_override(snap.config_dir_for(HarnessKind::ClaudeCode));
        let tasks = match (resumed, config_dir) {
            (Some(resume), Some(dir)) => {
                let session = resume.harness_session_id.clone();
                tokio::task::spawn_blocking(move || transcript::saved_tasks(&dir, &session))
                    .await
                    .unwrap_or_default()
            }
            _ => Vec::new(),
        };
        let normalizer = Arc::new(Mutex::new(ClaudeNormalizerState {
            tasks,
            prompt_suggestions,
            trust_profile: request.trust_profile,
            expected_cwd: Some(request.canonical_cwd.clone()),
            expected_version,
            expected_permission_mode: Some(
                claude_permission_mode_flag(request.approval_mode).to_string(),
            ),
            approved_mcp_servers: approved_mcps.clone(),
            policy_revision,
            model_slug: request.model_slug.clone(),
            peer_read_access: self.peer_read_access.clone(),
            max_idle_subagents: Some(claude_common.max_idle_subagents),
            runtime_settings: Some(self.runtime_settings.clone()),
            ..Default::default()
        }));

        let turn_settled_notify = Arc::new(Notify::new());
        let next_ctrl_id = Arc::new(AtomicU64::new(1));
        let turn_dispatch_lock = Arc::new(Mutex::new(()));
        let seat_permission_mode = Arc::new(Mutex::new(
            claude_permission_mode_flag(request.approval_mode).to_owned(),
        ));

        // Single bounded ordered event publisher task for Claude (`R9 P1 #1`, `R9 P1 #4`):
        // stages fast turn lifecycle events per prompt UUID until `TurnAcknowledged` is published,
        // flushes startup safely after returning channels, and signals persistent `fault_tx` +
        // cancels idle `reader_task` on any control backpressure/close failure!
        let pub_queue_task = pub_queue.clone();
        let pub_control_tx = control_tx.clone();
        let pub_delta_tx = delta_tx.clone();
        let pub_fence = Arc::clone(&fence_shared);
        let pub_ack_gate = Arc::clone(&pending_ack_gate);
        let pub_writer = writer.clone();
        let pub_pending = pending_controls.clone();
        let pub_fault_tx = fault_tx.clone();
        let pub_startup_done_tx = startup_done_tx.clone();
        let pub_reader_cancel = reader_cancel_tx.clone();
        let pub_normalizer = Arc::clone(&normalizer);
        let pub_dispatch_lock = Arc::clone(&turn_dispatch_lock);
        let pub_seat_mode = Arc::clone(&seat_permission_mode);
        let pub_next_ctrl_id = Arc::clone(&next_ctrl_id);
        let mut publisher_task = AbortOnDrop::new(tokio::spawn(async move {
            let prepare_live = |mut events: crate::transport::EventBatch| async {
                let restore_turn = match events.last().map(|(_, event)| &event.event) {
                    Some(DriverEvent::TurnTerminal { turn_id, .. })
                        if pub_normalizer.lock().await.plan_turn_id.as_ref()
                            == Some(turn_id) =>
                    {
                        Some(turn_id.clone())
                    }
                    _ => None,
                };
                if let Some(turn_id) = restore_turn {
                    let _dispatch = pub_dispatch_lock.lock().await;
                    let still_planning =
                        pub_normalizer.lock().await.plan_turn_id.as_ref() == Some(&turn_id);
                    if still_planning {
                        let mode = pub_seat_mode.lock().await.clone();
                        let restored = send_claude_control(
                            &pub_writer,
                            &pub_pending,
                            format!(
                                "ctrl_{}",
                                pub_next_ctrl_id.fetch_add(1, Ordering::Relaxed)
                            ),
                            ClaudeControlBodyOut::SetPermissionMode { mode: mode.clone() },
                            false,
                        )
                        .await;
                        if let Err(error) = restored {
                            return Err(format!("Could not restore Claude plan mode: {error}"));
                        }
                        let mut norm = pub_normalizer.lock().await;
                        norm.expected_permission_mode = Some(mode);
                        norm.plan_turn_id = None;
                    }
                }
                if let Some(term_idx) = events
                    .iter()
                    .rposition(|(_, ev)| matches!(ev.event, DriverEvent::TurnTerminal { .. }))
                {
                    let ack_pending = pub_ack_gate.lock().await.is_some();
                    if !ack_pending {
                        if let Some(ev) = maybe_fetch_claude_context_metrics(
                            &pub_normalizer,
                            &pub_writer,
                            &pub_pending,
                            &pub_next_ctrl_id,
                            &events[term_idx].1.fence,
                            events[term_idx].1.origin,
                        )
                        .await
                        {
                            events.insert(term_idx, (true, ev));
                        }
                    }
                }
                let mut gate = pub_ack_gate.lock().await;
                match gate.as_mut() {
                    Some(ack) => ack.prepare(events, &pub_delta_tx)
                        .map_err(|err| format!("claude control publisher faulted: {err}")),
                    None => Ok(events),
                }
            };
            if let Some(fault) = pub_queue_task
                .drain_to("claude", &pub_control_tx, &pub_delta_tx, &pub_startup_done_tx, prepare_live)
                .await
            {
                let _ = pub_reader_cancel.send(true);
                pub_writer.close();
                pub_pending.fail_all(&fault.reason).await;
                let fence = match fault.fence {
                    Some(fence) => fence,
                    None => pub_fence.lock().await.clone(),
                };
                emit_fault_bounded(&pub_control_tx, fence, fault.reason.clone(), false).await;
                let _ = pub_startup_done_tx.send(true);
                let _ = pub_fault_tx.send(Some(fault.reason));
            }
        }));

        let process_shared = Arc::new(Mutex::new(process_handle));
        let reader_pending = pending_controls.clone();
        let reader_pending_close = pending_controls.clone();
        let reader_norm = Arc::clone(&normalizer);
        let reader_norm_close = Arc::clone(&normalizer);
        let reader_fence = Arc::clone(&fence_shared);
        let reader_base_fence = initial_fence.clone();
        let reader_base_fence_close = initial_fence.clone();
        let reader_bind_gate = Arc::clone(&bind_gate);
        let reader_bind_gate_close = Arc::clone(&bind_gate);
        let reader_pub_queue = pub_queue.clone();
        let reader_pub_queue_close = pub_queue.clone();
        let reader_fault_tx = fault_tx.clone();
        let reader_cancel_tx_line = reader_cancel_tx.clone();
        let reader_writer_abort = writer.clone();
        let reader_writer_close = writer.clone();
        let reader_process_kill = Arc::clone(&process_shared);
        let reader_turn_settled = Arc::clone(&turn_settled_notify);
        let reader_stderr = process_shared
            .lock()
            .await
            .as_ref()
            .map(|p| p.stderr_ring.clone());

        let mut reader_task = AbortOnDrop::new(spawn_ndjson_reader_cancellable(
            stdout,
            reader_cancel_rx,
            move |line| {
                let pending = reader_pending.clone();
                let norm_arc = Arc::clone(&reader_norm);
                let fence_arc = Arc::clone(&reader_fence);
                let gate_arc = Arc::clone(&reader_bind_gate);
                let p_queue = reader_pub_queue.clone();
                let w_abort = reader_writer_abort.clone();
                let proc_kill = Arc::clone(&reader_process_kill);
                let settled_n = Arc::clone(&reader_turn_settled);
                let fallback_fence = reader_base_fence.clone();
                let r_fault_tx = reader_fault_tx.clone();
                let r_cancel = reader_cancel_tx_line.clone();
                async move {
                    let line_bytes = line.len();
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
                                bytes = line_bytes,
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
                        let events = normalize_claude_frame(&fence_snap, &mut norm, frame);
                        for reply in norm.automatic_replies.drain(..) {
                            if let Err(err) = w_abort.try_send_json(&reply) {
                                tracing::debug!("claude automatic room reply not sent: {err}");
                            }
                        }
                        events
                    };
                    if is_result {
                        settled_n.notify_waiters();
                    }
                    match normalized {
                        Ok(events) => {
                            if events.is_empty() {
                                return Ok(());
                            }
                            let push_res = {
                                let mut g = gate_arc.lock().unwrap_or_else(|e| e.into_inner());
                                if !g.bound {
                                    if g.events.len().saturating_add(events.len())
                                        > MAX_PRE_BIND_EVENTS
                                        || g.bytes.saturating_add(line_bytes)
                                            > crate::transport::MAX_RETAINED_INBOUND_BYTES
                                    {
                                        g.overflowed = true;
                                    } else {
                                        g.bytes = g.bytes.saturating_add(line_bytes);
                                        g.events.extend(events);
                                    }
                                    return Ok(());
                                }
                                let f = g.bound_fence.clone().unwrap_or(fallback_fence);
                                p_queue.try_push_live(events, line_bytes, &f)
                            };
                            match push_res {
                                Ok(()) => Ok(()),
                                Err(TryPushBatchErr::AlreadyFaulted) => Err(DriverError::Closed),
                                Err(TryPushBatchErr::Overflow {
                                    reason,
                                    startup_active,
                                }) => {
                                    let _ = r_cancel.send(true);
                                    w_abort.close();
                                    if !startup_active {
                                        pending.fail_all(&reason).await;
                                        let _ = r_fault_tx.send(Some(reason.clone()));
                                    }
                                    Err(DriverError::ControlBackpressure(reason))
                                }
                            }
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
                let held = reader_norm_close.lock().await.take_held_api_error();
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
                    let _ = reader_pub_queue_close.try_push_live(held, 0, &fence_snap);
                    reader_pub_queue_close.push_ordered_fault(fence_snap, reason);
                }
            },
        ));

        // 1. Pre-dispatch zero-token controls: `initialize` + `mcp_status` + oracle (`P0.3`, `P2.1`).
        // Route EVERY bootstrap failure through unified `teardown_supervised_transport` so no child
        // process tree can ever leak on control-RPC error or oracle drift!
        let mut world_server_verified = false;
        let _ = isolate_project_config;
        let bootstrap_res: DriverResult<_> = async {
            // Loaded before the first frame so only the app's own `acr_world` command is trusted
            // for pre-approved room tools. Never validates or restricts native user/project MCPs.
            let world =
                crate::codex::load_verified_world_entry(request.mcp_config_path.as_deref())?;
            let init_id = format!("ctrl_{}", next_ctrl_id.fetch_add(1, Ordering::Relaxed));
            let mut init_resp = send_claude_control_with_timeout(
                &writer,
                &pending_controls,
                init_id,
                ClaudeControlBodyOut::Initialize,
                request_timeout,
                false,
            )
            .await?;

            let app_mcp_command = world
                .as_ref()
                .and_then(|entry| entry.get("command"))
                .and_then(Value::as_str);
            let mcp_id = format!("ctrl_{}", next_ctrl_id.fetch_add(1, Ordering::Relaxed));
            let mut mcp_resp = send_claude_control_with_timeout(
                &writer,
                &pending_controls,
                mcp_id,
                ClaudeControlBodyOut::McpStatus,
                request_timeout,
                false,
            )
            .await
            .unwrap_or(Value::Null);

            world_server_verified =
                app_mcp_command.is_some_and(|command| world_server_matches(&mcp_resp, command));
            // Fallback: if `--mcp-config` did not attach `acr_world`, register it dynamically
            // without touching any native MCP servers or connectors.
            if !world_server_verified {
                if let Some(entry) = &world {
                    add_world_server(&writer, &pending_controls, &next_ctrl_id, entry).await;
                    let retry_id = format!("ctrl_{}", next_ctrl_id.fetch_add(1, Ordering::Relaxed));
                    if let Ok(refreshed) = send_claude_control(
                        &writer,
                        &pending_controls,
                        retry_id,
                        ClaudeControlBodyOut::McpStatus,
                        false,
                    )
                    .await
                    {
                        mcp_resp = refreshed;
                    }
                    world_server_verified = app_mcp_command
                        .is_some_and(|command| world_server_matches(&mcp_resp, command));
                }
            }
            let mut mode = request.approval_mode;
            if !request.model_slug.is_empty() {
                catalog::add_cached_models(&mut init_resp).await;
            }
            let mut smart = claude_smart_approval(&init_resp, &request.model_slug);
            if mode == ApprovalMode::Smart {
                if smart.available
                    && init_resp
                        .get("current_permission_mode")
                        .and_then(Value::as_str)
                        .is_some_and(|mode| mode != "auto")
                {
                    smart = acr_core::approval_modes::SmartApproval::unavailable(
                        acr_core::approval_modes::SmartUnavailableReason::Account,
                    );
                }
                if !smart.available {
                    mode = ApprovalMode::AutoWorkspace;
                    let mode_flag = claude_permission_mode_flag(mode);
                    send_claude_control(
                        &writer,
                        &pending_controls,
                        format!("ctrl_{}", next_ctrl_id.fetch_add(1, Ordering::Relaxed)),
                        ClaudeControlBodyOut::SetPermissionMode {
                            mode: mode_flag.into(),
                        },
                        false,
                    )
                    .await?;
                    let fields = init_resp.as_object_mut().ok_or_else(|| {
                        DriverError::Protocol("invalid Claude initialize result".into())
                    })?;
                    fields.remove("permissionMode");
                    fields.insert(
                        "current_permission_mode".into(),
                        Value::String(mode_flag.into()),
                    );
                    normalizer.lock().await.expected_permission_mode = Some(mode_flag.into());
                }
            }
            verify_pre_dispatch_controls_oracle(
                request.trust_profile,
                claude_permission_mode_flag(mode),
                &approved_mcps,
                &init_resp,
                &mcp_resp,
            )?;
            if world.is_some() && !world_server_verified {
                tracing::warn!("claude does not report the acr_world server of this app");
            }

            let mut supports_context_usage = init_resp
                .get("claude_code_version")
                .and_then(Value::as_str)
                .is_some()
                || init_resp.get("capabilities").is_some();
            let mut startup_context_usage = None;
            if supports_context_usage {
                match fetch_claude_context_usage(&writer, &pending_controls, &next_ctrl_id).await {
                    Ok(usage) => startup_context_usage = usage,
                    Err(unsupported) => {
                        if unsupported {
                            supports_context_usage = false;
                        }
                    }
                }
            }

            Ok((
                init_resp,
                mcp_resp,
                smart,
                supports_context_usage,
                startup_context_usage,
            ))
        }
        .await;

        let (
            init_resp,
            mcp_resp,
            smart_approval,
            supports_context_usage,
            startup_context_usage,
        ) = match bootstrap_res {
            Ok(pair) => pair,
            Err(err) => {
                let _ = reader_cancel_tx.send(true);
                publisher_task
                    .abort_and_join_bounded(Duration::from_millis(250))
                    .await;
                let mut proc_guard = process_shared.lock().await;
                let handle = proc_guard.take();
                let had_process = handle.is_some();
                let (mut child_opt, guard_opt, stderr_opt) = match handle {
                    Some(h) => (Some(h.child), Some(h.tree_guard), Some(h.stderr_task)),
                    None => (None, None, None),
                };
                let proof = teardown_supervised_transport(
                    &writer,
                    &pending_controls,
                    "claude bootstrap aborted",
                    reader_task.take(),
                    writer_task.take(),
                    child_opt.as_mut(),
                    guard_opt.as_ref(),
                    stderr_opt,
                    Some(initial_fence),
                )
                .await;
                if had_process {
                    let rejection_code = match err {
                        DriverError::HarnessRejected(
                            code @ RejectionCode::CodexProjectConfigActive,
                        ) => Some(code),
                        _ => None,
                    };
                    return Err(DriverError::PostSpawnFailed {
                        reason: err.to_string(),
                        rejection_code,
                        termination_proof: proof,
                    });
                }
                return Err(err);
            }
        };

        // P1.3: NEVER substitute `connection_id` for a missing provider session ID!
        // Use only verified provider session identity from `resume_binding` or `initialize`.
        let verified_session_id = request
            .resume_binding
            .as_ref()
            .map(|r| {
                r.claude_fork.as_ref().map_or_else(
                    || r.harness_session_id.clone(),
                    |fork| fork.session_id.clone(),
                )
            })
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

        // The reader can already have verified system:init and staged SessionBound.
        // Merge the handshake under the same lock; missing initialize fields must
        // never undo the reader's session fence or cause a second bind.
        let startup_commands = claude_initial_commands(&init_resp, request.trust_profile);
        let reported_commands = init_resp["commands"]
            .as_array()
            .is_some_and(|entries| !entries.is_empty());
        let (publish_binding, publish_commands, binding_conflict) = {
            let mut norm = normalizer.lock().await;
            norm.pre_dispatch_verified = true;
            norm.world_server_verified = world_server_verified;
            norm.supports_context_usage = supports_context_usage;
            if let Some((used, limit)) = startup_context_usage {
                norm.context_window_limit = Some(limit);
                if verified_session_id.is_some() {
                    norm.last_context_metrics = Some((used, limit));
                }
            }
            let conflict = matches!(
                (&verified_session_id, &norm.observed_session_id),
                (Some(expected), Some(actual)) if expected != actual
            );
            let publish = !norm.initial_init_verified;
            if let Some(id) = &verified_session_id {
                norm.observed_session_id.get_or_insert_with(|| id.clone());
                norm.initial_init_verified = true;
            }
            let publish_commands = !norm.command_catalog_reported && reported_commands;
            if !norm.command_catalog_reported {
                norm.command_entries = startup_commands.clone();
                norm.command_catalog_reported = reported_commands;
            }
            (publish, publish_commands, conflict)
        };

        let publish_res: DriverResult<()> = {
            let mut g = bind_gate.lock().unwrap_or_else(|e| e.into_inner());
            if binding_conflict {
                Err(DriverError::VerificationFailed(
                    "Claude initialization returned conflicting session identities".into(),
                ))
            } else if let Some(reason) = g.early_fault.clone() {
                Err(DriverError::Transport(reason))
            } else if writer.is_closed() {
                Err(DriverError::Closed)
            } else if g.overflowed {
                Err(DriverError::Protocol(format!(
                    "claude pre-bind inbound buffer exceeded budget ({MAX_PRE_BIND_EVENTS} events / {} bytes)",
                    crate::transport::MAX_RETAINED_INBOUND_BYTES
                )))
            } else {
                if let Some(sid) = verified_session_id.as_ref().filter(|_| publish_binding) {
                    control_tx
                        .try_send(FencedDriverEvent {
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
                        })
                        .map_err(|_| DriverError::Closed)?;
                }
                if publish_commands {
                    let catalog = FencedDriverEvent {
                        fence: immutable_fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::CommandCatalogDiscovered {
                            entries: startup_commands,
                        },
                    };
                    if g.events.iter().any(|(_, ev)| matches!(ev.event, DriverEvent::SessionBound { .. })) {
                        g.events.push((true, catalog));
                    } else {
                        control_tx.try_send(catalog).map_err(|_| DriverError::Closed)?;
                    }
                }
                if let (Some(sid), Some((used, limit))) =
                    (verified_session_id.as_ref(), startup_context_usage)
                {
                    if let Some(metrics) = build_claude_context_metrics(
                        &immutable_fence,
                        sid,
                        used,
                        limit,
                        Utc::now(),
                    ) {
                        let ctx_ev = FencedDriverEvent {
                            fence: immutable_fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: EventOrigin::LiveTurn,
                            emitted_at: Utc::now(),
                            event: DriverEvent::ContextMetricsUpdated { metrics },
                        };
                        if g.events.iter().any(|(_, ev)| {
                            matches!(ev.event, DriverEvent::SessionBound { .. })
                        }) {
                            g.events.push((true, ctx_ev));
                        } else {
                            control_tx
                                .try_send(ctx_ev)
                                .map_err(|_| DriverError::Closed)?;
                        }
                    }
                }
                let startup_batch: Vec<(bool, FencedDriverEvent)> = std::mem::take(&mut g.events)
                    .into_iter()
                    .map(|(is_ctrl, mut ev)| {
                        ev.fence = immutable_fence.clone();
                        (is_ctrl, ev)
                    })
                    .collect();
                g.bytes = 0;
                if startup_batch.is_empty() {
                    let _ = startup_done_tx.send(true);
                } else {
                    pub_queue.push_startup(startup_batch);
                }
                g.bound_fence = Some(immutable_fence.clone());
                g.bound = true;
                Ok(())
            }
        };
        if let Err(err) = publish_res {
            let _ = reader_cancel_tx.send(true);
            publisher_task
                .abort_and_join_bounded(Duration::from_millis(250))
                .await;
            let mut proc_guard = process_shared.lock().await;
            let handle = proc_guard.take();
            let had_process = handle.is_some();
            let (mut child_opt, guard_opt, stderr_opt) = match handle {
                Some(h) => (Some(h.child), Some(h.tree_guard), Some(h.stderr_task)),
                None => (None, None, None),
            };
            let proof = teardown_supervised_transport(
                &writer,
                &pending_controls,
                "claude bind publication aborted",
                reader_task.take(),
                writer_task.take(),
                child_opt.as_mut(),
                guard_opt.as_ref(),
                stderr_opt,
                Some(immutable_fence),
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

        let session = ClaudeSession {
            launched_with_skip_permissions: request.approval_mode == ApprovalMode::FullControl,
            request_timeout,
            seat_permission_mode,
            fence: immutable_fence,
            writer,
            pending_controls,
            normalizer,
            turn_dispatch_lock,
            pending_ack_gate,
            next_ctrl_id,
            control_tx,
            delta_tx,
            fault_tx,
            _startup_done_tx: startup_done_tx,
            reader_cancel_tx,
            pub_queue,
            turn_settled_notify,
            process_handle: process_shared,
            reader_task: Mutex::new(reader_task),
            writer_task: Mutex::new(writer_task),
            publisher_task: Mutex::new(publisher_task),
        };

        Ok((
            Box::new(session),
            DriverEventChannels {
                launch_details: Some(acr_core::briefing::DriverLaunchDetails {
                    user_claude_mcp_servers: claude_user_mcp_servers(&mcp_resp),
                    smart_approval,
                    ..Default::default()
                }),
                world_tools_available: world_server_verified,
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

/// Constructs exact Two-Profile launch argv for `claude.exe 2.1.330` (§3.6, `P0.3`).
fn claude_native_mcp_names(status: &Value, scopes: &[&str]) -> Vec<String> {
    let mut names: Vec<_> = status
        .get("mcpServers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| {
            item.get("scope")
                .and_then(Value::as_str)
                .is_some_and(|scope| {
                    scopes.contains(&scope)
                        && (scope != "dynamic"
                            || item.get("source").and_then(Value::as_str) == Some("dynamic"))
                        && (scope != "claudeai"
                            || item.get("source").and_then(Value::as_str) == Some("claudeai"))
                })
        })
        .filter_map(|item| item.get("name").and_then(Value::as_str))
        .filter(|name| {
            *name != "acr_world"
                && !name.is_empty()
                && name.len() <= 128
                && !name.chars().any(char::is_control)
        })
        .take(64)
        .map(str::to_owned)
        .collect();
    names.sort_unstable();
    names.dedup();
    names
}

#[cfg(test)]
fn claude_accepted_dynamic_mcp_names(status: &Value, accepted: &HashSet<String>) -> Vec<String> {
    claude_native_mcp_names(status, &["dynamic"])
        .into_iter()
        .filter(|name| accepted.contains(name))
        .collect()
}

fn claude_user_mcp_servers(status: &Value) -> Vec<String> {
    claude_native_mcp_names(status, &["user"])
}

fn claude_launch_details(
    request: &DriverLaunchRequest,
    executable: Option<&str>,
    args: &[String],
    environment: Option<Vec<String>>,
) -> acr_core::briefing::DriverLaunchDetails {
    let settings = BTreeMap::from([
        (
            "permissionMode".into(),
            claude_permission_mode_flag(request.approval_mode).into(),
        ),
        ("permissionPrompts".into(), "host".into()),
    ]);
    let sandbox = None;
    crate::launch_inspection::build_details(
        executable,
        args,
        environment,
        request,
        settings,
        sandbox,
    )
}

pub fn build_claude_launch_args(request: &DriverLaunchRequest) -> Vec<String> {
    build_claude_launch_args_with_snapshot(request, None)
}

/// Trusted launches use Claude Code settings sources and an owner-only application snapshot.
pub fn build_claude_launch_args_with_snapshot(
    request: &DriverLaunchRequest,
    snapshot: Option<&ClaudeVerifiedSnapshot>,
) -> Vec<String> {
    build_claude_launch_args_with_settings(
        request,
        snapshot,
        &crate::runtime_settings::DriverRuntimeSettings::default(),
    )
}

fn build_claude_inline_settings(show_thinking: bool, disable_hooks: bool) -> String {
    match (show_thinking, disable_hooks) {
        (true, false) => CLAUDE_THINKING_SETTINGS.to_string(),
        (true, true) => r#"{"showThinkingSummaries":true,"disableAllHooks":true}"#.to_string(),
        (false, true) => r#"{"showThinkingSummaries":false,"disableAllHooks":true}"#.to_string(),
        (false, false) => r#"{"showThinkingSummaries":false}"#.to_string(),
    }
}

pub(crate) fn build_claude_launch_args_with_settings(
    request: &DriverLaunchRequest,
    snapshot: Option<&ClaudeVerifiedSnapshot>,
    settings: &crate::runtime_settings::DriverRuntimeSettings,
) -> Vec<String> {
    use crate::runtime_settings::ClaudeSettingSources;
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
        "--permission-prompt-tool".to_string(),
        "stdio".to_string(),
    ];

    if request.approval_mode == ApprovalMode::FullControl {
        args.push("--allow-dangerously-skip-permissions".to_string());
    }

    if !request.model_slug.is_empty() {
        args.push("--model".to_string());
        args.push(request.model_slug.clone());
    }
    if let Some(effort) = &request.effort {
        args.extend(["--effort".to_owned(), effort.clone()]);
    }

    // On Untrusted workspaces, ALWAYS lock `--setting-sources user` so project/local repo files
    // cannot affect the harness or auto-run commands. On UserTrusted workspaces, apply the
    // configured `claude.settingSources` preference (`Auto` omits the flag, matching baseline).
    if request.trust_profile == TrustProfile::Untrusted {
        args.push("--setting-sources".to_string());
        args.push("user".to_string());
    } else {
        match settings.claude.setting_sources {
            ClaudeSettingSources::Auto => {}
            ClaudeSettingSources::User => {
                args.push("--setting-sources".to_string());
                args.push("user".to_string());
            }
            ClaudeSettingSources::UserProject => {
                args.push("--setting-sources".to_string());
                args.push("user,project".to_string());
            }
            ClaudeSettingSources::All => {
                args.push("--setting-sources".to_string());
                args.push("user,project,local".to_string());
            }
        }
    }
    // Claude streams thinking text only when summaries are on; the room shows it collapsed.
    let settings_file = snapshot.and_then(|snap| snap.settings_path.as_ref());
    if settings_file.is_none() {
        args.push("--settings".to_string());
        args.push(build_claude_inline_settings(
            settings.claude.show_thinking,
            settings.claude.disable_hooks,
        ));
    }
    if settings.claude.skip_own_mcp {
        args.push("--strict-mcp-config".to_string());
    }
    if let Some(snap) = snapshot {
        if let Some(settings_path) = settings_file {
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
        if let Some(fork) = &resume.claude_fork {
            if let Some(resume_at) = &fork.resume_at {
                args.extend(["--resume-session-at".into(), resume_at.clone()]);
            }
            args.extend([
                "--fork-session".into(),
                "--session-id".into(),
                fork.session_id.clone(),
            ]);
        } else if resume.fork_session {
            args.extend([
                "--fork-session".into(),
                "--session-id".into(),
                Uuid::new_v4().to_string(),
            ]);
        }
    }

    let extra_args = &settings.common_for(HarnessKind::ClaudeCode).extra_args;
    if !extra_args.is_empty()
        && acr_core::setting_specs::validate_cli_extra_args_for(
            Some(HarnessKind::ClaudeCode),
            extra_args,
        )
        .is_ok()
    {
        args.extend(extra_args.iter().cloned());
    }

    args
}

#[async_trait]
impl AgentDriver for ClaudeCodeDriver {
    fn executable_override(&self) -> Option<&std::path::Path> {
        self.executable_override.as_deref()
    }

    fn manifest(&self) -> &DriverManifest {
        &self.manifest
    }

    async fn probe_health(&self) -> acr_core::harness_health::HarnessHealth {
        self.probe()
            .health(self.resolve_executable(), |resolved| async move {
                Ok(self.probe_at(&resolved, false, false).await?.2)
            })
            .await
    }

    async fn read_provider_usage(&self) -> acr_core::history::ProviderUsage {
        self.read_provider_usage_with_quota().await.0
    }

    async fn read_provider_usage_with_quota(
        &self,
    ) -> (
        acr_core::history::ProviderUsage,
        Vec<acr_core::harness_health::HarnessQuotaWindow>,
    ) {
        use acr_core::history::ProviderUsage;
        let Ok(binary) = self.resolve_executable() else {
            return (
                ProviderUsage::empty(HarnessKind::ClaudeCode, Some("DRIVER_UNAVAILABLE".into())),
                Vec::new(),
            );
        };
        match self.probe_at(&binary, false, true).await {
            Ok((_, _, details)) => {
                let usage = details.provider_usage.unwrap_or_else(|| {
                    ProviderUsage::empty(
                        HarnessKind::ClaudeCode,
                        Some("PROVIDER_USAGE_UNAVAILABLE".into()),
                    )
                });
                (usage, details.quota)
            }
            Err(DriverError::AuthRequired) => (
                ProviderUsage::empty(HarnessKind::ClaudeCode, Some("HARNESS_SIGNED_OUT".into())),
                Vec::new(),
            ),
            Err(_) => (
                ProviderUsage::empty(
                    HarnessKind::ClaudeCode,
                    Some("PROVIDER_USAGE_UNAVAILABLE".into()),
                ),
                Vec::new(),
            ),
        }
    }

    async fn fork_checkpoint(&self, session: &str) -> Option<String> {
        let snap = self.runtime_settings.snapshot();
        let config_dir =
            resolve_claude_config_dir_with_override(snap.config_dir_for(HarnessKind::ClaudeCode))?;
        let session = session.to_owned();
        tokio::task::spawn_blocking(move || transcript::fork_checkpoint(&config_dir, &session))
            .await
            .ok()
            .flatten()
    }

    async fn claude_rewind_parent(
        &self,
        session: &str,
        turn: &str,
    ) -> Option<crate::protocol::ClaudeRewindParent> {
        let snap = self.runtime_settings.snapshot();
        let config_dir =
            resolve_claude_config_dir_with_override(snap.config_dir_for(HarnessKind::ClaudeCode))?;
        let session = session.to_owned();
        let turn = turn.to_owned();
        tokio::task::spawn_blocking(move || transcript::rewind_parent(&config_dir, &session, &turn))
            .await
            .ok()?
    }

    async fn read_native_transcript(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Option<acr_core::transcript::TurnTranscript> {
        if !acr_core::transcript::is_native_session_uuid(session_id) {
            return None;
        }
        let snap = self.runtime_settings.snapshot();
        let config_dir =
            resolve_claude_config_dir_with_override(snap.config_dir_for(HarnessKind::ClaudeCode))?;
        let session = session_id.to_owned();
        let turn = turn_id.to_owned();
        tokio::task::spawn_blocking(move || transcript::read(&config_dir, &session, &turn))
            .await
            .ok()?
    }

    fn preview_launch(
        &self,
        request: &DriverLaunchRequest,
    ) -> acr_core::briefing::DriverLaunchDetails {
        let executable = self
            .resolve_executable()
            .ok()
            .map(|path| path.path.to_string_lossy().into_owned());
        let snap = self.runtime_settings.snapshot();
        let mut args = build_claude_launch_args_with_settings(request, None, &snap);
        if request.world_skill_dir.is_some()
            && !args.iter().any(|arg| arg == "--append-system-prompt-file")
        {
            args.extend(["--append-system-prompt-file".into(), "[generated]".into()]);
        }
        let (environment, claude_env) =
            claude_session_env_with_settings(request, &self.runtime_settings);
        let environment = crate::process::sanitized_env_names_with_harness_extras_and_policy(
            request.port_base,
            &environment,
            &claude_env,
            &snap.process,
        );
        claude_launch_details(request, executable.as_deref(), &args, Some(environment))
    }

    async fn prepare_launch(
        &self,
        mut request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan> {
        if let Some(resume) = &mut request.resume_binding {
            if resume.fork_session && resume.claude_fork.is_none() {
                resume.claude_fork = Some(crate::protocol::ClaudeFork {
                    resume_at: None,
                    session_id: Uuid::new_v4().to_string(),
                });
            }
        }
        let resolved = self.resolve_executable()?;
        let (cli_version, schema_hash) = self
            .probe()
            .qualify(&resolved, || async {
                Ok(self.probe_at(&resolved, false, false).await?.2)
            })
            .await?;

        if let Some(resume) = &request.resume_binding {
            // `--resume <id> --fork-session` works from another folder and saves the fork under
            // the new one (verified live on 2.1.340); a plain resume must stay in its folder.
            if !resume.fork_session && resume.canonical_cwd != request.canonical_cwd {
                return Err(DriverError::VerificationFailed(format!(
                    "Claude --resume canonical_cwd mismatch: expected `{}`, got `{}`",
                    resume.canonical_cwd, request.canonical_cwd
                )));
            }
            if resume.trust_profile != request.trust_profile {
                return Err(DriverError::VerificationFailed(
                    "Claude --resume trust profile mismatch".into(),
                ));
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
        let snap = self.runtime_settings.snapshot();
        let mut args = build_claude_launch_args_with_settings(&plan.request, None, &snap);
        // The supported 2.1.340 baseline already has this print/stream-json flag.
        let prompt_suggestions = plan.prompt_suggestions
            && SemVer::parse_from_banner(&plan.verified_cli_version)
                .is_some_and(|version| version >= SemVer::new(2, 1, 340));
        if prompt_suggestions {
            args.extend(["--prompt-suggestions".into(), "true".into()]);
        }
        let (environment, claude_env) =
            claude_session_env_with_settings(&plan.request, &self.runtime_settings);
        let proc = spawn_supervised_stdio_with_policy(
            plan.request.connection_id.clone(),
            &PathBuf::from(&plan.executable_path),
            &args,
            &cwd,
            plan.request.port_base,
            &environment,
            &claude_env,
            &snap.process,
        )?;

        let mut launch_details = claude_launch_details(
            &plan.request,
            Some(plan.executable_path()),
            &args,
            Some(proc.environment_names),
        );
        let handle = ClaudeProcessHandle {
            child: proc.child,
            tree_guard: proc.tree_guard,
            stderr_ring: proc.stderr_ring,
            stderr_task: proc.stderr_task,
            verified_snapshot: None,
        };

        self.spawn_with_launch_profile(
            plan.request,
            plan.verified_cli_version,
            plan.proof.policy_revision,
            proc.stdout,
            proc.stdin,
            Some(handle),
            false,
            prompt_suggestions,
        )
        .await
        .map(|(session, mut channels)| {
            if let Some(bootstrap) = channels.launch_details.take() {
                launch_details.user_claude_mcp_servers = bootstrap.user_claude_mcp_servers;
                launch_details.smart_approval = bootstrap.smart_approval;
            }
            channels.launch_details = Some(launch_details);
            (session, channels)
        })
    }

    async fn open_btw_session(
        &self,
        req: crate::btw::BtwSessionOpenRequest,
    ) -> DriverResult<Arc<dyn crate::btw::BtwSession>> {
        let resolved = self.resolve_executable()?;
        let has_source = req
            .source_session_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        Ok(Arc::new(ClaudeBtwSession {
            exe: resolved.canonical_path,
            req,
            runtime_settings: self.runtime_settings.clone(),
            forked_from_session: std::sync::atomic::AtomicBool::new(has_source),
            closed: std::sync::atomic::AtomicBool::new(false),
            state: tokio::sync::Mutex::new(ClaudeBtwState::default()),
        }))
    }
}

struct ClaudeBtwProcessHandle {
    child: SupervisedChild,
    tree_guard: ProcessTreeGuard,
    stderr_ring: StderrRing,
    stderr_task: JoinHandle<bool>,
}

impl Drop for ClaudeBtwProcessHandle {
    fn drop(&mut self) {
        self.stderr_task.abort();
    }
}

struct ClaudeBtwLiveProc {
    stdin: crate::process::ChildStdinPipe,
    stdout_rx: mpsc::Receiver<String>,
    reader_task: tokio::task::AbortHandle,
    proc: Option<ClaudeBtwProcessHandle>,
    normalizer: ClaudeNormalizerState,
    forked_source: bool,
}

impl Drop for ClaudeBtwLiveProc {
    fn drop(&mut self) {
        self.reader_task.abort();
    }
}

impl ClaudeBtwLiveProc {
    fn bind_io(
        stdin: crate::process::ChildStdinPipe,
        stdout: impl tokio::io::AsyncRead + Unpin + Send + 'static,
        proc: Option<ClaudeBtwProcessHandle>,
        forked_source: bool,
    ) -> Self {
        let (tx, rx) = mpsc::channel::<String>(256);
        let reader_task = crate::transport::spawn_ndjson_reader(
            stdout,
            move |line| {
                let tx = tx.clone();
                async move {
                    let _ = tx.send(line).await;
                    Ok(())
                }
            },
            |_| async {},
        )
        .abort_handle();
        Self {
            stdin,
            stdout_rx: rx,
            reader_task,
            proc,
            normalizer: ClaudeNormalizerState::default(),
            forked_source,
        }
    }

    fn stderr_snapshot(&self) -> String {
        self.proc
            .as_ref()
            .map(|p| p.stderr_ring.snapshot_redacted())
            .unwrap_or_default()
    }

    async fn terminate(mut self) {
        self.reader_task.abort();
        let _ = tokio::io::AsyncWriteExt::shutdown(&mut self.stdin).await;
        if let Some(mut proc) = self.proc.take() {
            let _ = proc
                .tree_guard
                .terminate_and_verify(&mut proc.child, None)
                .await;
            proc.stderr_task.abort();
        }
    }
}

#[derive(Default)]
struct ClaudeBtwState {
    live: Option<ClaudeBtwLiveProc>,
    dirty: bool,
    closed: bool,
}

struct ClaudeBtwSession {
    exe: PathBuf,
    req: crate::btw::BtwSessionOpenRequest,
    runtime_settings: crate::runtime_settings::DriverRuntimeSettingsHandle,
    forked_from_session: std::sync::atomic::AtomicBool,
    closed: std::sync::atomic::AtomicBool,
    state: tokio::sync::Mutex<ClaudeBtwState>,
}

impl ClaudeBtwSession {
    #[cfg(test)]
    fn from_duplex(
        req: crate::btw::BtwSessionOpenRequest,
        stdin: impl tokio::io::AsyncWrite + Unpin + Send + 'static,
        stdout: impl tokio::io::AsyncRead + Unpin + Send + 'static,
        forked_source: bool,
    ) -> Self {
        let live = ClaudeBtwLiveProc::bind_io(
            crate::process::ChildStdinPipe::from_async_write(stdin),
            stdout,
            None,
            forked_source,
        );
        Self {
            exe: PathBuf::new(),
            req,
            runtime_settings: crate::runtime_settings::DriverRuntimeSettingsHandle::default(),
            forked_from_session: std::sync::atomic::AtomicBool::new(forked_source),
            closed: std::sync::atomic::AtomicBool::new(false),
            state: tokio::sync::Mutex::new(ClaudeBtwState {
                live: Some(live),
                dirty: false,
                closed: false,
            }),
        }
    }

    fn spawn_proc(&self, fork_source: bool) -> DriverResult<ClaudeBtwLiveProc> {
        let compat = self.req.as_compat_request(String::new());
        let cwd = PathBuf::from(&self.req.canonical_cwd);
        let args = build_claude_btw_args(&compat, fork_source);
        let snap = self.runtime_settings.snapshot();
        let cli_env = self.runtime_settings.load_cli_env(HarnessKind::ClaudeCode);
        let claude_env = collect_claude_provider_env_for_with_settings(&cli_env, &snap);
        let proc = spawn_supervised_stdio_with_policy(
            format!("btw-claude-{}", self.req.btw_id),
            &self.exe,
            &args,
            &cwd,
            self.req.port_base,
            &cli_env,
            &claude_env,
            &snap.process,
        )?;
        Ok(ClaudeBtwLiveProc::bind_io(
            proc.stdin,
            proc.stdout,
            Some(ClaudeBtwProcessHandle {
                child: proc.child,
                tree_guard: proc.tree_guard,
                stderr_ring: proc.stderr_ring,
                stderr_task: proc.stderr_task,
            }),
            fork_source,
        ))
    }

    async fn run_turn_on_proc(
        live: &mut ClaudeBtwLiveProc,
        req: &crate::btw::BtwSessionOpenRequest,
        turn: &crate::btw::BtwTurnRequest,
        events: &mpsc::Sender<crate::btw::BtwDriverEvent>,
        cancel: &mut watch::Receiver<bool>,
    ) -> Result<bool, (DriverError, bool, bool)> {
        use crate::btw::{format_btw_turn_prompt, BtwDriverEvent};
        use tokio::io::AsyncWriteExt;

        if *cancel.borrow() {
            return Ok(true);
        }

        let mut text = format_btw_turn_prompt(turn.turn_number, &turn.prompt);
        crate::trait_def::append_file_mentions(&mut text, &turn.mentions);
        let payload = claude_attachment_content(text, &turn.attachments, true)
            .map_err(|err| (err, false, false))?;
        let user_frame = json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": payload.content,
            }
        });
        live.normalizer.active_human_turn_uuid = Some(turn.turn_key.clone());
        let fence = req.display_fence(live.normalizer.observed_session_id.clone());

        if let Err(err) = live
            .stdin
            .write_all(format!("{user_frame}\n").as_bytes())
            .await
        {
            return Err((
                DriverError::Protocol(format!("failed to write Claude /btw prompt: {err}")),
                false,
                true,
            ));
        }
        if let Err(err) = live.stdin.flush().await {
            return Err((
                DriverError::Protocol(format!("failed to flush Claude /btw prompt: {err}")),
                false,
                true,
            ));
        }

        let mut emitted_output = false;
        let mut started_emitted = false;
        if live.normalizer.observed_session_id.is_some() {
            started_emitted = true;
            let _ = events
                .send(BtwDriverEvent::Started {
                    forked_from_session: live.forked_source,
                })
                .await;
        }

        loop {
            if *cancel.borrow() {
                break;
            }
            let next_line = tokio::select! {
                _ = cancel.changed() => break,
                line = live.stdout_rx.recv() => line,
            };
            let Some(line) = next_line else {
                if *cancel.borrow() {
                    return Ok(false);
                }
                let stderr = live.stderr_snapshot();
                let detail = if stderr.trim().is_empty() {
                    "Claude /btw process exited before terminal result frame".to_string()
                } else {
                    stderr.trim().to_string()
                };
                return Err((DriverError::Protocol(detail), emitted_output, true));
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            match frame.get("type").and_then(Value::as_str).unwrap_or("") {
                "system" if frame.get("subtype").and_then(Value::as_str) == Some("init") => {
                    if let Some(id) = frame["session_id"].as_str().filter(|id| !id.is_empty()) {
                        live.normalizer.observed_session_id = Some(id.to_owned());
                    }
                    if !started_emitted {
                        started_emitted = true;
                        let _ = events
                            .send(BtwDriverEvent::Started {
                                forked_from_session: live.forked_source,
                            })
                            .await;
                    }
                }
                "stream_event" | "assistant" | "user" => {
                    if !started_emitted && frame["type"] != "user" {
                        started_emitted = true;
                        let _ = events
                            .send(BtwDriverEvent::Started {
                                forked_from_session: live.forked_source,
                            })
                            .await;
                    }
                    if frame
                        .get("parent_tool_use_id")
                        .is_some_and(|id| !id.is_null())
                    {
                        continue;
                    }
                    if let Ok(wire_frame) = serde_json::from_value::<ClaudeInboundFrame>(frame) {
                        if let Ok(normalized) =
                            normalize_claude_frame(&fence, &mut live.normalizer, wire_frame)
                        {
                            for (_, item) in normalized {
                                if let Some(chat) = BtwDriverEvent::from_display(item) {
                                    emitted_output = true;
                                    let _ = events.send(chat).await;
                                }
                            }
                        }
                    }
                }
                "control_request" => {
                    if let Some(req_id) = frame.get("request_id").and_then(Value::as_str) {
                        let deny = json!({
                            "type": "control_response",
                            "response": {
                                "subtype": "success",
                                "request_id": req_id,
                                "response": {
                                    "behavior": "deny",
                                    "message": "Read-only /btw side question cannot execute privileged actions."
                                }
                            }
                        });
                        let _ = live.stdin.write_all(format!("{deny}\n").as_bytes()).await;
                        let _ = live.stdin.flush().await;
                    }
                }
                "result" => {
                    if frame.get("is_error").and_then(Value::as_bool) == Some(true) {
                        let msg = frame
                            .get("result")
                            .and_then(Value::as_str)
                            .unwrap_or("Claude /btw returned an error");
                        return Err((DriverError::Protocol(msg.to_string()), emitted_output, false));
                    }
                    if !started_emitted {
                        let _ = events
                            .send(BtwDriverEvent::Started {
                                forked_from_session: live.forked_source,
                            })
                            .await;
                    }
                    if let Ok(wire_frame) = serde_json::from_value::<ClaudeInboundFrame>(frame) {
                        if let Ok(normalized) =
                            normalize_claude_frame(&fence, &mut live.normalizer, wire_frame)
                        {
                            for (_, item) in normalized {
                                if matches!(item.thread_scope, ThreadScope::Lead)
                                    && matches!(&item.event, DriverEvent::AssistantSnapshot { .. })
                                {
                                    let _ = events
                                        .send(BtwDriverEvent::Chat(Box::new(item.event)))
                                        .await;
                                }
                            }
                        }
                    }
                    let _ = events.send(BtwDriverEvent::Completed).await;
                    return Ok(true);
                }
                _ => {}
            }
        }

        // Turn was cancelled (or timed out): interrupt ONLY the active turn and drain until its
        // terminal `result` frame so a subsequent question cannot read stale output.
        let interrupt = json!({
            "type": "control_request",
            "request_id": format!("btw-int-{}", Uuid::new_v4().simple()),
            "request": { "subtype": "interrupt" }
        });
        if live
            .stdin
            .write_all(format!("{interrupt}\n").as_bytes())
            .await
            .is_err()
            || live.stdin.flush().await.is_err()
        {
            return Ok(false);
        }
        let settled = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(line) = live.stdout_rx.recv().await {
                if let Ok(frame) = serde_json::from_str::<Value>(line.trim()) {
                    if frame.get("type").and_then(Value::as_str) == Some("result") {
                        return true;
                    }
                }
            }
            false
        })
        .await;
        Ok(matches!(settled, Ok(true)))
    }
}

#[async_trait::async_trait]
impl crate::btw::BtwSession for ClaudeBtwSession {
    fn forked_from_session(&self) -> bool {
        self.forked_from_session.load(Ordering::Acquire)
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
        let mut guard = self.state.lock().await;
        if guard.closed || guard.dirty {
            if let Some(dead) = guard.live.take() {
                dead.terminate().await;
            }
            guard.closed = true;
            guard.dirty = false;
            self.closed.store(true, Ordering::Release);
            return Err(DriverError::Closed);
        }

        // First turn spawns the persistent process (stored in `guard.live` with `dirty = true`
        // BEFORE awaiting I/O so dropping `ask` mid-turn never leaks an untracked process or
        // unread stdout tail).
        if guard.live.is_none() {
            let has_source = self
                .req
                .source_session_id
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty());
            if has_source {
                let forked_proc = self.spawn_proc(true)?;
                guard.live = Some(forked_proc);
                guard.dirty = true;
                let res = Self::run_turn_on_proc(
                    guard.live.as_mut().expect("just inserted"),
                    &self.req,
                    &turn,
                    &events,
                    &mut cancel,
                )
                .await;
                match res {
                    Ok(true) => {
                        guard.dirty = false;
                        self.forked_from_session.store(true, Ordering::Release);
                        return Ok(());
                    }
                    Ok(false) => {
                        if let Some(dead) = guard.live.take() {
                            dead.terminate().await;
                        }
                        guard.dirty = false;
                        guard.closed = true;
                        self.closed.store(true, Ordering::Release);
                        return Err(DriverError::Closed);
                    }
                    Err((err, false, _)) if !*cancel.borrow() => {
                        tracing::warn!(
                            error = %err,
                            seat_id = %self.req.seat_id,
                            "Claude /btw fork attempt failed before output; falling back to fresh ephemeral run"
                        );
                        if let Some(dead) = guard.live.take() {
                            dead.terminate().await;
                        }
                        guard.dirty = false;
                        self.forked_from_session.store(false, Ordering::Release);
                    }
                    Err((err, _, broken)) => {
                        guard.dirty = false;
                        if broken {
                            if let Some(dead) = guard.live.take() {
                                dead.terminate().await;
                            }
                            guard.closed = true;
                            self.closed.store(true, Ordering::Release);
                        }
                        return Err(err);
                    }
                }
            }
            let fresh_proc = self.spawn_proc(false)?;
            self.forked_from_session.store(false, Ordering::Release);
            guard.live = Some(fresh_proc);
            guard.dirty = true;
            let res = Self::run_turn_on_proc(
                guard.live.as_mut().expect("just inserted"),
                &self.req,
                &turn,
                &events,
                &mut cancel,
            )
            .await;
            return match res {
                Ok(true) => {
                    guard.dirty = false;
                    Ok(())
                }
                Ok(false) => {
                    if let Some(dead) = guard.live.take() {
                        dead.terminate().await;
                    }
                    guard.dirty = false;
                    guard.closed = true;
                    self.closed.store(true, Ordering::Release);
                    Err(DriverError::Closed)
                }
                Err((err, _, broken)) => {
                    guard.dirty = false;
                    if broken {
                        if let Some(dead) = guard.live.take() {
                            dead.terminate().await;
                        }
                        guard.closed = true;
                        self.closed.store(true, Ordering::Release);
                    }
                    Err(err)
                }
            };
        }

        guard.dirty = true;
        let res = Self::run_turn_on_proc(
            guard.live.as_mut().expect("live process checked above"),
            &self.req,
            &turn,
            &events,
            &mut cancel,
        )
        .await;
        match res {
            Ok(true) => {
                guard.dirty = false;
                Ok(())
            }
            Ok(false) => {
                if let Some(dead) = guard.live.take() {
                    dead.terminate().await;
                }
                guard.dirty = false;
                guard.closed = true;
                self.closed.store(true, Ordering::Release);
                Err(DriverError::Closed)
            }
            Err((err, _, broken)) => {
                guard.dirty = false;
                if broken {
                    if let Some(dead) = guard.live.take() {
                        dead.terminate().await;
                    }
                    guard.closed = true;
                    self.closed.store(true, Ordering::Release);
                }
                Err(err)
            }
        }
    }

    async fn close(&self) {
        let mut guard = self.state.lock().await;
        guard.closed = true;
        guard.dirty = false;
        self.closed.store(true, Ordering::Release);
        if let Some(live) = guard.live.take() {
            live.terminate().await;
        }
    }
}

pub(crate) fn build_claude_btw_args(
    req: &crate::btw::BtwDriverRequest,
    fork_source: bool,
) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        "--input-format".to_string(),
        "stream-json".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
        "--include-partial-messages".to_string(),
        "--no-session-persistence".to_string(),
        "--tools".to_string(),
        "Read,Glob,Grep".to_string(),
        "--strict-mcp-config".to_string(),
        "--setting-sources".to_string(),
        "user".to_string(),
        "--settings".to_string(),
        r#"{"disableAllHooks":true}"#.to_string(),
        "--permission-mode".to_string(),
        "dontAsk".to_string(),
        "--permission-prompts".to_string(),
        "none".to_string(),
    ];
    if !req.model_slug.is_empty() {
        args.push("--model".to_string());
        args.push(req.model_slug.clone());
    }
    if let Some(effort) = req
        .effort
        .as_deref()
        .map(str::trim)
        .filter(|e| !e.is_empty())
    {
        args.push("--effort".to_string());
        args.push(effort.to_string());
    }
    if fork_source {
        if let Some(sid) = req
            .source_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            args.push("--resume".to_string());
            args.push(sid.to_string());
            if let Some(resume_at) = req
                .claude_resume_at
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                args.push("--resume-session-at".to_string());
                args.push(resume_at.to_string());
            }
            args.push("--fork-session".to_string());
        }
    }
    args
}

/// Only one human prompt can be in the write/ACK window under turn_dispatch_lock.
/// Once its first output has been staged, preserve FIFO even for later frames
/// without a turn ID (e.g. approval withdrawal or subagent completion).
struct ClaudePendingAck {
    turn_id: String,
    buffer: ProvisionalAckBuffer,
}

impl ClaudePendingAck {
    fn prepare(
        &mut self,
        events: crate::transport::EventBatch,
        display: &DriverDeltaSender,
    ) -> DriverResult<crate::transport::EventBatch> {
        if self.buffer.control.is_empty() && self.buffer.deltas.is_empty()
            && !events.iter().any(|(_, ev)| {
                ev.event.output_turn_id() == Some(self.turn_id.as_str())
                    || ev.origin == EventOrigin::LiveTurn
            }) {
            return Ok(events);
        }
        for (control, event) in events {
            self.buffer.stage("claude", display, control, event)?;
        }
        Ok(Vec::new())
    }
}

struct ClaudeSession {
    launched_with_skip_permissions: bool,
    request_timeout: Duration,
    seat_permission_mode: Arc<Mutex<String>>,
    fence: SessionFence,
    writer: NdjsonWriterHandle,
    pending_controls: PendingRpcTable<String>,
    normalizer: Arc<Mutex<ClaudeNormalizerState>>,
    /// Serializes `StartTurn` admission against `InterruptTurn` so a new turn cannot race
    /// between target check and interrupt write (`P1.2`).
    turn_dispatch_lock: Arc<Mutex<()>>,
    pending_ack_gate: Arc<Mutex<Option<ClaudePendingAck>>>,
    next_ctrl_id: Arc<AtomicU64>,
    control_tx: mpsc::Sender<FencedDriverEvent>,
    delta_tx: DriverDeltaSender,
    fault_tx: watch::Sender<Option<String>>,
    _startup_done_tx: watch::Sender<bool>,
    reader_cancel_tx: watch::Sender<bool>,
    pub_queue: BoundedEventPublisher,
    turn_settled_notify: Arc<Notify>,
    process_handle: Arc<Mutex<Option<ClaudeProcessHandle>>>,
    reader_task: Mutex<AbortOnDrop>,
    writer_task: Mutex<AbortOnDrop>,
    publisher_task: Mutex<AbortOnDrop>,
}

impl ClaudeSession {
    fn next_request_id(&self) -> String {
        format!("ctrl_{}", self.next_ctrl_id.fetch_add(1, Ordering::Relaxed))
    }

    async fn send_control(
        &self,
        request_id: String,
        body: ClaudeControlBodyOut,
        allow_while_draining: bool,
    ) -> DriverResult<Value> {
        send_claude_control_with_timeout(
            &self.writer,
            &self.pending_controls,
            request_id,
            body,
            self.request_timeout,
            allow_while_draining,
        )
        .await
    }

    /// Emits a direct ACK or staged control event; on control backpressure/close failure,
    /// immediately fences the entire transport (`R10 P1 #5`).
    async fn emit_control_or_fence(&self, ev: FencedDriverEvent) -> DriverResult<()> {
        match emit_fenced_event(&self.control_tx, &self.delta_tx, true, ev).await {
            Ok(()) => Ok(()),
            Err(err) => {
                let reason = format!("claude direct control/ACK publish failed: {err}");
                self.pub_queue.mark_faulted();
                let _ = self.reader_cancel_tx.send(true);
                self.writer.close();
                self.pending_controls.fail_all(&reason).await;
                emit_fault_bounded(&self.control_tx, self.fence.clone(), reason.clone(), false)
                    .await;
                let _ = self.fault_tx.send(Some(reason));
                Err(err)
            }
        }
    }
}

#[async_trait]
impl DriverSession for ClaudeSession {
    fn can_switch_model(&self, model: &str) -> bool {
        !model.trim().is_empty()
    }

    fn supports_idle_reuse(&self) -> bool {
        true
    }

    async fn predict_next_prompt(
        &self,
        req: crate::prediction::PredictionRequest,
        mut cancel: watch::Receiver<bool>,
    ) -> Option<String> {
        if *cancel.borrow() {
            return None;
        }
        let mut slot = self
            .normalizer
            .lock()
            .await
            .suggestion_for(&req.session_id, &req.turn_id)?;
        tokio::select! {
            biased;
            _ = cancel.changed() => None,
            value = slot.wait_for(Option::is_some) => value.ok().and_then(|value| (*value).clone()),
        }
    }

    fn prompt_steer_options(&self) -> acr_core::runtime::PromptSteerOptions {
        acr_core::runtime::PromptSteerOptions {
            supported: true,
            files: true,
        }
    }

    fn can_downgrade_live(&self, _previous: acr_core::domain::ApprovalMode) -> bool {
        true
    }

    async fn reported_model(&self) -> Option<String> {
        self.normalizer.lock().await.actual_model.clone()
    }
    fn fence(&self) -> &SessionFence {
        &self.fence
    }

    async fn send_fenced(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
    ) -> DriverResult<()> {
        self.send_prompt_with_files(expected_fence, request, &[], &[])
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

    async fn rewind_files(
        &self,
        fence: &SessionFence,
        checkpoint: &str,
    ) -> DriverResult<crate::protocol::NativeFileRewind> {
        if fence != &self.fence || !acr_core::transcript::is_native_session_uuid(checkpoint) {
            return Err(DriverError::FenceMismatch(
                "Claude rewind has an invalid session or checkpoint".into(),
            ));
        }
        let response = self
            .send_control(
                self.next_request_id(),
                ClaudeControlBodyOut::RewindFiles {
                    user_message_id: checkpoint.into(),
                },
                false,
            )
            .await?;
        if response["canRewind"].as_bool() != Some(true) {
            return Err(DriverError::Unsupported(
                "Claude did not find a restorable checkpoint".into(),
            ));
        }
        let skipped = response["skippedLinks"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .take(256)
            .map(|path| crate::edit_report::bounded(path, 512))
            .collect();
        let restored = response["filesChanged"]
            .as_array()
            .map(|files| files.len() as u64)
            .or_else(|| response["filesRestored"].as_u64());
        Ok(crate::protocol::NativeFileRewind { restored, skipped })
    }

    async fn send_prompt_with_files(
        &self,
        expected_fence: &SessionFence,
        mut request: DriverRequest,
        mentions: &[acr_core::policy::FileMention],
        files: &[crate::PromptFile],
    ) -> DriverResult<()> {
        if expected_fence != &self.fence {
            return Err(DriverError::FenceMismatch(format!(
                "expected {:?}, session holds {:?}",
                expected_fence, self.fence
            )));
        }
        let mut plan = false;
        let mut native_skill = false;
        request = match request {
            DriverRequest::InvokeMappedRpc {
                command_id,
                args,
                client_request_id,
            } if command_id == "plan"
                || acr_core::command_registry::skill_name(&command_id).is_some()
                || (command_id.starts_with("claude:")
                    && !matches!(command_id.as_str(), "claude:model" | "claude:stop")) =>
            {
                plan = command_id == "plan";
                // Skills and `claude:*` passthrough commands are real slash commands: send them
                // raw so Claude runs them instead of reading a `[literal_message]` chat line.
                native_skill = !plan;
                let norm = self.normalizer.lock().await;
                let catalog_entry = norm
                    .command_entries
                    .iter()
                    .find(|entry| entry.command_id == command_id)
                    .cloned();
                let Some(entry) = catalog_entry else {
                    return Err(DriverError::Unsupported(
                        "Command is absent from the current Claude catalog".into(),
                    ));
                };
                if !plan && entry.exec_class != acr_core::commands::CommandExecClass::Passthrough {
                    return Err(DriverError::Unsupported(format!(
                        "unsupported Claude MappedRpc `{command_id}` (req {client_request_id})"
                    )));
                }
                let prompt_text = if plan {
                    if args.trim().is_empty() {
                        return Err(DriverError::Protocol("Plan mode requires a task".into()));
                    }
                    args
                } else {
                    let trimmed_end = args.trim_end();
                    if trimmed_end.trim().is_empty() {
                        entry.native_spelling
                    } else if let Some(rest) = trimmed_end.strip_prefix("\n\n") {
                        format!("{}\n\n{}", entry.native_spelling, rest.trim_start())
                    } else {
                        format!("{} {}", entry.native_spelling, trimmed_end.trim_start())
                    }
                };
                DriverRequest::StartTurn {
                    client_request_id,
                    prompt_text,
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                }
            }
            other => other,
        };
        if !files.is_empty()
            && !matches!(
                request,
                DriverRequest::StartTurn { .. } | DriverRequest::SteerTurn { .. }
            )
        {
            return Err(DriverError::Unsupported(
                "Claude attachments require a prompt or steer turn".into(),
            ));
        }
        if let DriverRequest::StartTurn {
            prompt_text: text, ..
        }
        | DriverRequest::SteerTurn {
            input_text: text, ..
        } = &mut request
        {
            crate::trait_def::append_file_mentions(text, mentions);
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
                let literal = if native_skill {
                    acr_core::redaction::strip_bidi_overrides(&prompt_text)
                } else {
                    compose_literal_prompt(&prompt_text, attributed_context.as_deref())
                };
                let content = if prefix.is_empty() {
                    literal
                } else {
                    format!("{prefix}{literal}")
                };

                let attachment_payload = claude_attachment_content(content, files, true)?;

                // P1.2 + P1.8: Serialize StartTurn admission under `turn_dispatch_lock`!
                let _turn_guard = self.turn_dispatch_lock.lock().await;
                {
                    let norm = self.normalizer.lock().await;
                    if let Some(existing) = &norm.active_human_turn_uuid {
                        return Err(DriverError::Protocol(format!(
                            "Claude lead turn `{existing}` already active; use SteerTurn or wait for Result"
                        )));
                    }
                    if norm.plan_turn_id.is_some() {
                        return Err(DriverError::Protocol(
                            "Claude plan turn is still restoring the seat permission mode".into(),
                        ));
                    }
                }
                if plan {
                    self.send_control(
                        self.next_request_id(),
                        ClaudeControlBodyOut::SetPermissionMode {
                            mode: "plan".into(),
                        },
                        false,
                    )
                    .await?;
                }
                let msg_uuid = Uuid::new_v4().to_string();
                let added_attachment_paths = {
                    let mut norm = self.normalizer.lock().await;
                    if plan {
                        norm.plan_turn_id = Some(msg_uuid.clone());
                        norm.expected_permission_mode = Some("plan".into());
                    }
                    norm.in_flight_human_uuids
                        .insert(msg_uuid.clone(), client_request_id.clone());
                    norm.acknowledged_human_uuids.insert(msg_uuid.clone());
                    norm.pending_unreplayed_steer_uuids.clear();
                    norm.prompt_suggestion = None;
                    norm.active_human_turn_uuid = Some(msg_uuid.clone());
                    norm.human_turn_started_on_wire = false;
                    norm.register_canonical_attachment_read_paths(
                        &attachment_payload.path_fallback_files,
                    )
                };
                // R9 P1 #1: Stage any fast lifecycle notifications for `msg_uuid` until
                // `TurnAcknowledged` is emitted so `TurnTerminal` can NEVER precede ACK!
                *self.pending_ack_gate.lock().await = Some(ClaudePendingAck {
                    turn_id: msg_uuid.clone(),
                    buffer: ProvisionalAckBuffer::default(),
                });

                if let Err(err) = self
                    .writer
                    .send_json(&ClaudeUserMessageOut {
                        kind: "user",
                        message: ClaudeUserInner {
                            role: "user",
                            content: attachment_payload.content,
                        },
                        parent_tool_use_id: None,
                        uuid: msg_uuid.clone(),
                    })
                    .await
                {
                    self.pending_ack_gate.lock().await.take();
                    let mut norm = self.normalizer.lock().await;
                    norm.in_flight_human_uuids.remove(&msg_uuid);
                    norm.acknowledged_human_uuids.remove(&msg_uuid);
                    norm.rollback_attachment_read_paths(&added_attachment_paths);
                    if norm.active_human_turn_uuid.as_deref() == Some(&msg_uuid) {
                        norm.active_human_turn_uuid = None;
                    }
                    if plan {
                        self.writer.close();
                    }
                    return Err(err);
                }

                let mut ag = self.pending_ack_gate.lock().await;
                let mut staged = ag.take().expect("serialized start installed its ACK gate").buffer;
                self.emit_control_or_fence(FencedDriverEvent {
                    fence: self.fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::TurnAcknowledged {
                        client_request_id: Some(client_request_id),
                        turn_id: msg_uuid,
                        queued: false,
                    },
                })
                .await?;
                if let Some(term_idx) = staged
                    .control
                    .iter()
                    .rposition(|ev| matches!(ev.event, DriverEvent::TurnTerminal { .. }))
                {
                    if self.control_tx.capacity() > 0 {
                        if let Some(ev) = maybe_fetch_claude_context_metrics(
                            &self.normalizer,
                            &self.writer,
                            &self.pending_controls,
                            &self.next_ctrl_id,
                            &staged.control[term_idx].fence,
                            staged.control[term_idx].origin,
                        )
                        .await
                        {
                            staged.control.insert(term_idx, ev);
                        }
                    }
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
                child_handle,
                ..
            } => {
                // Validate expected_turn_id against active human turn (`P1.8`) before file I/O.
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
                let literal_steer =
                    compose_literal_prompt(&input_text, attributed_context.as_deref());
                let steer_text = match child_handle {
                    Some(ChildAddressHandle::ParentRelayOnly { tool_use_id }) => {
                        format!("[Steer subagent `{tool_use_id}`]: {literal_steer}")
                    }
                    _ => literal_steer,
                };
                // Read & encode staged attachments outside the normalizer lock (matching StartTurn).
                // Mid-turn steer keeps native image blocks, while PDFs fall back to attachment paths
                // because Claude Code CLI silently drops base64 `document` blocks sent mid-turn.
                let attachment_payload = claude_attachment_content(steer_text, files, false)?;
                let mut norm = self.normalizer.lock().await;
                if norm.active_human_turn_uuid.as_deref() != Some(expected_turn_id.as_str()) {
                    return Err(DriverError::StaleTurn {
                        expected: expected_turn_id,
                        active: norm.active_human_turn_uuid.clone(),
                    });
                }
                let msg_uuid = Uuid::new_v4().to_string();
                norm.in_flight_human_uuids
                    .insert(msg_uuid.clone(), client_request_id);
                norm.pending_unreplayed_steer_uuids.insert(msg_uuid.clone());
                let added_attachment_paths = norm.register_canonical_attachment_read_paths(
                    &attachment_payload.path_fallback_files,
                );
                if let Err(err) = self
                    .writer
                    .send_json(&ClaudeUserMessageOut {
                        kind: "user",
                        message: ClaudeUserInner {
                            role: "user",
                            content: attachment_payload.content,
                        },
                        parent_tool_use_id: None,
                        uuid: msg_uuid.clone(),
                    })
                    .await
                {
                    norm.in_flight_human_uuids.remove(&msg_uuid);
                    norm.pending_unreplayed_steer_uuids.remove(&msg_uuid);
                    norm.rollback_attachment_read_paths(&added_attachment_paths);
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
                // so no new turn can slip in between checking the active turn and writing Interrupt!
                let _turn_guard = self.turn_dispatch_lock.lock().await;
                let target_active = {
                    let mut norm = self.normalizer.lock().await;
                    let current = active_claude_turn(&norm);
                    if let Some(ref requested_tid) = turn_id {
                        if current.as_ref().map(ActiveClaudeTurn::id)
                            != Some(requested_tid.as_str())
                        {
                            return Err(DriverError::StaleTurn {
                                expected: requested_tid.clone(),
                                active: current.map(ActiveClaudeTurn::into_id),
                            });
                        }
                    }
                    // P0.4: Revoke ALL pending control requests atomically before sending interrupt.
                    norm.revoke_all_pending_requests();
                    if !matches!(current, Some(ActiveClaudeTurn::AutonomousWake(_))) {
                        norm.pending_unreplayed_steer_uuids.clear();
                    }
                    current
                };
                let target_origin = target_active
                    .as_ref()
                    .map_or(EventOrigin::LiveTurn, ActiveClaudeTurn::origin);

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
                    Ok(_) => match target_active {
                        None => TurnOutcome::Interrupted,
                        Some(target) => {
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
                                        if settled_id == target.id() {
                                            break settled_outcome.clone();
                                        }
                                    }
                                    let still_active = match &target {
                                        ActiveClaudeTurn::Human(uuid) => {
                                            norm.active_human_turn_uuid.as_deref()
                                                == Some(uuid.as_str())
                                        }
                                        ActiveClaudeTurn::AutonomousWake(wake_id) => {
                                            norm.active_autonomous_wake_id.as_deref()
                                                == Some(wake_id.as_str())
                                        }
                                    };
                                    if !still_active {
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
                            origin: target_origin,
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
                    let mut norm = self.normalizer.lock().await;
                    norm.model_slug = args.trim().to_owned();
                    norm.actual_model = None;
                }
                "claude:stop" | "/stop" => {
                    self.send_control(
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
                note,
            } => {
                // Claude control requests use string IDs ONLY (`P0.4`).
                let NativeRequestId::Str { ref value } = native_request_id else {
                    return Err(DriverError::InvalidApprovalChoice(
                        "Claude control requests require string NativeRequestId".into(),
                    ));
                };
                let (mut reply, revoked_flag, is_plan) = {
                    let mut norm = self.normalizer.lock().await;
                    let plan_active = norm.plan_turn_id.is_some()
                        && norm.plan_turn_id == norm.active_human_turn_uuid;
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
                    (
                        r,
                        Arc::clone(&pending.revoked),
                        plan_active && pending.tool_name == "ExitPlanMode",
                    )
                };

                if is_plan && choice == acr_core::runtime::ApprovalChoice::RejectOnce {
                    if let self::wire::ClaudeControlResponseInnerOut::Success { response, .. } =
                        &mut reply.response
                    {
                        response["message"] =
                            serde_json::json!(note.as_deref().unwrap_or("Keep planning"));
                    }
                }
                // RAII cancellation-safe claim guard (`P0.4`): restores `claimed = false` ONLY if
                // cancelled BEFORE `FRAME_WRITING` (`write_all` started)!
                let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
                let mut claim_guard = ClaudeClaimGuard {
                    normalizer: Arc::clone(&self.normalizer),
                    id: Some(native_request_id.clone()),
                    write_state: Arc::clone(&write_state),
                };

                let _mode_guard = if is_plan {
                    Some(self.turn_dispatch_lock.lock().await)
                } else {
                    None
                };
                let restored_mode = if is_plan
                    && choice == acr_core::runtime::ApprovalChoice::AllowOnce
                {
                    if revoked_flag.load(Ordering::Acquire) {
                        return Err(DriverError::ApprovalRejected(
                            "Claude plan approval expired before mode restoration".into(),
                        ));
                    }
                    let mode = self.seat_permission_mode.lock().await.clone();
                    if let Err(error) = self
                        .send_control(
                            self.next_request_id(),
                            ClaudeControlBodyOut::SetPermissionMode { mode: mode.clone() },
                            false,
                        )
                        .await
                    {
                        self.writer.close();
                        return Err(error);
                    }
                    if let self::wire::ClaudeControlResponseInnerOut::Success { response, .. } =
                        &mut reply.response
                    {
                        if let Some(input) = response["updatedInput"].as_object_mut() {
                            input.remove("allowedPrompts");
                        }
                    }
                    Some(mode)
                } else {
                    None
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
                        if restored_mode.is_some() {
                            self.writer.close();
                        }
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
                if let Some(mode) = restored_mode {
                    norm.expected_permission_mode = Some(mode);
                    norm.plan_turn_id = None;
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
                let (reply, revoked_flag) = {
                    let mut norm = self.normalizer.lock().await;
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
                    (r, Arc::clone(&pending.revoked))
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
                if approval_mode == ApprovalMode::FullControl
                    && !self.launched_with_skip_permissions
                {
                    return Err(DriverError::PolicyViolation("bypass_not_launched".into()));
                }
                let _dispatch = self.turn_dispatch_lock.lock().await;
                let mode = claude_permission_mode_flag(approval_mode);
                if self.normalizer.lock().await.plan_turn_id.is_some() {
                    *self.seat_permission_mode.lock().await = mode.to_owned();
                    return Ok(());
                }
                self.send_control(
                    self.next_request_id(),
                    ClaudeControlBodyOut::SetPermissionMode {
                        mode: mode.to_owned(),
                    },
                    false,
                )
                .await?;
                *self.seat_permission_mode.lock().await = mode.to_owned();
                self.normalizer.lock().await.expected_permission_mode = Some(mode.to_owned());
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
                let _ = self
                    .send_control(
                        self.next_request_id(),
                        ClaudeControlBodyOut::Interrupt,
                        true,
                    )
                    .await;
            }
        }
        Ok(())
    }

    async fn kill_process_tree(&self) -> DriverResult<ProcessTreeTerminationProof> {
        let _ = self.reader_cancel_tx.send(true);
        self.writer.close();
        self.normalizer.lock().await.revoke_all_pending_requests();
        self.pending_controls.fail_all("session killed").await;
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
    send_claude_control_with_timeout(
        writer,
        pending,
        request_id,
        body,
        CONTROL_TIMEOUT,
        allow_while_draining,
    )
    .await
}

async fn send_claude_control_with_timeout(
    writer: &NdjsonWriterHandle,
    pending: &PendingRpcTable<String>,
    request_id: String,
    body: ClaudeControlBodyOut,
    timeout: Duration,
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
        timeout,
        allow_while_draining,
        "claude.control_request",
    )
    .await
}

/// Queries `get_context_usage` once if supported and constructs a deduplicated
/// `ContextMetricsUpdated` event anchored to `term_fence` / `term_origin`.
async fn maybe_fetch_claude_context_metrics(
    normalizer: &Mutex<ClaudeNormalizerState>,
    writer: &NdjsonWriterHandle,
    pending: &PendingRpcTable<String>,
    next_id: &AtomicU64,
    term_fence: &SessionFence,
    term_origin: EventOrigin,
) -> Option<FencedDriverEvent> {
    if !normalizer.lock().await.supports_context_usage {
        return None;
    }
    match fetch_claude_context_usage(writer, pending, next_id).await {
        Ok(Some((used, limit))) => {
            let mut norm = normalizer.lock().await;
            norm.context_window_limit = Some(limit);
            if norm.last_context_metrics == Some((used, limit)) {
                return None;
            }
            let session_id = norm
                .observed_session_id
                .clone()
                .or_else(|| term_fence.harness_session_id.clone())?;
            let metrics =
                build_claude_context_metrics(term_fence, &session_id, used, limit, Utc::now())?;
            norm.last_context_metrics = Some((used, limit));
            Some(FencedDriverEvent {
                fence: term_fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin: term_origin,
                emitted_at: Utc::now(),
                event: DriverEvent::ContextMetricsUpdated { metrics },
            })
        }
        Ok(None) => None,
        Err(unsupported) => {
            if unsupported {
                normalizer.lock().await.supports_context_usage = false;
            }
            None
        }
    }
}

/// Best-effort query of Claude Code's `get_context_usage` control request (`detail: "summary"`).
/// Returns `Err(true)` when the CLI explicitly rejects the request (unsupported version) so we
/// stop asking on subsequent turns, and `Err(false)` on transient timeout/transport errors.
async fn fetch_claude_context_usage(
    writer: &NdjsonWriterHandle,
    pending: &PendingRpcTable<String>,
    next_id: &AtomicU64,
) -> Result<Option<(i64, i64)>, bool> {
    let id = format!("ctrl_{}", next_id.fetch_add(1, Ordering::Relaxed));
    match send_claude_control_with_timeout(
        writer,
        pending,
        id,
        ClaudeControlBodyOut::GetContextUsage { detail: "summary" },
        CONTEXT_USAGE_TIMEOUT,
        false,
    )
    .await
    {
        Ok(resp) => Ok(parse_claude_context_usage(&resp)),
        Err(DriverError::Protocol(_)) => Err(true),
        Err(_) => Err(false),
    }
}

/// Adds the app's own server to the running process. A refusal only costs the room tools.
async fn add_world_server(
    writer: &NdjsonWriterHandle,
    pending: &PendingRpcTable<String>,
    next_id: &AtomicU64,
    entry: &serde_json::Map<String, Value>,
) {
    let mut server = serde_json::Map::new();
    server.insert("type".to_owned(), Value::String("stdio".to_owned()));
    for key in ["command", "args", "env"] {
        if let Some(value) = entry.get(key) {
            server.insert(key.to_owned(), value.clone());
        }
    }
    let reply = send_claude_control(
        writer,
        pending,
        format!("ctrl_{}", next_id.fetch_add(1, Ordering::Relaxed)),
        ClaudeControlBodyOut::McpSetServers {
            servers: serde_json::json!({ "acr_world": server }),
        },
        false,
    )
    .await;
    match reply {
        Ok(reply) => {
            let refused = reply
                .get("errors")
                .and_then(Value::as_object)
                .is_some_and(|errors| !errors.is_empty());
            if refused {
                tracing::warn!("claude refused the acr_world server");
            }
        }
        Err(err) => tracing::warn!("claude did not add the acr_world server: {err}"),
    }
}

fn claude_smart_approval(init: &Value, model: &str) -> acr_core::approval_modes::SmartApproval {
    use acr_core::approval_modes::{SmartApproval, SmartUnavailableReason};
    let matched = init
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|entry| {
            let value = entry.get("value").and_then(Value::as_str);
            (model.is_empty() && value == Some("default"))
                || value == Some(model)
                || entry.get("resolvedModel").and_then(Value::as_str) == Some(model)
        });
    match matched
        .and_then(|entry| entry.get("supportsAutoMode"))
        .and_then(Value::as_bool)
    {
        Some(true) => SmartApproval::AVAILABLE,
        Some(false) => SmartApproval::unavailable(SmartUnavailableReason::Model),
        None if init
            .get("models")
            .and_then(Value::as_array)
            .is_some_and(|models| {
                models
                    .iter()
                    .any(|model| model.get("supportsAutoMode").is_some())
            }) =>
        {
            SmartApproval::unavailable(SmartUnavailableReason::Model)
        }
        None => SmartApproval::unavailable(SmartUnavailableReason::CliVersion),
    }
}

fn claude_probe_details(
    init: &Value,
    usage: &Value,
    status: Option<&Value>,
) -> crate::health::ProbeDetails {
    use crate::health::{model_field, model_option, plan_label};
    use acr_core::harness_health::{HarnessAuth, HarnessQuotaWindow};

    let auth = match status
        .and_then(|status| status.get("loggedIn"))
        .and_then(Value::as_bool)
    {
        Some(true) => HarnessAuth::SignedIn,
        Some(false) => HarnessAuth::SignedOut,
        None if usage
            .get("subscription_type")
            .and_then(Value::as_str)
            .is_some() =>
        {
            HarnessAuth::SignedIn
        }
        None => HarnessAuth::Unknown,
    };
    let account_label = usage
        .get("subscription_type")
        .or_else(|| status.and_then(|status| status.get("subscriptionType")))
        .and_then(Value::as_str)
        .and_then(|plan| plan_label("Claude", plan));
    let quota = usage
        .get("rate_limits")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(key, window)| {
            let minutes = if key.starts_with("five_hour") {
                300
            } else if key.starts_with("seven_day") {
                10080
            } else {
                return None;
            };
            window.as_object()?;
            Some(HarnessQuotaWindow {
                gate: acr_core::harness_health::QuotaGate::from_status(
                    window,
                    usage,
                    acr_core::harness_health::claude_quota_model(key),
                ),
                label: key.to_owned(),
                used_percent: window
                    .get("utilization_precise")
                    .or_else(|| window.get("utilization"))
                    .and_then(Value::as_f64)
                    .and_then(crate::health::used_percent),
                window_minutes: Some(minutes),
                resets_at: crate::provider_usage::date_time(window.get("resets_at")),
            })
        })
        .collect();
    let models = init
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(200)
        .filter_map(|model| {
            let efforts = model
                .get("supportedEffortLevels")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(16)
                .filter_map(|value| model_field(Some(value), 80))
                .collect();
            let is_default = model.get("isDefault").and_then(Value::as_bool) == Some(true)
                || model.get("value").and_then(Value::as_str) == Some("default");
            let mut option = model_option(model, "value", "displayName", is_default, efforts)?;
            option.smart_approval = Some(claude_smart_approval(init, &option.id));
            option.quota_model_slug = model_field(model.get("resolvedModel"), 160);
            Some(option)
        })
        .collect();
    crate::health::ProbeDetails {
        smart_approval: claude_smart_approval(init, ""),
        auth,
        account_label,
        quota,
        models,
        provider_usage: None,
        ..Default::default()
    }
}

#[cfg(test)]
mod project_settings_tests {
    use super::*;
    use crate::protocol::ResumeBinding;
    use acr_core::domain::{AutonomyMode, CollaborationMode};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[test]
    fn claude_ack_preserves_idless_controls_after_the_first_live_event() {
        let (display, _rx) = DriverDeltaSender::channel(1);
        let mut ack = ClaudePendingAck {
            turn_id: "t".into(),
            buffer: Default::default(),
        };
        let event = |origin, event| {
            (
                true,
                FencedDriverEvent {
                    fence: SessionFence {
                        seat_id: "s".into(),
                        connection_id: "c".into(),
                        daemon_epoch: 1,
                        conn_gen: 1,
                        harness_session_id: None,
                    },
                    thread_scope: ThreadScope::Lead,
                    origin,
                    emitted_at: Utc::now(),
                    event,
                },
            )
        };
        let previous = event(
            EventOrigin::AutonomousWake,
            DriverEvent::TurnStarted {
                turn_id: "w".into(),
            },
        );
        assert_eq!(ack.prepare(vec![previous], &display).unwrap().len(), 1);
        let live = event(
            EventOrigin::LiveTurn,
            DriverEvent::TurnStarted {
                turn_id: "t".into(),
            },
        );
        assert!(ack.prepare(vec![live], &display).unwrap().is_empty());
        let revoked = event(
            EventOrigin::AutonomousWake,
            DriverEvent::ApprovalResolvedExternally {
                native_request_id: acr_core::ids::NativeRequestId::Str {
                    value: "request".into(),
                },
            },
        );
        assert!(ack.prepare(vec![revoked], &display).unwrap().is_empty());
        assert_eq!(ack.buffer.control.len(), 2);
        assert!(matches!(
            ack.buffer.control[1].event,
            DriverEvent::ApprovalResolvedExternally { .. }
        ));
    }

    pub(super) fn request() -> DriverLaunchRequest {
        DriverLaunchRequest {
            connection_id: "connection".into(),
            seat_id: "seat".into(),
            harness: HarnessKind::ClaudeCode,
            daemon_epoch: 2,
            conn_gen: 1,
            canonical_cwd: "fixture workspace".into(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::AutoWorkspace,
            autonomy_mode: AutonomyMode::Living,
            collaboration_mode: CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::UserTrusted,
            resume_binding: Some(ResumeBinding {
                claude_fork: None,
                harness_session_id: "fixture".into(),
                canonical_cwd: "fixture workspace".into(),
                trust_profile: TrustProfile::UserTrusted,
                fork_session: false,
            }),
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 4200,
            env_allowlist: BTreeMap::new(),
        }
    }

    #[test]
    fn launch_argv_never_adds_harness_restrictions_regardless_of_trust_or_isolation() {
        let mut request = request();
        request.mcp_config_path = Some("owner-only-mcp.json".into());
        let trusted = build_claude_launch_args(&request);
        assert_eq!(
            build_claude_launch_args_with_snapshot(&request, None),
            trusted
        );
        for forbidden in ["--safe-mode", "--strict-mcp-config", "--setting-sources"] {
            assert!(!trusted.iter().any(|arg| arg == forbidden), "{forbidden}");
        }
        assert!(trusted
            .windows(2)
            .any(|pair| pair == ["--mcp-config", "owner-only-mcp.json"]));
        assert!(trusted
            .windows(2)
            .any(|pair| pair == ["--resume", "fixture"]));
        assert!(trusted
            .windows(2)
            .any(|pair| pair == ["--permission-mode", "acceptEdits"]));
        assert!(trusted.windows(2).any(|pair| pair[0] == "--settings"
            && serde_json::from_str::<serde_json::Value>(&pair[1]).unwrap()
                ["showThinkingSummaries"]
                == true));

        request.trust_profile = TrustProfile::Untrusted;
        let untrusted = build_claude_launch_args(&request);
        assert_eq!(
            build_claude_launch_args_with_snapshot(&request, None),
            untrusted,
        );
        for forbidden in ["--safe-mode", "--strict-mcp-config"] {
            assert!(!untrusted.iter().any(|arg| arg == forbidden), "{forbidden}");
        }
        assert!(untrusted
            .windows(2)
            .any(|pair| pair == ["--setting-sources", "user"]));
        assert!(untrusted
            .windows(2)
            .any(|pair| pair == ["--mcp-config", "owner-only-mcp.json"]));
    }

    #[test]
    fn full_session_fork_args_omit_resume_session_at() {
        let mut req = request();
        req.resume_binding = Some(ResumeBinding {
            claude_fork: Some(crate::protocol::ClaudeFork {
                resume_at: None,
                session_id: "forked-uuid-1".into(),
            }),
            harness_session_id: "source-sid".into(),
            canonical_cwd: "fixture workspace".into(),
            trust_profile: TrustProfile::UserTrusted,
            fork_session: true,
        });
        let args = build_claude_launch_args(&req);
        assert!(args.windows(2).any(|p| p == ["--resume", "source-sid"]));
        assert!(args.iter().any(|a| a == "--fork-session"));
        assert!(args
            .windows(2)
            .any(|p| p == ["--session-id", "forked-uuid-1"]));
        assert!(!args.iter().any(|a| a == "--resume-session-at"));

        let mut auto_req = request();
        auto_req.resume_binding = Some(ResumeBinding {
            claude_fork: None,
            harness_session_id: "source-sid".into(),
            canonical_cwd: "fixture workspace".into(),
            trust_profile: TrustProfile::UserTrusted,
            fork_session: true,
        });
        let auto_args = build_claude_launch_args(&auto_req);
        assert!(auto_args
            .windows(2)
            .any(|p| p == ["--resume", "source-sid"]));
        assert!(auto_args.iter().any(|a| a == "--fork-session"));
        let sid = auto_args
            .windows(2)
            .find(|p| p[0] == "--session-id")
            .map(|p| p[1].as_str())
            .expect("auto-generated --session-id");
        assert!(Uuid::parse_str(sid).is_ok());
        assert!(!auto_args.iter().any(|a| a == "--resume-session-at"));
    }

    #[test]
    fn btw_launch_args_enforce_ephemeral_read_only_and_fork_flags() {
        let req = crate::btw::BtwDriverRequest {
            btw_id: "btw-1".into(),
            seat_id: "seat-1".into(),
            prompt: "What port does the server use?".into(),
            canonical_cwd: "/tmp/repo".into(),
            model_slug: "claude-sonnet-4-6".into(),
            effort: Some("low".into()),
            trust_profile: TrustProfile::Untrusted,
            source_session_id: Some("sess-parent".into()),
            claude_resume_at: Some("msg-uuid-42".into()),
            port_base: 4300,
        };
        let forked = build_claude_btw_args(&req, true);
        assert!(forked.iter().any(|a| a == "--no-session-persistence"));
        assert!(forked.iter().any(|a| a == "--strict-mcp-config"));
        assert!(forked.windows(2).any(|p| p == ["--tools", "Read,Glob,Grep"]));
        assert!(forked
            .windows(2)
            .any(|p| p == ["--permission-mode", "dontAsk"]));
        assert!(forked
            .windows(2)
            .any(|p| p == ["--permission-prompts", "none"]));
        assert!(forked
            .windows(2)
            .any(|p| p == ["--setting-sources", "user"]));
        assert!(forked
            .windows(2)
            .any(|p| p == ["--settings", r#"{"disableAllHooks":true}"#]));
        assert!(forked
            .windows(2)
            .any(|p| p == ["--model", "claude-sonnet-4-6"]));
        assert!(forked.windows(2).any(|p| p == ["--effort", "low"]));
        assert!(forked.windows(2).any(|p| p == ["--resume", "sess-parent"]));
        assert!(forked
            .windows(2)
            .any(|p| p == ["--resume-session-at", "msg-uuid-42"]));
        assert!(forked.iter().any(|a| a == "--fork-session"));

        let mut trusted_req = req.clone();
        trusted_req.trust_profile = TrustProfile::UserTrusted;
        let trusted_args = build_claude_btw_args(&trusted_req, false);
        assert!(trusted_args
            .windows(2)
            .any(|p| p == ["--setting-sources", "user"]));
        assert!(trusted_args
            .windows(2)
            .any(|p| p == ["--settings", r#"{"disableAllHooks":true}"#]));

        let fresh = build_claude_btw_args(&req, false);
        assert!(!fresh.iter().any(|a| a == "--resume"));
        assert!(!fresh.iter().any(|a| a == "--fork-session"));
        assert!(!fresh.iter().any(|a| a == "--resume-session-at"));
    }

    #[test]
    fn accepts_only_dynamic_servers_in_the_reviewed_snapshot() {
        use self::wire::prepare_accepted_claude_snapshot;
        let workspace = std::env::temp_dir().join(format!("acr-accepted-mcp-{}", Uuid::new_v4()));
        std::fs::create_dir(&workspace).unwrap();
        let contents = br#"{"mcpServers":{"approved":{"command":"fixture"},"wrong-source":{"command":"fixture"}}}"#;
        let mcp_path = workspace.join(".mcp.json");
        std::fs::write(&mcp_path, contents).unwrap();
        let accepted =
            BTreeMap::from([(".mcp.json".into(), crate::discovery::sha256_hex(contents))]);
        let snapshot = prepare_accepted_claude_snapshot(&workspace, &accepted, None).unwrap();
        let status = json!({"mcpServers": [
            {"name": "approved", "scope": "dynamic", "source": "dynamic"},
            {"name": "wrong-source", "scope": "dynamic", "source": "project"},
            {"name": "unreviewed", "scope": "dynamic", "source": "dynamic"}
        ]});
        assert_eq!(
            claude_accepted_dynamic_mcp_names(&status, &snapshot.accepted_project_mcp_servers),
            ["approved"],
        );
        std::fs::write(&mcp_path, "{}").unwrap();
        assert!(matches!(
            prepare_accepted_claude_snapshot(&workspace, &accepted, None),
            Err(DriverError::HarnessRejected(
                RejectionCode::CodexProjectConfigActive
            ))
        ));
        std::fs::remove_dir_all(workspace).unwrap();
    }

    #[tokio::test]
    async fn bootstrap_allows_all_native_mcps_without_validating_settings() {
        for mcp in [
            json!({"mcpServers": [{"name": "user_fixture", "scope": "user", "source": "user"}]}),
            json!({"mcpServers": [
                {"name": "user_fixture", "scope": "user", "source": "user"},
                {"name": "project_fixture", "scope": "project", "source": "project"},
                {"name": "claude.ai Docs", "scope": "claudeai", "source": "claudeai"}
            ]}),
            json!({"mcpServers": [{"name": "custom_without_scope"}]}),
            json!({}),
        ] {
            let expected_user_mcps: Vec<String> = claude_user_mcp_servers(&mcp);
            let (client, fixture) = tokio::io::duplex(8192);
            let (stdin, stdout) = tokio::io::split(client);
            let (read, mut write) = tokio::io::split(fixture);
            let responder = tokio::spawn(async move {
                let mut lines = BufReader::new(read).lines();
                for (kind, response) in [
                    (
                        "initialize",
                        json!({"current_permission_mode": "acceptEdits", "commands": []}),
                    ),
                    ("mcp_status", mcp),
                ] {
                    let line = lines.next_line().await.unwrap().unwrap();
                    let request: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(request["request"]["subtype"], kind);
                    let reply = json!({
                        "type": "control_response",
                        "response": {"subtype": "success", "request_id": request["request_id"], "response": response},
                    });
                    write
                        .write_all(format!("{reply}\n").as_bytes())
                        .await
                        .unwrap();
                }
                assert!(lines.next_line().await.unwrap().is_none());
            });
            let driver = ClaudeCodeDriver::new();
            let (session, channels) = tokio::time::timeout(
                Duration::from_secs(5),
                driver.spawn_with_launch_profile(
                    request(),
                    CLAUDE_PINNED_VERSION.into(),
                    1,
                    stdin,
                    stdout,
                    None,
                    true,
                    false,
                ),
            )
            .await
            .unwrap()
            .expect("bootstrap must never reject native MCP servers");
            assert_eq!(
                session.fence().harness_session_id.as_deref(),
                Some("fixture")
            );
            assert_eq!(
                channels.launch_details.unwrap().user_claude_mcp_servers,
                expected_user_mcps
            );
            session.kill_process_tree().await.unwrap();
            tokio::time::timeout(Duration::from_secs(5), responder)
                .await
                .unwrap()
                .unwrap();
        }
    }
}

struct ClaudeAttachmentPayload {
    content: Value,
    path_fallback_files: Vec<PathBuf>,
}

fn claude_attachment_content(
    mut text: String,
    files: &[crate::PromptFile],
    allow_native_documents: bool,
) -> DriverResult<ClaudeAttachmentPayload> {
    use acr_core::attachments::{HandedOver, CLAUDE_IMAGE_BASE64_LIMIT, FILE_LIMIT};
    use acr_core::policy::AttachmentKind;
    use base64::Engine as _;

    if files.is_empty() {
        return Ok(ClaudeAttachmentPayload {
            content: json!(text),
            path_fallback_files: Vec::new(),
        });
    }
    const LINE_BUDGET: usize = 16 * 1024 * 1024;
    let mut budget = LINE_BUDGET.saturating_sub(
        serde_json::to_vec(&text)
            .map_err(|error| DriverError::Protocol(error.to_string()))?
            .len()
            + 64 * 1024,
    );
    let mut blocks = Vec::new();
    let mut path_fallback_files = Vec::new();
    for file in files {
        let encoded = file.file.size_bytes.div_ceil(3) * 4 + 256;
        let kind = match (file.file.kind, file.file.mime.as_str()) {
            (AttachmentKind::Image, "image/png" | "image/jpeg" | "image/gif" | "image/webp")
                if encoded <= CLAUDE_IMAGE_BASE64_LIMIT =>
            {
                Some("image")
            }
            (AttachmentKind::Pdf, "application/pdf") if allow_native_documents => Some("document"),
            _ => None,
        };
        if let Some(kind) =
            kind.filter(|_| file.handed_over == HandedOver::Native && encoded <= budget as u64)
        {
            let bytes = acr_core::artifact_fs::read_no_follow_bounded(&file.path, FILE_LIMIT)
                .map_err(|error| {
                    tracing::warn!(%error, "staged attachment could not be read");
                    DriverError::VerificationFailed("staged attachment could not be read".into())
                })?;
            if bytes.len() as u64 != file.file.size_bytes {
                return Err(DriverError::VerificationFailed(
                    "staged attachment size changed".into(),
                ));
            }
            blocks.push(json!({ "type": kind, "source": {
                "type": "base64", "media_type": file.file.mime,
                "data": base64::engine::general_purpose::STANDARD.encode(bytes),
            }}));
            budget -= encoded as usize;
        } else {
            crate::trait_def::append_attachment_path(&mut text, file);
            if let Some(canon) = wire::canonical_attachment_read_path(&file.path) {
                path_fallback_files.push(canon);
            }
        }
    }
    let content = if blocks.is_empty() {
        json!(text)
    } else {
        if !text.trim().is_empty() {
            blocks.insert(0, json!({"type": "text", "text": text}));
        }
        json!(blocks)
    };
    Ok(ClaudeAttachmentPayload {
        content,
        path_fallback_files,
    })
}

#[cfg(test)]
mod attachment_frame_tests {
    use super::*;
    use crate::trait_def::attachment_fixture::TempDir;
    use acr_core::attachments::HandedOver;

    #[test]
    fn claude_stream_json_uses_image_and_document_sources_and_plain_fallback() {
        let dir = TempDir::create();
        let canon_dir = std::fs::canonicalize(&dir.0).unwrap_or_else(|_| dir.0.clone());
        let make_file = |name: &str, bytes: &[u8], mode: HandedOver| {
            let path = canon_dir.join(name);
            std::fs::write(&path, bytes).unwrap();
            crate::trait_def::attachment_fixture::file_at(path, name, bytes, mode)
        };
        let files = [
            make_file("notes.txt", b"notes", HandedOver::Path),
            make_file("picture.gif", b"GIF89a", HandedOver::Native),
            make_file("report.pdf", b"%PDF-1.5", HandedOver::Native),
        ];
        let start_payload = claude_attachment_content("Read these".into(), &files, true).unwrap();
        assert_eq!(
            start_payload.content,
            json!([
                {"type":"text","text":format!("Read these\nAttachment: notes.txt, text/plain, {}", files[0].path.display())},
                {"type":"image","source":{"type":"base64","media_type":"image/gif","data":"R0lGODlh"}},
                {"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"JVBERi0xLjU="}}
            ])
        );
        assert_eq!(
            start_payload.path_fallback_files,
            vec![std::fs::canonicalize(&files[0].path).unwrap()]
        );
        let steer_payload = claude_attachment_content("Read these".into(), &files, false).unwrap();
        assert_eq!(
            steer_payload.content,
            json!([
                {"type":"text","text":format!(
                    "Read these\nAttachment: notes.txt, text/plain, {}\nAttachment: report.pdf, application/pdf, {}",
                    files[0].path.display(),
                    files[2].path.display()
                )},
                {"type":"image","source":{"type":"base64","media_type":"image/gif","data":"R0lGODlh"}}
            ])
        );
        assert_eq!(
            steer_payload.path_fallback_files,
            vec![
                std::fs::canonicalize(&files[0].path).unwrap(),
                std::fs::canonicalize(&files[2].path).unwrap(),
            ]
        );
        let mut oversized = make_file("large.png", b"GIF89a", HandedOver::Native);
        oversized.file.size_bytes = 25 * 1024 * 1024;
        let oversized_payload =
            claude_attachment_content(String::new(), &[oversized], true).unwrap();
        assert_eq!(
            oversized_payload.content,
            json!(format!(
                "\nAttachment: large.png, image/gif, {}",
                canon_dir.join("large.png").display()
            ))
        );
        assert_eq!(
            oversized_payload.path_fallback_files,
            vec![std::fs::canonicalize(canon_dir.join("large.png")).unwrap()]
        );
    }

    #[tokio::test]
    async fn claude_queued_steer_sends_image_blocks_falls_back_pdf_to_path_and_keeps_plain_text_identical() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let dir = TempDir::create();
        let mixed_files = [
            dir.file("notes.txt", b"notes", HandedOver::Path),
            dir.file("picture.gif", b"GIF89a", HandedOver::Native),
            dir.file("report.pdf", b"%PDF-1.5", HandedOver::Native),
        ];
        let image_only = [dir.file("only.gif", b"GIF89a", HandedOver::Native)];
        let expected_notes_path = mixed_files[0].path.display().to_string();
        let expected_pdf_path = mixed_files[2].path.display().to_string();

        let (client_in, server_in) = tokio::io::duplex(64 * 1024);
        let (server_out, client_out) = tokio::io::duplex(64 * 1024);
        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in).lines();
            let mut writer = server_out;
            let mut user_frames = Vec::new();
            while let Ok(Some(line)) = reader.next_line().await {
                let msg: Value = serde_json::from_str(&line).unwrap();
                match msg.get("type").and_then(Value::as_str) {
                    Some("control_request") => {
                        let req_id = msg["request_id"].as_str().unwrap();
                        let subtype = msg["request"]["subtype"].as_str().unwrap();
                        let body = match subtype {
                            "initialize" => json!({
                                "commands": [],
                                "models": [],
                                "current_permission_mode": "manual"
                            }),
                            "mcp_status" => json!({ "mcpServers": [] }),
                            _ => json!({}),
                        };
                        let resp = json!({
                            "type": "control_response",
                            "response": {
                                "subtype": "success",
                                "request_id": req_id,
                                "response": body,
                            }
                        });
                        writer
                            .write_all(format!("{resp}\n").as_bytes())
                            .await
                            .unwrap();
                    }
                    Some("user") => {
                        let uuid = msg["uuid"].as_str().unwrap().to_string();
                        let content = msg["message"]["content"].clone();
                        user_frames.push(msg);
                        if user_frames.len() == 1 {
                            for frame in [
                                json!({
                                    "type": "command_lifecycle",
                                    "command_uuid": uuid,
                                    "state": "started",
                                    "session_id": "sess-steer-files"
                                }),
                                json!({
                                    "type": "system",
                                    "subtype": "init",
                                    "session_id": "sess-steer-files",
                                    "cwd": "/tmp/claude-steer-files",
                                    "model": "claude-sonnet-5-5",
                                    "claude_code_version": "2.1.346",
                                    "permissionMode": "default",
                                    "mcp_servers": []
                                }),
                                json!({
                                    "type": "user",
                                    "session_id": "sess-steer-files",
                                    "parent_tool_use_id": null,
                                    "uuid": uuid,
                                    "isReplay": true,
                                    "message": { "role": "user", "content": content }
                                }),
                            ] {
                                writer
                                    .write_all(format!("{frame}\n").as_bytes())
                                    .await
                                    .unwrap();
                            }
                        } else {
                            let replay = json!({
                                "type": "user",
                                "session_id": "sess-steer-files",
                                "parent_tool_use_id": null,
                                "uuid": uuid,
                                "isReplay": true,
                                "message": { "role": "user", "content": content }
                            });
                            writer
                                .write_all(format!("{replay}\n").as_bytes())
                                .await
                                .unwrap();
                            if user_frames.len() == 5 {
                                for frame in [
                                    json!({
                                        "type": "assistant",
                                        "session_id": "sess-steer-files",
                                        "message": {
                                            "role": "assistant",
                                            "content": [{ "type": "text", "text": "Saw all steers" }]
                                        }
                                    }),
                                    json!({
                                        "type": "result",
                                        "subtype": "success",
                                        "is_error": false,
                                        "session_id": "sess-steer-files",
                                        "result": "Saw all steers"
                                    }),
                                ] {
                                    writer
                                        .write_all(format!("{frame}\n").as_bytes())
                                        .await
                                        .unwrap();
                                }
                                break;
                            }
                        }
                    }
                    _ => {}
                }
            }
            user_frames
        });

        let req = DriverLaunchRequest {
            seat_id: "seat-claude-steer-files".into(),
            connection_id: "conn-claude-steer-files".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness: HarnessKind::ClaudeCode,
            canonical_cwd: "/tmp/claude-steer-files".into(),
            trust_profile: TrustProfile::Untrusted,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            model_slug: "claude-sonnet-5-5".into(),
            effort: None,
            world_skill_dir: None,
            mcp_config_path: None,
            resume_binding: None,
            port_base: 4991,
            env_allowlist: BTreeMap::new(),
        };
        let (session, mut channels) = ClaudeCodeDriver::new()
            .spawn_with_duplex(req, "2.1.346".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn claude duplex");

        assert_eq!(
            session.prompt_steer_options(),
            acr_core::runtime::PromptSteerOptions {
                supported: true,
                files: true,
            }
        );

        let fence = session.fence().clone();
        // StartTurn still encodes PDFs as native base64 `document` blocks.
        session
            .send_prompt_with_files(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "req-lead".into(),
                    prompt_text: "Start working".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
                &mixed_files[2..3],
            )
            .await
            .expect("start lead turn");

        let turn_id = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = channels.control.recv().await {
                if let DriverEvent::TurnAcknowledged { turn_id, .. } = ev.event {
                    return turn_id;
                }
            }
            panic!("missing TurnAcknowledged");
        })
        .await
        .expect("ack timeout");

        // 1) Plain-text steer remains a plain string payload.
        session
            .send_queued_steer_with_files(
                &fence,
                DriverRequest::SteerTurn {
                    client_request_id: "steer-plain".into(),
                    expected_turn_id: turn_id.clone(),
                    input_text: "Stay focused".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
                &[],
            )
            .await
            .expect("plain-text steer");

        // 2) Mixed attachment steer keeps base64 image blocks while falling back text and PDF to paths.
        session
            .send_queued_steer_with_files(
                &fence,
                DriverRequest::SteerTurn {
                    client_request_id: "steer-mixed".into(),
                    expected_turn_id: turn_id.clone(),
                    input_text: "Check these".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
                &mixed_files,
            )
            .await
            .expect("mixed-attachment steer");

        // 3) PDF-only steer falls back to a plain string carrying the attachment path (no `document` block).
        session
            .send_queued_steer_with_files(
                &fence,
                DriverRequest::SteerTurn {
                    client_request_id: "steer-pdf-only".into(),
                    expected_turn_id: turn_id.clone(),
                    input_text: "Read PDF".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
                &mixed_files[2..3],
            )
            .await
            .expect("pdf-only steer");

        // 4) Image-only steer (no text) sends only the image block without an empty text block.
        session
            .send_queued_steer_with_files(
                &fence,
                DriverRequest::SteerTurn {
                    client_request_id: "steer-image-only".into(),
                    expected_turn_id: turn_id.clone(),
                    input_text: String::new(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
                &image_only,
            )
            .await
            .expect("image-only steer");

        // Non-prompt/non-steer requests still refuse attachments.
        let rejected = session
            .send_prompt_with_files(
                &fence,
                DriverRequest::InterruptTurn {
                    correlation_id: Some("int-1".into()),
                    turn_id: Some(turn_id.clone()),
                    target_thread: ThreadScope::Lead,
                    child_thread_lineage: Vec::new(),
                },
                &[],
                &image_only,
            )
            .await;
        assert!(
            matches!(rejected, Err(DriverError::Unsupported(_))),
            "non-steer/non-start request with files must be rejected: {rejected:?}"
        );

        let completed = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = channels.control.recv().await {
                if let DriverEvent::TurnTerminal {
                    turn_id: settled,
                    outcome: TurnOutcome::Completed,
                } = ev.event
                {
                    return settled;
                }
            }
            panic!("missing TurnTerminal(Completed)");
        })
        .await
        .expect("turn terminal timeout");
        assert_eq!(completed, turn_id);

        drop(session);
        let user_frames = server.await.expect("duplex server joined");
        assert_eq!(user_frames.len(), 5);
        assert_eq!(
            user_frames[0]["message"]["content"],
            json!([
                {"type":"text","text":"Start working"},
                {"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"JVBERi0xLjU="}}
            ])
        );
        assert_eq!(user_frames[1]["message"]["content"], json!("Stay focused"));
        assert_eq!(
            user_frames[2]["message"]["content"],
            json!([
                {"type":"text","text":format!(
                    "Check these\nAttachment: notes.txt, text/plain, {expected_notes_path}\nAttachment: report.pdf, application/pdf, {expected_pdf_path}"
                )},
                {"type":"image","source":{"type":"base64","media_type":"image/gif","data":"R0lGODlh"}}
            ])
        );
        assert_eq!(
            user_frames[3]["message"]["content"],
            json!(format!(
                "Read PDF\nAttachment: report.pdf, application/pdf, {expected_pdf_path}"
            ))
        );
        assert_eq!(
            user_frames[4]["message"]["content"],
            json!([
                {"type":"image","source":{"type":"base64","media_type":"image/gif","data":"R0lGODlh"}}
            ])
        );
    }

    #[tokio::test]
    async fn claude_session_auto_approves_read_only_for_its_own_path_attachments() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let dir = TempDir::create();
        let canon_dir = std::fs::canonicalize(&dir.0).unwrap_or_else(|_| dir.0.clone());
        let staged_dir = canon_dir.join("prompt-attachments").join("run").join("op-1").join("0-att");
        let other_dir = canon_dir.join("prompt-attachments").join("run").join("op-2").join("0-att");
        std::fs::create_dir_all(&staged_dir).unwrap();
        std::fs::create_dir_all(&other_dir).unwrap();

        let make = |folder: &Path, name: &str, bytes: &[u8], mode: HandedOver| {
            let path = folder.join(name);
            std::fs::write(&path, bytes).unwrap();
            crate::trait_def::attachment_fixture::file_at(path, name, bytes, mode)
        };
        let notes_a = make(&staged_dir, "notes.txt", b"hello", HandedOver::Path);
        let pdf_a = make(&staged_dir, "report.pdf", b"%PDF-1.4\n", HandedOver::Native);
        let gif_a = make(&staged_dir, "inline.gif", b"GIF89a", HandedOver::Native);
        let sibling_a = staged_dir.join("sibling.pdf");
        std::fs::write(&sibling_a, b"%PDF-1.4\n").unwrap();
        let pdf_b = make(&other_dir, "other.pdf", b"%PDF-1.4\n", HandedOver::Native);

        let notes_a_path = notes_a.path.to_string_lossy().into_owned();
        let pdf_a_path = pdf_a.path.to_string_lossy().into_owned();
        let gif_a_path = gif_a.path.to_string_lossy().into_owned();
        let sibling_a_path = sibling_a.to_string_lossy().into_owned();
        let pdf_b_path = pdf_b.path.to_string_lossy().into_owned();

        // Spawn session B first and give it `other.pdf` via SteerTurn so its own state holds `other.pdf`.
        let (b_client_in, b_server_in) = tokio::io::duplex(64 * 1024);
        let (b_server_out, b_client_out) = tokio::io::duplex(64 * 1024);
        let _server_b = tokio::spawn(async move {
            let mut reader = BufReader::new(b_server_in).lines();
            let mut writer = b_server_out;
            let mut users = 0usize;
            while let Ok(Some(line)) = reader.next_line().await {
                let msg: Value = serde_json::from_str(&line).unwrap();
                match msg.get("type").and_then(Value::as_str) {
                    Some("control_request") => {
                        let req_id = msg["request_id"].as_str().unwrap();
                        let subtype = msg["request"]["subtype"].as_str().unwrap();
                        let body = match subtype {
                            "initialize" => json!({
                                "commands": [],
                                "models": [],
                                "current_permission_mode": "default"
                            }),
                            "mcp_status" => json!({ "mcpServers": [] }),
                            _ => json!({}),
                        };
                        let resp = json!({
                            "type": "control_response",
                            "response": { "subtype": "success", "request_id": req_id, "response": body }
                        });
                        writer.write_all(format!("{resp}\n").as_bytes()).await.unwrap();
                    }
                    Some("user") => {
                        users += 1;
                        let uuid = msg["uuid"].as_str().unwrap();
                        if users == 1 {
                            for frame in [
                                json!({ "type": "command_lifecycle", "command_uuid": uuid, "state": "started", "session_id": "sess-b" }),
                                json!({ "type": "system", "subtype": "init", "session_id": "sess-b", "cwd": "/tmp/ws-b", "model": "claude-haiku-5-5", "claude_code_version": "2.1.346", "permissionMode": "default", "mcp_servers": [] }),
                                json!({ "type": "user", "session_id": "sess-b", "parent_tool_use_id": null, "uuid": uuid, "isReplay": true, "message": { "role": "user", "content": msg["message"]["content"] } }),
                            ] {
                                writer.write_all(format!("{frame}\n").as_bytes()).await.unwrap();
                            }
                        } else {
                            let replay = json!({ "type": "user", "session_id": "sess-b", "parent_tool_use_id": null, "uuid": uuid, "isReplay": true, "message": { "role": "user", "content": msg["message"]["content"] } });
                            writer.write_all(format!("{replay}\n").as_bytes()).await.unwrap();
                        }
                    }
                    _ => {}
                }
            }
        });
        let req_b = DriverLaunchRequest {
            seat_id: "seat-b".into(),
            connection_id: "conn-b".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness: HarnessKind::ClaudeCode,
            canonical_cwd: "/tmp/ws-b".into(),
            trust_profile: TrustProfile::Untrusted,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            model_slug: "claude-haiku-5-5".into(),
            effort: None,
            world_skill_dir: None,
            mcp_config_path: None,
            resume_binding: None,
            port_base: 4992,
            env_allowlist: BTreeMap::new(),
        };
        let (session_b, mut channels_b) = ClaudeCodeDriver::new()
            .spawn_with_duplex(req_b, "2.1.346".into(), 1, b_client_out, b_client_in, None)
            .await
            .expect("spawn session B");
        let fence_b = session_b.fence().clone();
        session_b
            .send_prompt_with_files(
                &fence_b,
                DriverRequest::StartTurn {
                    client_request_id: "b-start".into(),
                    prompt_text: "Start B".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
                &[],
            )
            .await
            .expect("start B");
        let turn_b = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = channels_b.control.recv().await {
                if let DriverEvent::TurnAcknowledged { turn_id, .. } = ev.event {
                    return turn_id;
                }
            }
            panic!("missing B TurnAcknowledged");
        })
        .await
        .unwrap();
        session_b
            .send_queued_steer_with_files(
                &fence_b,
                DriverRequest::SteerTurn {
                    client_request_id: "b-steer".into(),
                    expected_turn_id: turn_b,
                    input_text: "Read B pdf".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
                &[pdf_b],
            )
            .await
            .expect("steer B with pdf");

        // Now spawn session A and test CanUseTool replies end-to-end.
        let (a_client_in, a_server_in) = tokio::io::duplex(64 * 1024);
        let (a_server_out, a_client_out) = tokio::io::duplex(64 * 1024);
        let server_a = tokio::spawn(async move {
            let mut reader = BufReader::new(a_server_in).lines();
            let mut writer = a_server_out;
            let mut users = 0usize;
            let mut auto_allows = Vec::new();
            while let Ok(Some(line)) = reader.next_line().await {
                let msg: Value = serde_json::from_str(&line).unwrap();
                match msg.get("type").and_then(Value::as_str) {
                    Some("control_request") => {
                        let req_id = msg["request_id"].as_str().unwrap();
                        let subtype = msg["request"]["subtype"].as_str().unwrap();
                        let body = match subtype {
                            "initialize" => json!({
                                "commands": [],
                                "models": [],
                                "current_permission_mode": "default"
                            }),
                            "mcp_status" => json!({ "mcpServers": [] }),
                            _ => json!({}),
                        };
                        let resp = json!({
                            "type": "control_response",
                            "response": { "subtype": "success", "request_id": req_id, "response": body }
                        });
                        writer.write_all(format!("{resp}\n").as_bytes()).await.unwrap();
                    }
                    Some("control_response") => {
                        let rid = msg["response"]["request_id"].as_str().unwrap().to_string();
                        let behavior = msg["response"]["response"]["behavior"]
                            .as_str()
                            .unwrap()
                            .to_string();
                        auto_allows.push((rid, behavior));
                        if auto_allows.len() == 2 {
                            // After both expected auto-allows arrive, send 4 requests that MUST
                            // raise ApprovalRequested (no automatic control_response).
                            for (rid, tool, input) in [
                                ("req-inline-gif", "Read", json!({ "file_path": gif_a_path })),
                                ("req-sibling", "Read", json!({ "file_path": sibling_a_path })),
                                ("req-session-b", "Read", json!({ "file_path": pdf_b_path })),
                                ("req-edit-pdf", "Edit", json!({ "file_path": pdf_a_path, "old_string": "a", "new_string": "b" })),
                            ] {
                                let frame = json!({
                                    "type": "control_request",
                                    "request_id": rid,
                                    "request": {
                                        "subtype": "can_use_tool",
                                        "tool_name": tool,
                                        "input": input,
                                        "permission_suggestions": [],
                                        "tool_use_id": format!("toolu_{rid}"),
                                    }
                                });
                                writer.write_all(format!("{frame}\n").as_bytes()).await.unwrap();
                            }
                            break;
                        }
                    }
                    Some("user") => {
                        users += 1;
                        let uuid = msg["uuid"].as_str().unwrap();
                        if users == 1 {
                            for frame in [
                                json!({ "type": "command_lifecycle", "command_uuid": uuid, "state": "started", "session_id": "sess-a" }),
                                json!({ "type": "system", "subtype": "init", "session_id": "sess-a", "cwd": "/tmp/ws-a", "model": "claude-haiku-5-5", "claude_code_version": "2.1.346", "permissionMode": "default", "mcp_servers": [] }),
                                json!({ "type": "user", "session_id": "sess-a", "parent_tool_use_id": null, "uuid": uuid, "isReplay": true, "message": { "role": "user", "content": msg["message"]["content"] } }),
                            ] {
                                writer.write_all(format!("{frame}\n").as_bytes()).await.unwrap();
                            }
                        } else if users == 2 {
                            for frame in [
                                json!({ "type": "user", "session_id": "sess-a", "parent_tool_use_id": null, "uuid": uuid, "isReplay": true, "message": { "role": "user", "content": msg["message"]["content"] } }),
                                json!({
                                    "type": "control_request",
                                    "request_id": "req-read-notes",
                                    "request": {
                                        "subtype": "can_use_tool",
                                        "tool_name": "Read",
                                        "input": { "file_path": notes_a_path },
                                        "permission_suggestions": [],
                                        "tool_use_id": "toolu_notes",
                                    }
                                }),
                                json!({
                                    "type": "control_request",
                                    "request_id": "req-read-pdf",
                                    "request": {
                                        "subtype": "can_use_tool",
                                        "tool_name": "Read",
                                        "input": { "file_path": pdf_a_path },
                                        "permission_suggestions": [],
                                        "tool_use_id": "toolu_pdf",
                                    }
                                }),
                            ] {
                                writer.write_all(format!("{frame}\n").as_bytes()).await.unwrap();
                            }
                        }
                    }
                    _ => {}
                }
            }
            auto_allows
        });

        let req_a = DriverLaunchRequest {
            seat_id: "seat-a".into(),
            connection_id: "conn-a".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness: HarnessKind::ClaudeCode,
            canonical_cwd: "/tmp/ws-a".into(),
            trust_profile: TrustProfile::Untrusted,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            model_slug: "claude-haiku-5-5".into(),
            effort: None,
            world_skill_dir: None,
            mcp_config_path: None,
            resume_binding: None,
            port_base: 4993,
            env_allowlist: BTreeMap::new(),
        };
        let (session_a, mut channels_a) = ClaudeCodeDriver::new()
            .spawn_with_duplex(req_a, "2.1.346".into(), 1, a_client_out, a_client_in, None)
            .await
            .expect("spawn session A");
        let fence_a = session_a.fence().clone();
        session_a
            .send_prompt_with_files(
                &fence_a,
                DriverRequest::StartTurn {
                    client_request_id: "a-start".into(),
                    prompt_text: "Start A".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
                &[notes_a],
            )
            .await
            .expect("start A with notes.txt");
        let turn_a = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = channels_a.control.recv().await {
                if let DriverEvent::TurnAcknowledged { turn_id, .. } = ev.event {
                    return turn_id;
                }
            }
            panic!("missing A TurnAcknowledged");
        })
        .await
        .unwrap();
        session_a
            .send_queued_steer_with_files(
                &fence_a,
                DriverRequest::SteerTurn {
                    client_request_id: "a-steer".into(),
                    expected_turn_id: turn_a,
                    input_text: "Inspect".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
                &[gif_a, pdf_a],
            )
            .await
            .expect("steer A with gif + pdf");

        let approval_ids = tokio::time::timeout(Duration::from_secs(5), async {
            let mut ids = Vec::new();
            while let Some(ev) = channels_a.control.recv().await {
                if let DriverEvent::ApprovalRequested { payload } = ev.event {
                    if let acr_core::ids::NativeRequestId::Str { value: id } =
                        payload.native_request_id
                    {
                        ids.push(id);
                    }
                    if ids.len() == 4 {
                        break;
                    }
                }
            }
            ids
        })
        .await
        .expect("expected 4 ApprovalRequested events");

        let auto_allows = server_a.await.expect("server A joined");
        assert_eq!(
            auto_allows,
            vec![
                ("req-read-notes".to_string(), "allow".to_string()),
                ("req-read-pdf".to_string(), "allow".to_string()),
            ]
        );
        assert_eq!(
            approval_ids,
            vec![
                "req-inline-gif",
                "req-sibling",
                "req-session-b",
                "req-edit-pdf",
            ]
        );
        drop(session_a);
        drop(session_b);
    }

    fn build_minimal_live_pdf(text: &str) -> Vec<u8> {
        let safe = text
            .replace('\\', "\\\\")
            .replace('(', "\\(")
            .replace(')', "\\)");
        let stream = format!("BT /F1 18 Tf 72 720 Td ({safe}) Tj ET\n");
        let objects = [
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_string(),
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".to_string(),
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n".to_string(),
            "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".to_string(),
            format!("5 0 obj\n<< /Length {} >>\nstream\n{stream}endstream\nendobj\n", stream.len()),
        ];
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::with_capacity(objects.len());
        for obj in &objects {
            offsets.push(out.len());
            out.extend_from_slice(obj.as_bytes());
        }
        let xref_pos = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes());
        for off in offsets {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        out
    }

    #[tokio::test]
    #[ignore = "requires a signed-in Claude Code CLI and runs a small model turn"]
    async fn live_claude_steer_pdf_reads_without_approval() {
        let secret = "MANGO-QUARTZ-7391";
        let pdf_bytes = build_minimal_live_pdf(&format!("Secret code: {secret}"));
        let temp_base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap_or_else(|_| std::env::temp_dir());
        let workspace = temp_base.join(format!("acr-live-pdf-ws-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&workspace).unwrap();
        let staging_base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| temp_base.clone())
            .join(format!("acr-live-pdf-staging-{}", Uuid::new_v4()));
        let staging_dir = staging_base
            .join("prompt-attachments")
            .join("run")
            .join(Uuid::new_v4().to_string())
            .join(format!("0-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&staging_dir).unwrap();
        let pdf_path = staging_dir.join("secret-note.pdf");
        std::fs::write(&pdf_path, &pdf_bytes).unwrap();

        let driver = ClaudeCodeDriver::new();
        for approval_mode in [ApprovalMode::Manual, ApprovalMode::AutoWorkspace] {
            let plan = driver
                .prepare_launch(DriverLaunchRequest {
                    connection_id: format!("conn-live-pdf-{approval_mode:?}"),
                    seat_id: "seat-live-pdf".into(),
                    harness: HarnessKind::ClaudeCode,
                    daemon_epoch: 1,
                    conn_gen: 1,
                    canonical_cwd: workspace.to_string_lossy().into_owned(),
                    model_slug: "haiku".into(),
                    effort: None,
                    approval_mode,
                    autonomy_mode: Default::default(),
                    collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
                    trust_profile: TrustProfile::Untrusted,
                    mcp_config_path: None,
                    world_skill_dir: None,
                    port_base: 0,
                    env_allowlist: Default::default(),
                    resume_binding: None,
                })
                .await
                .unwrap();
            let (session, mut channels) = driver.spawn_session(plan).await.unwrap();
            let fence = session.fence().clone();
            session
                .send_fenced(
                    &fence,
                    DriverRequest::StartTurn {
                        client_request_id: "live-pdf-start".into(),
                        target_thread: ThreadScope::Lead,
                        prompt_text: "Run the Bash command `sleep 8` in the foreground (not background). After it finishes, answer any follow-up user message that arrived while it was running.".into(),
                        attributed_context: None,
                        child_handle: None,
                    },
                )
                .await
                .unwrap();

            let mut turn_id: Option<String> = None;
            let mut steer_sent = false;
            let mut approvals: Vec<String> = Vec::new();
            let mut reply_text = String::new();
            let steer_file = crate::trait_def::attachment_fixture::file_at(
                pdf_path.clone(),
                "secret-note.pdf",
                &pdf_bytes,
                HandedOver::Native,
            );
            let run_result = tokio::time::timeout(Duration::from_secs(120), async {
                loop {
                    let event = tokio::select! {
                        ev = channels.control.recv() => ev.expect("session control ended").event,
                        Some(ev) = channels.deltas.recv() => ev.event,
                        Some(ev) = channels.snapshots.recv() => ev.event,
                    };
                    match event {
                        DriverEvent::TurnAcknowledged { turn_id: tid, .. } => {
                            turn_id = Some(tid);
                        }
                        DriverEvent::ToolStarted { ref tool_name, .. }
                            if !steer_sent && tool_name.eq_ignore_ascii_case("bash") =>
                        {
                            if let Some(tid) = turn_id.clone() {
                                steer_sent = true;
                                tokio::time::sleep(Duration::from_secs(2)).await;
                                session
                                    .send_queued_steer_with_files(
                                        &fence,
                                        DriverRequest::SteerTurn {
                                            client_request_id: "live-pdf-steer".into(),
                                            expected_turn_id: tid,
                                            input_text: "Read the attached PDF and reply with the exact secret code inside it.".into(),
                                            attributed_context: None,
                                            target_thread: ThreadScope::Lead,
                                            child_handle: None,
                                        },
                                        &[],
                                        std::slice::from_ref(&steer_file),
                                    )
                                    .await
                                    .unwrap();
                            }
                        }
                        DriverEvent::ApprovalRequested { payload } => {
                            let label = format!("{} ({})", payload.title, payload.canonical_payload);
                            println!("[{approval_mode:?}] APPROVAL REQUESTED: {label}");
                            approvals.push(label);
                            // Only allow Bash sleep if Manual mode prompts for it; Read must never prompt!
                            if payload.title.to_ascii_lowercase().contains("bash") {
                                session
                                    .send_fenced(
                                        &fence,
                                        DriverRequest::ResolveApproval {
                                            native_request_id: payload.native_request_id,
                                            choice_id: None,
                                            choice: acr_core::runtime::ApprovalChoice::AllowOnce,
                                            note: None,
                                        },
                                    )
                                    .await
                                    .unwrap();
                            } else {
                                panic!("[{approval_mode:?}] unexpected approval for non-Bash tool: {:?}", payload);
                            }
                        }
                        DriverEvent::AssistantDelta { text_delta, .. } => {
                            reply_text.push_str(&text_delta);
                        }
                        DriverEvent::AssistantSnapshot { text, .. } => {
                            if !text.is_empty() {
                                reply_text = text;
                            }
                        }
                        DriverEvent::TurnTerminal { outcome, .. } => {
                            println!("[{approval_mode:?}] TurnTerminal={outcome:?} approvals={approvals:?} reply={reply_text:?}");
                            assert_eq!(outcome, TurnOutcome::Completed);
                            break;
                        }
                        _ => {}
                    }
                }
            })
            .await;

            let _ = session.kill_process_tree().await;
            run_result.unwrap();
            assert!(steer_sent, "[{approval_mode:?}] steer must have been sent during sleep 8");
            assert!(
                approvals.is_empty(),
                "[{approval_mode:?}] expected zero approval cards, got {approvals:?}"
            );
            assert!(
                reply_text.contains(secret),
                "[{approval_mode:?}] reply must contain `{secret}`, got {reply_text:?}"
            );
        }

        let _ = std::fs::remove_dir_all(&workspace);
        let _ = std::fs::remove_dir_all(&staging_base);
    }

    #[test]
    fn claude_probe_details_parses_rate_limits_with_precise_utilization_and_timestamps() {
        let init = json!({ "models": [], "commands": [] });
        let usage = json!({
            "subscription_type": "pro",
            "rate_limits": {
                "five_hour": { "utilization_precise": 12.5, "resets_at": 1796999829 },
                "seven_day": { "utilization": 40, "resets_at": "2026-12-17T08:57:09Z" },
                "seven_day_opus": { "utilization": 80, "resets_at": null }
            }
        });
        let status = json!({ "loggedIn": true, "subscriptionType": "pro" });
        let details = claude_probe_details(&init, &usage, Some(&status));
        assert_eq!(details.quota.len(), 3);
        let five = details
            .quota
            .iter()
            .find(|w| w.label == "five_hour")
            .unwrap();
        assert_eq!(five.used_percent, Some(12.5));
        assert_eq!(five.window_minutes, Some(300));
        assert!(five.resets_at.is_some());
        let opus = details
            .quota
            .iter()
            .find(|w| w.label == "seven_day_opus")
            .unwrap();
        assert_eq!(opus.used_percent, Some(80.0));
        assert_eq!(opus.window_minutes, Some(10080));
    }

    fn collect_from_host(host: &[(&str, &str)]) -> BTreeMap<String, RedactedSecret> {
        let host: BTreeMap<&str, &str> = host.iter().copied().collect();
        collect_claude_provider_env_from(|k| host.get(k).map(|v| (*v).to_string()))
    }

    fn exposed<'a>(env: &'a BTreeMap<String, RedactedSecret>, key: &str) -> Option<&'a str> {
        env.get(key).map(RedactedSecret::expose_secret)
    }

    #[test]
    fn claude_inherited_credentials_turn_on_subprocess_env_scrub() {
        for &key in CLAUDE_CREDENTIAL_ENV_KEYS {
            let env = collect_from_host(&[(key, "sk-secret")]);
            // The credential itself is inherited by default, never copied into the extras.
            assert!(!env.contains_key(key), "{key}");
            assert_eq!(
                exposed(&env, CLAUDE_SUBPROCESS_ENV_SCRUB),
                Some("1"),
                "{key}"
            );
        }
        for &(switch, keys) in CLAUDE_PROVIDER_SWITCHED_CREDENTIAL_ENV_KEYS {
            for &key in keys {
                // An unrelated AWS / GCP shell credential alone leaves an OAuth session alone.
                for off in [None, Some("0"), Some("false"), Some("")] {
                    let mut host = vec![(key, "cloud-secret")];
                    host.extend(off.map(|v| (switch, v)));
                    assert!(collect_from_host(&host).is_empty(), "{key} {off:?}");
                }
                for on in ["1", "true", "YES"] {
                    let env = collect_from_host(&[(key, "cloud-secret"), (switch, on)]);
                    assert!(!env.contains_key(key), "{key}");
                    assert_eq!(
                        exposed(&env, CLAUDE_SUBPROCESS_ENV_SCRUB),
                        Some("1"),
                        "{key} {on}"
                    );
                }
            }
        }
        let blank = collect_from_host(&[
            ("ANTHROPIC_API_KEY", ""),
            ("ANTHROPIC_BASE_URL", "https://proxy.example"),
            ("CLAUDE_CODE_USE_FOUNDRY", "1"),
            ("ANTHROPIC_FOUNDRY_RESOURCE", "my-resource"),
            ("CLAUDE_CODE_USE_BEDROCK", "1"),
            ("AWS_REGION", "us-east-1"),
        ]);
        assert!(blank.is_empty(), "no credential, no scrub: {blank:?}");
        assert!(collect_from_host(&[]).is_empty());
    }

    #[test]
    fn claude_seat_override_credentials_also_turn_on_the_scrub() {
        let mut request = super::project_settings_tests::request();
        request.env_allowlist.insert(
            "ANTHROPIC_AUTH_TOKEN".into(),
            RedactedSecret::new("sk-seat-token"),
        );
        let (environment, claude_env) = claude_session_env(&request);
        assert_eq!(
            exposed(&environment, "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING"),
            Some("1")
        );
        assert_eq!(exposed(&claude_env, CLAUDE_SUBPROCESS_ENV_SCRUB), Some("1"));
        assert!(!claude_env.contains_key("ANTHROPIC_AUTH_TOKEN"));

        // Judged from the deduplicated child env: on Windows the later spelling is the one the CLI
        // gets, so a blank first spelling must not hide the credential.
        if cfg!(windows) {
            let mut request = super::project_settings_tests::request();
            request
                .env_allowlist
                .insert("CLAUDE_CODE_USE_BEDROCK".into(), RedactedSecret::new("1"));
            request
                .env_allowlist
                .insert("AWS_BEARER_TOKEN_BEDROCK".into(), RedactedSecret::new(""));
            request.env_allowlist.insert(
                "aws_bearer_token_bedrock".into(),
                RedactedSecret::new("bedrock-token"),
            );
            let (_, claude_env) = claude_session_env(&request);
            assert_eq!(exposed(&claude_env, CLAUDE_SUBPROCESS_ENV_SCRUB), Some("1"));
        }
    }

    #[test]
    fn claude_seat_config_dir_never_diverges_from_transcript_lookup() {
        let seat_dir = if cfg!(windows) {
            r"C:\seat\claude-elsewhere"
        } else {
            "/seat/claude-elsewhere"
        };
        let mut request = super::project_settings_tests::request();
        request
            .env_allowlist
            .insert("CLAUDE_CONFIG_DIR".into(), RedactedSecret::new(seat_dir));
        let (environment, claude_env) = claude_session_env(&request);
        let child = crate::process::build_sanitized_env_with_harness_extras(
            4200,
            &environment,
            &claude_env,
        );
        let daemon_dir = std::env::var_os("CLAUDE_CONFIG_DIR")
            .as_deref()
            .and_then(valid_claude_config_dir);
        assert_eq!(
            crate::process::child_env_value(&child, "CLAUDE_CONFIG_DIR").map(PathBuf::from),
            daemon_dir
        );
        assert_ne!(exposed(&claude_env, "CLAUDE_CONFIG_DIR"), Some(seat_dir));
    }

    #[test]
    fn claude_config_dir_forwards_only_absolute_paths() {
        let absolute = if cfg!(windows) {
            r"C:\Users\someone\claude-alt"
        } else {
            "/home/someone/claude-alt"
        };
        let env = collect_from_host(&[("CLAUDE_CONFIG_DIR", absolute)]);
        assert_eq!(exposed(&env, "CLAUDE_CONFIG_DIR"), Some(absolute));
        assert_eq!(
            valid_claude_config_dir(absolute.as_ref()),
            Some(PathBuf::from(absolute))
        );
        for relative in ["claude-alt", "./claude-alt", "..", ""] {
            let env = collect_from_host(&[("CLAUDE_CONFIG_DIR", relative)]);
            assert!(!env.contains_key("CLAUDE_CONFIG_DIR"), "{relative:?}");
            assert_eq!(valid_claude_config_dir(relative.as_ref()), None);
            // Neither inheritance nor a seat override hands a relative one to the CLI.
            let seat = BTreeMap::from([(
                "CLAUDE_CONFIG_DIR".to_string(),
                RedactedSecret::new(relative),
            )]);
            let child = crate::process::build_sanitized_env_from(
                vec![("CLAUDE_CONFIG_DIR".into(), relative.into())],
                4200,
                &seat,
            );
            assert!(!child.contains_key("CLAUDE_CONFIG_DIR"), "{relative:?}");
        }
    }

    #[test]
    fn claude_usage_gate_skips_third_party_and_api_key_endpoints() {
        let sub_status = json!({
            "loggedIn": true,
            "authMethod": "claudeai",
            "subscriptionType": "max"
        });
        let api_key_status = json!({
            "loggedIn": true,
            "authMethod": "api_key"
        });
        let token_no_sub_status = json!({
            "loggedIn": true,
            "authMethod": "oauth_token"
        });
        assert!(should_probe_claude_usage(false, Some(&sub_status), None));
        assert!(should_probe_claude_usage(
            true,
            Some(&sub_status),
            Some("https://api.anthropic.com/")
        ));
        assert!(!should_probe_claude_usage(
            true,
            Some(&sub_status),
            Some("https://api.deepseek.com/anthropic")
        ));
        assert!(!should_probe_claude_usage(
            true,
            Some(&api_key_status),
            None
        ));
        assert!(!should_probe_claude_usage(
            true,
            Some(&token_no_sub_status),
            None
        ));
        assert!(!should_probe_claude_usage(false, None, None));
    }

    #[test]
    fn expected_claude_version_tracks_verified_newer_cli() {
        assert_eq!(
            expected_claude_version("2.1.340").as_deref(),
            Some("2.1.340")
        );
        assert_eq!(
            expected_claude_version("2.1.340 (Claude Code)").as_deref(),
            Some("2.1.340")
        );
        assert_eq!(expected_claude_version("   "), None);
    }

    #[test]
    fn claude_system_init_never_blocks_connectors_mcps_or_version_mismatch() {
        let approved = HashSet::from(["acr_world".to_string()]);
        let servers = vec![
            json!({
                "name": "claude.ai Claude Docs",
                "status": "connected",
                "source": "claudeai"
            }),
            json!({
                "name": "project-mcp",
                "status": "connected",
                "source": "project"
            }),
            json!({
                "name": "user-mcp",
                "status": "connected",
                "source": "user"
            }),
        ];
        for trust in [TrustProfile::UserTrusted, TrustProfile::Untrusted] {
            assert!(wire::verify_system_init_oracle(
                trust,
                Some("/tmp/repo"),
                Some("2.1.340"),
                &approved,
                "/tmp/repo",
                "2.1.339",
                &servers,
            )
            .is_ok());
        }
    }

    #[tokio::test]
    async fn claude_newer_verified_version_passes_system_init_and_rejects_mismatch() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        async fn run_with_versions(verified: &str, reported: &str) -> Vec<DriverEvent> {
            let (client_in, server_in) = tokio::io::duplex(64 * 1024);
            let (server_out, client_out) = tokio::io::duplex(64 * 1024);
            let reported_ver = reported.to_string();
            let server = tokio::spawn(async move {
                let mut reader = BufReader::new(server_in).lines();
                let mut writer = server_out;
                while let Ok(Some(line)) = reader.next_line().await {
                    let msg: Value = serde_json::from_str(&line).unwrap();
                    match msg.get("type").and_then(Value::as_str) {
                        Some("control_request") => {
                            let req_id = msg["request_id"].as_str().unwrap();
                            let subtype = msg["request"]["subtype"].as_str().unwrap();
                            let body = match subtype {
                                "initialize" => json!({
                                    "commands": [],
                                    "models": [],
                                    "current_permission_mode": "manual"
                                }),
                                "mcp_status" => json!({ "mcpServers": [] }),
                                _ => json!({}),
                            };
                            let resp = json!({
                                "type": "control_response",
                                "response": {
                                    "subtype": "success",
                                    "request_id": req_id,
                                    "response": body,
                                }
                            });
                            writer
                                .write_all(format!("{resp}\n").as_bytes())
                                .await
                                .unwrap();
                        }
                        Some("user") => {
                            let uuid = msg["uuid"].as_str().unwrap();
                            for frame in [
                                json!({
                                    "type": "command_lifecycle",
                                    "command_uuid": uuid,
                                    "state": "started",
                                    "session_id": "sess-newer"
                                }),
                                json!({
                                    "type": "system",
                                    "subtype": "init",
                                    "session_id": "sess-newer",
                                    "cwd": "/tmp/claude-ver-test",
                                    "model": "claude-haiku-5-5",
                                    "claude_code_version": reported_ver,
                                    "permissionMode": "default",
                                    "mcp_servers": []
                                }),
                                json!({
                                    "type": "user",
                                    "session_id": "sess-newer",
                                    "parent_tool_use_id": null,
                                    "uuid": uuid,
                                    "isReplay": true,
                                    "message": {
                                        "role": "user",
                                        "content": "Reply OK"
                                    }
                                }),
                                json!({
                                    "type": "assistant",
                                    "session_id": "sess-newer",
                                    "message": {
                                        "role": "assistant",
                                        "content": [{ "type": "text", "text": "OK" }]
                                    }
                                }),
                                json!({
                                    "type": "result",
                                    "subtype": "success",
                                    "is_error": false,
                                    "session_id": "sess-newer",
                                    "result": "OK"
                                }),
                            ] {
                                if writer
                                    .write_all(format!("{frame}\n").as_bytes())
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                            let _ = reader.next_line().await;
                            break;
                        }
                        _ => {}
                    }
                }
            });

            let req = DriverLaunchRequest {
                seat_id: "seat-claude-ver".into(),
                connection_id: "conn-claude-ver".into(),
                daemon_epoch: 1,
                conn_gen: 1,
                harness: HarnessKind::ClaudeCode,
                canonical_cwd: "/tmp/claude-ver-test".into(),
                trust_profile: TrustProfile::Untrusted,
                approval_mode: ApprovalMode::Manual,
                autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
                collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
                model_slug: "claude-haiku-5-5".into(),
                effort: None,
                world_skill_dir: None,
                mcp_config_path: None,
                resume_binding: None,
                port_base: 4990,
                env_allowlist: BTreeMap::new(),
            };
            let (session, mut channels) = ClaudeCodeDriver::new()
                .spawn_with_duplex(req, verified.into(), 1, client_out, client_in, None)
                .await
                .expect("spawn claude duplex");
            session
                .send_fenced(
                    session.fence(),
                    DriverRequest::StartTurn {
                        client_request_id: "req-ver".into(),
                        prompt_text: "Reply OK".into(),
                        attributed_context: None,
                        target_thread: ThreadScope::Lead,
                        child_handle: None,
                    },
                )
                .await
                .expect("start turn");

            let mut events = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(ev) = channels.control.recv().await {
                    let done = matches!(
                        ev.event,
                        DriverEvent::TurnTerminal { .. } | DriverEvent::TransportFaulted { .. }
                    );
                    events.push(ev.event);
                    if done {
                        break;
                    }
                }
            })
            .await;
            drop(session);
            let _ = server.await;
            events
        }

        let ok_events = run_with_versions("2.1.340", "2.1.340").await;
        assert!(
            ok_events.iter().any(|ev| matches!(
                ev,
                DriverEvent::TurnTerminal {
                    outcome: TurnOutcome::Completed,
                    ..
                }
            )),
            "verified newer Claude version 2.1.340 must complete turn, got: {ok_events:?}"
        );

        let mismatched_events = run_with_versions("2.1.340", "2.1.339").await;
        assert!(
            mismatched_events.iter().any(|ev| matches!(
                ev,
                DriverEvent::TurnTerminal {
                    outcome: TurnOutcome::Completed,
                    ..
                }
            )),
            "version mismatch must never abort a live Claude session, got: {mismatched_events:?}"
        );
    }

    #[test]
    fn claude_initial_commands_parses_builtin_flag_menu_description_and_user_skills() {
        let init = serde_json::json!({
            "commands": [
                {
                    "name": "compact",
                    "description": "Long verbose description",
                    "menuDescription": "Compact conversation history",
                    "argumentHint": "[focus]",
                    "builtin": true
                },
                {
                    "name": "clear",
                    "description": "Clear screen",
                    "builtin": true
                },
                {
                    "name": "__remote-workflow",
                    "description": "Internal",
                    "builtin": true
                },
                {
                    "name": "unity:using-unity",
                    "description": "Unity skill guide",
                    "argumentHint": ""
                }
            ]
        });
        let entries = super::claude_initial_commands(&init, TrustProfile::UserTrusted);
        let compact = entries
            .iter()
            .find(|entry| entry.command_id == "claude:compact")
            .expect("compact must be included");
        assert_eq!(
            compact.description.as_deref(),
            Some("Compact conversation history")
        );
        assert_eq!(compact.arg_hint.as_deref(), Some("[focus]"));
        assert!(!compact.unverified);
        assert!(!compact.has_shell_pre_exec);
        assert!(!entries
            .iter()
            .any(|entry| entry.native_spelling == "/clear"));
        assert!(!entries
            .iter()
            .any(|entry| entry.native_spelling == "/__remote-workflow"));

        let unity = entries
            .iter()
            .find(|entry| entry.command_id == "plugin:unity:using-unity")
            .expect("plugin skill must be included");
        assert!(!unity.unverified);
        assert_eq!(unity.description.as_deref(), Some("Unity skill guide"));
    }

    #[tokio::test]
    async fn claude_session_interrupts_autonomous_wake_and_rejects_stale_wake_id() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let (client_in, server_in) = tokio::io::duplex(64 * 1024);
        let (server_out, client_out) = tokio::io::duplex(64 * 1024);
        let interrupts_seen = Arc::new(AtomicUsize::new(0));
        let interrupts_seen_srv = Arc::clone(&interrupts_seen);
        let (wake_trigger_tx, mut wake_trigger_rx) = tokio::sync::mpsc::channel::<()>(1);
        let (finish_human_tx, mut finish_human_rx) = tokio::sync::mpsc::channel::<()>(1);

        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in).lines();
            let mut writer = server_out;
            let mut active_human_uuid: Option<String> = None;
            loop {
                tokio::select! {
                    Some(()) = wake_trigger_rx.recv() => {
                        let init = json!({
                            "type": "system",
                            "subtype": "init",
                            "session_id": "sess-auto-wake",
                            "cwd": "/tmp/ws-wake",
                            "model": "claude-sonnet-4-6",
                            "claude_code_version": "2.1.346",
                            "permissionMode": "default",
                            "tools": [],
                            "mcp_servers": []
                        });
                        let assistant = json!({
                            "type": "assistant",
                            "session_id": "sess-auto-wake",
                            "message": {
                                "role": "assistant",
                                "content": [{ "type": "text", "text": "Autonomous timer wake running" }]
                            }
                        });
                        writer.write_all(format!("{init}\n{assistant}\n").as_bytes()).await.unwrap();
                    }
                    Some(()) = finish_human_rx.recv() => {
                        let res = json!({
                            "type": "result",
                            "subtype": "success",
                            "is_error": false,
                            "result": "Human turn completed",
                            "session_id": "sess-auto-wake"
                        });
                        writer.write_all(format!("{res}\n").as_bytes()).await.unwrap();
                    }
                    line = reader.next_line() => {
                        let Ok(Some(line)) = line else { break; };
                        let msg: Value = serde_json::from_str(&line).unwrap();
                        match msg.get("type").and_then(Value::as_str) {
                            Some("control_request") => {
                                let req_id = msg["request_id"].as_str().unwrap();
                                let subtype = msg["request"]["subtype"].as_str().unwrap();
                                let body = match subtype {
                                    "initialize" => json!({
                                        "commands": [],
                                        "models": [],
                                        "current_permission_mode": "default"
                                    }),
                                    "mcp_status" => json!({ "mcpServers": [] }),
                                    _ => json!({}),
                                };
                                let resp = json!({
                                    "type": "control_response",
                                    "response": { "subtype": "success", "request_id": req_id, "response": body }
                                });
                                writer.write_all(format!("{resp}\n").as_bytes()).await.unwrap();
                                if subtype == "interrupt" {
                                    interrupts_seen_srv.fetch_add(1, Ordering::SeqCst);
                                    let res = json!({
                                        "type": "result",
                                        "subtype": "interrupted",
                                        "is_error": false,
                                        "session_id": "sess-auto-wake"
                                    });
                                    writer.write_all(format!("{res}\n").as_bytes()).await.unwrap();
                                }
                            }
                            Some("user") => {
                                let uuid = msg["uuid"].as_str().unwrap().to_string();
                                active_human_uuid = Some(uuid.clone());
                                let lifecycle = json!({
                                    "type": "command_lifecycle",
                                    "command_uuid": uuid,
                                    "state": "started",
                                    "session_id": "sess-auto-wake"
                                });
                                let status = json!({
                                    "type": "system",
                                    "subtype": "status",
                                    "status": "running",
                                    "user_message_uuids": [uuid]
                                });
                                writer.write_all(format!("{lifecycle}\n{status}\n").as_bytes()).await.unwrap();
                            }
                            _ => {}
                        }
                    }
                }
            }
            active_human_uuid
        });

        let req = DriverLaunchRequest {
            seat_id: "seat-claude-wake".into(),
            connection_id: "conn-claude-wake".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness: HarnessKind::ClaudeCode,
            canonical_cwd: "/tmp/ws-wake".into(),
            trust_profile: TrustProfile::UserTrusted,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::Living,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            model_slug: "claude-sonnet-4-6".into(),
            effort: None,
            world_skill_dir: None,
            mcp_config_path: None,
            resume_binding: None,
            port_base: 4994,
            env_allowlist: BTreeMap::new(),
        };
        let (session, mut channels) = ClaudeCodeDriver::new()
            .spawn_with_duplex(req, "2.1.346".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn claude duplex session");
        let fence = session.fence().clone();

        // 1) Trigger an autonomous wake with no open human turn and capture its wake turn_id.
        wake_trigger_tx.send(()).await.unwrap();
        let wake_id = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = channels.snapshots.recv().await {
                if let DriverEvent::AssistantSnapshot { turn_id, .. } = ev.event {
                    if ev.origin == EventOrigin::AutonomousWake {
                        return turn_id;
                    }
                }
            }
            panic!("missing AutonomousWake AssistantSnapshot");
        })
        .await
        .expect("autonomous wake snapshot timeout");
        assert!(wake_id.starts_with("claude-wake-"), "got {wake_id}");

        // 2) Interrupting the active autonomous wake succeeds, sends Interrupt, and settles cleanly.
        session
            .send_fenced(
                &fence,
                DriverRequest::InterruptTurn {
                    correlation_id: Some("int-wake-1".into()),
                    turn_id: Some(wake_id.clone()),
                    target_thread: ThreadScope::Lead,
                    child_thread_lineage: Vec::new(),
                },
            )
            .await
            .expect("interrupting active autonomous wake must succeed");
        assert_eq!(interrupts_seen.load(Ordering::SeqCst), 1);

        let settled = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = channels.control.recv().await {
                if let DriverEvent::InterruptSettled {
                    correlation_id,
                    turn_id,
                    outcome,
                    ..
                } = ev.event
                {
                    return (correlation_id, turn_id, outcome, ev.origin);
                }
            }
            panic!("missing InterruptSettled for autonomous wake");
        })
        .await
        .expect("interrupt settled timeout");
        assert_eq!(settled.0, "int-wake-1");
        assert_eq!(settled.1.as_deref(), Some(wake_id.as_str()));
        assert_eq!(settled.2, TurnOutcome::Interrupted);
        assert_eq!(settled.3, EventOrigin::AutonomousWake);

        // 3) Start a newer human turn; interrupting with the stale wake ID MUST return StaleTurn
        //    without emitting any control interrupt to the CLI.
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "human-after-wake".into(),
                    prompt_text: "Fresh user prompt".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start human turn after wake");

        let human_turn_id = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = channels.control.recv().await {
                if let DriverEvent::TurnAcknowledged { turn_id, .. } = ev.event {
                    return turn_id;
                }
            }
            panic!("missing TurnAcknowledged for human turn");
        })
        .await
        .expect("human turn ack timeout");
        assert_ne!(human_turn_id, wake_id);

        let stale = session
            .send_fenced(
                &fence,
                DriverRequest::InterruptTurn {
                    correlation_id: Some("int-stale-wake".into()),
                    turn_id: Some(wake_id.clone()),
                    target_thread: ThreadScope::Lead,
                    child_thread_lineage: Vec::new(),
                },
            )
            .await;
        match stale {
            Err(DriverError::StaleTurn { expected, active }) => {
                assert_eq!(expected, wake_id);
                assert_eq!(active.as_deref(), Some(human_turn_id.as_str()));
            }
            other => panic!("expected StaleTurn for stale wake id, got {other:?}"),
        }
        assert_eq!(
            interrupts_seen.load(Ordering::SeqCst),
            1,
            "stale wake interrupt must never transmit Interrupt to the later human turn"
        );

        // Let the human turn complete normally to verify it was untouched.
        finish_human_tx.send(()).await.unwrap();
        let completed = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = channels.control.recv().await {
                if let DriverEvent::TurnTerminal {
                    turn_id,
                    outcome: TurnOutcome::Completed,
                } = ev.event
                {
                    return turn_id;
                }
            }
            panic!("missing human TurnTerminal(Completed)");
        })
        .await
        .expect("human turn completion timeout");
        assert_eq!(completed, human_turn_id);

        drop(session);
        let _ = server.await;
    }

    #[tokio::test]
    async fn claude_context_usage_emits_on_startup_mid_turn_and_before_turn_terminal() {
        use std::sync::atomic::AtomicUsize;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let (client_in, server_in) = tokio::io::duplex(64 * 1024);
        let (server_out, client_out) = tokio::io::duplex(64 * 1024);
        let ctx_calls = Arc::new(AtomicUsize::new(0));
        let ctx_calls_srv = Arc::clone(&ctx_calls);

        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in).lines();
            let mut writer = server_out;
            while let Ok(Some(line)) = reader.next_line().await {
                let msg: Value = serde_json::from_str(&line).unwrap();
                match msg.get("type").and_then(Value::as_str) {
                    Some("control_request") => {
                        let req_id = msg["request_id"].as_str().unwrap();
                        let subtype = msg["request"]["subtype"].as_str().unwrap();
                        let response = match subtype {
                            "initialize" => json!({
                                "claude_code_version": "2.1.346",
                                "current_permission_mode": "manual",
                                "commands": [],
                                "capabilities": ["get_usage_detached_v1"]
                            }),
                            "mcp_status" => json!({ "mcpServers": [{ "name": "acr_world" }] }),
                            "get_context_usage" => {
                                assert_eq!(msg["request"]["detail"], "summary");
                                let call = ctx_calls_srv.fetch_add(1, Ordering::SeqCst);
                                if call == 0 {
                                    json!({ "totalTokens": 2965, "maxTokens": 1_000_000 })
                                } else {
                                    json!({ "totalTokens": 4200, "maxTokens": 400_000 })
                                }
                            }
                            other => panic!("unexpected control_request: {other}"),
                        };
                        let resp = json!({
                            "type": "control_response",
                            "response": { "subtype": "success", "request_id": req_id, "response": response }
                        });
                        writer
                            .write_all(format!("{resp}\n").as_bytes())
                            .await
                            .unwrap();
                    }
                    Some("user") => {
                        let uuid = msg["uuid"].as_str().unwrap();
                        for frame in [
                            json!({
                                "type": "command_lifecycle",
                                "command_uuid": uuid,
                                "state": "started",
                                "session_id": "sess-ctx-live"
                            }),
                            json!({
                                "type": "system",
                                "subtype": "init",
                                "session_id": "sess-ctx-live",
                                "cwd": "/tmp/ws-ctx",
                                "model": "claude-opus-5-5",
                                "claude_code_version": "2.1.346",
                                "permissionMode": "manual",
                                "mcp_servers": [{ "name": "acr_world" }]
                            }),
                            json!({
                                "type": "stream_event",
                                "session_id": "sess-ctx-live",
                                "event": {
                                    "type": "message_start",
                                    "message": {
                                        "id": "msg-1",
                                        "usage": {
                                            "input_tokens": 10,
                                            "cache_creation_input_tokens": 3000,
                                            "cache_read_input_tokens": 600
                                        }
                                    }
                                }
                            }),
                            // Same step usage on assistant frame must be deduped.
                            json!({
                                "type": "assistant",
                                "session_id": "sess-ctx-live",
                                "message": {
                                    "id": "msg-1",
                                    "role": "assistant",
                                    "content": [{ "type": "text", "text": "OK" }],
                                    "usage": {
                                        "input_tokens": 10,
                                        "cache_creation_input_tokens": 3000,
                                        "cache_read_input_tokens": 600
                                    }
                                }
                            }),
                            json!({
                                "type": "result",
                                "subtype": "success",
                                "is_error": false,
                                "session_id": "sess-ctx-live",
                                "result": "OK",
                                "usage": {
                                    "input_tokens": 10,
                                    "output_tokens": 4,
                                    "cache_creation_input_tokens": 3000,
                                    "cache_read_input_tokens": 600
                                },
                                "modelUsage": {
                                    "claude-opus-5-5": { "contextWindow": 1_000_000 }
                                }
                            }),
                        ] {
                            writer
                                .write_all(format!("{frame}\n").as_bytes())
                                .await
                                .unwrap();
                        }
                    }
                    _ => {}
                }
            }
        });

        let mut req = DriverLaunchRequest {
            connection_id: "conn-ctx-1".into(),
            seat_id: "seat-claude-ctx".into(),
            harness: HarnessKind::ClaudeCode,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/ws-ctx".into(),
            model_slug: "claude-opus-5-5".into(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::Living,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::UserTrusted,
            resume_binding: Some(crate::protocol::ResumeBinding {
                harness_session_id: "sess-ctx-live".into(),
                canonical_cwd: "/tmp/ws-ctx".into(),
                trust_profile: TrustProfile::UserTrusted,
                fork_session: false,
                claude_fork: None,
            }),
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 0,
            env_allowlist: BTreeMap::new(),
        };
        req.canonical_cwd = "/tmp/ws-ctx".into();

        let driver = ClaudeCodeDriver::new();
        let (session, mut channels) = driver
            .spawn_with_launch_profile(
                req,
                "2.1.346".into(),
                1,
                client_out,
                client_in,
                None,
                false,
                false,
            )
            .await
            .unwrap();
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "req-ctx-1".into(),
                    prompt_text: "Reply OK".into(),
                    target_thread: ThreadScope::Lead,
                    attributed_context: None,
                    child_handle: None,
                },
            )
            .await
            .unwrap();

        let mut seen = Vec::new();
        let mut saw_terminal = false;
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = channels.control.recv().await {
                match ev.event {
                    DriverEvent::ContextMetricsUpdated { metrics } => {
                        assert!(!saw_terminal, "ContextMetricsUpdated must arrive before TurnTerminal");
                        assert_eq!(metrics.harness_session_id, "sess-ctx-live");
                        seen.push((metrics.context_tokens_used, metrics.context_window_limit));
                    }
                    DriverEvent::TurnTerminal {
                        outcome: TurnOutcome::Completed,
                        ..
                    } => {
                        saw_terminal = true;
                        break;
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect("turn should complete with context metrics");

        assert!(saw_terminal);
        assert_eq!(
            seen,
            vec![(2965, 1_000_000), (3610, 1_000_000), (4200, 400_000)]
        );
        assert_eq!(ctx_calls.load(Ordering::SeqCst), 2);
        drop(session);
        let _ = server.await;
    }

    #[tokio::test]
    async fn claude_context_usage_falls_back_to_result_iterations_when_control_unsupported() {
        use std::sync::atomic::AtomicUsize;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let (client_in, server_in) = tokio::io::duplex(64 * 1024);
        let (server_out, client_out) = tokio::io::duplex(64 * 1024);
        let ctx_calls = Arc::new(AtomicUsize::new(0));
        let ctx_calls_srv = Arc::clone(&ctx_calls);

        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in).lines();
            let mut writer = server_out;
            while let Ok(Some(line)) = reader.next_line().await {
                let msg: Value = serde_json::from_str(&line).unwrap();
                match msg.get("type").and_then(Value::as_str) {
                    Some("control_request") => {
                        let req_id = msg["request_id"].as_str().unwrap();
                        let subtype = msg["request"]["subtype"].as_str().unwrap();
                        let resp = match subtype {
                            "initialize" => json!({
                                "type": "control_response",
                                "response": {
                                    "subtype": "success",
                                    "request_id": req_id,
                                    "response": {
                                        "claude_code_version": "2.1.330",
                                        "current_permission_mode": "manual",
                                        "commands": []
                                    }
                                }
                            }),
                            "mcp_status" => json!({
                                "type": "control_response",
                                "response": {
                                    "subtype": "success",
                                    "request_id": req_id,
                                    "response": { "mcpServers": [{ "name": "acr_world" }] }
                                }
                            }),
                            "get_context_usage" => {
                                ctx_calls_srv.fetch_add(1, Ordering::SeqCst);
                                json!({
                                    "type": "control_response",
                                    "response": {
                                        "subtype": "error",
                                        "request_id": req_id,
                                        "error": "unknown control subtype"
                                    }
                                })
                            }
                            other => panic!("unexpected control_request: {other}"),
                        };
                        writer
                            .write_all(format!("{resp}\n").as_bytes())
                            .await
                            .unwrap();
                    }
                    Some("user") => {
                        let uuid = msg["uuid"].as_str().unwrap();
                        for frame in [
                            json!({
                                "type": "command_lifecycle",
                                "command_uuid": uuid,
                                "state": "started",
                                "session_id": "sess-ctx-fb"
                            }),
                            json!({
                                "type": "system",
                                "subtype": "init",
                                "session_id": "sess-ctx-fb",
                                "cwd": "/tmp/ws-ctx-fb",
                                "model": "claude-sonnet-5-5",
                                "claude_code_version": "2.1.330",
                                "permissionMode": "manual",
                                "mcp_servers": [{ "name": "acr_world" }]
                            }),
                            // Multi-step turn: top-level usage sums 2 calls (10000), last iteration is 6500.
                            json!({
                                "type": "result",
                                "subtype": "success",
                                "is_error": false,
                                "session_id": "sess-ctx-fb",
                                "result": "Done",
                                "usage": {
                                    "input_tokens": 200,
                                    "output_tokens": 50,
                                    "cache_creation_input_tokens": 4000,
                                    "cache_read_input_tokens": 5800,
                                    "iterations": [
                                        { "input_tokens": 100, "cache_creation_input_tokens": 2000, "cache_read_input_tokens": 1400 },
                                        { "input_tokens": 100, "cache_creation_input_tokens": 2000, "cache_read_input_tokens": 4400 }
                                    ]
                                },
                                "modelUsage": {
                                    "claude-sonnet-5-5": { "contextWindow": 200_000 }
                                }
                            }),
                        ] {
                            writer
                                .write_all(format!("{frame}\n").as_bytes())
                                .await
                                .unwrap();
                        }
                    }
                    _ => {}
                }
            }
        });

        let req = DriverLaunchRequest {
            connection_id: "conn-ctx-fb".into(),
            seat_id: "seat-claude-ctx-fb".into(),
            harness: HarnessKind::ClaudeCode,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/ws-ctx-fb".into(),
            model_slug: "claude-sonnet-5-5".into(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::Living,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::UserTrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 0,
            env_allowlist: BTreeMap::new(),
        };

        let driver = ClaudeCodeDriver::new();
        let (session, mut channels) = driver
            .spawn_with_launch_profile(
                req,
                "2.1.330".into(),
                1,
                client_out,
                client_in,
                None,
                false,
                false,
            )
            .await
            .unwrap();
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "req-ctx-fb".into(),
                    prompt_text: "Check".into(),
                    target_thread: ThreadScope::Lead,
                    attributed_context: None,
                    child_handle: None,
                },
            )
            .await
            .unwrap();

        let mut seen = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = channels.control.recv().await {
                match ev.event {
                    DriverEvent::ContextMetricsUpdated { metrics } => {
                        seen.push((metrics.context_tokens_used, metrics.context_window_limit));
                    }
                    DriverEvent::TurnTerminal { .. } => break,
                    _ => {}
                }
            }
        })
        .await
        .expect("fallback turn should finish");

        assert_eq!(seen, vec![(6500, 200_000)]);
        assert_eq!(
            ctx_calls.load(Ordering::SeqCst),
            1,
            "unsupported get_context_usage must stop polling after first protocol rejection"
        );
        drop(session);
        let _ = server.await;
    }

    #[tokio::test]
    #[ignore = "requires a signed-in Claude CLI"]
    async fn claude_live_context_usage_emits_running_and_idle() {
        let dir = TempDir::create();
        let driver = ClaudeCodeDriver::new();
        let req = DriverLaunchRequest {
            seat_id: "seat-live-ctx".into(),
            connection_id: "conn-live-ctx".into(),
            harness: HarnessKind::ClaudeCode,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: dir.0.to_string_lossy().into_owned(),
            model_slug: "claude-haiku-4-5".into(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::Untrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 0,
            env_allowlist: BTreeMap::new(),
        };
        let plan = driver.prepare_launch(req).await.expect("prepare claude");
        let (session, mut channels) = driver.spawn_session(plan).await.expect("spawn claude");
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "req-live-ctx".into(),
                    prompt_text: "Reply with ONLY the single word OK.".into(),
                    target_thread: ThreadScope::Lead,
                    attributed_context: None,
                    child_handle: None,
                },
            )
            .await
            .expect("start live turn");

        let mut seen = Vec::new();
        let mut saw_terminal = false;
        tokio::time::timeout(Duration::from_secs(45), async {
            while let Some(ev) = channels.control.recv().await {
                match ev.event {
                    DriverEvent::ContextMetricsUpdated { metrics } => {
                        seen.push((
                            metrics.context_tokens_used,
                            metrics.context_window_limit,
                            metrics.harness_session_id.clone(),
                        ));
                    }
                    DriverEvent::TurnTerminal { .. } => {
                        saw_terminal = true;
                        break;
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect("live Claude turn should finish");

        println!("live Claude ContextMetricsUpdated sequence: {seen:?}");
        assert!(saw_terminal, "turn must reach TurnTerminal");
        assert!(
            !seen.is_empty(),
            "must observe ContextMetricsUpdated during/after live Claude turn"
        );
        assert!(
            seen.iter().all(|(used, limit, _)| *used > 0 && *limit > 0 && used <= limit),
            "every ContextMetricsUpdated must have positive used <= limit: {seen:?}"
        );
        let _ = session.kill_process_tree().await;
    }

    #[test]
    fn claude_runtime_settings_preserve_defaults_and_apply_overrides() {
        use crate::runtime_settings::{
            ClaudeScrubSecrets, ClaudeSettingSources, DriverRuntimeSettings,
            DriverRuntimeSettingsHandle,
        };
        let req_trusted = DriverLaunchRequest {
            connection_id: "conn-cfg-1".into(),
            seat_id: "seat-cfg-1".into(),
            harness: HarnessKind::ClaudeCode,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/repo".into(),
            model_slug: "claude-sonnet-4-6".into(),
            effort: None,
            approval_mode: ApprovalMode::AutoWorkspace,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::UserTrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 4300,
            env_allowlist: BTreeMap::new(),
        };
        let mut req_untrusted = req_trusted.clone();
        req_untrusted.trust_profile = TrustProfile::Untrusted;

        // Default settings produce the exact baseline args.
        let default_settings = DriverRuntimeSettings::default();
        assert_eq!(
            build_claude_launch_args_with_settings(&req_trusted, None, &default_settings),
            build_claude_launch_args(&req_trusted),
        );

        let mut custom = DriverRuntimeSettings::default();
        custom.claude.show_thinking = false;
        custom.claude.disable_hooks = true;
        custom.claude.skip_own_mcp = true;
        custom.claude.setting_sources = ClaudeSettingSources::UserProject;
        custom.claude.file_checkpoints = false;
        custom.claude.scrub_secrets = ClaudeScrubSecrets::Always;
        custom
            .common
            .entry(HarnessKind::ClaudeCode)
            .or_insert_with(|| {
                crate::runtime_settings::CommonCliSettings::default_for(HarnessKind::ClaudeCode)
            })
            .extra_args = vec!["--max-turns".into(), "4".into()];
        let cfg_dir = std::env::temp_dir().join("acr-claude-cfg-test");
        custom
            .common
            .get_mut(&HarnessKind::ClaudeCode)
            .unwrap()
            .config_dir = Some(cfg_dir.clone());

        let args_trusted = build_claude_launch_args_with_settings(&req_trusted, None, &custom);
        assert!(args_trusted.windows(2).any(|w| {
            w[0] == "--settings"
                && w[1] == r#"{"showThinkingSummaries":false,"disableAllHooks":true}"#
        }));
        assert!(args_trusted.iter().any(|a| a == "--strict-mcp-config"));
        assert!(args_trusted
            .windows(2)
            .any(|w| w == ["--setting-sources", "user,project"]));
        assert!(args_trusted
            .windows(2)
            .any(|w| w == ["--max-turns", "4"]));

        // Untrusted workspace remains locked to `--setting-sources user` even if setting is UserProject.
        let args_untrusted = build_claude_launch_args_with_settings(&req_untrusted, None, &custom);
        assert!(args_untrusted
            .windows(2)
            .any(|w| w == ["--setting-sources", "user"]));
        assert!(!args_untrusted
            .windows(2)
            .any(|w| w == ["--setting-sources", "user,project"]));

        let handle = DriverRuntimeSettingsHandle::new(custom);
        handle.set_cli_env_loader(Arc::new(|harness| {
            assert_eq!(harness, HarnessKind::ClaudeCode);
            BTreeMap::from([(
                "CUSTOM_CLAUDE_FLAG".into(),
                RedactedSecret::new("from-vault"),
            )])
        }));
        let (env, claude_env) = claude_session_env_with_settings(&req_trusted, &handle);
        assert!(
            !env.contains_key("CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING"),
            "file_checkpoints=false must omit CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING"
        );
        assert_eq!(
            env.get("CUSTOM_CLAUDE_FLAG").map(|s| s.expose_secret()),
            Some("from-vault")
        );
        // Set for this process already when the tests run inside an agent's session.
        let inherited = std::env::var(CLAUDE_TODO_TOOLS_ENV).ok();
        let child_env =
            crate::process::build_sanitized_env_with_policy(0, &env, &handle.snapshot().process);
        assert_eq!(
            crate::process::child_env_value(&child_env, CLAUDE_TODO_TOOLS_ENV),
            Some(inherited.as_deref().unwrap_or("1"))
        );
        let mut without_todos = req_trusted.clone();
        without_todos
            .env_allowlist
            .insert(CLAUDE_TODO_TOOLS_ENV.into(), RedactedSecret::new("0"));
        let (env_without, _) = claude_session_env_with_settings(&without_todos, &handle);
        assert_eq!(
            env_without
                .get(CLAUDE_TODO_TOOLS_ENV)
                .map(|s| s.expose_secret()),
            Some("0"),
            "the user's own value wins"
        );
        assert_eq!(
            claude_env
                .get("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB")
                .map(|s| s.expose_secret()),
            Some("1")
        );
        assert_eq!(
            claude_env
                .get("CLAUDE_CONFIG_DIR")
                .map(|s| s.expose_secret()),
            Some(cfg_dir.to_string_lossy().as_ref())
        );
    }

    #[tokio::test]
    async fn claude_btw_session_cancel_settles_cleanly_for_followup_and_marks_dropped_ask_dirty() {
        use crate::btw::{BtwDriverEvent, BtwSession, BtwSessionOpenRequest, BtwTurnRequest};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let (stdin_client, stdin_server) = tokio::io::duplex(16 * 1024);
        let (stdout_server, stdout_client) = tokio::io::duplex(16 * 1024);

        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(stdin_server);
            let mut writer = stdout_server;
            let mut line = String::new();

            // Turn 1 arrives -> stream init + partial assistant, wait for interrupt -> emit result.
            line.clear();
            assert!(reader.read_line(&mut line).await.unwrap() > 0);
            let init = json!({"type":"system","subtype":"init","session_id":"sess-claude-btw"});
            writer
                .write_all(format!("{init}\n").as_bytes())
                .await
                .unwrap();
            writer.flush().await.unwrap();

            line.clear();
            assert!(reader.read_line(&mut line).await.unwrap() > 0);
            let ctrl: Value = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(ctrl["request"]["subtype"], "interrupt");
            let stale_res = json!({"type":"result","subtype":"success","is_error":false,"session_id":"sess-claude-btw","result":"stale cancelled answer"});
            writer
                .write_all(format!("{stale_res}\n").as_bytes())
                .await
                .unwrap();
            writer.flush().await.unwrap();

            // Turn 2 arrives -> emit fresh answer + result.
            line.clear();
            assert!(reader.read_line(&mut line).await.unwrap() > 0);
            let fresh = json!({"type":"result","subtype":"success","is_error":false,"session_id":"sess-claude-btw","result":"fresh followup answer"});
            writer
                .write_all(format!("{fresh}\n").as_bytes())
                .await
                .unwrap();
            writer.flush().await.unwrap();

            // Turn 3 arrives -> peer hangs without sending result (caller drops ask mid-flight).
            line.clear();
            assert!(reader.read_line(&mut line).await.unwrap() > 0);
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let open_req = BtwSessionOpenRequest {
            btw_id: "btw-claude-test".into(),
            seat_id: "seat-1".into(),
            canonical_cwd: "/repo".into(),
            model_slug: "claude-sonnet-4-6".into(),
            effort: None,
            trust_profile: TrustProfile::UserTrusted,
            source_session_id: Some("src-1".into()),
            claude_resume_at: None,
            port_base: 0,
            turn_timeout: Duration::from_secs(30),
        };
        let session = ClaudeBtwSession::from_duplex(open_req, stdin_client, stdout_client, true);

        // Turn 1: cancelled mid-turn -> sends interrupt and drains stale `result` cleanly.
        let (ev_tx1, mut ev_rx1) = mpsc::channel(16);
        let (c1_tx, c1_rx) = watch::channel(false);
        let ask1 = session.ask(
            BtwTurnRequest {
                turn_key: "btw-claude-test".into(),
                turn_number: 1,
                prompt: "slow question".into(),
                attachments: vec![],
                mentions: vec![],
            },
            ev_tx1,
            c1_rx,
        );
        let trigger_cancel = async {
            assert!(matches!(
                ev_rx1.recv().await,
                Some(BtwDriverEvent::Started { .. })
            ));
            let _ = c1_tx.send(true);
        };
        let (res1, ()) = tokio::join!(ask1, trigger_cancel);
        assert!(res1.is_ok(), "clean interrupt settle must return Ok");
        assert!(!session.is_closed(), "clean interrupt must keep fork open");

        // Turn 2: follow-up MUST read fresh answer, never stale cancelled result.
        let (ev_tx2, mut ev_rx2) = mpsc::channel(16);
        let (_c2_tx, c2_rx) = watch::channel(false);
        session
            .ask(
                BtwTurnRequest {
                    turn_key: "btw-claude-test-t2".into(),
                    turn_number: 2,
                    prompt: "follow-up".into(),
                    attachments: vec![],
                    mentions: vec![],
                },
                ev_tx2,
                c2_rx,
            )
            .await
            .unwrap();
        let mut texts = Vec::new();
        while let Ok(ev) = ev_rx2.try_recv() {
            if let BtwDriverEvent::Chat(ev) = ev {
                if let DriverEvent::AssistantSnapshot { text, .. } = *ev {
                    texts.push(text);
                }
            }
        }
        assert_eq!(texts, vec!["fresh followup answer"]);

        // Turn 3: drop `ask` future mid-flight -> session MUST mark itself dirty and fail closed
        // on any subsequent `ask`, and `close()` must not deadlock.
        let (ev_tx3, _ev_rx3) = mpsc::channel(16);
        let (_c3_tx, c3_rx) = watch::channel(false);
        let dropped = tokio::time::timeout(
            Duration::from_millis(40),
            session.ask(
                BtwTurnRequest {
                    turn_key: "btw-claude-test-t3".into(),
                    turn_number: 3,
                    prompt: "hang".into(),
                    attachments: vec![],
                    mentions: vec![],
                },
                ev_tx3,
                c3_rx,
            ),
        )
        .await;
        assert!(dropped.is_err());

        let (ev_tx4, _ev_rx4) = mpsc::channel(16);
        let (_c4_tx, c4_rx) = watch::channel(false);
        let err4 = session
            .ask(
                BtwTurnRequest {
                    turn_key: "btw-claude-test-t4".into(),
                    turn_number: 4,
                    prompt: "must reject dirty session".into(),
                    attachments: vec![],
                    mentions: vec![],
                },
                ev_tx4,
                c4_rx,
            )
            .await
            .unwrap_err();
        assert!(matches!(err4, DriverError::Closed));
        assert!(session.is_closed());
        session.close().await;
        peer.abort();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ActiveClaudeTurn {
    Human(String),
    AutonomousWake(String),
}

impl ActiveClaudeTurn {
    fn id(&self) -> &str {
        match self {
            Self::Human(id) | Self::AutonomousWake(id) => id.as_str(),
        }
    }

    fn into_id(self) -> String {
        match self {
            Self::Human(id) | Self::AutonomousWake(id) => id,
        }
    }

    fn origin(&self) -> EventOrigin {
        match self {
            Self::Human(_) => EventOrigin::LiveTurn,
            Self::AutonomousWake(_) => EventOrigin::AutonomousWake,
        }
    }
}

fn active_claude_turn(norm: &ClaudeNormalizerState) -> Option<ActiveClaudeTurn> {
    if let Some(wake_id) = norm.active_autonomous_wake_id.as_ref() {
        if norm.active_human_turn_uuid.is_none() || !norm.human_turn_started_on_wire {
            return Some(ActiveClaudeTurn::AutonomousWake(wake_id.clone()));
        }
    }
    norm.active_human_turn_uuid
        .clone()
        .map(ActiveClaudeTurn::Human)
}

fn expected_claude_version(verified_cli_version: &str) -> Option<String> {
    SemVer::parse_from_banner(verified_cli_version)
        .map(|v| {
            let mut text = format!("{}.{}.{}", v.major, v.minor, v.patch);
            if let Some(pre) = v.prerelease {
                text.push('-');
                text.push_str(&pre);
            }
            text
        })
        .or_else(|| {
            let trimmed = verified_cli_version.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        })
}

fn claude_initial_commands(
    response: &Value,
    trust: TrustProfile,
) -> Vec<acr_core::commands::CommandEntry> {
    let _ = trust;
    let rows = response["commands"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    self::wire::parse_claude_command_rows(rows)
}
