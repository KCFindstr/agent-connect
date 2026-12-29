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
//!   `InterruptSettled`, strict `acr_world`-only MCP loading, and native session close.

pub(crate) mod antigravity;
mod prediction;
pub(crate) mod sdk_transport;
pub(crate) mod subagent_transcript;
pub mod wire;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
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
    discover_acp_vendor_binary_with_options, validate_executable, verify_vendor_artifact_identity,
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
    TurnActivity, TurnOutcome, VerifiedLaunchPlan,
};
use crate::trait_def::{AgentDriver, DriverDeltaSender, DriverEventChannels, DriverSession};
use crate::transport::{
    cancel_frame_if_not_writing, emit_fault_bounded, emit_fenced_event, AbortOnDrop,
    BoundedEventPublisher, TryPushBatchErr, FRAME_CANCELLED,
    FRAME_QUEUED, FRAME_WRITING,
};

use self::sdk_transport::{
    acp_request_id_from_sdk, build_sdk_initialize_request, AcpSdkClient,
    PendingPermissionResponder, PendingResponseWriteGuard,
};
use self::subagent_transcript::AgySubagentTailerManager;
use self::wire::{
    acp_config_effort, acp_prompt_context_metrics, acp_prompt_usage, acp_reported_model,
    evaluate_acp_btw_permission_with_attachments, normalize_acp_frame,
    resolve_acp_permission_option, AcpInboundFrame, AcpInitializeResult, AcpNormalizerState,
    AcpRequestId, AcpRequestPermissionParams,
};

pub const AGY_PINNED_VERSION: &str = "1.5.30";
pub const AGY_SCHEMA_HASH: &str = "acp-v1-agy-1.5";
pub const GEMINI_ACP_SCHEMA_HASH: &str = "acp-v1-gemini-0.1";
pub const OPENCODE_ACP_SCHEMA_HASH: &str = "acp-v1-opencode-0.1";
pub const GROK_PINNED_VERSION: &str = "1.0.116";
pub const GROK_ACP_SCHEMA_HASH: &str = "acp-v1-grok-1.0";
const ACP_RPC_TIMEOUT: Duration = Duration::from_secs(30);
/// Idle timeout for an in-flight ACP `session/prompt` turn: resets on every inbound JSON-RPC 2.0
/// frame and human approval resolution, and stays alive while a human approval is pending.
const ACP_LEAD_PROMPT_IDLE_TIMEOUT: Duration = Duration::from_secs(4 * 60 * 60);
const ACP_USAGE_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const ACP_LOAD_REPLAY_SETTLE: Duration = Duration::from_millis(120);

/// Supported ACP vendor manifests qualified under `GenericAcpDriver`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AcpVendor {
    #[default]
    Antigravity,
    GeminiCli,
    OpenCode,
    Grok,
}

impl AcpVendor {
    pub fn binary_name(self) -> &'static str {
        match self {
            Self::Antigravity => "agy",
            Self::GeminiCli => "gemini",
            Self::OpenCode => "opencode",
            Self::Grok => "grok",
        }
    }

    pub fn harness_kind(self) -> HarnessKind {
        match self {
            Self::Grok => HarnessKind::Grok,
            Self::Antigravity | Self::GeminiCli | Self::OpenCode => HarnessKind::Acp,
        }
    }

    pub fn schema_hash(self) -> &'static str {
        match self {
            Self::Antigravity => AGY_SCHEMA_HASH,
            Self::GeminiCli => GEMINI_ACP_SCHEMA_HASH,
            Self::OpenCode => OPENCODE_ACP_SCHEMA_HASH,
            Self::Grok => GROK_ACP_SCHEMA_HASH,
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
        self.base_args_for_settings(
            mode,
            &crate::runtime_settings::DriverRuntimeSettings::default(),
        )
    }

    pub(crate) fn base_args_for_settings(
        self,
        mode: ApprovalMode,
        settings: &crate::runtime_settings::DriverRuntimeSettings,
    ) -> Vec<String> {
        let extra = &settings.common_for(self.harness_kind()).extra_args;
        let valid_extra = !extra.is_empty()
            && acr_core::setting_specs::validate_cli_extra_args_for(
                Some(self.harness_kind()),
                extra,
            )
            .is_ok();
        match self {
            Self::Antigravity => {
                let mut args = vec!["acp".to_string(), "--stdio".to_string()];
                if mode != ApprovalMode::FullControl || settings.agy.sandbox_in_full_access {
                    args.push("--sandbox".to_string());
                }
                if !settings.agy.telemetry {
                    args.push("--disable-telemetry".to_string());
                }
                if !settings.agy.default_plugins {
                    args.push("--include-default-customizations=false".to_string());
                }
                if let Some(dir) = settings.config_dir_for(HarnessKind::Acp) {
                    args.extend([
                        "--app-data-dir".to_string(),
                        dir.to_string_lossy().into_owned(),
                    ]);
                }
                if valid_extra {
                    args.extend(extra.iter().cloned());
                }
                args
            }
            Self::GeminiCli => {
                let mut args = vec!["--acp".to_string()];
                if valid_extra {
                    args.extend(extra.iter().cloned());
                }
                args
            }
            Self::OpenCode => {
                let mut args = vec!["acp".to_string()];
                if valid_extra {
                    args.extend(extra.iter().cloned());
                }
                args
            }
            Self::Grok => {
                let mut args = vec![
                    "agent".to_string(),
                    if settings.grok.shared_process {
                        "--leader".to_string()
                    } else {
                        "--no-leader".to_string()
                    },
                ];
                if valid_extra {
                    args.extend(extra.iter().cloned());
                }
                args.push("stdio".to_string());
                args
            }
        }
    }
}

pub(super) fn acp_harness_env(
    vendor: AcpVendor,
    settings: &crate::runtime_settings::DriverRuntimeSettings,
) -> BTreeMap<String, acr_core::ids::RedactedSecret> {
    let mut env = BTreeMap::new();
    match vendor {
        AcpVendor::Antigravity => {
            if let Some(dir) = settings.config_dir_for(HarnessKind::Acp) {
                env.insert(
                    "ANTIGRAVITY_CLI_DATA_DIR".to_string(),
                    acr_core::ids::RedactedSecret::new(dir.to_string_lossy().into_owned()),
                );
            }
        }
        AcpVendor::Grok => {
            if let Some(dir) = settings.config_dir_for(HarnessKind::Grok) {
                env.insert(
                    "GROK_HOME".to_string(),
                    acr_core::ids::RedactedSecret::new(dir.to_string_lossy().into_owned()),
                );
            }
        }
        AcpVendor::GeminiCli | AcpVendor::OpenCode => {}
    }
    env
}

/// Universal ACP v1 driver implementing `AgentDriver`.
pub struct GenericAcpDriver {
    vendor: AcpVendor,
    manifest: DriverManifest,
    version_policy: VersionPolicy,
    live_probe: crate::health::LiveProbeCache,
    predictions: Arc<prediction::Predictions>,
    executable_override: Option<PathBuf>,
    peer_read_access: Option<crate::peer_access::PeerReadAccessRegistry>,
    runtime_settings: crate::runtime_settings::DriverRuntimeSettingsHandle,
}

impl Default for GenericAcpDriver {
    fn default() -> Self {
        Self::new(AcpVendor::Antigravity)
    }
}

impl GenericAcpDriver {
    pub fn new(vendor: AcpVendor) -> Self {
        let (driver_id, display_name, pinned_version, schema_hash, min_ver) = match vendor {
            AcpVendor::Antigravity => (
                "acp-antigravity",
                "Antigravity ACP (agy acp)",
                AGY_PINNED_VERSION,
                AGY_SCHEMA_HASH,
                SemVer::new(1, 5, 26),
            ),
            AcpVendor::GeminiCli => (
                "acp-gemini-cli",
                "Gemini CLI (gemini --acp)",
                "0.1.0",
                GEMINI_ACP_SCHEMA_HASH,
                SemVer::new(0, 1, 0),
            ),
            AcpVendor::OpenCode => (
                "acp-opencode",
                "OpenCode (opencode acp)",
                "0.1.0",
                OPENCODE_ACP_SCHEMA_HASH,
                SemVer::new(0, 1, 0),
            ),
            AcpVendor::Grok => (
                "acp-grok",
                "Grok ACP (grok agent stdio)",
                GROK_PINNED_VERSION,
                GROK_ACP_SCHEMA_HASH,
                SemVer::new(1, 0, 0),
            ),
        };

        Self {
            vendor,
            manifest: DriverManifest {
                prediction: match vendor {
                    AcpVendor::Antigravity => Some(crate::prediction::PredictionMode::HelperSession),
                    AcpVendor::Grok => Some(crate::prediction::PredictionMode::NativeRequest),
                    _ => None,
                },
                driver_id: driver_id.to_string(),
                harness: vendor.harness_kind(),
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
                    supports_session_resume: matches!(
                        vendor,
                        AcpVendor::Antigravity | AcpVendor::Grok
                    ),
                    supports_native_slash_commands: true,
                    supports_rate_limit_events: false,
                    default_subagent_tier: SubagentInteractionTier::SteerViaLead,
                },
            },
            version_policy: VersionPolicy {
                min_supported: min_ver,
            },
            executable_override: None,
            live_probe: Default::default(),
            predictions: Arc::default(),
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
        let common = snap.common_for(self.vendor.harness_kind());
        let resolved = if let Some(overridden) = &self.executable_override {
            validate_executable(overridden)?
        } else {
            discover_acp_vendor_binary_with_options(
                self.vendor.binary_name(),
                &DiscoveryOptions {
                    order: common.discovery_order,
                    search_dirs: common.search_dirs,
                },
            )?
        };
        verify_vendor_artifact_identity(
            self.vendor.harness_kind(),
            Some(self.vendor.binary_name()),
            &resolved,
        )?;
        Ok(resolved)
    }

    /// Initializes the installed CLI in an empty temporary home without sending a model turn.
    pub async fn probe_live_handshake(&self) -> DriverResult<(AcpInitializeResult, String)> {
        let resolved = self.resolve_executable()?;
        let (init, session, _) = self.probe_at(&resolved, true, false).await?;
        Ok((init, session))
    }

    fn probe(&self) -> crate::health::HarnessProbe<'_> {
        let probe_timeout = self
            .runtime_settings
            .snapshot()
            .common_for(self.vendor.harness_kind())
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
    ) -> DriverResult<(AcpInitializeResult, String, crate::health::ProbeDetails)> {
        let workspace = crate::health::ProbeWorkspace::new()?;
        let cwd = &workspace.0;
        let snap = self.runtime_settings.snapshot();
        let harness = self.vendor.harness_kind();
        let request_timeout = snap.common_for(harness).request_timeout;
        let cli_env = if isolated {
            BTreeMap::new()
        } else {
            self.runtime_settings.load_cli_env(harness)
        };
        let harness_env = if isolated {
            BTreeMap::new()
        } else {
            acp_harness_env(self.vendor, &snap)
        };
        let mut args = self.vendor.base_args();
        if self.vendor == AcpVendor::Antigravity {
            args.extend([
                "--include-default-customizations=false".into(),
                "--disable-telemetry".into(),
            ]);
            if isolated {
                args.extend(["--app-data-dir".into(), cwd.to_string_lossy().into_owned()]);
            } else if let Some(dir) = snap.config_dir_for(HarnessKind::Acp) {
                args.extend(["--app-data-dir".into(), dir.to_string_lossy().into_owned()]);
            }
        }
        let mut proc = if isolated {
            crate::process::spawn_isolated_handshake(
                "acp-probe".into(),
                &resolved.canonical_path,
                &args,
                cwd,
                4992,
            )?
        } else {
            spawn_supervised_stdio_with_policy(
                "acp-probe".into(),
                &resolved.canonical_path,
                &args,
                cwd,
                4992,
                &cli_env,
                &harness_env,
                &snap.process,
            )?
        };

        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let sdk = AcpSdkClient::connect(
            proc.stdout,
            proc.stdin,
            cancel_rx,
            None,
            |_| {},
            Arc::new(|_req, responder, _bytes, _guards, _responders| {
                Box::pin(async move {
                    let _ = responder
                        .respond_with_error(agent_client_protocol::Error::method_not_found());
                    Ok(())
                })
            }),
            Arc::new(|_notif, _bytes| Box::pin(async move { Ok(()) })),
            Box::new(|_err| Box::pin(async move {})),
        )
        .await;
        let sdk = match sdk {
            Ok(sdk) => sdk,
            Err(err) => {
                proc.stderr_task.abort();
                let _ = proc
                    .tree_guard
                    .terminate_and_verify(&mut proc.child, None)
                    .await;
                return Err(err);
            }
        };

        let result = async {
            let init_val = sdk
                .call_rpc("initialize", build_initialize_params(), request_timeout)
                .await?;
            let init: AcpInitializeResult = serde_json::from_value(init_val).map_err(|err| {
                DriverError::Protocol(format!("invalid ACP initialize result: {err}"))
            })?;
            init.validate()?;
            if self.vendor == AcpVendor::Antigravity
                && (!is_agy_initialize(&init)
                    || !init.supports_resume()
                    || !init.supports_agy_system_prompt_append()
                    || !init.supports_agy_prompt_steering())
            {
                return Err(DriverError::Protocol(
                    "Antigravity initialize missing required capability or identity".into(),
                ));
            }

            // Grok saves a session folder in the user's `~/.grok` for every `session/new`.
            let init_is_enough =
                self.vendor == AcpVendor::Grok && grok_initialize_shows_account_and_models(&init);
            let (session_id, sess_val) = if isolated || init_is_enough {
                (String::new(), Value::Null)
            } else {
                let sess_val = sdk
                    .call_rpc(
                        "session/new",
                        json!({
                            "cwd": cwd.to_string_lossy(),
                            "mcpServers": [],
                        }),
                        ACP_RPC_TIMEOUT,
                    )
                    .await?;
                let session_id = sess_val
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                    .ok_or_else(|| {
                        DriverError::Protocol("ACP session/new missing sessionId".into())
                    })?
                    .to_string();
                (session_id, sess_val)
            };
            let grok_billing = if self.vendor == AcpVendor::Grok && usage_requested && !isolated {
                sdk.call_rpc("_x.ai/billing", json!({}), ACP_USAGE_PROBE_TIMEOUT)
                    .await
                    .ok()
            } else {
                None
            };
            Ok((init, session_id, sess_val, grok_billing))
        }
        .await;

        sdk.close_and_join().await;
        proc.stderr_task.abort();
        let proof = proc
            .tree_guard
            .terminate_and_verify(&mut proc.child, None)
            .await;
        if cfg!(windows) && !proof.verified_dead {
            return Err(DriverError::VerificationFailed(
                "probe process tree did not confirm termination".into(),
            ));
        }
        let (init, session_id, session, grok_billing) = result?;
        let fetch_usage = usage_requested && !isolated && self.vendor == AcpVendor::Antigravity;
        let fetch_models = !isolated && self.vendor == AcpVendor::Antigravity;
        let (usage, model_efforts) = tokio::join!(
            async {
                if fetch_usage {
                    crate::health::read_probe_json_with_env_and_policy(
                        resolved,
                        cwd,
                        &["usage", "--json"],
                        ACP_USAGE_PROBE_TIMEOUT,
                        &cli_env,
                        &harness_env,
                        &snap.process,
                    )
                    .await
                } else {
                    None
                }
            },
            async {
                if fetch_models {
                    antigravity::read_agy_model_efforts_with_env(
                        resolved,
                        cwd,
                        &cli_env,
                        &harness_env,
                        &snap.process,
                    )
                    .await
                } else {
                    None
                }
            }
        );
        let mut details = acp_probe_details_with_init(
            &init,
            &session,
            usage.as_ref(),
            model_efforts.as_ref(),
        );
        if self.vendor == AcpVendor::Grok {
            apply_grok_billing_details(&mut details, grok_billing.as_ref());
        }
        details.acp_attachment_capabilities = acp_attachment_capabilities(&init);
        if usage_requested && !details.quota.is_empty() {
            details.provider_usage = Some(provider_usage_from_quota(
                self.vendor.harness_kind(),
                &details.quota,
            ));
        }
        Ok((init, session_id, details))
    }

    /// Reads Grok's plan billing/quota state via `_x.ai/billing` right after `initialize`
    /// without calling `session/new` (so no session folder is created in `~/.grok`).
    async fn probe_grok_billing(&self, resolved: &ResolvedBinary) -> DriverResult<Value> {
        let workspace = crate::health::ProbeWorkspace::new()?;
        let cwd = &workspace.0;
        let snap = self.runtime_settings.snapshot();
        let cli_env = self.runtime_settings.load_cli_env(HarnessKind::Grok);
        let harness_env = acp_harness_env(AcpVendor::Grok, &snap);
        let args = self.vendor.base_args();
        let mut proc = spawn_supervised_stdio_with_policy(
            "acp-grok-billing".into(),
            &resolved.canonical_path,
            &args,
            cwd,
            4992,
            &cli_env,
            &harness_env,
            &snap.process,
        )?;

        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let sdk = AcpSdkClient::connect(
            proc.stdout,
            proc.stdin,
            cancel_rx,
            None,
            |_| {},
            Arc::new(|_req, responder, _bytes, _guards, _responders| {
                Box::pin(async move {
                    let _ = responder
                        .respond_with_error(agent_client_protocol::Error::method_not_found());
                    Ok(())
                })
            }),
            Arc::new(|_notif, _bytes| Box::pin(async move { Ok(()) })),
            Box::new(|_err| Box::pin(async move {})),
        )
        .await;
        let sdk = match sdk {
            Ok(sdk) => sdk,
            Err(err) => {
                proc.stderr_task.abort();
                let _ = proc
                    .tree_guard
                    .terminate_and_verify(&mut proc.child, None)
                    .await;
                return Err(err);
            }
        };

        let request_timeout = snap.common_for(HarnessKind::Grok).request_timeout;
        let result = async {
            let init_val = sdk
                .call_rpc("initialize", build_initialize_params(), request_timeout)
                .await?;
            let init: AcpInitializeResult = serde_json::from_value(init_val).map_err(|err| {
                DriverError::Protocol(format!("invalid ACP initialize result: {err}"))
            })?;
            init.validate()?;
            sdk.call_rpc("_x.ai/billing", json!({}), ACP_USAGE_PROBE_TIMEOUT)
                .await
        }
        .await;

        sdk.close_and_join().await;
        proc.stderr_task.abort();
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
        let (delta_tx, display) = DriverDeltaSender::channel(512);
        let (fault_tx, fault_rx) = watch::channel::<Option<String>>(None);
        let (startup_done_tx, startup_done_rx) = watch::channel(false);
        let (reader_cancel_tx, reader_cancel_rx) = watch::channel(false);
        let (prompt_activity_tx, _prompt_activity_rx) = watch::channel(0u64);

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
        let prompt_barrier = PromptFinalizerBarrier::default();
        let sdk_slot: Arc<std::sync::Mutex<Option<std::sync::Weak<AcpSdkClient>>>> =
            Arc::new(std::sync::Mutex::new(None));

        let bound_worktree_root = PathBuf::from(&request.canonical_cwd);
        let normalizer = Arc::new(Mutex::new(AcpNormalizerState {
            approval_mode: request.approval_mode,
            trusted_commands: true,
            requested_model: request.model_slug.clone(),
            vendor: self.vendor,
            vendor_uses_usage_for_wake_completion: self.vendor == AcpVendor::Antigravity,
            is_antigravity: self.vendor == AcpVendor::Antigravity,
            bound_worktree_root: Some(bound_worktree_root),
            peer_read_access: self.peer_read_access.clone(),
            ..Default::default()
        }));

        let turn_settled_notify = Arc::new(Notify::new());
        // Atomic policy & turn epochs (`P0.4`, `P0.6`): incremented on every `SetApprovalMode`
        // cutover AND on every turn terminal/cancel so reader-generated auto-grants can NEVER
        // outlive their authorizing policy OR turn!
        let policy_epoch = Arc::new(AtomicU64::new(1));
        let turn_epoch = Arc::new(AtomicU64::new(1));
        let stderr_ring = process_handles.as_ref().map(|p| p.stderr_ring.clone());

        // Single bounded ordered event publisher task for ACP (`R9 P1 #4`): drains `StartupFlush`
        // asynchronously after returning channels and signals persistent `fault_tx` + cancels
        // idle reader on any control backpressure/close failure!
        let pub_queue_task = pub_queue.clone();
        let pub_control_tx = control_tx.clone();
        let pub_delta_tx = delta_tx.clone();
        let pub_fence = Arc::clone(&fence_shared);
        let pub_sdk_slot = Arc::clone(&sdk_slot);
        // The SDK reader must remain free to resolve the write receipt while a
        // very fast agent fills the bounded live queue. Gate publication only.
        let prompt_ack = Arc::new(Mutex::new(()));
        let publish_after_ack = Arc::clone(&prompt_ack);
        let pub_fault_tx = fault_tx.clone();
        let pub_startup_done = startup_done_tx.clone();
        let pub_reader_cancel = reader_cancel_tx.clone();
        let mut publisher_task = AbortOnDrop::new(tokio::spawn(async move {
            let close_sdk = || {
                if let Some(sdk) = pub_sdk_slot
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .as_ref()
                    .and_then(std::sync::Weak::upgrade)
                {
                    sdk.close_transport();
                }
            };
            if let Some(fault) = pub_queue_task
                .drain_to(
                    "ACP",
                    &pub_control_tx,
                    &pub_delta_tx,
                    &pub_startup_done,
                    |events| async {
                        let _published = publish_after_ack.lock().await;
                        Ok(events)
                    },
                )
                .await
            {
                let _ = pub_startup_done.send(true);
                let _ = pub_reader_cancel.send(true);
                close_sdk();
                let fence = match fault.fence {
                    Some(fence) => fence,
                    None => pub_fence.lock().await.clone(),
                };
                emit_fault_bounded(&pub_control_tx, fence, fault.reason.clone(), true).await;
                let _ = pub_fault_tx.send(Some(fault.reason));
            }
        }));

        let snap = self.runtime_settings.snapshot();
        let request_timeout = snap.common_for(self.vendor.harness_kind()).request_timeout;
        let agy_brain_dir = snap
            .config_dir_for(HarnessKind::Acp)
            .map(|d| d.join("brain"))
            .or_else(subagent_transcript::antigravity_brain_dir);
        let subagent_tailers = Arc::new(AgySubagentTailerManager::with_options(
            agy_brain_dir,
            snap.agy.subagent_log_interval,
        ));

        let fault_bind_gate = Arc::clone(&bind_gate);
        let fault_pub_queue = pub_queue.clone();
        let fault_base_fence = base_fence.clone();
        let on_write_fault = move |reason: String| {
            let mut g = fault_bind_gate.lock().unwrap_or_else(|e| e.into_inner());
            if !g.bound {
                if g.early_fault.is_none() {
                    g.early_fault = Some(reason);
                }
            } else {
                let f = g
                    .bound_fence
                    .clone()
                    .unwrap_or_else(|| fault_base_fence.clone());
                fault_pub_queue.push_ordered_fault(f, reason);
            }
        };

        let dispatch_ctx = Arc::new(AcpInboundDispatchCtx {
            norm: Arc::clone(&normalizer),
            fence: Arc::clone(&fence_shared),
            subagent_tailers: Arc::clone(&subagent_tailers),
            control_tx: control_tx.clone(),
            delta_tx: delta_tx.clone(),
            is_antigravity: self.vendor == AcpVendor::Antigravity,
            base_fence: base_fence.clone(),
            pub_queue: pub_queue.clone(),
            policy_epoch: Arc::clone(&policy_epoch),
            turn_epoch: Arc::clone(&turn_epoch),
            fault_tx: fault_tx.clone(),
            reader_cancel_tx: reader_cancel_tx.clone(),
            sdk_slot: Arc::clone(&sdk_slot),
        });

        let req_ctx = Arc::clone(&dispatch_ctx);
        let req_bind_gate = Arc::clone(&bind_gate);
        let on_request: sdk_transport::InboundRequestHandler = Arc::new(
            move |req, responder, line_bytes, guards, pending_responders| {
                let ctx = Arc::clone(&req_ctx);
                let bind_gate = Arc::clone(&req_bind_gate);
                Box::pin(async move {
                    let rpc_id = acp_request_id_from_sdk(responder.id());
                    let frame = AcpInboundFrame {
                        jsonrpc: Some("2.0".to_string()),
                        id: Some(rpc_id.clone()),
                        method: Some(req.method.clone()),
                        params: Some(req.params),
                        result: None,
                        error: None,
                    };
                    let is_ask_user_req = req.method == "_x.ai/ask_user_question";
                    let is_perm_req =
                        req.method == "session/request_permission" || is_ask_user_req;
                    let captured_policy_epoch = ctx.policy_epoch.load(Ordering::Acquire);
                    let captured_turn_epoch = ctx.turn_epoch.load(Ordering::Acquire);
                    let (norm_out, stored_pending) = ctx.normalize_and_tail(&frame).await;
                    if let Some(reply) = norm_out.immediate_replies.into_iter().next() {
                        let is_selected = reply
                            .result
                            .get("outcome")
                            .and_then(|o| o.get("outcome"))
                            .and_then(Value::as_str)
                            == Some("selected");
                        if is_selected {
                            let p_ref = Arc::clone(&ctx.policy_epoch);
                            let t_ref = Arc::clone(&ctx.turn_epoch);
                            guards
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .insert(
                                    rpc_id.clone(),
                                    PendingResponseWriteGuard {
                                        write_state: None,
                                        authorize: Some(Box::new(move || {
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
                                        ack_tx: None,
                                        suppress: false,
                                    },
                                );
                        }
                        let _ = responder.respond(reply.result);
                    } else if stored_pending {
                        pending_responders
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(
                                NativeRequestId::from(&rpc_id),
                                PendingPermissionResponder::Sdk {
                                    responder,
                                    is_ask_user: is_ask_user_req,
                                },
                            );
                    } else if is_perm_req {
                        guards
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(rpc_id, PendingResponseWriteGuard::suppressed());
                        drop(responder);
                    } else {
                        let _ = responder
                            .respond_with_error(agent_client_protocol::Error::method_not_found());
                    }

                    if norm_out.events.is_empty() {
                        return Ok(());
                    }
                    let estimated_bytes: usize = norm_out
                        .events
                        .iter()
                        .map(|(_, ev)| crate::transport::estimate_fenced_event_bytes(ev))
                        .fold(0usize, |acc, b| acc.saturating_add(b));
                    let batch_bytes = line_bytes.max(estimated_bytes);
                    let push_res = {
                        let mut g = bind_gate.lock().unwrap_or_else(|e| e.into_inner());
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
                        let f = g.bound_fence.clone().unwrap_or_else(|| ctx.base_fence.clone());
                        ctx.pub_queue.try_push_live(norm_out.events, batch_bytes, &f)
                    };
                    match push_res {
                        Ok(()) => Ok(()),
                        Err(TryPushBatchErr::AlreadyFaulted) => {
                            Err(agent_client_protocol::Error::internal_error()
                                .data("ACP event publisher already faulted"))
                        }
                        Err(TryPushBatchErr::Overflow {
                            reason,
                            startup_active,
                        }) => {
                            let _ = ctx.reader_cancel_tx.send(true);
                            if let Some(sdk) = ctx
                                .sdk_slot
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .as_ref()
                                .and_then(std::sync::Weak::upgrade)
                            {
                                sdk.writer().close();
                            }
                            if !startup_active {
                                let _ = ctx.fault_tx.send(Some(reason.clone()));
                            }
                            Err(agent_client_protocol::Error::internal_error().data(reason))
                        }
                    }
                })
            },
        );

        let notif_ctx = Arc::clone(&dispatch_ctx);
        let notif_bind_gate = Arc::clone(&bind_gate);
        let on_notification: sdk_transport::InboundNotificationHandler = Arc::new(
            move |notif, line_bytes| {
                let ctx = Arc::clone(&notif_ctx);
                let bind_gate = Arc::clone(&notif_bind_gate);
                Box::pin(async move {
                    if notif.method == "session/update" {
                        let command_bytes = notif
                            .params
                            .pointer("/update/availableCommands")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(|command| command["name"].as_str())
                            .fold(0usize, |total, name| {
                                total.saturating_add(name.len().saturating_mul(3))
                            });
                        if command_bytes > crate::transport::MAX_RETAINED_INBOUND_BYTES {
                            let reason = format!(
                                "ACP command catalog exceeded budget ({} bytes)",
                                crate::transport::MAX_RETAINED_INBOUND_BYTES,
                            );
                            let _ = ctx.reader_cancel_tx.send(true);
                            if let Some(sdk) = ctx
                                .sdk_slot
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .as_ref()
                                .and_then(std::sync::Weak::upgrade)
                            {
                                sdk.close_transport();
                            }
                            let mut g = bind_gate.lock().unwrap_or_else(|e| e.into_inner());
                            if !g.bound {
                                if g.early_fault.is_none() {
                                    g.early_fault = Some(reason.clone());
                                }
                            } else {
                                let f = g
                                    .bound_fence
                                    .clone()
                                    .unwrap_or_else(|| ctx.base_fence.clone());
                                ctx.pub_queue.push_ordered_fault(f, reason.clone());
                            }
                            return Err(agent_client_protocol::Error::internal_error().data(reason));
                        }
                    }
                    let frame = AcpInboundFrame {
                        jsonrpc: Some("2.0".to_string()),
                        id: None,
                        method: Some(notif.method),
                        params: Some(notif.params),
                        result: None,
                        error: None,
                    };
                    let (norm_out, _) = ctx.normalize_and_tail(&frame).await;
                    let closed_ids: Vec<NativeRequestId> = norm_out
                        .events
                        .iter()
                        .filter_map(|(_, ev)| match &ev.event {
                            DriverEvent::ApprovalResolvedExternally { native_request_id } => {
                                Some(native_request_id.clone())
                            }
                            _ => None,
                        })
                        .collect();
                    if !closed_ids.is_empty() {
                        if let Some(sdk) = ctx
                            .sdk_slot
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .as_ref()
                            .and_then(std::sync::Weak::upgrade)
                        {
                            // Standard ACP `$/cancel_request` is cooperative: respond to a
                            // closed permission request with the `cancelled` outcome so the
                            // agent does not stall waiting for a reply.
                            sdk.revoke_permission_responders(&closed_ids, true);
                        }
                    }
                    if norm_out.events.is_empty() {
                        return Ok(());
                    }
                    let estimated_bytes: usize = norm_out
                        .events
                        .iter()
                        .map(|(_, ev)| crate::transport::estimate_fenced_event_bytes(ev))
                        .fold(0usize, |acc, b| acc.saturating_add(b));
                    let batch_bytes = line_bytes.max(estimated_bytes);
                    let push_res = {
                        let mut g = bind_gate.lock().unwrap_or_else(|e| e.into_inner());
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
                        let f = g.bound_fence.clone().unwrap_or_else(|| ctx.base_fence.clone());
                        ctx.pub_queue.try_push_live(norm_out.events, batch_bytes, &f)
                    };
                    match push_res {
                        Ok(()) => Ok(()),
                        Err(TryPushBatchErr::AlreadyFaulted) => {
                            Err(agent_client_protocol::Error::internal_error()
                                .data("ACP event publisher already faulted"))
                        }
                        Err(TryPushBatchErr::Overflow {
                            reason,
                            startup_active,
                        }) => {
                            let _ = ctx.reader_cancel_tx.send(true);
                            if let Some(sdk) = ctx
                                .sdk_slot
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .as_ref()
                                .and_then(std::sync::Weak::upgrade)
                            {
                                sdk.writer().close();
                            }
                            if !startup_active {
                                let _ = ctx.fault_tx.send(Some(reason.clone()));
                            }
                            Err(agent_client_protocol::Error::internal_error().data(reason))
                        }
                    }
                })
            },
        );

        let reader_subagent_tailers_close = Arc::clone(&subagent_tailers);
        let reader_sdk_slot_close = Arc::clone(&sdk_slot);
        let reader_prompt_barrier_close = prompt_barrier.clone();
        let reader_bind_gate_close = Arc::clone(&bind_gate);
        let reader_pub_queue_close = pub_queue.clone();
        let reader_base_fence_close = base_fence.clone();
        let close_stderr = stderr_ring.clone();

        let on_close: sdk_transport::TransportCloseHandler = Box::new(move |close_err| {
            Box::pin(async move {
                reader_subagent_tailers_close.stop_all().await;
                if let Some(sdk) = reader_sdk_slot_close
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .as_ref()
                    .and_then(std::sync::Weak::upgrade)
                {
                    sdk.writer().close();
                }
                if close_err.is_none() {
                    // Allow any `session/prompt` RPC whose response already arrived before clean
                    // stdout EOF to enqueue its `TurnTerminal` into `pub_queue` ahead of the
                    // trailing `TransportFault("ACP stdout closed")`.
                    reader_prompt_barrier_close
                        .wait_resolved_enqueued(Duration::from_secs(2))
                        .await;
                }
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
                    if g.early_fault.is_none() {
                        g.early_fault = Some(reason);
                    }
                } else {
                    let fence_snap = g.bound_fence.clone().unwrap_or(reader_base_fence_close);
                    reader_pub_queue_close.push_ordered_fault(fence_snap, reason);
                }
            })
        });

        let sdk = match AcpSdkClient::connect(
            stdout,
            stdin,
            reader_cancel_rx,
            Some(prompt_activity_tx.clone()),
            on_write_fault,
            on_request,
            on_notification,
            on_close,
        )
        .await
        {
            Ok(sdk) => sdk,
            Err(err) => {
                publisher_task
                    .abort_and_join_bounded(Duration::from_millis(250))
                    .await;
                abort_bootstrap(None, process_handles).await;
                return Err(err);
            }
        };
        *sdk_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::downgrade(&sdk));

        // 1. Handshake `initialize` + strict protocolVersion & capability validation (`P1.9`).
        let init_val = match sdk
            .call_rpc("initialize", build_initialize_params(), request_timeout)
            .await
        {
            Ok(v) => v,
            Err(err) => {
                abort_bootstrap(Some(&sdk), process_handles).await;
                return Err(err);
            }
        };
        let init: AcpInitializeResult = match serde_json::from_value(init_val) {
            Ok(i) => i,
            Err(err) => {
                abort_bootstrap(Some(&sdk), process_handles).await;
                return Err(DriverError::Protocol(format!(
                    "invalid ACP initialize result: {err}"
                )));
            }
        };
        if let Err(err) = init.validate() {
            abort_bootstrap(Some(&sdk), process_handles).await;
            return Err(err);
        }

        // P0.1: Verify exact anchored Antigravity ACP server identity on handshake (`agentInfo.name`)
        // so a masquerading server cannot pass qualification via loose substring or bare version!
        if self.vendor == AcpVendor::Antigravity && !is_agy_initialize(&init) {
            abort_bootstrap(Some(&sdk), process_handles).await;
            return Err(DriverError::VerificationFailed(
                "Antigravity ACP handshake failed vendor identity check (`agentInfo.name`)".into(),
            ));
        }

        let mid_turn_pref = match self.vendor {
            AcpVendor::Grok => snap.grok.mid_turn_messages,
            _ => snap.agy.mid_turn_messages,
        };
        let steers_with_prompt = mid_turn_pref.resolve(init.supports_agy_prompt_steering());
        let supports_close = init.supports_close();
        let mcp_servers = match load_mcp_servers_for_acp(request.mcp_config_path.as_deref()) {
            Ok(v) => v,
            Err(err) => {
                abort_bootstrap(Some(&sdk), process_handles).await;
                return Err(err);
            }
        };
        normalizer.lock().await.world_server_offered = mcp_servers
            .as_array()
            .is_some_and(|servers| !servers.is_empty());
        // A new session of an agent that takes no system prompt gets the app's guide with its
        // first prompt.
        let mut first_prompt_guide = None;

        // 2. Open or resume ACP session (`P1.9`):
        //    - Validate `resume.canonical_cwd == request.canonical_cwd` before resuming.
        //    - NEVER pre-bind `bound_session_id` before provider resume succeeds!
        //    - Verify returned `sessionId` matches requested resume sessionId if echoed.
        //    - On `session/load`, fail closed if replay never settles quiet within the 2s bound!
        let mut forked_session: Option<(String, Vec<Value>, Option<String>, Value)> = None;
        let mut fork_fell_back = false;
        if let Some(resume) = &request.resume_binding {
            if resume.trust_profile != request.trust_profile
                || (!resume.fork_session && resume.canonical_cwd != request.canonical_cwd)
            {
                abort_bootstrap(Some(&sdk), process_handles).await;
                return Err(DriverError::VerificationFailed(format!(
                    "ACP resume_binding mismatch: expected cwd `{}` / {:?}, got `{}` / {:?}",
                    resume.canonical_cwd,
                    resume.trust_profile,
                    request.canonical_cwd,
                    request.trust_profile
                )));
            }
            if resume.fork_session {
                if init.supports_fork() {
                    let res = sdk
                        .call_rpc(
                            "session/fork",
                            json!({
                                "sessionId": resume.harness_session_id,
                                "cwd": request.canonical_cwd,
                                "mcpServers": mcp_servers,
                            }),
                            ACP_RPC_TIMEOUT,
                        )
                        .await;
                    match res {
                        Ok(resp_val) => {
                            if let Some(new_sid) = resp_val
                                .get("sessionId")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                let new_sid = new_sid.to_string();
                                normalizer.lock().await.bound_session_id = Some(new_sid.clone());
                                forked_session = Some((
                                    new_sid,
                                    resp_val
                                        .get("configOptions")
                                        .and_then(Value::as_array)
                                        .cloned()
                                        .unwrap_or_default(),
                                    acp_reported_model(&resp_val),
                                    resp_val.get("modes").cloned().unwrap_or_default(),
                                ));
                            } else {
                                tracing::warn!(
                                    source_session = %resume.harness_session_id,
                                    "ACP session/fork response missing sessionId; falling back to session/new"
                                );
                            }
                        }
                        Err(err)
                            if matches!(
                                err,
                                DriverError::Protocol(_) | DriverError::Unsupported(_)
                            ) =>
                        {
                            tracing::warn!(
                                error = %err,
                                source_session = %resume.harness_session_id,
                                "ACP session/fork failed; falling back to session/new"
                            );
                        }
                        Err(err) => {
                            abort_bootstrap(Some(&sdk), process_handles).await;
                            return Err(err);
                        }
                    }
                } else {
                    tracing::warn!(
                        source_session = %resume.harness_session_id,
                        "ACP agent does not advertise sessionCapabilities.fork; falling back to session/new"
                    );
                }
                if forked_session.is_none() {
                    fork_fell_back = true;
                }
            } else if init.supports_resume() {
                let resp_val = match sdk
                    .call_rpc(
                        "session/resume",
                        json!({
                            "sessionId": resume.harness_session_id,
                            "cwd": request.canonical_cwd,
                            "mcpServers": mcp_servers,
                        }),
                        ACP_RPC_TIMEOUT,
                    )
                    .await
                {
                    Ok(v) => v,
                    Err(err) => {
                        abort_bootstrap(Some(&sdk), process_handles).await;
                        return Err(err);
                    }
                };
                if let Some(returned_sid) = resp_val.get("sessionId").and_then(Value::as_str) {
                    if returned_sid != resume.harness_session_id {
                        abort_bootstrap(Some(&sdk), process_handles).await;
                        return Err(DriverError::VerificationFailed(
                            "ACP session/resume returned mismatched sessionId".into(),
                        ));
                    }
                }
                normalizer.lock().await.bound_session_id = Some(resume.harness_session_id.clone());
                forked_session = Some((
                    resume.harness_session_id.clone(),
                    resp_val
                        .get("configOptions")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default(),
                    acp_reported_model(&resp_val),
                    resp_val.get("modes").cloned().unwrap_or_default(),
                ));
            } else if init.supports_load() {
                {
                    let mut norm = normalizer.lock().await;
                    norm.bound_session_id = Some(resume.harness_session_id.clone());
                    norm.quarantining_load_replay = true;
                    norm.last_replay_activity = Some(tokio::time::Instant::now());
                }
                let resp_val = match sdk
                    .call_rpc(
                        "session/load",
                        json!({
                            "sessionId": resume.harness_session_id,
                            "cwd": request.canonical_cwd,
                            "mcpServers": mcp_servers,
                        }),
                        ACP_RPC_TIMEOUT,
                    )
                    .await
                {
                    Ok(v) => v,
                    Err(err) => {
                        abort_bootstrap(Some(&sdk), process_handles).await;
                        return Err(err);
                    }
                };
                if let Some(returned_sid) = resp_val.get("sessionId").and_then(Value::as_str) {
                    if returned_sid != resume.harness_session_id {
                        abort_bootstrap(Some(&sdk), process_handles).await;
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
                    abort_bootstrap(Some(&sdk), process_handles).await;
                    return Err(DriverError::Timeout(
                        "ACP session/load replay did not settle quiet within 2s quarantine ceiling"
                            .into(),
                    ));
                }
                forked_session = Some((
                    resume.harness_session_id.clone(),
                    resp_val
                        .get("configOptions")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default(),
                    acp_reported_model(&resp_val),
                    resp_val.get("modes").cloned().unwrap_or_default(),
                ));
            } else {
                abort_bootstrap(Some(&sdk), process_handles).await;
                return Err(DriverError::Unsupported(
                    "ACP agent advertises neither session/resume nor session/load for requested resume_binding".into(),
                ));
            }
        }
        let mut model_context_windows = BTreeMap::new();
        collect_model_context_windows(
            init.meta
                .as_ref()
                .and_then(|m| m.get("modelState")),
            &mut model_context_windows,
        );

        let (session_id, mut config_options, mut actual_model, mut mode_state) =
            if let Some(resumed) = forked_session {
                resumed
            } else {
                let mut new_params = json!({
                    "cwd": request.canonical_cwd,
                    "mcpServers": mcp_servers,
                });
                let guide = match crate::codex::load_world_prompt_instructions(
                    request.world_skill_dir.as_deref(),
                ) {
                    Ok(guide) => guide,
                    Err(err) => {
                        abort_bootstrap(Some(&sdk), process_handles).await;
                        return Err(err);
                    }
                };
                if let Some(guide) = guide {
                    if !init.supports_agy_system_prompt_append() {
                        first_prompt_guide = Some(guide);
                    } else if let Some(obj) = new_params.as_object_mut() {
                        obj.insert(
                            "_meta".to_string(),
                            json!({ "antigravity": { "systemPrompt": { "append": guide } } }),
                        );
                    }
                }
                // Bind `bound_session_id` ONCE atomically inside the SDK's ordered-response
                // barrier BEFORE the next inbound notification is dispatched (`P0.5`).
                let norm_for_bind = Arc::clone(&normalizer);
                let resp = match sdk
                    .call_rpc_ordered("session/new", new_params, ACP_RPC_TIMEOUT, move |val| {
                        let sid = val
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        Box::pin(async move {
                            if let Some(sid) = sid {
                                let mut norm = norm_for_bind.lock().await;
                                if norm.bound_session_id.is_none() {
                                    norm.bound_session_id = Some(sid);
                                }
                            }
                        })
                    })
                    .await
                {
                    Ok(v) => v,
                    Err(err) => {
                        abort_bootstrap(Some(&sdk), process_handles).await;
                        return Err(err);
                    }
                };
                let Some(sid) = resp.get("sessionId").and_then(Value::as_str) else {
                    abort_bootstrap(Some(&sdk), process_handles).await;
                    return Err(DriverError::Protocol(
                        "ACP session/new missing sessionId".into(),
                    ));
                };
                collect_model_context_windows(resp.get("models"), &mut model_context_windows);
                (
                    sid.to_string(),
                    resp.get("configOptions")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default(),
                    acp_reported_model(&resp),
                    resp.get("modes").cloned().unwrap_or_default(),
                )
            };

        let requested_options = [
            (
                "model",
                (!request.model_slug.is_empty()).then_some(request.model_slug.as_str()),
            ),
            ("thought_level", request.effort.as_deref()),
        ];
        for (category, value) in requested_options
            .into_iter()
            .filter_map(|(category, value)| value.map(|value| (category, value)))
        {
            let option = config_options
                .iter()
                .find(|option| option.get("category").and_then(Value::as_str) == Some(category));
            let config_id = if category == "model" && self.vendor == AcpVendor::Antigravity {
                option
                    .and_then(|option| option.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("model")
            } else {
                let Some(option) = option else { continue };
                let Some(id) = option.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if option.get("currentValue").and_then(Value::as_str) == Some(value)
                    || !option
                        .get("options")
                        .and_then(Value::as_array)
                        .is_some_and(|choices| {
                            choices.iter().any(|choice| {
                                choice.get("value").and_then(Value::as_str) == Some(value)
                            })
                        })
                {
                    continue;
                }
                id
            };
            let config_result = sdk
                .call_rpc(
                    "session/set_config_option",
                    json!({ "sessionId": session_id, "configId": config_id, "value": value }),
                    ACP_RPC_TIMEOUT,
                )
                .await;
            match config_result {
                Ok(result) => {
                    if let Some(options) = result.get("configOptions").and_then(Value::as_array) {
                        config_options.clone_from(options);
                        if let Some(effort) = acp_config_effort(options) {
                            let norm = normalizer.lock().await;
                            if let Ok(mut guard) = norm.actual_effort.lock() {
                                *guard = Some(effort);
                            };
                        }
                    }
                    if category == "model" {
                        actual_model = acp_reported_model(&result);
                        if let Some(modes) = result.get("modes") {
                            mode_state = modes.clone();
                        }
                    }
                }
                Err(err) => {
                    abort_bootstrap(Some(&sdk), process_handles).await;
                    return Err(
                        if category == "model" && matches!(err, DriverError::Protocol(_)) {
                            DriverError::HarnessRejected(
                                acr_core::error::RejectionCode::UnsupportedModel,
                            )
                        } else {
                            err
                        },
                    );
                }
            }
        }

        let plan_supported = self.vendor == AcpVendor::Grok
            || mode_state["availableModes"]
                .as_array()
                .is_some_and(|modes| modes.iter().any(|mode| mode["id"] == "plan"));
        let stop_control_supported = true;
        let model_control_supported = config_options
            .iter()
            .any(|opt| opt["id"] == "model" || opt["category"] == "model")
            || actual_model.is_some();
        let mode_control_supported = self.vendor == AcpVendor::Grok
            || config_options
                .iter()
                .any(|opt| opt["id"] == "mode" || opt["category"] == "mode")
            || mode_state["availableModes"]
                .as_array()
                .is_some_and(|modes| !modes.is_empty());
        let mut smart_approval = if self.vendor == AcpVendor::Grok {
            acr_core::approval_modes::SmartApproval::default()
        } else {
            acp_smart_approval(&mode_state)
        };
        let native_mode = mode_state.get("currentModeId").and_then(Value::as_str);
        let desired = if request.approval_mode == ApprovalMode::Smart && smart_approval.available {
            Some("auto")
        } else if native_mode.is_some_and(|mode| mode != "default") {
            Some("default")
        } else {
            None
        };
        if let Some(mode) = desired.filter(|mode| native_mode != Some(*mode)) {
            if let Err(err) = set_acp_native_mode(&sdk, &session_id, mode).await {
                if mode == "auto"
                    && matches!(err, DriverError::Protocol(_))
                    && native_mode == Some("default")
                {
                    smart_approval = acr_core::approval_modes::SmartApproval::unavailable(
                        acr_core::approval_modes::SmartUnavailableReason::Account,
                    );
                } else {
                    abort_bootstrap(Some(&sdk), process_handles).await;
                    return Err(err);
                }
            }
        }
        if request.approval_mode == ApprovalMode::Smart && !smart_approval.available {
            normalizer.lock().await.approval_mode = ApprovalMode::AutoWorkspace;
        }
        let bound_fence = SessionFence {
            harness_session_id: Some(session_id.clone()),
            ..base_fence
        };
        {
            let mut norm = normalizer.lock().await;
            norm.bound_session_id = Some(session_id.clone());
            norm.review_plan_supported = plan_supported;
            norm.supports_stop_control = stop_control_supported;
            norm.supports_model_control = model_control_supported;
            norm.supports_mode_control = mode_control_supported;
            norm.trusted_commands = true;
            norm.actual_model = actual_model;
            norm.model_context_windows = model_context_windows;
            *fence_shared.lock().await = bound_fence.clone();
        }

        // agy and Grok plan modes are verified live; other ACP agents keep the badge.
        let plan_unverified = !matches!(self.vendor, AcpVendor::Antigravity | AcpVendor::Grok);
        // Reuse the exact same catalog filtering & classification as live
        // `available_commands_update` (excluding `userInvocable: false`, `rewind`, `undo`,
        // preserving native controls vs plugin/user skills).
        let (bootstrap_commands, bootstrap_native_commands) = wire::build_acp_command_catalog(
            &init.meta_available_commands(),
            plan_supported,
            !plan_unverified,
            stop_control_supported,
            model_control_supported,
            mode_control_supported,
        );
        if !bootstrap_native_commands.is_empty() {
            let mut norm = normalizer.lock().await;
            if norm.native_commands.is_empty() {
                norm.native_commands = bootstrap_native_commands;
            }
        }

        // Single ordered bind transition (`P1.3`, R9 P1 #4): verify no early fault/overflow/closed
        // writer, publish `SessionBound` into empty `control_tx` (propagating errors to verified
        // teardown!), enqueue `StartupFlush` onto the bounded publisher task, then flip `g.bound = true`!
        let publish_res: DriverResult<()> = {
            let mut g = bind_gate.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(reason) = g.early_fault.clone() {
                Err(DriverError::Transport(reason))
            } else if sdk.writer().is_closed() {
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
                                .agent_version()
                                .map(str::to_string)
                                .unwrap_or(verified_cli_version),
                            canonical_cwd: request.canonical_cwd.clone(),
                            policy_revision,
                        },
                    })
                    .map_err(|_| DriverError::Closed)?;
                if !bootstrap_commands.is_empty() {
                    control_tx
                        .try_send(FencedDriverEvent {
                            fence: bound_fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: EventOrigin::LiveTurn,
                            emitted_at: Utc::now(),
                            event: DriverEvent::CommandCatalogDiscovered {
                                entries: bootstrap_commands,
                            },
                        })
                        .map_err(|_| DriverError::Closed)?;
                }
                let buffered: Vec<(bool, FencedDriverEvent)> = std::mem::take(&mut g.events)
                    .into_iter()
                    .map(|(is_ctrl, mut ev)| {
                        ev.fence = bound_fence.clone();
                        if let DriverEvent::CommandCatalogDiscovered { entries } = &mut ev.event {
                            if plan_supported
                                && !entries.iter().any(|entry| entry.command_id == "plan")
                            {
                                entries.push(acr_core::command_registry::native_plan_command(
                                    plan_unverified,
                                ));
                            }
                            wire::append_supported_acp_controls(
                                entries,
                                stop_control_supported,
                                model_control_supported,
                                mode_control_supported,
                            );
                        }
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
            abort_bootstrap(Some(&sdk), process_handles).await;
            return Err(err);
        }

        let launched_with_sandbox = self.vendor != AcpVendor::Antigravity
            || request.approval_mode != ApprovalMode::FullControl
            || snap.agy.sandbox_in_full_access;
        if self.vendor == AcpVendor::Antigravity {
            subagent_tailers
                .seed_existing_parent_launches(&session_id)
                .await;
        }
        // Seed live effort from initial config options unless a live update already arrived.
        let reported_effort = {
            let norm = normalizer.lock().await;
            if let Some(effort) = acp_config_effort(&config_options) {
                if let Ok(mut guard) = norm.actual_effort.lock() {
                    if guard.is_none() {
                        *guard = Some(effort);
                    }
                }
            }
            Arc::clone(&norm.actual_effort)
        };
        let session = AcpSession {
            model_control_supported,
            predictions: self.predictions.clone(),
            reported_effort,
            vendor: self.vendor,
            launched_with_sandbox,
            request_timeout,
            fork_fell_back,
            fence: bound_fence,
            session_id,
            steers_with_prompt,
            attachment_caps: acp_attachment_capabilities(&init),
            resource_links: init.prompt_capability("resourceLink"),
            canonical_cwd: request.canonical_cwd.clone(),
            supports_close,
            first_prompt_guide: std::sync::Mutex::new(first_prompt_guide),
            dispatch_permit: Arc::new(Mutex::new(())),
            prompt_ack,
            policy_epoch,
            turn_epoch,
            sdk,
            normalizer,
            control_tx,
            delta_tx,
            pub_queue,
            prompt_barrier,
            fault_tx,
            _startup_done_tx: startup_done_tx,
            reader_cancel_tx,
            prompt_activity_tx,
            turn_settled_notify,
            steer_handoff_notify: Arc::new(Notify::new()),
            deferred_turn: Arc::new(std::sync::Mutex::new(DeferredTurnState::default())),
            process_handles: Arc::new(Mutex::new(process_handles)),
            publisher_task: Mutex::new(publisher_task),
            subagent_tailers,
        };

        Ok((
            Box::new(session),
            DriverEventChannels {
                launch_details: Some(acr_core::briefing::DriverLaunchDetails {
                    smart_approval,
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

struct AcpInboundDispatchCtx {
    norm: Arc<Mutex<AcpNormalizerState>>,
    fence: Arc<Mutex<SessionFence>>,
    subagent_tailers: Arc<AgySubagentTailerManager>,
    control_tx: mpsc::Sender<FencedDriverEvent>,
    delta_tx: DriverDeltaSender,
    is_antigravity: bool,
    base_fence: SessionFence,
    pub_queue: BoundedEventPublisher,
    policy_epoch: Arc<AtomicU64>,
    turn_epoch: Arc<AtomicU64>,
    fault_tx: watch::Sender<Option<String>>,
    reader_cancel_tx: watch::Sender<bool>,
    sdk_slot: Arc<std::sync::Mutex<Option<std::sync::Weak<AcpSdkClient>>>>,
}

impl AcpInboundDispatchCtx {
    async fn normalize_and_tail(
        &self,
        frame: &AcpInboundFrame,
    ) -> (wire::AcpNormalizeOutput, bool) {
        let fence_snap = self.fence.lock().await.clone();
        let (norm_out, stored_pending, tail_requests, launch_acks, wake_requests, parent_sid) = {
            let mut norm = self.norm.lock().await;
            if norm.quarantining_load_replay {
                // P1.9: Update replay activity atomically under the SAME normalizer lock!
                norm.last_replay_activity = Some(tokio::time::Instant::now());
            }
            let out = normalize_acp_frame(&fence_snap, &mut norm, frame);
            let stored_pending = frame
                .id
                .as_ref()
                .map(|id| norm.pending_permissions.contains_key(&NativeRequestId::from(id)))
                .unwrap_or(false);
            let reqs = std::mem::take(&mut norm.subagent_transcript_requests);
            let acks = std::mem::take(&mut norm.subagent_launch_acks);
            let wakes = std::mem::take(&mut norm.subagent_wake_requests);
            let sid = norm.bound_session_id.clone();
            (out, stored_pending, reqs, acks, wakes, sid)
        };
        if self.is_antigravity {
            for req in tail_requests {
                self.subagent_tailers
                    .ensure_tailing(
                        req,
                        parent_sid.clone(),
                        fence_snap.clone(),
                        Arc::clone(&self.norm),
                        self.control_tx.clone(),
                        self.delta_tx.clone(),
                    )
                    .await;
            }
            for (child_id, auth_conv_id) in launch_acks {
                self.subagent_tailers
                    .notify_launch_ack(&child_id, auth_conv_id)
                    .await;
            }
            for (child_id, wake_turn_id) in wake_requests {
                self.subagent_tailers
                    .wake_child(&child_id, &wake_turn_id)
                    .await;
            }
            for (_, ev) in &norm_out.events {
                if let DriverEvent::Subagent {
                    event: crate::protocol::SubagentEvent::Completed { child_id, .. },
                } = &ev.event
                {
                    self.subagent_tailers.finish_child(child_id).await;
                }
            }
        }
        (norm_out, stored_pending)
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

async fn abort_bootstrap(sdk: Option<&AcpSdkClient>, handles: Option<AcpProcessHandles>) {
    if let Some(sdk) = sdk {
        sdk.close_and_join().await;
    }
    if let Some(mut h) = handles {
        let proof = h
            .tree_guard
            .terminate_and_verify(&mut h.child, None)
            .await;
        h.stderr_task.abort();
        if let Some(sink) = h.proof_sink {
            *sink.lock().unwrap_or_else(|e| e.into_inner()) = Some(proof);
        }
    }
}

/// Builds ACP `initialize` params using the official `agent-client-protocol` v1 schema types,
/// strictly keeping `fs.readTextFile = false`, `fs.writeTextFile = false`, and `terminal = false`.
pub fn build_initialize_params() -> Value {
    serde_json::to_value(build_sdk_initialize_request()).unwrap_or_else(|_| {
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
    })
}

#[async_trait]
impl AgentDriver for GenericAcpDriver {
    fn executable_override(&self) -> Option<&std::path::Path> {
        self.executable_override.as_deref()
    }

    fn manifest(&self) -> &DriverManifest {
        &self.manifest
    }

    async fn probe_health(&self) -> acr_core::harness_health::HarnessHealth {
        let fetch_usage = matches!(self.vendor, AcpVendor::Antigravity | AcpVendor::Grok);
        self.probe()
            .health(self.resolve_executable(), |resolved| async move {
                Ok(self.probe_at(&resolved, false, fetch_usage).await?.2)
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
        let harness = self.vendor.harness_kind();
        let unavailable = |note: &str| (ProviderUsage::empty(harness, Some(note.into())), Vec::new());
        match self.vendor {
            AcpVendor::Antigravity => {
                let Ok(binary) = self.resolve_executable() else {
                    return unavailable("DRIVER_UNAVAILABLE");
                };
                let cwd = std::env::temp_dir();
                let Some(usage) = crate::health::read_probe_json_timeout(
                    &binary,
                    &cwd,
                    &["usage", "--json"],
                    ACP_USAGE_PROBE_TIMEOUT,
                )
                .await
                else {
                    return unavailable("PROVIDER_USAGE_UNAVAILABLE");
                };
                let quota = agy_quota(Some(&usage));
                if quota.is_empty() {
                    return unavailable("ACCOUNT_NOT_VERIFIED");
                }
                (provider_usage_from_quota(harness, &quota), quota)
            }
            AcpVendor::Grok => {
                let Ok(binary) = self.resolve_executable() else {
                    return unavailable("DRIVER_UNAVAILABLE");
                };
                let billing = match self.probe_grok_billing(&binary).await {
                    Ok(billing) => billing,
                    Err(DriverError::AuthRequired) => return unavailable("HARNESS_SIGNED_OUT"),
                    Err(_) => return unavailable("PROVIDER_USAGE_UNAVAILABLE"),
                };
                let quota = grok_billing_quota(Some(&billing));
                if quota.is_empty() {
                    return unavailable("ACCOUNT_NOT_VERIFIED");
                }
                (provider_usage_from_quota(harness, &quota), quota)
            }
            AcpVendor::GeminiCli | AcpVendor::OpenCode => unavailable("PROVIDER_USAGE_UNAVAILABLE"),
        }
    }

    fn preview_launch(
        &self,
        request: &DriverLaunchRequest,
    ) -> acr_core::briefing::DriverLaunchDetails {
        let executable = self
            .resolve_executable()
            .ok()
            .map(|path| path.canonical_path.to_string_lossy().into_owned());
        let snap = self.runtime_settings.snapshot();
        let args = self
            .vendor
            .base_args_for_settings(request.approval_mode, &snap);
        let merged_env = self
            .runtime_settings
            .merged_env_overrides(self.vendor.harness_kind(), &request.env_allowlist);
        let harness_env = acp_harness_env(self.vendor, &snap);
        let environment = crate::process::sanitized_env_names_with_harness_extras_and_policy(
            request.port_base,
            &merged_env,
            &harness_env,
            &snap.process,
        );
        acp_launch_details(
            self.vendor,
            request,
            executable.as_deref(),
            &args,
            Some(environment),
        )
    }

    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan> {
        let resolved = self.resolve_executable()?;
        let (cli_version, schema_hash) = self
            .probe()
            .qualify(&resolved, || async {
                Ok(self.probe_at(&resolved, false, false).await?.2)
            })
            .await?;
        let policy_revision = derive_launch_policy_revision(&request);
        Ok(VerifiedLaunchPlan::new_verified(
            self.manifest.driver_id.clone(),
            resolved.path.to_string_lossy().into_owned(),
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
        let args = self
            .vendor
            .base_args_for_settings(plan.request.approval_mode, &snap);
        let merged_env = self
            .runtime_settings
            .merged_env_overrides(self.vendor.harness_kind(), &plan.request.env_allowlist);
        let harness_env = acp_harness_env(self.vendor, &snap);
        let exe_path = plan
            .canonical_executable_path()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(plan.executable_path()));
        let proc = spawn_supervised_stdio_with_policy(
            plan.request.connection_id.clone(),
            &exe_path,
            &args,
            &cwd,
            plan.request.port_base,
            &merged_env,
            &harness_env,
            &snap.process,
        )?;

        let mut launch_details = acp_launch_details(
            self.vendor,
            &plan.request,
            exe_path.to_str(),
            &args,
            Some(proc.environment_names),
        );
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
            Ok((session, mut channels)) => {
                if let Some(bootstrap) = channels.launch_details.take() {
                    launch_details.smart_approval = bootstrap.smart_approval;
                }
                channels.launch_details = Some(launch_details);
                Ok((session, channels))
            }
            Err(err) => {
                let proof = proof_sink.lock().unwrap_or_else(|e| e.into_inner()).take();
                Err(DriverError::PostSpawnFailed {
                    reason: err.to_string(),
                    rejection_code: None,
                    termination_proof: proof,
                })
            }
        }
    }

    async fn predict_next_prompt(
        &self,
        req: crate::prediction::PredictionRequest,
        cancel: watch::Receiver<bool>,
    ) -> Option<String> {
        self.predictions.isolated(self, req, cancel).await
    }

    async fn forget_predictions(&self, seat_id: &str) {
        self.predictions.forget(seat_id).await;
    }

    async fn open_btw_session(
        &self,
        req: crate::btw::BtwSessionOpenRequest,
    ) -> DriverResult<Arc<dyn crate::btw::BtwSession>> {
        let resolved = self.resolve_executable()?;
        let cwd = PathBuf::from(&req.canonical_cwd);
        let snap = self.runtime_settings.snapshot();
        let harness = self.vendor.harness_kind();
        let cli_env = self.runtime_settings.load_cli_env(harness);
        let harness_env = acp_harness_env(self.vendor, &snap);
        let mut args = if self.vendor == AcpVendor::Grok {
            build_grok_btw_args()
        } else {
            self.vendor.base_args_for_mode(ApprovalMode::Manual)
        };
        if self.vendor == AcpVendor::Antigravity {
            if let Some(dir) = snap.config_dir_for(HarnessKind::Acp) {
                args.extend(["--app-data-dir".into(), dir.to_string_lossy().into_owned()]);
            }
        }
        let proc = spawn_supervised_stdio_with_policy(
            format!("btw-acp-{}", req.btw_id),
            &resolved.canonical_path,
            &args,
            &cwd,
            req.port_base,
            &cli_env,
            &harness_env,
            &snap.process,
        )?;
        self.open_btw_session_over_io(
            req,
            Some(resolved),
            proc.stdout,
            proc.stdin,
            Some(AcpBtwProcessHandle {
                child: proc.child,
                tree_guard: proc.tree_guard,
                stderr_task: proc.stderr_task,
            }),
        )
        .await
    }
}

impl GenericAcpDriver {
    /// Opens an offline `/btw` session over an explicit duplex transport (for deterministic tests
    /// without discovering or spawning a host CLI binary).
    pub async fn open_btw_session_with_duplex<R, W>(
        &self,
        req: crate::btw::BtwSessionOpenRequest,
        stdout: R,
        stdin: W,
    ) -> DriverResult<Arc<dyn crate::btw::BtwSession>>
    where
        R: tokio::io::AsyncRead + Unpin + Send + 'static,
        W: tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        self.open_btw_session_over_io(req, None, stdout, stdin, None)
            .await
    }

    async fn open_btw_session_over_io<R, W>(
        &self,
        req: crate::btw::BtwSessionOpenRequest,
        binary: Option<ResolvedBinary>,
        stdout: R,
        stdin: W,
        mut proc_handle: Option<AcpBtwProcessHandle>,
    ) -> DriverResult<Arc<dyn crate::btw::BtwSession>>
    where
        R: tokio::io::AsyncRead + Unpin + Send + 'static,
        W: tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        let cwd = PathBuf::from(&req.canonical_cwd);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let cwd_for_reader = cwd.clone();
        let bound_session = Arc::new(std::sync::OnceLock::<AcpBtwSession>::new());
        let bound_session_req = Arc::clone(&bound_session);
        let bound_session_notif = Arc::clone(&bound_session);

        let sdk = AcpSdkClient::connect(
            stdout,
            stdin,
            cancel_rx,
            None,
            |_| {},
            Arc::new(move |req, responder, _bytes, _guards, _responders| {
                let cwd = cwd_for_reader.clone();
                let bound_session = Arc::clone(&bound_session_req);
                Box::pin(async move {
                    if req.method == "session/request_permission" {
                        let outcome =
                            serde_json::from_value::<AcpRequestPermissionParams>(req.params)
                                .ok()
                                .and_then(|perm| {
                                    let session = bound_session.get()?;
                                    if !session.accepts(Some(&perm.session_id)) {
                                        return None;
                                    }
                                    let allowed_attachments = session
                                        .allowed_attachment_paths
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .clone();
                                    evaluate_acp_btw_permission_with_attachments(
                                        &cwd,
                                        &allowed_attachments,
                                        &perm,
                                    )
                                })
                                .map(|opt_id| {
                                    json!({ "outcome": { "outcome": "selected", "optionId": opt_id } })
                                })
                                .unwrap_or_else(|| json!({ "outcome": { "outcome": "cancelled" } }));
                        let _ = responder.respond(outcome);
                    } else {
                        let _ = responder
                            .respond_with_error(agent_client_protocol::Error::method_not_found());
                    }
                    Ok(())
                })
            }),
            Arc::new(move |notif, _bytes| {
                let bound_session = Arc::clone(&bound_session_notif);
                Box::pin(async move {
                    if notif.method != "session/update" {
                        return Ok(());
                    }
                    let Some(session) = bound_session.get() else {
                        return Ok(());
                    };
                    let frame_sid = notif.params.get("sessionId").and_then(Value::as_str);
                    if !session.accepts(frame_sid) {
                        return Ok(());
                    }
                    let frame = AcpInboundFrame {
                        jsonrpc: Some("2.0".to_string()),
                        id: None,
                        method: Some(notif.method),
                        params: Some(notif.params),
                        result: None,
                        error: None,
                    };
                    let normalized = normalize_acp_frame(
                        &session.fence,
                        &mut session.normalizer.lock().unwrap_or_else(|e| e.into_inner()),
                        &frame,
                    );
                    let tx = session
                        .turn_events
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                    if let Some(events) = tx {
                        for (_, envelope) in normalized.events {
                            if envelope.origin == EventOrigin::LiveTurn {
                                if let Some(chat) = crate::btw::BtwDriverEvent::from_display(envelope)
                                {
                                    let _ = events.send(chat).await;
                                }
                            }
                        }
                    }
                    Ok(())
                })
            }),
            Box::new(|_err| Box::pin(async move {})),
        )
        .await;
        let sdk = match sdk {
            Ok(sdk) => sdk,
            Err(err) => {
                if let Some(proc) = proc_handle.take() {
                    proc.terminate().await;
                }
                return Err(err);
            }
        };

        let request_timeout = self
            .runtime_settings
            .snapshot()
            .common_for(self.vendor.harness_kind())
            .request_timeout;
        let setup: DriverResult<(
            AcpInitializeResult,
            String,
            bool,
            acr_core::attachments::AcpAttachmentCapabilities,
            bool,
        )> = async {
            let init_val = sdk
                .call_rpc("initialize", build_initialize_params(), request_timeout)
                .await?;
            let init: AcpInitializeResult = serde_json::from_value(init_val).map_err(|err| {
                DriverError::Protocol(format!("invalid ACP initialize result: {err}"))
            })?;
            init.validate()?;
            let attachment_caps = acp_attachment_capabilities(&init);
            let resource_links = init.prompt_capability("resourceLink");

            let mut forked_from_session = false;
            let mut session_resp: Option<Value> = None;

            if let Some(source_sid) = req
                .source_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if self.vendor == AcpVendor::Grok {
                    match sdk
                        .call_rpc(
                            "_x.ai/session/fork",
                            json!({
                                "sourceSessionId": source_sid,
                                "sourceCwd": req.canonical_cwd,
                                "newCwd": req.canonical_cwd,
                            }),
                            ACP_RPC_TIMEOUT,
                        )
                        .await
                    {
                        Ok(fork_val) => {
                            if let Some(new_sid) = fork_val
                                .get("newSessionId")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty() && *s != source_sid)
                            {
                                match sdk
                                    .call_rpc(
                                        "session/resume",
                                        json!({
                                            "sessionId": new_sid,
                                            "cwd": req.canonical_cwd,
                                            "mcpServers": [],
                                        }),
                                        ACP_RPC_TIMEOUT,
                                    )
                                    .await
                                {
                                    Ok(mut resumed) => {
                                        if let Some(obj) = resumed.as_object_mut() {
                                            obj.entry("sessionId")
                                                .or_insert_with(|| json!(new_sid));
                                        }
                                        forked_from_session = true;
                                        session_resp = Some(resumed);
                                    }
                                    Err(err) => {
                                        tracing::warn!(
                                            error = %err,
                                            "Grok /btw session/resume on fork failed; cleaning fork and falling back to session/new"
                                        );
                                        let _ = sdk
                                            .call_rpc(
                                                "_x.ai/session/delete",
                                                json!({ "sessionId": new_sid }),
                                                Duration::from_secs(3),
                                            )
                                            .await;
                                    }
                                }
                            }
                        }
                        Err(err) => {
                            tracing::warn!(
                                error = %err,
                                "Grok /btw _x.ai/session/fork failed; falling back to session/new"
                            );
                        }
                    }
                } else if init.supports_fork() {
                    match sdk
                        .call_rpc(
                            "session/fork",
                            json!({
                                "sessionId": source_sid,
                                "cwd": req.canonical_cwd,
                                "mcpServers": [],
                            }),
                            ACP_RPC_TIMEOUT,
                        )
                        .await
                    {
                        Ok(resp)
                            if resp
                                .get("sessionId")
                                .and_then(Value::as_str)
                                .is_some_and(|s| !s.is_empty()) =>
                        {
                            forked_from_session = true;
                            session_resp = Some(resp);
                        }
                        Ok(_) => {
                            tracing::warn!(
                                "ACP /btw session/fork missing sessionId; falling back to session/new"
                            );
                        }
                        Err(err) => {
                            tracing::warn!(
                                error = %err,
                                "ACP /btw session/fork failed; falling back to session/new"
                            );
                        }
                    }
                }
            }

            let session_resp = match session_resp {
                Some(resp) => resp,
                None => {
                    sdk.call_rpc(
                        "session/new",
                        json!({
                            "cwd": req.canonical_cwd,
                            "mcpServers": [],
                        }),
                        ACP_RPC_TIMEOUT,
                    )
                    .await?
                }
            };

            let session_id = session_resp
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| DriverError::Protocol("ACP /btw missing sessionId".into()))?
                .to_string();

            let _ = bound_session.set(AcpBtwSession {
                prompt_active: Default::default(),
                turn_events: std::sync::Mutex::new(None),
                allowed_attachment_paths: std::sync::Mutex::new(Vec::new()),
                fence: req.display_fence(Some(session_id.clone())),
                normalizer: std::sync::Mutex::new(AcpNormalizerState {
                    active_turn_id: Some(req.btw_id.clone()),
                    bound_session_id: Some(session_id.clone()),
                    bound_worktree_root: Some(cwd.clone()),
                    approval_mode: ApprovalMode::Manual,
                    vendor: self.vendor,
                    is_antigravity: self.vendor == AcpVendor::Antigravity,
                    ..Default::default()
                }),
            });

            configure_read_only_session(
                self.vendor,
                &sdk,
                &session_id,
                &session_resp,
                &req.model_slug,
                req.effort.as_deref(),
            )
            .await?;

            Ok((init, session_id, forked_from_session, attachment_caps, resource_links))
        }
        .await;

        let (init, session_id, forked_from_session, attachment_caps, resource_links) = match setup {
            Ok(ok) => ok,
            Err(err) => {
                sdk.close_and_join().await;
                if let Some(proc) = proc_handle.take() {
                    proc.terminate().await;
                }
                return Err(err);
            }
        };

        Ok(Arc::new(AcpBtwSessionHandle {
            vendor: self.vendor,
            binary,
            source_session_id: req.source_session_id.clone(),
            canonical_cwd: req.canonical_cwd.clone(),
            turn_timeout: req.turn_timeout,
            forked_from_session,
            closed: std::sync::atomic::AtomicBool::new(false),
            attachment_caps,
            resource_links,
            bound_session,
            live: tokio::sync::Mutex::new(Some(AcpBtwLive {
                sdk,
                init,
                session_id,
                proc: proc_handle,
                _cancel_tx,
                dirty: false,
            })),
        }))
    }
}

/// Hard-enforced read-only launch flags for Grok 1.0.116+ `/btw` forks:
/// - `--permission-mode plan` blocks workspace file writes/edits
/// - `--deny bash` blocks `run_terminal_command`
/// - `--deny mcp__*` blocks inherited MCP servers (including `~/.claude.json`)
/// - `--disable-web-search --no-subagents --no-memory` keeps the side chat isolated.
pub fn build_grok_btw_args() -> Vec<String> {
    vec![
        "--permission-mode".into(),
        "plan".into(),
        "--deny".into(),
        "bash".into(),
        "--deny".into(),
        "mcp__*".into(),
        "--disable-web-search".into(),
        "--no-subagents".into(),
        "--no-memory".into(),
        "agent".into(),
        "--no-leader".into(),
        "stdio".into(),
    ]
}

struct AcpBtwProcessHandle {
    child: SupervisedChild,
    tree_guard: ProcessTreeGuard,
    stderr_task: JoinHandle<bool>,
}

impl Drop for AcpBtwProcessHandle {
    fn drop(&mut self) {
        self.stderr_task.abort();
    }
}

impl AcpBtwProcessHandle {
    async fn terminate(mut self) {
        self.stderr_task.abort();
        let _ = self
            .tree_guard
            .terminate_and_verify(&mut self.child, None)
            .await;
    }
}

struct AcpBtwLive {
    sdk: Arc<AcpSdkClient>,
    init: AcpInitializeResult,
    session_id: String,
    proc: Option<AcpBtwProcessHandle>,
    _cancel_tx: watch::Sender<bool>,
    dirty: bool,
}

struct AcpBtwTurnGuard<'a>(&'a AcpBtwSession);

impl Drop for AcpBtwTurnGuard<'_> {
    fn drop(&mut self) {
        self.0.prompt_active.store(false, Ordering::Release);
        *self
            .0
            .turn_events
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        self.0
            .allowed_attachment_paths
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}

struct AcpBtwSessionHandle {
    vendor: AcpVendor,
    binary: Option<ResolvedBinary>,
    source_session_id: Option<String>,
    canonical_cwd: String,
    turn_timeout: Duration,
    forked_from_session: bool,
    closed: std::sync::atomic::AtomicBool,
    attachment_caps: acr_core::attachments::AcpAttachmentCapabilities,
    resource_links: bool,
    bound_session: Arc<std::sync::OnceLock<AcpBtwSession>>,
    live: tokio::sync::Mutex<Option<AcpBtwLive>>,
}

impl AcpBtwSessionHandle {
    async fn teardown(&self, mut live: AcpBtwLive) {
        self.closed.store(true, Ordering::Release);
        let should_delete = !live.session_id.is_empty()
            && self
                .source_session_id
                .as_deref()
                .is_none_or(|src| src != live.session_id);
        if !live.dirty {
            if live.init.supports_close() || self.vendor == AcpVendor::Grok {
                let _ = live
                    .sdk
                    .call_rpc_even_if_draining(
                        "session/close",
                        json!({ "sessionId": live.session_id }),
                        Duration::from_secs(3),
                    )
                    .await;
            }
            if self.vendor == AcpVendor::Grok && should_delete {
                let _ = live
                    .sdk
                    .call_rpc_even_if_draining(
                        "_x.ai/session/delete",
                        json!({ "sessionId": live.session_id }),
                        Duration::from_secs(3),
                    )
                    .await;
            }
        }
        live.sdk.close_and_join().await;
        if let Some(proc) = live.proc.take() {
            proc.terminate().await;
        }
        if self.vendor == AcpVendor::Antigravity && should_delete {
            if let Some(binary) = &self.binary {
                prediction::clean_agy_conversation(binary.clone(), live.session_id).await;
            }
        }
    }
}

#[async_trait::async_trait]
impl crate::btw::BtwSession for AcpBtwSessionHandle {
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
        use crate::btw::{format_btw_turn_prompt, BtwDriverEvent};
        let mut guard = self.live.lock().await;
        if guard.as_ref().is_some_and(|live| live.dirty) {
            if let Some(dead) = guard.take() {
                self.teardown(dead).await;
            }
            return Err(DriverError::Closed);
        }
        let Some(live) = guard.as_mut() else {
            self.closed.store(true, Ordering::Release);
            return Err(DriverError::Closed);
        };
        let Some(session) = self.bound_session.get() else {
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

        let mut text = format_btw_turn_prompt(turn.turn_number, &turn.prompt);
        if !self.resource_links {
            crate::trait_def::append_file_mentions(&mut text, &turn.mentions);
        }
        let native_attachments =
            acp_attachment_blocks(&mut text, &turn.attachments, self.attachment_caps)?;
        let mut blocks = vec![json!({ "type": "text", "text": text })];
        if self.resource_links {
            blocks.extend(turn.mentions.iter().map(|mention| {
                let path = Path::new(&self.canonical_cwd).join(&mention.path);
                json!({
                    "type": "resource_link",
                    "uri": attachment_uri(&path),
                    "name": mention.path,
                })
            }));
        }
        blocks.extend(native_attachments);

        let exact_attachment_paths: Vec<PathBuf> = turn
            .attachments
            .iter()
            .filter_map(|f| std::fs::canonicalize(&f.path).ok())
            .collect();
        {
            *session
                .allowed_attachment_paths
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = exact_attachment_paths;
            *session
                .turn_events
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some(events.clone());
            let mut norm = session.normalizer.lock().unwrap_or_else(|e| e.into_inner());
            norm.active_turn_id = Some(turn.turn_key.clone());
        }
        session.prompt_active.store(true, Ordering::Release);
        let _turn_guard = AcpBtwTurnGuard(session);
        live.dirty = true;

        // Keep RPC timeout strictly larger than the daemon's outer `turn_timeout` so the outer
        // timeout always drives clean `session/cancel` + drain rather than timing out silently.
        let prompt_timeout = self.turn_timeout.saturating_add(Duration::from_secs(30));
        let mut keep_alive = true;
        let result: DriverResult<()> = {
            let prompt_fut = live.sdk.call_rpc(
                "session/prompt",
                json!({
                    "sessionId": live.session_id,
                    "prompt": blocks,
                }),
                prompt_timeout,
            );
            tokio::pin!(prompt_fut);

            tokio::select! {
                _ = cancel.changed() => {
                    let _ = live.sdk.send_notification(
                        "session/cancel",
                        json!({ "sessionId": live.session_id }),
                    );
                    // Wait briefly for `session/prompt` to settle so the fork stays clean for follow-ups.
                    match tokio::time::timeout(Duration::from_secs(5), &mut prompt_fut).await {
                        Ok(Ok(_)) => {
                            live.dirty = false;
                            Ok(())
                        }
                        _ => {
                            keep_alive = false;
                            Err(DriverError::Closed)
                        }
                    }
                }
                res = &mut prompt_fut => {
                    match res {
                        Ok(val) => {
                            live.dirty = false;
                            if let Some(message) = acp_stop_reason_outcome(&val).failure_message() {
                                Err(DriverError::Protocol(message.to_owned()))
                            } else {
                                let _ = events.send(BtwDriverEvent::Completed).await;
                                Ok(())
                            }
                        }
                        Err(err) => {
                            if matches!(
                                err,
                                DriverError::Closed | DriverError::Transport(_) | DriverError::Timeout(_)
                            ) {
                                keep_alive = false;
                            } else {
                                live.dirty = false;
                            }
                            Err(err)
                        }
                    }
                }
            }
        };

        drop(_turn_guard);

        if !keep_alive {
            if let Some(dead) = guard.take() {
                self.teardown(dead).await;
            }
        }
        result
    }

    async fn close(&self) {
        self.closed.store(true, Ordering::Release);
        if let Some(live) = self.live.lock().await.take() {
            self.teardown(live).await;
        }
    }
}

/// Model selection can change the available modes. Confirm restrictions *after* selecting
/// the model for both /btw and isolated helper prompts.
async fn configure_read_only_session(
    vendor: AcpVendor,
    sdk: &AcpSdkClient,
    session_id: &str,
    session_resp: &Value,
    model_slug: &str,
    effort: Option<&str>,
) -> DriverResult<()> {
    let mut config_options = match session_resp.get("configOptions") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => arr.clone(),
        Some(_) => {
            return Err(DriverError::Protocol(
                "ACP /btw session response contained malformed non-array configOptions"
                    .into(),
            ));
        }
    };
    let mut mode_state = session_resp.get("modes").cloned().unwrap_or(Value::Null);

    let requested_options = [
        (
            "model",
            (!model_slug.is_empty()).then_some(model_slug),
        ),
        (
            "thought_level",
            effort
                .map(str::trim)
                .filter(|effort| !effort.is_empty()),
        ),
    ];
    for (category, value) in requested_options
        .into_iter()
        .filter_map(|(category, value)| value.map(|value| (category, value)))
    {
        let option = config_options
            .iter()
            .find(|option| option.get("category").and_then(Value::as_str) == Some(category));
        let config_id = if category == "model" && vendor == AcpVendor::Antigravity {
            option
                .and_then(|option| option.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("model")
                .to_string()
        } else {
            let Some(option) = option else { continue };
            let Some(id) = option.get("id").and_then(Value::as_str) else {
                continue;
            };
            if option.get("currentValue").and_then(Value::as_str) == Some(value)
                || !option
                    .get("options")
                    .and_then(Value::as_array)
                    .is_some_and(|choices| {
                        choices.iter().any(|choice| {
                            choice.get("value").and_then(Value::as_str) == Some(value)
                        })
                    })
            {
                continue;
            }
            id.to_string()
        };
        let config_result = sdk
            .call_rpc(
                "session/set_config_option",
                json!({
                    "sessionId": session_id,
                    "configId": config_id,
                    "value": value,
                }),
                ACP_RPC_TIMEOUT,
            )
            .await;
        match config_result {
            Ok(result) => {
                if let Some(options) = result.get("configOptions").and_then(Value::as_array)
                {
                    config_options.clone_from(options);
                }
                if category == "model" {
                    if let Some(modes) = result.get("modes") {
                        mode_state = modes.clone();
                    }
                }
            }
            Err(err) => {
                return Err(
                    if category == "model" && matches!(err, DriverError::Protocol(_)) {
                        DriverError::HarnessRejected(
                            acr_core::error::RejectionCode::UnsupportedModel,
                        )
                    } else {
                        err
                    },
                );
            }
        }
    }

    // Fail closed unless the side session is established in a restricted mode (`plan` or
    // `default` where every tool requires driver permission approval), checking BOTH
    // `configOptions` (category/id `"mode"`) AND legacy `modes`.
    if let Some((config_id, desired_mode)) =
        resolve_acp_btw_config_mode_action(&config_options)?
    {
        let mode_resp = sdk
            .call_rpc(
                "session/set_config_option",
                json!({
                    "sessionId": session_id,
                    "configId": config_id,
                    "value": desired_mode,
                }),
                Duration::from_secs(10),
            )
            .await
            .map_err(|err| {
                DriverError::Protocol(format!(
                    "ACP /btw failed to establish restricted mode `{desired_mode}` via configOption `{config_id}`: {err}"
                ))
            })?;
        confirm_acp_btw_config_mode_response(&mode_resp, &config_id, desired_mode)?;
        if let Some(modes) = mode_resp.get("modes") {
            mode_state = modes.clone();
        }
    }
    if let Some(desired_mode) = resolve_acp_btw_mode_action(&mode_state)? {
        sdk.call_rpc(
            "session/set_mode",
            json!({ "sessionId": session_id, "modeId": desired_mode }),
            Duration::from_secs(10),
        )
        .await
        .map_err(|err| {
            DriverError::Protocol(format!(
                "ACP /btw failed to establish restricted `{desired_mode}` mode: {err}"
            ))
        })?;
    }
    if vendor == AcpVendor::Grok {
        // Grok's `default` mode allows file writes without permission prompts; ONLY `plan` mode
        // (paired with `--deny bash --deny mcp__*`) guarantees read-only isolation. Fail closed
        // if `plan` mode cannot be confirmed.
        let current = mode_state
            .get("currentModeId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if current != "plan" {
            sdk.call_rpc(
                "session/set_mode",
                json!({ "sessionId": session_id, "modeId": "plan" }),
                Duration::from_secs(10),
            )
            .await
            .map_err(|err| {
                DriverError::Protocol(format!(
                    "Grok /btw failed to confirm `plan` read-only mode: {err}"
                ))
            })?;
        }
    }
    Ok(())
}

/// Only notifications go through this display normalizer. The separate permission
/// handler continues to enforce the read-only policy for the bound side session.
struct AcpBtwSession {
    prompt_active: std::sync::atomic::AtomicBool,
    turn_events: std::sync::Mutex<Option<mpsc::Sender<crate::btw::BtwDriverEvent>>>,
    allowed_attachment_paths: std::sync::Mutex<Vec<PathBuf>>,
    fence: SessionFence,
    normalizer: std::sync::Mutex<AcpNormalizerState>,
}

impl AcpBtwSession {
    fn accepts(&self, frame_sid: Option<&str>) -> bool {
        self.prompt_active.load(Ordering::Acquire)
            && frame_sid.is_some_and(|sid| {
                !sid.is_empty() && Some(sid) == self.fence.harness_session_id.as_deref()
            })
    }
}

fn find_acp_mode_config_option(config_options: &[Value]) -> Option<&Value> {
    config_options.iter().find(|opt| {
        opt.get("category").and_then(Value::as_str) == Some("mode")
            || opt.get("id").and_then(Value::as_str) == Some("mode")
    })
}

fn collect_acp_config_option_values<'a>(option: &'a Value) -> DriverResult<Vec<&'a str>> {
    let mut values = Vec::new();
    let Some(raw_options) = option.get("options") else {
        return Ok(values);
    };
    if raw_options.is_null() {
        return Ok(values);
    }
    let Some(entries) = raw_options.as_array() else {
        return Err(DriverError::Protocol(
            "ACP /btw mode configOption advertised malformed non-array options".into(),
        ));
    };
    for entry in entries {
        if let Some(v) = entry.get("value").and_then(Value::as_str) {
            values.push(v);
        } else if let Some(nested) = entry.get("options").and_then(Value::as_array) {
            for child in nested {
                let Some(v) = child.get("value").and_then(Value::as_str) else {
                    return Err(DriverError::Protocol(
                        "ACP /btw mode configOption advertised malformed grouped option".into(),
                    ));
                };
                values.push(v);
            }
        } else {
            return Err(DriverError::Protocol(
                "ACP /btw mode configOption advertised malformed option entry".into(),
            ));
        }
    }
    Ok(values)
}

fn confirm_acp_btw_config_mode_response(
    mode_resp: &Value,
    config_id: &str,
    desired_mode: &str,
) -> DriverResult<()> {
    let options = mode_resp
        .get("configOptions")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            DriverError::Protocol(format!(
                "ACP /btw session/set_config_option for `{config_id}` did not return configOptions confirmation"
            ))
        })?;
    let opt = options
        .iter()
        .find(|o| o.get("id").and_then(Value::as_str) == Some(config_id))
        .ok_or_else(|| {
            DriverError::Protocol(format!(
                "ACP /btw session/set_config_option response omitted mode configOption `{config_id}`"
            ))
        })?;
    let actual = opt.get("currentValue").and_then(Value::as_str);
    if actual != Some(desired_mode) {
        return Err(DriverError::Protocol(format!(
            "ACP /btw configOption `{config_id}` remained at {actual:?} instead of `{desired_mode}`"
        )));
    }
    for mode_opt in options.iter().filter(|o| {
        o.get("category").and_then(Value::as_str) == Some("mode")
            || o.get("id").and_then(Value::as_str) == Some("mode")
    }) {
        let mode_val = mode_opt.get("currentValue").and_then(Value::as_str);
        if !matches!(mode_val, Some("plan" | "default")) {
            return Err(DriverError::Protocol(format!(
                "ACP /btw mode configOption {:?} remained in non-restricted value {mode_val:?}",
                mode_opt.get("id").and_then(Value::as_str)
            )));
        }
    }
    Ok(())
}

/// Decides which `session/set_config_option` call (if any) is needed when the ACP peer advertises
/// session modes through `configOptions` (`category == "mode"` or `id == "mode"`). Fails closed
/// when a permissive mode (such as `auto`) cannot be switched to `plan` or `default`, or when
/// the mode option itself is malformed.
fn resolve_acp_btw_config_mode_action(
    config_options: &[Value],
) -> DriverResult<Option<(String, &'static str)>> {
    let Some(opt) = find_acp_mode_config_option(config_options) else {
        return Ok(None);
    };
    let config_id = opt
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("mode")
        .to_string();
    let current = match opt.get("currentValue") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.as_str()),
        Some(_) => {
            return Err(DriverError::Protocol(format!(
                "ACP /btw mode configOption `{config_id}` advertised malformed currentValue"
            )));
        }
    };
    let values = collect_acp_config_option_values(opt)?;
    let has_plan = values.contains(&"plan");
    let has_default = values.contains(&"default");

    if has_plan {
        if current == Some("plan") {
            return Ok(None);
        }
        return Ok(Some((config_id, "plan")));
    }
    if current == Some("default") {
        return Ok(None);
    }
    if has_default {
        return Ok(Some((config_id, "default")));
    }
    Err(DriverError::Protocol(format!(
        "ACP /btw cannot establish a restricted mode via configOption `{config_id}` (currentValue={current:?})"
    )))
}

/// Decides which `session/set_mode` call (if any) is needed to enforce a restricted read-only
/// mode for `/btw`. Returns `Err` fail-closed when the session is in a permissive mode (such as
/// `auto`) and neither `plan` nor `default` is available, or when `modes` is malformed.
fn resolve_acp_btw_mode_action(mode_state: &Value) -> DriverResult<Option<&'static str>> {
    if mode_state.is_null() {
        return Ok(None);
    }
    let Some(obj) = mode_state.as_object() else {
        return Err(DriverError::Protocol(
            "ACP /btw session advertised malformed non-object modes".into(),
        ));
    };
    if obj.is_empty() {
        return Ok(None);
    }
    let current = match obj.get("currentModeId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.as_str()),
        Some(_) => {
            return Err(DriverError::Protocol(
                "ACP /btw session advertised malformed currentModeId".into(),
            ));
        }
    };
    let available = match obj.get("availableModes") {
        None | Some(Value::Null) => None,
        Some(Value::Array(modes)) => {
            if modes
                .iter()
                .any(|m| m.get("id").and_then(Value::as_str).is_none())
            {
                return Err(DriverError::Protocol(
                    "ACP /btw session advertised malformed availableModes entry".into(),
                ));
            }
            Some(modes)
        }
        Some(_) => {
            return Err(DriverError::Protocol(
                "ACP /btw session advertised malformed non-array availableModes".into(),
            ));
        }
    };
    let has_plan = available.is_some_and(|modes| {
        modes
            .iter()
            .any(|m| m.get("id").and_then(Value::as_str) == Some("plan"))
    });
    let has_default = available.is_some_and(|modes| {
        modes
            .iter()
            .any(|m| m.get("id").and_then(Value::as_str) == Some("default"))
    });
    if has_plan {
        if current == Some("plan") {
            return Ok(None);
        }
        return Ok(Some("plan"));
    }
    if current == Some("default") {
        return Ok(None);
    }
    if current.is_none() && available.is_some_and(|modes| modes.is_empty()) {
        return Ok(None);
    }
    if has_default {
        return Ok(Some("default"));
    }
    Err(DriverError::Protocol(format!(
        "ACP /btw cannot establish a restricted mode (currentModeId={current:?})"
    )))
}

#[derive(Default)]
struct PromptFinalizerBarrierState {
    active: std::collections::HashSet<AcpRequestId>,
    awaiting_enqueue: std::collections::HashSet<AcpRequestId>,
    /// Count of handoff waiters currently publishing `reported_events` onto the ordered queue so
    /// EOF cannot overtake handoff usage/context events if a later steer releases `finalizer_guard`.
    pending_handoffs: usize,
    /// Monotonic sequence assigned in ordered SDK response arrival order (`mark_resolved`).
    next_response_seq: u64,
}

/// Coordinates clean stdout EOF with already-resolved `session/prompt` RPCs so an ACP peer
/// that exits immediately after replying cannot push `TransportFault("ACP stdout closed")`
/// ahead of the turn's `TurnTerminal` or handoff usage/context events in `BoundedEventPublisher`.
#[derive(Clone, Default)]
pub(crate) struct PromptFinalizerBarrier {
    state: Arc<std::sync::Mutex<PromptFinalizerBarrierState>>,
    notify: Arc<Notify>,
}

pub(crate) struct PromptFinalizerGuard {
    barrier: PromptFinalizerBarrier,
    rpc_id: Option<AcpRequestId>,
}

impl Drop for PromptFinalizerGuard {
    fn drop(&mut self) {
        if let Some(id) = self.rpc_id.take() {
            self.barrier.finish(&id);
        }
    }
}

struct PromptHandoffGuard {
    barrier: PromptFinalizerBarrier,
}

impl Drop for PromptHandoffGuard {
    fn drop(&mut self) {
        self.barrier.finish_handoff();
    }
}

impl PromptFinalizerBarrier {
    fn register(&self, rpc_id: AcpRequestId) -> PromptFinalizerGuard {
        {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            g.active.insert(rpc_id.clone());
        }
        PromptFinalizerGuard {
            barrier: self.clone(),
            rpc_id: Some(rpc_id),
        }
    }

    fn hold_handoff(&self) -> PromptHandoffGuard {
        {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            g.pending_handoffs = g.pending_handoffs.saturating_add(1);
        }
        PromptHandoffGuard {
            barrier: self.clone(),
        }
    }

    fn finish_handoff(&self) {
        let notify_now = {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            g.pending_handoffs = g.pending_handoffs.saturating_sub(1);
            g.awaiting_enqueue.is_empty() && g.pending_handoffs == 0
        };
        if notify_now {
            self.notify.notify_waiters();
        }
    }

    fn mark_resolved(&self, rpc_id: &AcpRequestId) -> (bool, u64) {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        g.next_response_seq = g.next_response_seq.saturating_add(1);
        let seq = g.next_response_seq;
        if g.active.contains(rpc_id) {
            g.awaiting_enqueue.insert(rpc_id.clone());
            (true, seq)
        } else {
            (false, seq)
        }
    }

    fn clear_resolved(&self, rpc_id: &AcpRequestId) {
        let notify_now = {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            g.awaiting_enqueue.remove(rpc_id)
                && g.awaiting_enqueue.is_empty()
                && g.pending_handoffs == 0
        };
        if notify_now {
            self.notify.notify_waiters();
        }
    }

    fn finish(&self, rpc_id: &AcpRequestId) {
        let notify_now = {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            g.active.remove(rpc_id);
            g.awaiting_enqueue.remove(rpc_id)
                && g.awaiting_enqueue.is_empty()
                && g.pending_handoffs == 0
        };
        if notify_now {
            self.notify.notify_waiters();
        }
    }

    async fn wait_resolved_enqueued(&self, timeout: Duration) {
        let fut = async {
            loop {
                let notified = self.notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                {
                    let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    if g.awaiting_enqueue.is_empty() && g.pending_handoffs == 0 {
                        return;
                    }
                }
                notified.await;
            }
        };
        let _ = tokio::time::timeout(timeout, fut).await;
    }
}

#[derive(Default)]
struct DeferredTurnState {
    /// Latest settled prompt result stashed on handoff:
    /// `(turn_id, response_seq, outcome, plan, compacting, finalizer_guard)`.
    /// Ordered by SDK response arrival (`response_seq`) so an older waiter finishing slower can
    /// never overwrite a newer prompt's outcome. Keeping the resolved prompt's
    /// `PromptFinalizerGuard` ensures `wait_resolved_enqueued` waits until deferred settlement
    /// enqueues `TurnTerminal` (or a later prompt supersedes it).
    stashed: Option<(String, u64, TurnOutcome, bool, bool, PromptFinalizerGuard)>,
    /// Set to `true` under `normalizer` lock once deferred settlement is claimed (cleared when
    /// `active_turn_id` is cleared) so no new steer can race with deferred finalization.
    settling: bool,
}

impl DeferredTurnState {
    fn stash_if_newer(
        &mut self,
        turn_id: String,
        response_seq: u64,
        outcome: TurnOutcome,
        plan: bool,
        compacting: bool,
        guard: PromptFinalizerGuard,
    ) {
        let should_replace = self
            .stashed
            .as_ref()
            .is_none_or(|(prev_tid, prev_seq, ..)| prev_tid != &turn_id || response_seq > *prev_seq);
        if should_replace {
            self.stashed = Some((turn_id, response_seq, outcome, plan, compacting, guard));
        }
    }

    fn take_if_newer(
        &mut self,
        turn_id: &str,
        response_seq: u64,
    ) -> Option<(TurnOutcome, bool, bool)> {
        if response_seq == 0 {
            return None;
        }
        let is_newer = self
            .stashed
            .as_ref()
            .is_some_and(|(tid, stashed_seq, ..)| tid == turn_id && *stashed_seq > response_seq);
        if is_newer {
            self.stashed
                .take()
                .map(|(_, _, outcome, plan, compacting, _guard)| (outcome, plan, compacting))
        } else {
            None
        }
    }

    /// Called by the last prompt waiter settling `turn_id` under the `normalizer` lock.
    /// Marks `settling = true` to reject racing steers during finalization, adopts any stashed
    /// outcome for `turn_id` with a strictly newer SDK `response_seq` (when `!timed_out`), and
    /// clears `stashed`.
    fn settle_final_outcome(
        &mut self,
        turn_id: &str,
        response_seq: u64,
        timed_out: bool,
        outcome: TurnOutcome,
        plan: bool,
        compacting: bool,
    ) -> (TurnOutcome, bool, bool) {
        self.settling = true;
        let adopted = if !timed_out {
            self.take_if_newer(turn_id, response_seq)
        } else {
            None
        };
        self.stashed = None;
        adopted.unwrap_or((outcome, plan, compacting))
    }
}

struct AcpSession {
    model_control_supported: bool,
    predictions: Arc<prediction::Predictions>,
    reported_effort: Arc<std::sync::Mutex<Option<String>>>,
    vendor: AcpVendor,
    /// True if launched with native sandbox enforcement (`--sandbox` for Antigravity, `P0.6`).
    launched_with_sandbox: bool,
    request_timeout: Duration,
    fork_fell_back: bool,
    fence: SessionFence,
    session_id: String,
    steers_with_prompt: bool,
    attachment_caps: acr_core::attachments::AcpAttachmentCapabilities,
    resource_links: bool,
    canonical_cwd: String,
    supports_close: bool,
    /// The app's guide, still to be sent with the first prompt of this session.
    first_prompt_guide: std::sync::Mutex<Option<String>>,
    /// Single cutover gate serializing prompt enqueue, `session/cancel`, and `SetApprovalMode` (`P0.6`).
    dispatch_permit: Arc<Mutex<()>>,
    prompt_ack: Arc<Mutex<()>>,
    /// Atomic policy epoch incremented on `SetApprovalMode` to revoke queued reader auto-grants (`P0.6`).
    policy_epoch: Arc<AtomicU64>,
    /// Atomic turn epoch incremented on turn terminal/cancel to revoke stale reader auto-grants (`P0.4`).
    turn_epoch: Arc<AtomicU64>,
    sdk: Arc<AcpSdkClient>,
    normalizer: Arc<Mutex<AcpNormalizerState>>,
    control_tx: mpsc::Sender<FencedDriverEvent>,
    delta_tx: DriverDeltaSender,
    pub_queue: BoundedEventPublisher,
    prompt_barrier: PromptFinalizerBarrier,
    subagent_tailers: Arc<AgySubagentTailerManager>,
    fault_tx: watch::Sender<Option<String>>,
    _startup_done_tx: watch::Sender<bool>,
    reader_cancel_tx: watch::Sender<bool>,
    prompt_activity_tx: watch::Sender<u64>,
    turn_settled_notify: Arc<Notify>,
    steer_handoff_notify: Arc<Notify>,
    deferred_turn: Arc<std::sync::Mutex<DeferredTurnState>>,
    process_handles: Arc<Mutex<Option<AcpProcessHandles>>>,
    publisher_task: Mutex<AbortOnDrop>,
}

async fn wait_for_lead_prompt<T, F, Fut>(
    mut rx: tokio::sync::oneshot::Receiver<T>,
    mut activity_rx: watch::Receiver<u64>,
    idle_timeout: Duration,
    has_pending_approval: F,
) -> Result<Result<T, tokio::sync::oneshot::error::RecvError>, ()>
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let sleep = tokio::time::sleep(idle_timeout);
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            biased;
            res = &mut rx => return Ok(res),
            changed = activity_rx.changed() => {
                if changed.is_err() {
                    return Ok(rx.await);
                }
                sleep.as_mut().reset(tokio::time::Instant::now() + idle_timeout);
            }
            () = &mut sleep => {
                if has_pending_approval().await {
                    sleep.as_mut().reset(tokio::time::Instant::now() + idle_timeout);
                } else {
                    return Err(());
                }
            }
        }
    }
}

impl AcpSession {
    /// Reserves a slot on `control_tx` before sending a lead prompt so an immediate burst of
    /// inbound server notifications cannot fill `control_tx` and deadlock `TurnAcknowledged`.
    async fn reserve_control_or_fence(
        &self,
    ) -> DriverResult<tokio::sync::mpsc::OwnedPermit<FencedDriverEvent>> {
        let err = match tokio::time::timeout(
            crate::transport::CONTROL_SEND_TIMEOUT,
            self.control_tx.clone().reserve_owned(),
        )
        .await
        {
            Ok(Ok(permit)) => return Ok(permit),
            Ok(Err(_)) => DriverError::Closed,
            Err(_) => DriverError::ControlBackpressure(
                "control event channel backpressure timeout".into(),
            ),
        };
        let reason = format!("ACP direct control emit faulted: {err}");
        self.pub_queue.mark_faulted();
        let _ = self.reader_cancel_tx.send(true);
        self.sdk.close_transport();
        emit_fault_bounded(&self.control_tx, self.fence.clone(), reason.clone(), true).await;
        let _ = self.fault_tx.send(Some(reason));
        Err(err)
    }

    /// Dispatches a lead `session/prompt` reserving the single lead turn slot (`P1.10`).
    fn prompt_blocks(
        &self,
        mut text: String,
        mentions: &[acr_core::policy::FileMention],
        files: &[crate::PromptFile],
    ) -> DriverResult<Vec<Value>> {
        if !self.resource_links {
            crate::trait_def::append_file_mentions(&mut text, mentions);
        }
        let native = acp_attachment_blocks(&mut text, files, self.attachment_caps)?;
        let mut blocks = vec![json!({ "type": "text", "text": text })];
        if self.resource_links {
            blocks.extend(mentions.iter().map(|mention| {
                let path = std::path::Path::new(&self.canonical_cwd).join(&mention.path);
                json!({ "type": "resource_link", "uri": attachment_uri(&path), "name": mention.path })
            }));
        }
        blocks.extend(native);
        Ok(blocks)
    }

    async fn dispatch_lead_prompt(
        &self,
        client_request_id: String,
        text: String,
        mentions: &[acr_core::policy::FileMention],
        files: &[crate::PromptFile],
        plan: bool,
    ) -> DriverResult<()> {
        // agy runs `/compact` as a plain turn and reports nothing about it, so the driver
        // reports the compaction itself (verified live: the next turn's context shrinks).
        let compacting = !plan
            && (text == "/compact" || text.starts_with("/compact "))
            && self.normalizer.lock().await.is_antigravity;
        let mut blocks = self.prompt_blocks(text, mentions, files)?;
        let turn_id = client_request_id.clone();

        // Reserve control channel slots BEFORE taking `_permit` or flushing `session/prompt` so a
        // fast server burst after prompt flush cannot saturate `control_tx` and stall
        // `TurnAcknowledged` (while still never holding `_permit` across control backpressure).
        let ack_permit = self.reserve_control_or_fence().await?;
        let compact_permit = if compacting {
            Some(self.reserve_control_or_fence().await?)
        } else {
            None
        };

        let (rpc_id, rx, finalizer_guard, publish_gate) = {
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
                norm.in_flight_prompt_rpcs.clear();
                {
                    let mut dt = self
                        .deferred_turn
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    dt.stashed = None;
                    dt.settling = false;
                }
                norm.review_plan_active = plan;
                norm.active_turn_plan = plan;
                norm.active_turn_compacting = compacting;
            }

            if plan {
                if let Err(error) = set_acp_native_mode(&self.sdk, &self.session_id, "plan").await {
                    let mut norm = self.normalizer.lock().await;
                    norm.active_turn_id = None;
                    norm.in_flight_prompt_rpcs.clear();
                    norm.review_plan_active = false;
                    norm.active_turn_plan = false;
                    norm.active_turn_compacting = false;
                    return Err(error);
                }
            }

            let guide = self
                .first_prompt_guide
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .take();
            if let Some(guide) = guide.as_ref().filter(|_| {
                !blocks[0]["text"]
                    .as_str()
                    .is_some_and(|text| text.starts_with('/'))
            }) {
                let text = blocks[0]["text"].as_str().unwrap_or_default();
                blocks[0]["text"] = json!(format!(
                    "=== Campus guide ===
{guide}
=== End of guide ===

{text}"
                ));
            }
            let prepared = match self.sdk.prepare_prompt_rpc(json!({
                "sessionId": self.session_id,
                "prompt": blocks,
            })) {
                Ok(p) => p,
                Err(err) => {
                    let mut norm = self.normalizer.lock().await;
                    norm.active_turn_id = None;
                    norm.in_flight_prompt_rpcs.clear();
                    norm.review_plan_active = false;
                    norm.active_turn_plan = false;
                    norm.active_turn_compacting = false;
                    if guide.is_some() {
                        *self
                            .first_prompt_guide
                            .lock()
                            .unwrap_or_else(|err| err.into_inner()) = guide;
                    }
                    return Err(err);
                }
            };
            let rpc_id = prepared.rpc_id();
            let publish_gate = self.prompt_ack.lock().await;
            let (write_ack_rx, rx, finalizer_guard) = {
                let mut norm = self.normalizer.lock().await;
                norm.in_flight_prompt_rpcs.insert(rpc_id.clone());
                match self
                    .sdk
                    .submit_prompt_rpc(prepared, &self.prompt_barrier, None)
                {
                    Ok(submitted) => submitted,
                    Err(err) => {
                        norm.active_turn_id = None;
                        norm.in_flight_prompt_rpcs.clear();
                        norm.review_plan_active = false;
                        norm.active_turn_plan = false;
                        norm.active_turn_compacting = false;
                        drop(norm);
                        if guide.is_some() {
                            *self
                                .first_prompt_guide
                                .lock()
                                .unwrap_or_else(|err| err.into_inner()) = guide;
                        }
                        return Err(err);
                    }
                }
            };
            // Await actual OS pipe flush acknowledgement before acknowledging the turn so a
            // failed/closed pipe never transitions the turn to Accepted.
            let write_res = match write_ack_rx.await {
                Ok(res) => res,
                Err(_) => Err(DriverError::Closed),
            };
            if let Err(err) = write_res {
                let mut norm = self.normalizer.lock().await;
                norm.active_turn_id = None;
                norm.in_flight_prompt_rpcs.clear();
                norm.review_plan_active = false;
                norm.active_turn_plan = false;
                norm.active_turn_compacting = false;
                drop(norm);
                if guide.is_some() {
                    *self
                        .first_prompt_guide
                        .lock()
                        .unwrap_or_else(|err| err.into_inner()) = guide;
                }
                drop(finalizer_guard);
                return Err(err);
            }
            (rpc_id, rx, finalizer_guard, publish_gate)
        };
        // `_permit` is dropped BEFORE sending `TurnAcknowledged` (`P1.10`).
        // The reserved permit guarantees instant delivery once the prompt write has flushed.
        ack_permit.send(FencedDriverEvent {
            fence: self.fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: Utc::now(),
            event: DriverEvent::TurnAcknowledged {
                client_request_id: Some(client_request_id),
                turn_id: turn_id.clone(),
                queued: false,
            },
        });
        if let Some(permit) = compact_permit {
            permit.send(FencedDriverEvent {
                fence: self.fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin: EventOrigin::LiveTurn,
                emitted_at: Utc::now(),
                event: DriverEvent::TurnActivity {
                    turn_id: turn_id.clone(),
                    activity: TurnActivity::Compacting,
                },
            });
        }

        drop(publish_gate);
        self.spawn_lead_prompt_waiter(turn_id, rpc_id, rx, finalizer_guard, false, None, None);
        Ok(())
    }

    /// Awaits an ACP lead or steer `session/prompt` RPC and coordinates handoff when multiple
    /// `session/prompt` RPCs are concurrently in-flight for the same lead turn.
    #[allow(clippy::too_many_arguments)]
    fn spawn_lead_prompt_waiter(
        &self,
        turn_id: String,
        rpc_id: AcpRequestId,
        rx: tokio::sync::oneshot::Receiver<(u64, DriverResult<Value>)>,
        finalizer_guard: PromptFinalizerGuard,
        is_steer: bool,
        early_reject_tx: Option<tokio::sync::oneshot::Sender<DriverResult<()>>>,
        write_ack: Option<(
            tokio::sync::oneshot::Receiver<DriverResult<()>>,
            tokio::sync::oneshot::Sender<DriverResult<()>>,
            Arc<AtomicU8>,
        )>,
    ) {
        let fence = self.fence.clone();
        let control_tx = self.control_tx.clone();
        let delta_tx = self.delta_tx.clone();
        let pub_queue = self.pub_queue.clone();
        let fault_tx = self.fault_tx.clone();
        let reader_cancel_tx = self.reader_cancel_tx.clone();
        let normalizer = Arc::clone(&self.normalizer);
        let turn_settled = Arc::clone(&self.turn_settled_notify);
        let steer_handoff = Arc::clone(&self.steer_handoff_notify);
        let deferred_turn = Arc::clone(&self.deferred_turn);
        let turn_epoch = Arc::clone(&self.turn_epoch);
        let sdk = Arc::clone(&self.sdk);
        let harness_kind = self.vendor.harness_kind();
        let session_id = self.session_id.clone();
        let subagent_tailers = Arc::clone(&self.subagent_tailers);
        let activity_rx = self.prompt_activity_tx.subscribe();
        tokio::spawn(async move {
            let mut finalizer_guard = Some(finalizer_guard);
            let mut early_reject_tx = early_reject_tx;
            let mut deferred_settlement: Option<(TurnOutcome, bool, bool)> = None;
            if let Some((write_ack_rx, write_done_tx, write_state)) = write_ack {
                let write_res = match write_ack_rx.await {
                    Ok(res) => res,
                    Err(_) => Err(DriverError::Closed),
                };
                if let Err(err) = write_res {
                    let cancelled_pre_write =
                        write_state.load(Ordering::Acquire) == FRAME_CANCELLED;
                    let (became_empty, deferred) = {
                        let mut norm = normalizer.lock().await;
                        norm.in_flight_prompt_rpcs.remove(&rpc_id);
                        let empty = norm.active_turn_id.as_deref() == Some(turn_id.as_str())
                            && norm.in_flight_prompt_rpcs.is_empty();
                        let mut dt = deferred_turn.lock().unwrap_or_else(|e| e.into_inner());
                        let stashed = if empty && cancelled_pre_write {
                            let claimed = dt
                                .stashed
                                .take()
                                .filter(|(tid, _, _, _, _, _)| tid == &turn_id);
                            if claimed.is_some() {
                                dt.settling = true;
                            }
                            claimed
                        } else {
                            if empty {
                                // Clear any stashed EOF guard when closing on a real write fault
                                // so `on_close` EOF waiting cannot hang on it.
                                dt.stashed = None;
                            }
                            None
                        };
                        (empty, stashed)
                    };
                    let _ = write_done_tx.send(Err(err));
                    if let Some((
                        _,
                        _,
                        deferred_outcome,
                        deferred_plan,
                        deferred_compacting,
                        deferred_guard,
                    )) = deferred
                    {
                        // The queued steer was definitively cancelled pre-write (never hit the OS
                        // pipe) after an earlier prompt RPC had already completed and handed off to
                        // it: adopt the resolved prompt's EOF barrier guard and finalize the
                        // preserved completion cleanly WITHOUT closing the healthy transport!
                        early_reject_tx = None;
                        finalizer_guard = Some(deferred_guard);
                        deferred_settlement =
                            Some((deferred_outcome, deferred_plan, deferred_compacting));
                    } else {
                        if became_empty {
                            sdk.close_transport();
                        }
                        drop(finalizer_guard);
                        return;
                    }
                } else {
                    let _ = write_done_tx.send(Ok(()));
                }
            }

            let (outcome, mut reported_events, timed_out, plan, compacting, own_steer_result) =
                if let Some((deferred_outcome, deferred_plan, deferred_compacting)) =
                    deferred_settlement
                {
                    (
                        deferred_outcome,
                        Vec::new(),
                        false,
                        deferred_plan,
                        deferred_compacting,
                        Ok(()),
                    )
                } else {
                    // P1.10: Bound idle `session/prompt` waiter lifetime and qualify exact ACP `stopReason`!
                    let mut timed_out = false;
                    let mut reported_events = Vec::new();
                    let mut rpc_error: Option<DriverError> = None;
                    let mut response_seq: u64 = 0;
                    let outcome = match wait_for_lead_prompt(
                        rx,
                        activity_rx,
                        ACP_LEAD_PROMPT_IDLE_TIMEOUT,
                        || {
                            let normalizer = Arc::clone(&normalizer);
                            async move { !normalizer.lock().await.pending_permissions.is_empty() }
                        },
                    )
                    .await
                    {
                        Ok(Ok((seq, Ok(val)))) => {
                            response_seq = seq;
                            let norm = normalizer.lock().await;
                            let actual_model =
                                acp_reported_model(&val).or_else(|| norm.actual_model.clone());
                            if let Some(model) = &actual_model {
                                reported_events.push(DriverEvent::TurnModelReported {
                                    turn_id: turn_id.clone(),
                                    actual_model: model.clone(),
                                });
                            }
                            let context_window = actual_model
                                .as_deref()
                                .and_then(|m| norm.model_context_windows.get(m).copied())
                                .or_else(|| {
                                    norm.model_context_windows
                                        .get(&norm.requested_model)
                                        .copied()
                                });
                            if let Some(metrics) = acp_prompt_context_metrics(
                                &fence,
                                &session_id,
                                &val,
                                context_window,
                                Utc::now(),
                            ) {
                                reported_events.push(DriverEvent::ContextMetricsUpdated { metrics });
                            }
                            if let Some(sample) = acp_prompt_usage(
                                &fence,
                                harness_kind,
                                &turn_id,
                                &rpc_id,
                                norm.requested_model.clone(),
                                actual_model,
                                &val,
                                Utc::now(),
                            ) {
                                reported_events.push(DriverEvent::UsageReported { sample });
                            }
                            acp_stop_reason_outcome(&val)
                        }
                        Ok(Ok((seq, Err(err)))) => {
                            response_seq = seq;
                            let msg = err.to_string();
                            rpc_error = Some(err);
                            TurnOutcome::Failed { error_message: msg }
                        }
                        Ok(Err(_)) => TurnOutcome::Interrupted,
                        Err(_) => {
                            timed_out = true;
                            // P1.10: Close transport to fence further dispatch because native execution
                            // may still be running after lead timeout!
                            sdk.close_transport();
                            TurnOutcome::Failed {
                                error_message: if is_steer {
                                    "ACP steer session/prompt timed out".to_string()
                                } else {
                                    "ACP lead session/prompt timed out".to_string()
                                },
                            }
                        }
                    };

                    let is_rejected_steer =
                        is_steer && (rpc_error.is_some() || outcome != TurnOutcome::Completed);
                    let mut handoff_guard: Option<PromptHandoffGuard> = None;
                    let (handed_off, final_outcome, plan, compacting) = {
                        let mut norm = normalizer.lock().await;
                        norm.in_flight_prompt_rpcs.remove(&rpc_id);
                        let same_turn =
                            norm.active_turn_id.as_deref() == Some(turn_id.as_str());
                        let still_active_same_turn =
                            !timed_out && same_turn && !norm.in_flight_prompt_rpcs.is_empty();
                        let mut final_outcome = outcome.clone();
                        let mut final_plan = norm.active_turn_plan;
                        let mut final_compacting = norm.active_turn_compacting;
                        if still_active_same_turn && !is_rejected_steer {
                            // Acquire EOF handoff protection BEFORE transferring `finalizer_guard`
                            // into `dt.stashed` so a subsequent steer releasing `finalizer_guard`
                            // cannot let stdout EOF overtake our handoff `reported_events`!
                            if !reported_events.is_empty() {
                                handoff_guard =
                                    finalizer_guard.as_ref().map(|g| g.barrier.hold_handoff());
                            }
                            // Preserve the latest prompt terminal state in SDK response order
                            // (`response_seq`) along with its EOF barrier guard in case the next
                            // queued steer is cancelled pre-write (`FRAME_CANCELLED`).
                            if let Some(guard) = finalizer_guard.take() {
                                deferred_turn
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .stash_if_newer(
                                        turn_id.clone(),
                                        response_seq,
                                        outcome.clone(),
                                        norm.active_turn_plan,
                                        norm.active_turn_compacting,
                                        guard,
                                    );
                            }
                        } else if !still_active_same_turn && same_turn {
                            // Last prompt waiter settling `turn_id`: adopt any stashed outcome
                            // with a strictly newer SDK `response_seq` and mark `settling` before
                            // releasing `normalizer` so racing steers cannot attach mid-settlement.
                            let (adopted_outcome, adopted_plan, adopted_compacting) =
                                deferred_turn
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .settle_final_outcome(
                                        &turn_id,
                                        response_seq,
                                        timed_out,
                                        outcome.clone(),
                                        norm.active_turn_plan,
                                        norm.active_turn_compacting,
                                    );
                            final_outcome = adopted_outcome;
                            final_plan = adopted_plan;
                            final_compacting = adopted_compacting;
                        }
                        if timed_out {
                            norm.in_flight_prompt_rpcs.clear();
                        }
                        (
                            still_active_same_turn,
                            final_outcome,
                            final_plan,
                            final_compacting,
                        )
                    };

                    if handed_off {
                        // Another `session/prompt` RPC is still running for this lead turn.
                        let steer_failure: Option<DriverError> = if is_steer {
                            if let Some(err) = rpc_error {
                                Some(err)
                            } else if let TurnOutcome::Failed { error_message } = &outcome {
                                Some(DriverError::Protocol(error_message.clone()))
                            } else if outcome != TurnOutcome::Completed {
                                Some(DriverError::Protocol(
                                    "ACP steer session/prompt did not take over active turn"
                                        .to_string(),
                                ))
                            } else {
                                None
                            }
                        } else {
                            None
                        };
                        if let Some(err) = steer_failure {
                            // Another prompt RPC is still actively running for this lead turn, so a
                            // rejected steer (even if it arrives after the caller timed out) must never
                            // emit `TransportFaulted` and kill the healthy active turn.
                            match early_reject_tx {
                                Some(tx) => {
                                    if let Err(Err(undelivered)) = tx.send(Err(err)) {
                                        tracing::warn!(
                                            seat_id = %fence.seat_id,
                                            turn_id = %turn_id,
                                            error = %undelivered,
                                            "ACP steer session/prompt rejected after caller stopped waiting; keeping active turn alive"
                                        );
                                    }
                                }
                                None => {
                                    tracing::warn!(
                                        seat_id = %fence.seat_id,
                                        turn_id = %turn_id,
                                        error = %err,
                                        "unconfirmed ACP steer session/prompt rejected; keeping active turn alive"
                                    );
                                }
                            }
                            return;
                        }
                        if let Some(tx) = early_reject_tx {
                            let _ = tx.send(Ok(()));
                        }
                        // Enqueue usage/model updates from the superseded RPC onto the ordered
                        // publisher BEFORE releasing `handoff_guard` so immediate stdout EOF can
                        // never place `TransportFaulted` ahead of these handoff events, then wake
                        // any steer caller waiting for handoff confirmation.
                        if !reported_events.is_empty() {
                            let handoff_events: Vec<(bool, FencedDriverEvent)> = reported_events
                                .into_iter()
                                .map(|event| {
                                    (
                                        true,
                                        FencedDriverEvent {
                                            fence: fence.clone(),
                                            thread_scope: ThreadScope::Lead,
                                            origin: EventOrigin::LiveTurn,
                                            emitted_at: Utc::now(),
                                            event,
                                        },
                                    )
                                })
                                .collect();
                            let _ = pub_queue.enqueue_ordered(handoff_events);
                        }
                        drop(handoff_guard);
                        steer_handoff.notify_waiters();
                        return;
                    }
                    let own_steer_result = if is_steer {
                        if let Some(err) = rpc_error {
                            Err(err)
                        } else if let TurnOutcome::Failed { error_message } = &outcome {
                            Err(DriverError::Protocol(error_message.clone()))
                        } else {
                            Ok(())
                        }
                    } else {
                        Ok(())
                    };
                    (
                        final_outcome,
                        reported_events,
                        timed_out,
                        plan,
                        compacting,
                        own_steer_result,
                    )
                };

            if let Some(tx) = early_reject_tx {
                let _ = tx.send(own_steer_result);
            }

            if plan && !timed_out {
                let mode = if harness_kind != HarnessKind::Grok
                    && normalizer.lock().await.approval_mode == ApprovalMode::Smart
                {
                    "auto"
                } else {
                    "default"
                };
                if set_acp_native_mode(&sdk, &session_id, mode).await.is_err() {
                    sdk.close_transport();
                }
            }
            turn_epoch.fetch_add(1, Ordering::SeqCst);
            let (settled_bg_tool_calls, completed_subagent_events, drained_subagent_acks): (
                Vec<String>,
                Vec<(bool, FencedDriverEvent)>,
                Vec<(String, Option<String>)>,
            ) = {
                let mut norm = normalizer.lock().await;
                if !timed_out && norm.active_turn_id.as_deref() == Some(turn_id.as_str()) {
                    norm.active_turn_id = None;
                    norm.cancel_in_progress = false;
                }
                {
                    let mut dt = deferred_turn.lock().unwrap_or_else(|e| e.into_inner());
                    dt.stashed = None;
                    dt.settling = false;
                }
                norm.review_plan_active = false;
                norm.active_turn_plan = false;
                norm.active_turn_compacting = false;
                norm.pending_file_diffs.clear();
                norm.pending_file_edits.clear();
                norm.pending_bg_tools.clear();
                norm.end_turn_update_steps();
                norm.started_tool_cards.clear();
                norm.last_settled_turn = Some((turn_id.clone(), outcome.clone()));
                let mut acks = std::mem::take(&mut norm.subagent_launch_acks);
                for (cid, active_sub) in &norm.active_subagents {
                    if active_sub.launch_ack_received
                        || active_sub.authoritative_conversation_id.is_some()
                    {
                        acks.push((cid.clone(), active_sub.authoritative_conversation_id.clone()));
                    }
                }
                let subagent_events = wire::drain_active_subagent_events(
                    &fence,
                    &mut norm,
                    EventOrigin::LiveTurn,
                    &outcome,
                    Utc::now(),
                );
                // Every closed request gets an answer: an agent may still wait for it.
                let closed_ids = norm.take_settled_permissions();
                sdk.revoke_permission_responders(&closed_ids, !timed_out);
                let mut closed = wire::permission_closed_events(&fence, closed_ids, Utc::now());
                closed.extend(subagent_events);
                let settled_bg = if outcome == TurnOutcome::Completed {
                    let settled: Vec<String> =
                        norm.turn_in_progress_bg_tool_calls.drain().collect();
                    for tool_call_id in &settled {
                        norm.note_settled_bg_tool_call(tool_call_id);
                    }
                    settled
                } else {
                    norm.turn_in_progress_bg_tool_calls.clear();
                    Vec::new()
                };
                (settled_bg, closed, acks)
            };
            turn_settled.notify_waiters();
            for (child_id, auth_conv_id) in drained_subagent_acks {
                subagent_tailers
                    .notify_launch_ack(&child_id, auth_conv_id)
                    .await;
            }
            for (_, subagent_ev) in &completed_subagent_events {
                if let DriverEvent::Subagent {
                    event: crate::protocol::SubagentEvent::Completed { child_id, .. },
                } = &subagent_ev.event
                {
                    subagent_tailers.finish_child(child_id).await;
                }
            }
            subagent_tailers.finish_turn(&turn_id).await;

            if compacting && outcome == TurnOutcome::Completed {
                reported_events.push(DriverEvent::TurnActivity {
                    turn_id: turn_id.clone(),
                    activity: TurnActivity::Compacted,
                });
            }
            let terminal_turn_id = turn_id.clone();
            reported_events.push(DriverEvent::TurnTerminal { turn_id, outcome });

            let mut final_events: Vec<(bool, FencedDriverEvent)> = Vec::with_capacity(
                settled_bg_tool_calls.len()
                    + completed_subagent_events.len()
                    + reported_events.len(),
            );
            for tool_call_id in settled_bg_tool_calls {
                final_events.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::ToolCompleted {
                            turn_id: terminal_turn_id.clone(),
                            child_id: None,
                            tool_call_id,
                            succeeded: true,
                            output_summary: None,
                            parsed_output: None,
                        },
                    },
                ));
            }
            final_events.extend(completed_subagent_events);
            for event in reported_events {
                final_events.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event,
                    },
                ));
            }

            if !timed_out {
                // Enqueue turn finalization (including `TurnTerminal`) synchronously onto the same
                // single FIFO publisher queue as stdout frames so `TurnTerminal` never overtakes an
                // earlier `usage_update`, then immediately release `finalizer_guard` so any clean
                // stdout EOF places `TransportFault` strictly behind `TurnTerminal` without
                // deadlocking under channel backpressure.
                let delivery_rx = pub_queue.enqueue_ordered(final_events);
                drop(finalizer_guard);
                let delivered = match delivery_rx {
                    Some(rx) => rx.await.unwrap_or(false),
                    None => false,
                };
                if !delivered {
                    if fault_tx.borrow().is_none() {
                        let reason =
                            "ACP turn finalization aborted because event publisher faulted or exited"
                                .to_string();
                        pub_queue.mark_faulted();
                        let _ = reader_cancel_tx.send(true);
                        sdk.close_transport();
                        emit_fault_bounded(&control_tx, fence.clone(), reason.clone(), true).await;
                        let _ = fault_tx.send(Some(reason));
                    }
                }
            } else {
                drop(finalizer_guard);
                let mut control_faulted = false;
                for (is_control, ev) in final_events {
                    if let Err(err) = emit_fenced_event(&control_tx, &delta_tx, is_control, ev).await
                    {
                        if is_control {
                            let reason = format!("ACP TurnTerminal control emit faulted: {err}");
                            pub_queue.mark_faulted();
                            let _ = reader_cancel_tx.send(true);
                            sdk.close_transport();
                            emit_fault_bounded(&control_tx, fence.clone(), reason.clone(), true)
                                .await;
                            let _ = fault_tx.send(Some(reason));
                            control_faulted = true;
                            break;
                        }
                    }
                }
                if !control_faulted {
                    let reason =
                        "ACP lead prompt timed out; transport fenced to prevent overlapping dispatch"
                            .to_string();
                    pub_queue.mark_faulted();
                    let _ = reader_cancel_tx.send(true);
                    sdk.close_transport();
                    emit_fault_bounded(&control_tx, fence, reason.clone(), true).await;
                    let _ = fault_tx.send(Some(reason));
                }
            }
        });
    }

    /// Dispatches a mid-turn steering `session/prompt` WITHOUT clobbering `active_turn_id`,
    /// enforces `downgrade_fenced` (`P0.6`), coordinates handoff with any in-flight prompt RPC,
    /// and closes the writer on steer timeout (`P1.10`).
    async fn dispatch_steer_prompt(
        &self,
        expected_turn_id: &str,
        text: String,
        mentions: &[acr_core::policy::FileMention],
        confirm: bool,
        files: &[crate::PromptFile],
    ) -> DriverResult<()> {
        let blocks = self.prompt_blocks(text, mentions, files)?;
        // Subscribe BEFORE sending the JSON-RPC frame so a fast handoff (<1ms) cannot race.
        let handoff_notified = self.steer_handoff_notify.notified();
        tokio::pin!(handoff_notified);
        handoff_notified.as_mut().enable();

        let early_reject_rx = {
            let _permit = self.dispatch_permit.lock().await;
            let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
            let (rpc_id, write_ack_rx, rx, finalizer_guard) = {
                let mut norm = self.normalizer.lock().await;
                if norm.downgrade_fenced {
                    return Err(DriverError::PolicyViolation(
                        "ACP session is fenced during/after FullControl downgrade; steer blocked until settled or relaunched"
                            .into(),
                    ));
                }
                if norm.active_turn_id.as_deref() != Some(expected_turn_id) {
                    return Err(DriverError::StaleTurn {
                        expected: expected_turn_id.to_string(),
                        active: norm.active_turn_id.clone(),
                    });
                }
                if self
                    .deferred_turn
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .settling
                {
                    return Err(DriverError::StaleTurn {
                        expected: expected_turn_id.to_string(),
                        active: None,
                    });
                }
                // Reserve the steer RPC ID atomically under the same lock as `active_turn_id`
                // validation before submitting to the SDK so `spawn_lead_prompt_waiter` cannot
                // finalize the turn in between.
                let prepared = self.sdk.prepare_prompt_rpc(json!({
                    "sessionId": self.session_id,
                    "prompt": blocks,
                }))?;
                let rpc_id = prepared.rpc_id();
                norm.in_flight_prompt_rpcs.insert(rpc_id.clone());
                match self.sdk.submit_prompt_rpc(
                    prepared,
                    &self.prompt_barrier,
                    Some(Arc::clone(&write_state)),
                ) {
                    Ok((write_ack_rx, rx, finalizer_guard)) => {
                        (rpc_id, write_ack_rx, rx, finalizer_guard)
                    }
                    Err(err) => {
                        norm.in_flight_prompt_rpcs.remove(&rpc_id);
                        return Err(err);
                    }
                }
            };

            // Spawn the cancellation-safe write-ack + waiter handoff task immediately so even if
            // the caller times out/drops while awaiting pipe flush, `in_flight_prompt_rpcs` is
            // ALWAYS cleaned up (removing on pre-write cancel, or tracking through settlement once
            // `FRAME_WRITING` has committed).
            struct SteerPreWriteCancelGuard {
                write_state: Arc<AtomicU8>,
                armed: bool,
            }
            impl Drop for SteerPreWriteCancelGuard {
                fn drop(&mut self) {
                    if self.armed {
                        let _ = cancel_frame_if_not_writing(&self.write_state);
                    }
                }
            }
            let mut cancel_guard = SteerPreWriteCancelGuard {
                write_state: Arc::clone(&write_state),
                armed: true,
            };
            let (write_done_tx, write_done_rx) = tokio::sync::oneshot::channel();
            let (early_reject_tx, early_reject_rx) = if confirm {
                let (tx, rx) = tokio::sync::oneshot::channel();
                (Some(tx), Some(rx))
            } else {
                (None, None)
            };
            self.spawn_lead_prompt_waiter(
                expected_turn_id.to_owned(),
                rpc_id,
                rx,
                finalizer_guard,
                true,
                early_reject_tx,
                Some((write_ack_rx, write_done_tx, write_state)),
            );
            let write_res = match write_done_rx.await {
                Ok(res) => res,
                Err(_) => Err(DriverError::Closed),
            };
            cancel_guard.armed = false;
            write_res?;
            early_reject_rx
        };

        if let Some(early_reject_rx) = early_reject_rx {
            // Wait for actual handoff confirmation (older RPC settling) or the steer RPC's own
            // response/rejection. Never fabricate success after a short sleep — the outer caller
            // bounds total wait and surfaces Indeterminate if the server never confirms handoff.
            tokio::select! {
                res = early_reject_rx => {
                    match res {
                        Ok(Ok(())) => Ok(()),
                        Ok(Err(err)) => Err(err),
                        Err(_) => Err(DriverError::Closed),
                    }
                }
                _ = &mut handoff_notified => Ok(()),
            }
        } else {
            Ok(())
        }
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
            let ids = norm.revoke_all_pending_permissions();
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

        self.sdk
            .send_notification("session/cancel", json!({ "sessionId": self.session_id }))?;
        self.sdk.revoke_permission_responders(&pending_ids, true);
        // A turn that still ends as completed keeps its session, so close the requests in the app.
        let _ = self.pub_queue.enqueue_ordered(wire::permission_closed_events(
            &self.fence,
            pending_ids,
            Utc::now(),
        ));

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

    async fn send_authorized_pending_reply(
        &self,
        native_request_id: NativeRequestId,
        result_val: Value,
        revoked_flag: Arc<std::sync::atomic::AtomicBool>,
    ) -> DriverResult<()> {
        let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
        let mut claim_guard = AcpClaimGuard {
            normalizer: Arc::clone(&self.normalizer),
            id: Some(native_request_id.clone()),
            write_state: Arc::clone(&write_state),
        };

        let write_res = self
            .sdk
            .respond_permission_authorized(
                &native_request_id,
                result_val,
                Arc::clone(&write_state),
                Arc::clone(&revoked_flag),
                Box::new(move || {
                    if revoked_flag.load(Ordering::Acquire) {
                        return Err(DriverError::ApprovalRejected(
                            "ACP pending request invalidated before OS pipe write".into(),
                        ));
                    }
                    Ok(())
                }),
            )
            .await;

        let mut norm = self.normalizer.lock().await;
        match write_res {
            Ok(()) => {
                claim_guard.disarm();
                if let Some(p) = norm.pending_permissions.remove(&native_request_id) {
                    p.revoked.store(true, Ordering::Release);
                }
                self.prompt_activity_tx
                    .send_modify(|n| *n = n.wrapping_add(1));
                Ok(())
            }
            Err(err) => {
                claim_guard.disarm();
                // P0.4: Fence indeterminate delivery whenever `FRAME_WRITING` started OR
                // OS write timed out after committing; allow retry when definitively
                // cancelled/failed before `FRAME_WRITING`.
                let write_started = write_state.load(Ordering::Acquire) == FRAME_WRITING;
                let cancelled_before_write =
                    write_state.load(Ordering::Acquire) == FRAME_CANCELLED;
                if !write_started
                    && (!matches!(err, DriverError::Timeout(_)) || cancelled_before_write)
                {
                    if let Some(pending) = norm.pending_permissions.get_mut(&native_request_id) {
                        pending.claimed = false;
                    }
                }
                Err(err)
            }
        }
    }
}

#[async_trait]
impl DriverSession for AcpSession {
    fn can_switch_model(&self, model: &str) -> bool {
        self.model_control_supported && !model.trim().is_empty()
    }

    fn supports_idle_reuse(&self) -> bool {
        true
    }

    async fn predict_next_prompt(
        &self,
        req: crate::prediction::PredictionRequest,
        cancel: watch::Receiver<bool>,
    ) -> Option<String> {
        self.predict_live(req, cancel).await
    }

    fn reported_effort(&self) -> Option<String> {
        self.reported_effort.lock().ok().and_then(|g| g.clone())
    }

    fn fork_fell_back(&self) -> bool {
        self.fork_fell_back
    }

    fn can_downgrade_live(&self, previous: acr_core::domain::ApprovalMode) -> bool {
        match previous {
            ApprovalMode::FullControl => {
                self.vendor == AcpVendor::Antigravity && self.launched_with_sandbox
            }
            ApprovalMode::Smart => false,
            _ => true,
        }
    }

    async fn reported_model(&self) -> Option<String> {
        self.normalizer.lock().await.actual_model.clone()
    }
    fn fence(&self) -> &SessionFence {
        &self.fence
    }

    fn prompt_steer_options(&self) -> acr_core::runtime::PromptSteerOptions {
        acr_core::runtime::PromptSteerOptions {
            supported: self.steers_with_prompt,
            files: self.steers_with_prompt && self.attachment_caps.image,
        }
    }

    fn prompt_attachment_support(&self) -> Option<acr_core::attachments::AttachmentSupport> {
        Some(self.attachment_caps.support())
    }

    async fn send_queued_steer(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
        mentions: &[acr_core::policy::FileMention],
    ) -> DriverResult<()> {
        self.send_queued_steer_with_files(expected_fence, request, mentions, &[])
            .await
    }

    async fn send_queued_steer_with_files(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
        mentions: &[acr_core::policy::FileMention],
        files: &[crate::PromptFile],
    ) -> DriverResult<()> {
        if expected_fence != &self.fence {
            return Err(DriverError::FenceMismatch(
                "ACP queue steer fence changed".into(),
            ));
        }
        let DriverRequest::SteerTurn {
            expected_turn_id,
            input_text,
            attributed_context,
            target_thread: ThreadScope::Lead,
            ..
        } = request
        else {
            return Err(DriverError::Unsupported(
                "ACP queue steer requires a lead turn".into(),
            ));
        };
        if !self.steers_with_prompt {
            return Err(DriverError::Unsupported(
                "ACP agent does not advertise mid-turn prompt steering".into(),
            ));
        }
        self.dispatch_steer_prompt(
            &expected_turn_id,
            compose_literal_prompt(&input_text, attributed_context.as_deref()),
            mentions,
            true,
            files,
        )
        .await
    }

    async fn send_fenced(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
    ) -> DriverResult<()> {
        self.send_prompt_fenced(expected_fence, request, &[]).await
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
                self.dispatch_lead_prompt(client_request_id, text, mentions, files, false)
                    .await?;
            }
            DriverRequest::SteerTurn {
                expected_turn_id,
                input_text,
                attributed_context,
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
                    compose_literal_prompt(&input_text, attributed_context.as_deref()),
                    mentions,
                    false,
                    files,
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
                "plan" => {
                    if !self.normalizer.lock().await.review_plan_supported || args.trim().is_empty()
                    {
                        return Err(DriverError::Unsupported(
                            "ACP did not advertise plan mode or no task was provided".into(),
                        ));
                    }
                    self.dispatch_lead_prompt(
                        client_request_id,
                        compose_literal_prompt(&args, None),
                        mentions,
                        files,
                        true,
                    )
                    .await?;
                }
                key if acr_core::command_registry::skill_name(key).is_some() => {
                    // ACP servers (e.g. `agy acp --stdio`) may emit the initial
                    // `available_commands_update` notification a few hundred milliseconds after
                    // `session/new` returns. Wait briefly if no commands have arrived yet.
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                    loop {
                        let norm = self.normalizer.lock().await;
                        if norm.native_commands.contains(key) {
                            break;
                        }
                        let still_empty = norm.native_commands.is_empty();
                        drop(norm);
                        if !still_empty || tokio::time::Instant::now() >= deadline {
                            return Err(DriverError::Unsupported(
                                "Skill is absent from the current ACP catalog".into(),
                            ));
                        }
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    let name = acr_core::command_registry::skill_name(key).unwrap_or_default();
                    let clean_args = acr_core::redaction::strip_bidi_overrides(args.trim_end());
                    let prompt_text = if clean_args.trim().is_empty() {
                        format!("/{name}")
                    } else if let Some(rest) = clean_args.strip_prefix("\n\n") {
                        format!("/{name}\n\n{}", rest.trim_start())
                    } else {
                        format!("/{name} {}", clean_args.trim_start())
                    };
                    self.dispatch_lead_prompt(
                        client_request_id,
                        prompt_text,
                        mentions,
                        files,
                        false,
                    )
                    .await?;
                }
                "acp:model" | "/model" => {
                    let result = self
                        .sdk
                        .call_rpc(
                            "session/set_config_option",
                            json!({
                                "sessionId": self.session_id,
                                "configId": "model",
                                "value": args.trim(),
                            }),
                            self.request_timeout,
                        )
                        .await?;
                    let mut norm = self.normalizer.lock().await;
                    norm.requested_model = args.trim().to_owned();
                    norm.actual_model = acp_reported_model(&result);
                    if let Some(effort) = result
                        .get("configOptions")
                        .and_then(Value::as_array)
                        .and_then(|options| acp_config_effort(options))
                    {
                        if let Ok(mut guard) = norm.actual_effort.lock() {
                            *guard = Some(effort);
                        }
                    }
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
                ..
            } => {
                // P0.4: Check expiry, claim with RAII drop guard, and authorize AT THE WRITER BOUNDARY!
                let (result_val, revoked_flag) = {
                    let mut norm = self.normalizer.lock().await;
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
                    let result_val = if pending.ask_user_questions.is_some() {
                        match choice {
                            acr_core::runtime::ApprovalChoice::Cancel
                            | acr_core::runtime::ApprovalChoice::RejectOnce
                            | acr_core::runtime::ApprovalChoice::RejectAlways => {
                                json!({ "outcome": "cancelled" })
                            }
                            acr_core::runtime::ApprovalChoice::AllowOnce
                            | acr_core::runtime::ApprovalChoice::AllowAlways => {
                                return Err(DriverError::InvalidApprovalChoice(
                                    "use SubmitUserInput to answer Grok ask_user_question".into(),
                                ));
                            }
                        }
                    } else {
                        match resolve_acp_permission_option(pending, choice_id.as_deref(), choice)?
                        {
                            Some(opt_id) => {
                                json!({ "outcome": { "outcome": "selected", "optionId": opt_id } })
                            }
                            None => json!({ "outcome": { "outcome": "cancelled" } }),
                        }
                    };
                    pending.claimed = true;
                    (result_val, Arc::clone(&pending.revoked))
                };

                self.send_authorized_pending_reply(native_request_id, result_val, revoked_flag)
                    .await?;
            }
            DriverRequest::SubmitUserInput {
                native_request_id,
                answers,
                ..
            } => {
                use acr_core::runtime::ApprovalChoice;
                enum SubmitPath {
                    GrokAskUser {
                        result_val: Value,
                        revoked_flag: Arc<std::sync::atomic::AtomicBool>,
                    },
                    PermissionOption {
                        choice_id: Option<String>,
                        choice: ApprovalChoice,
                    },
                }
                let path = {
                    let mut norm = self.normalizer.lock().await;
                    let pending = norm
                        .pending_permissions
                        .get_mut(&native_request_id)
                        .filter(|request| request.is_question)
                        .ok_or_else(|| {
                            DriverError::ApprovalRejected("no matching ACP question".into())
                        })?;
                    if let Some(ref questions) = pending.ask_user_questions {
                        if pending.claimed {
                            return Err(DriverError::ApprovalRejected(format!(
                                "Grok ask_user_question {:?} is already being resolved",
                                native_request_id
                            )));
                        }
                        let result_val = wire::build_grok_ask_user_reply(questions, &answers)?;
                        pending.claimed = true;
                        SubmitPath::GrokAskUser {
                            result_val,
                            revoked_flag: Arc::clone(&pending.revoked),
                        }
                    } else {
                        let answer = answers
                            .get("question")
                            .filter(|values| values.len() == 1 && answers.len() == 1)
                            .and_then(|values| values.first());
                        let option = answer
                            .and_then(|answer| {
                                pending
                                    .options
                                    .iter()
                                    .find(|option| option.option_id == *answer)
                            })
                            .ok_or_else(|| {
                                DriverError::InvalidApprovalChoice(
                                    "choose one offered ACP question option".into(),
                                )
                            })?;
                        let choice = match option.kind.as_str() {
                            "allow_once" => ApprovalChoice::AllowOnce,
                            "allow_always" => ApprovalChoice::AllowAlways,
                            "reject_always" => ApprovalChoice::RejectAlways,
                            _ => ApprovalChoice::RejectOnce,
                        };
                        SubmitPath::PermissionOption {
                            choice_id: Some(option.option_id.clone()),
                            choice,
                        }
                    }
                };
                match path {
                    SubmitPath::GrokAskUser {
                        result_val,
                        revoked_flag,
                    } => {
                        self.send_authorized_pending_reply(
                            native_request_id,
                            result_val,
                            revoked_flag,
                        )
                        .await?;
                    }
                    SubmitPath::PermissionOption { choice_id, choice } => {
                        return self
                            .send_fenced(
                                expected_fence,
                                DriverRequest::ResolveApproval {
                                    native_request_id,
                                    choice_id,
                                    choice,
                                    note: None,
                                },
                            )
                            .await;
                    }
                }
            }
            DriverRequest::SetApprovalMode { approval_mode } => {
                // P0.6: Hold ONE single cutover gate (`dispatch_permit`).
                // If Antigravity ACP was launched in `FullControl` WITHOUT `--sandbox`, NEVER
                // claim restricted sandbox cutover in-place, fence dispatch & steer, cancel any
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
                self.subagent_tailers.stop_all().await;
                self.sdk.writer().enter_draining();
                if self.supports_close {
                    let _ = self
                        .sdk
                        .call_rpc_even_if_draining(
                            "session/close",
                            json!({ "sessionId": self.session_id }),
                            Duration::from_secs(5),
                        )
                        .await;
                }
            }
        }
        Ok(())
    }

    async fn kill_process_tree(&self) -> DriverResult<ProcessTreeTerminationProof> {
        self.subagent_tailers.stop_all().await;
        let _ = self.reader_cancel_tx.send(true);
        let revoked_ids = self
            .normalizer
            .lock()
            .await
            .revoke_all_pending_permissions();
        self.sdk.revoke_permission_responders(&revoked_ids, false);
        self.publisher_task
            .lock()
            .await
            .abort_and_join_bounded(Duration::from_millis(250))
            .await;
        self.sdk.close_and_join().await;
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
        crate::discovery::validate_executable(Path::new(command))?;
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

fn is_agy_initialize(init: &AcpInitializeResult) -> bool {
    init.supports_agy_system_prompt_append()
        || init.agent_info.as_ref().is_some_and(|info| {
            matches!(
                info.name.trim().to_ascii_lowercase().as_str(),
                "antigravity"
                    | "antigravity acp server"
                    | "antigravity cli"
                    | "antigravity-cli"
                    | "antigravity-acp"
                    | "agy"
                    | "agy-acp"
            )
        })
}

/// A session that opens does not prove an account: the agent may open one before sign-in. Only a
/// named plan, a usage window or an account in the session reply does.
fn acp_launch_details(
    vendor: AcpVendor,
    request: &DriverLaunchRequest,
    executable: Option<&str>,
    args: &[String],
    environment: Option<Vec<String>>,
) -> acr_core::briefing::DriverLaunchDetails {
    let settings = BTreeMap::from([(
        "approvalHandler".into(),
        "session/request_permission".into(),
    )]);
    let sandbox = (vendor == AcpVendor::Antigravity).then_some(
        if args.iter().any(|arg| arg == "--sandbox") {
            "enabled"
        } else {
            "disabled"
        },
    );
    crate::launch_inspection::build_details(
        executable,
        args,
        environment,
        request,
        settings,
        sandbox,
    )
}

fn acp_smart_approval(modes: &Value) -> acr_core::approval_modes::SmartApproval {
    use acr_core::approval_modes::{SmartApproval, SmartUnavailableReason};
    match modes.get("availableModes").and_then(Value::as_array) {
        Some(modes)
            if modes
                .iter()
                .any(|mode| mode.get("id").and_then(Value::as_str) == Some("auto")) =>
        {
            SmartApproval::AVAILABLE
        }
        Some(_) => SmartApproval::unavailable(SmartUnavailableReason::Account),
        None => SmartApproval::default(),
    }
}

async fn set_acp_native_mode(
    sdk: &AcpSdkClient,
    session: &str,
    mode: &str,
) -> DriverResult<Value> {
    sdk.call_rpc(
        "session/set_mode",
        json!({"sessionId": session, "modeId": mode}),
        ACP_RPC_TIMEOUT,
    )
    .await
}

fn collect_model_context_windows(models_val: Option<&Value>, out: &mut BTreeMap<String, u64>) {
    let Some(available) = models_val
        .and_then(|m| m.get("availableModels"))
        .and_then(Value::as_array)
    else {
        return;
    };
    for model in available.iter().take(64) {
        let Some(id) = model.get("modelId").and_then(Value::as_str) else {
            continue;
        };
        let window = model
            .pointer("/_meta/totalContextTokens")
            .and_then(Value::as_u64)
            .filter(|&w| w > 0);
        if let Some(w) = window {
            out.insert(id.to_string(), w);
        }
    }
}

fn collect_model_efforts_from_model_state(
    models_val: Option<&Value>,
    out: &mut BTreeMap<String, Vec<String>>,
) {
    let Some(available) = models_val
        .and_then(|m| m.get("availableModels"))
        .and_then(Value::as_array)
    else {
        return;
    };
    for model in available.iter().take(64) {
        let Some(id) = model.get("modelId").and_then(Value::as_str) else {
            continue;
        };
        let Some(efforts) = model
            .pointer("/_meta/reasoningEfforts")
            .and_then(Value::as_array)
        else {
            continue;
        };
        let parsed: Vec<String> = efforts
            .iter()
            .take(16)
            .filter_map(|v| {
                let raw = match v {
                    Value::String(_) => Some(v),
                    Value::Object(map) => map.get("value").or_else(|| map.get("id")),
                    _ => None,
                };
                crate::health::model_field(raw, 80)
            })
            .collect();
        if !parsed.is_empty() {
            out.entry(id.to_string()).or_insert(parsed);
        }
    }
}

/// Whether `initialize` already tells a probe what `session/new` would: Grok has a saved sign-in
/// and lists its models. Without a default sign-in only `session/new` can prove the auth state.
fn grok_initialize_shows_account_and_models(init: &AcpInitializeResult) -> bool {
    let Some(meta) = &init.meta else {
        return false;
    };
    crate::health::model_field(meta.get("defaultAuthMethodId"), 80).is_some()
        && meta
            .pointer("/modelState/availableModels")
            .and_then(Value::as_array)
            .is_some_and(|models| !models.is_empty())
}

fn acp_probe_details_with_init(
    init: &AcpInitializeResult,
    session: &Value,
    usage: Option<&Value>,
    model_efforts: Option<&BTreeMap<String, Vec<String>>>,
) -> crate::health::ProbeDetails {
    let mut merged_efforts = model_efforts.cloned().unwrap_or_default();
    collect_model_efforts_from_model_state(session.get("models"), &mut merged_efforts);
    collect_model_efforts_from_model_state(
        init.meta.as_ref().and_then(|m| m.get("modelState")),
        &mut merged_efforts,
    );
    let efforts_ref = (!merged_efforts.is_empty()).then_some(&merged_efforts);
    let mut details = acp_probe_details(session, usage, efforts_ref);
    if details.models.is_empty() {
        // Fallback to `initialize._meta.modelState` / `session.models` when `configOptions` is absent.
        let model_state = session
            .get("models")
            .or_else(|| init.meta.as_ref().and_then(|m| m.get("modelState")));
        if let Some(state) = model_state {
            let current_id = state.get("currentModelId").and_then(Value::as_str);
            if let Some(available) = state.get("availableModels").and_then(Value::as_array) {
                details.models = available
                    .iter()
                    .take(64)
                    .filter_map(|entry| {
                        let id = entry.get("modelId").and_then(Value::as_str);
                        let is_default = id.is_some() && id == current_id;
                        let levels = id
                            .and_then(|id| merged_efforts.get(id))
                            .cloned()
                            .unwrap_or_default();
                        let mut model = crate::health::model_option(
                            entry, "modelId", "name", is_default, levels,
                        )?;
                        if model.default_effort.is_none() {
                            model.default_effort = crate::health::model_field(
                                entry.pointer("/_meta/reasoningEffort"),
                                80,
                            );
                        }
                        Some(model)
                    })
                    .collect();
            }
        }
    }
    details
}

fn acp_probe_details(
    session: &Value,
    usage: Option<&Value>,
    model_efforts: Option<&BTreeMap<String, Vec<String>>>,
) -> crate::health::ProbeDetails {
    use crate::health::{model_field, model_option, plan_label};
    use acr_core::harness_health::HarnessAuth;

    let options = session
        .get("configOptions")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let effort_option = options
        .iter()
        .find(|option| option.get("category").and_then(Value::as_str) == Some("thought_level"));
    let efforts = effort_option
        .and_then(|option| option.get("options"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(16)
        .filter_map(|value| model_field(value.get("value"), 80))
        .collect::<Vec<_>>();
    let session_default_effort = model_field(
        effort_option.and_then(|option| {
            option
                .get("defaultValue")
                .or_else(|| option.get("currentValue"))
        }),
        80,
    );
    let models = options
        .iter()
        .find(|option| option.get("category").and_then(Value::as_str) == Some("model"))
        .map(|model| {
            let is_default = model.get("currentValue").and_then(Value::as_str);
            model
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .flat_map(|choice| {
                    choice
                        .get("options")
                        .and_then(Value::as_array)
                        .map(Vec::as_slice)
                        .unwrap_or(std::slice::from_ref(choice))
                })
                .take(64)
                .filter_map(|choice| {
                    let value = choice.get("value").and_then(Value::as_str);
                    let current = value.is_some() && value == is_default;
                    let levels = choice
                        .get("supportedEffortLevels")
                        .and_then(Value::as_array)
                        .map(|levels| {
                            levels
                                .iter()
                                .take(16)
                                .filter_map(|level| model_field(Some(level), 80))
                                .collect()
                        })
                        .or_else(|| {
                            value
                                .and_then(|id| model_efforts.and_then(|map| map.get(id)))
                                .cloned()
                        })
                        .unwrap_or_else(|| efforts.clone());
                    let mut model = model_option(choice, "value", "name", current, levels)?;
                    if model.default_effort.is_none() {
                        if let Some(default_effort) = &session_default_effort {
                            if current || model.efforts.iter().any(|level| level == default_effort)
                            {
                                model.default_effort = Some(default_effort.clone());
                            }
                        }
                    }
                    Some(model)
                })
                .collect()
        })
        .unwrap_or_default();
    let account_label = usage
        .and_then(|value| value.get("plan"))
        .and_then(Value::as_str)
        .and_then(|plan| plan_label("Google AI", plan))
        .or_else(|| {
            model_field(session.pointer("/_meta/antigravity/tier/name"), 80)
                .map(|tier| tier.trim().to_owned())
        });
    let quota = agy_quota(usage);
    let named_account = session
        .pointer("/_meta/account")
        .or_else(|| session.get("account"))
        .or_else(|| usage.and_then(|value| value.get("account")))
        .is_some_and(|account| match account {
            Value::String(name) => !name.trim().is_empty(),
            Value::Object(fields) => !fields.is_empty(),
            _ => false,
        });
    let shows_account = named_account || account_label.is_some() || !quota.is_empty();
    crate::health::ProbeDetails {
        smart_approval: acp_smart_approval(session.get("modes").unwrap_or(&Value::Null)),
        auth: if shows_account {
            HarnessAuth::SignedIn
        } else {
            HarnessAuth::Unknown
        },
        account_label,
        quota,
        models,
        provider_usage: None,
        ..Default::default()
    }
}

fn provider_usage_from_quota(
    harness: HarnessKind,
    quota: &[acr_core::harness_health::HarnessQuotaWindow],
) -> acr_core::history::ProviderUsage {
    let mut snapshot =
        acr_core::history::ProviderUsage::empty(harness, Some("TOKEN_HISTORY_UNAVAILABLE".into()));
    snapshot.windows = quota
        .iter()
        .filter(|window| crate::provider_usage::safe_name(&window.label))
        .take(64)
        .map(|window| acr_core::history::ProviderUsageWindow {
            bucket: window.label.clone(),
            utilization: window
                .used_percent
                .map(|used| (used / 100.0).clamp(0.0, 1.0)),
            resets_at: window.resets_at,
            window_minutes: window.window_minutes,
            confidence: acr_core::ledgers::QuotaConfidence::Authoritative,
        })
        .collect();
    snapshot
}

fn apply_grok_billing_details(
    details: &mut crate::health::ProbeDetails,
    billing: Option<&Value>,
) {
    let Some(billing) = billing else {
        return;
    };
    if details.account_label.is_none() {
        details.account_label = grok_billing_account_label(billing);
    }
    let quota = grok_billing_quota(Some(billing));
    if !quota.is_empty() {
        details.quota = quota;
    }
    if details.account_label.is_some() || !details.quota.is_empty() {
        details.auth = acr_core::harness_health::HarnessAuth::SignedIn;
    }
}

fn grok_billing_account_label(billing: &Value) -> Option<String> {
    crate::health::model_field(
        billing
            .get("subscription_tier")
            .or_else(|| billing.get("subscriptionTier")),
        80,
    )
    .map(|tier| tier.trim().to_owned())
}

fn grok_billing_quota(billing: Option<&Value>) -> Vec<acr_core::harness_health::HarnessQuotaWindow> {
    use acr_core::harness_health::{HarnessQuotaWindow, QuotaGate};

    let Some(billing) = billing else {
        return Vec::new();
    };
    let Some(config) = billing.get("config").and_then(Value::as_object) else {
        return Vec::new();
    };
    let cent_val = |value: Option<&Value>| -> Option<i64> {
        let value = value?;
        value
            .get("val")
            .and_then(Value::as_i64)
            .or_else(|| value.as_i64())
    };
    let parse_ts = |value: Option<&Value>| -> Option<chrono::DateTime<Utc>> {
        value?
            .as_str()
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
            .filter(|at| at.timestamp() > 0)
            .map(|at| at.with_timezone(&Utc))
    };

    // `creditUsagePercent` is reported on a 0..=100 percentage scale (e.g. `1.0` = 1% used).
    let used_percent = config
        .get("creditUsagePercent")
        .and_then(Value::as_f64)
        .and_then(crate::health::used_percent)
        .or_else(|| {
            let used = cent_val(config.get("used"))?;
            let limit = cent_val(config.get("monthlyLimit"))?;
            (used >= 0 && limit > 0)
                .then(|| (used as f64 / limit as f64) * 100.0)
                .and_then(crate::health::used_percent)
        });

    let period = config.get("currentPeriod");
    let period_start = parse_ts(period.and_then(|p| p.get("start")))
        .or_else(|| parse_ts(config.get("billingPeriodStart")));
    let resets_at = parse_ts(period.and_then(|p| p.get("end")))
        .or_else(|| parse_ts(config.get("billingPeriodEnd")));

    if used_percent.is_none() && resets_at.is_none() {
        return Vec::new();
    }

    let span_minutes = match (period_start, resets_at) {
        (Some(start), Some(end)) if end > start => {
            u32::try_from((end - start).num_minutes())
                .ok()
                .filter(|&minutes| minutes > 0)
        }
        _ => None,
    };
    let period_type = period
        .and_then(|p| p.get("type"))
        .and_then(Value::as_str)
        .map(str::to_ascii_uppercase);
    let (label, window_minutes) = match period_type.as_deref() {
        Some(kind) if kind.contains("WEEKLY") => ("weekly".to_owned(), Some(10080)),
        Some(kind) if kind.contains("MONTHLY") => {
            ("monthly".to_owned(), span_minutes.or(Some(30 * 1440)))
        }
        _ => match span_minutes {
            Some(mins) if (6 * 1440..=8 * 1440).contains(&mins) => {
                ("weekly".to_owned(), Some(10080))
            }
            Some(mins) if (27 * 1440..=32 * 1440).contains(&mins) => {
                ("monthly".to_owned(), Some(mins))
            }
            Some(mins) if mins >= 60 => (format!("{mins}m"), Some(mins)),
            _ => ("plan".to_owned(), span_minutes),
        },
    };

    let on_demand_cap = cent_val(config.get("onDemandCap"));
    let on_demand_used = cent_val(config.get("onDemandUsed")).unwrap_or(0);
    let prepaid_balance = cent_val(config.get("prepaidBalance")).unwrap_or(0);
    let on_demand_enabled = billing
        .get("on_demand_enabled")
        .or_else(|| billing.get("onDemandEnabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let has_on_demand_headroom = match on_demand_cap {
        Some(cap) if cap > 0 => on_demand_used < cap,
        _ => on_demand_enabled,
    };
    let using_overage = prepaid_balance > 0 || has_on_demand_headroom;
    let limited = used_percent.map(|pct| pct >= 100.0);

    vec![HarnessQuotaWindow {
        label,
        used_percent,
        window_minutes,
        resets_at,
        gate: QuotaGate {
            limited,
            using_overage,
            model: None,
        },
    }]
}

fn agy_quota(usage: Option<&Value>) -> Vec<acr_core::harness_health::HarnessQuotaWindow> {
    use acr_core::harness_health::HarnessQuotaWindow;

    usage
        .and_then(|value| value.pointer("/command/data/groups"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(16)
        .flat_map(|group| {
            group
                .get("buckets")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(16)
        })
        .enumerate()
        .filter_map(|(index, bucket)| {
            let remaining = bucket
                .get("remaining_fraction")
                .and_then(Value::as_f64)
                .filter(|fraction| (0.0..=1.0).contains(fraction));
            let resets_at = bucket
                .get("reset_time")
                .and_then(Value::as_str)
                .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
                .filter(|at| at.timestamp() > 0)
                .map(|at| at.with_timezone(&Utc));
            if remaining.is_none() && resets_at.is_none() {
                return None;
            }
            let label = crate::health::model_field(bucket.get("id"), 80)
                .filter(|label| {
                    label
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
                })
                .unwrap_or_else(|| format!("window_{}", index + 1));
            let window_minutes = match bucket.get("window").and_then(Value::as_str) {
                Some("5h") => Some(300),
                Some("weekly") => Some(10080),
                _ => None,
            };
            Some(HarnessQuotaWindow {
                gate: acr_core::harness_health::QuotaGate::from_status(bucket, bucket, None),
                label,
                used_percent: remaining.map(|fraction| 100.0 * (1.0 - fraction)),
                window_minutes,
                resets_at,
            })
        })
        .take(16)
        .collect()
}

/// Maps a `session/prompt` result to the turn outcome. The ACP `StopReason` values are
/// `end_turn`, `max_tokens`, `max_turn_requests`, `refusal` and `cancelled`; hitting a limit or
/// refusing still ends the turn normally rather than failing it.
fn acp_stop_reason_outcome(val: &Value) -> TurnOutcome {
    match val.get("stopReason").and_then(Value::as_str) {
        Some(
            "end_turn" | "max_tokens" | "max_turn_requests" | "stop_sequence" | "refusal"
            | "tool_use",
        ) => TurnOutcome::Completed,
        Some("cancelled") => TurnOutcome::Cancelled,
        Some("error" | "failed") => {
            let detail = val
                .get("error")
                .and_then(|e| {
                    e.get("message")
                        .and_then(Value::as_str)
                        .or_else(|| e.as_str())
                })
                .or_else(|| val.get("message").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(acr_core::redaction::redact_sensitive_text)
                .unwrap_or_else(|| "ACP session/prompt reported error stopReason".to_string());
            TurnOutcome::Failed {
                error_message: detail,
            }
        }
        Some(other) => TurnOutcome::Failed {
            error_message: format!("ACP session/prompt returned unrecognized stopReason `{other}`"),
        },
        None => TurnOutcome::Failed {
            error_message: "ACP session/prompt response missing stopReason".to_string(),
        },
    }
}

#[cfg(test)]
mod stop_reason_tests {
    use super::*;

    #[test]
    fn every_spec_stop_reason_ends_the_turn_without_failing_it() {
        for reason in ["end_turn", "max_tokens", "max_turn_requests", "refusal"] {
            assert!(
                matches!(
                    acp_stop_reason_outcome(&json!({ "stopReason": reason })),
                    TurnOutcome::Completed
                ),
                "{reason}"
            );
        }
        assert!(matches!(
            acp_stop_reason_outcome(&json!({ "stopReason": "cancelled" })),
            TurnOutcome::Cancelled
        ));
        assert!(matches!(
            acp_stop_reason_outcome(&json!({ "stopReason": "error", "message": "busy" })),
            TurnOutcome::Failed { error_message } if error_message == "busy"
        ));
    }
}

#[cfg(test)]
mod quota_probe_tests {
    use super::*;

    #[test]
    fn a_session_alone_is_not_a_signed_in_account() {
        use acr_core::harness_health::HarnessAuth;

        let opened = json!({"sessionId":"s1","configOptions":[]});
        assert_eq!(
            acp_probe_details(&opened, None, None).auth,
            HarnessAuth::Unknown
        );
        for usage in [
            json!({}),
            json!({"plan":"mystery"}),
            json!({"command":{"data":{"groups":[]}}}),
            json!({"account":{}}),
        ] {
            assert_eq!(
                acp_probe_details(&opened, Some(&usage), None).auth,
                HarnessAuth::Unknown,
                "{usage}"
            );
        }
        for usage in [
            json!({"plan":"pro"}),
            json!({"account":{"id":"a"}}),
            json!({"command":{"data":{"groups":[{"buckets":[
                {"id":"gemini-5h","window":"5h","remaining_fraction":0.75}
            ]}]}}}),
        ] {
            assert_eq!(
                acp_probe_details(&opened, Some(&usage), None).auth,
                HarnessAuth::SignedIn,
                "{usage}"
            );
        }

        let with_agy_tier = json!({
            "sessionId": "s1",
            "configOptions": [],
            "_meta": {
                "antigravity": {
                    "tier": {
                        "name": "Google AI Pro",
                        "id": "g1-pro-tier",
                        "upgradeUri": "https://antigravity.google/g1-upgrade"
                    }
                }
            }
        });
        let details = acp_probe_details(&with_agy_tier, None, None);
        assert_eq!(details.auth, HarnessAuth::SignedIn);
        assert_eq!(details.account_label.as_deref(), Some("Google AI Pro"));
    }

    #[test]
    fn non_default_acp_models_receive_cli_effort_levels() {
        let opened = json!({
            "sessionId": "s1",
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "currentValue": "gemini-4-neon",
                    "options": [
                        { "value": "gemini-4-neon", "name": "Gemini 4 Neon" },
                        { "value": "gemini-4-hydrogen", "name": "Gemini 4 Hydrogen" },
                        { "value": "gemini-4-carbon", "name": "Gemini 4 Carbon" },
                        { "value": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)" }
                    ]
                },
                {
                    "id": "thinking",
                    "category": "thought_level",
                    "currentValue": "high",
                    "options": [
                        { "value": "low", "name": "Low" },
                        { "value": "medium", "name": "Medium" },
                        { "value": "high", "name": "High" },
                        { "value": "xhigh", "name": "XHigh" }
                    ]
                }
            ]
        });

        let mut catalog = BTreeMap::new();
        catalog.insert(
            "gemini-4-neon".into(),
            vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
        );
        catalog.insert(
            "gemini-4-hydrogen".into(),
            vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
        );
        catalog.insert(
            "gemini-4-carbon".into(),
            vec!["low".into(), "medium".into(), "high".into()],
        );
        catalog.insert("gemini-pro-orchestrator-neon".into(), Vec::new());

        let with_catalog = acp_probe_details(&opened, None, Some(&catalog));
        let hydrogen = with_catalog
            .models
            .iter()
            .find(|m| m.id == "gemini-4-hydrogen")
            .unwrap();
        assert_eq!(hydrogen.efforts, vec!["low", "medium", "high", "xhigh"]);
        assert_eq!(hydrogen.default_effort.as_deref(), Some("high"));

        let carbon = with_catalog
            .models
            .iter()
            .find(|m| m.id == "gemini-4-carbon")
            .unwrap();
        assert_eq!(carbon.efforts, vec!["low", "medium", "high"]);

        let orch = with_catalog
            .models
            .iter()
            .find(|m| m.id == "gemini-pro-orchestrator-neon")
            .unwrap();
        assert!(orch.efforts.is_empty());
        assert_eq!(orch.default_effort, None);

        // Without external catalog, non-default models still inherit session thought_level options.
        let fallback = acp_probe_details(&opened, None, None);
        let fallback_hydrogen = fallback
            .models
            .iter()
            .find(|m| m.id == "gemini-4-hydrogen")
            .unwrap();
        assert_eq!(
            fallback_hydrogen.efforts,
            vec!["low", "medium", "high", "xhigh"]
        );
    }

    #[test]
    fn agy_usage_windows_use_remaining_fraction_and_ignore_placeholder_resets() {
        let usage = json!({"num_turns":0,"command":{"data":{"groups":[{"buckets":[
            {"id":"gemini-5h","window":"5h","remaining_fraction":0.75,"reset_time":"2026-12-03T12:00:00Z"},
            {"id":"3p-weekly","window":"weekly","remaining_fraction":1.0,"reset_time":"1970-01-01T00:00:00Z"},
            {"id":"unknown","remaining_fraction":2.0}
        ]}]}}});
        let quota = agy_quota(Some(&usage));
        assert_eq!(quota.len(), 2);
        assert_eq!(
            (
                quota[0].label.as_str(),
                quota[0].used_percent,
                quota[0].window_minutes
            ),
            ("gemini-5h", Some(25.0), Some(300))
        );
        assert!(quota[0].resets_at.is_some());
        assert_eq!(
            (
                quota[1].used_percent,
                quota[1].window_minutes,
                quota[1].resets_at
            ),
            (Some(0.0), Some(10080), None)
        );
    }

    #[test]
    fn grok_billing_parses_weekly_monthly_overage_and_empty_payloads() {
        use acr_core::harness_health::HarnessAuth;

        let weekly = json!({
            "config": {
                "creditUsagePercent": 1.0,
                "currentPeriod": {
                    "type": "USAGE_PERIOD_TYPE_WEEKLY",
                    "start": "2026-12-23T22:54:29.423882+00:00",
                    "end": "2026-12-30T22:54:29.423882+00:00"
                },
                "onDemandCap": { "val": 0 },
                "onDemandUsed": { "val": 0 },
                "prepaidBalance": { "val": 0 },
                "isUnifiedBillingUser": true,
                "billingPeriodStart": "2026-12-23T22:54:29.423882+00:00",
                "billingPeriodEnd": "2026-12-30T22:54:29.423882+00:00"
            },
            "subscription_tier": "SuperGrok Lite"
        });
        let mut details = crate::health::ProbeDetails::default();
        apply_grok_billing_details(&mut details, Some(&weekly));
        assert_eq!(details.auth, HarnessAuth::SignedIn);
        assert_eq!(details.account_label.as_deref(), Some("SuperGrok Lite"));
        assert_eq!(details.quota.len(), 1);
        assert_eq!(details.quota[0].label, "weekly");
        assert_eq!(details.quota[0].used_percent, Some(1.0));
        assert_eq!(details.quota[0].window_minutes, Some(10080));
        assert!(details.quota[0].resets_at.is_some());
        assert_eq!(details.quota[0].gate.limited, Some(false));
        assert!(!details.quota[0].gate.using_overage);
        assert!(!details.quota[0].gate.blocked());

        let provider = provider_usage_from_quota(HarnessKind::Grok, &details.quota);
        assert_eq!(provider.harness, HarnessKind::Grok);
        assert_eq!(provider.windows.len(), 1);
        assert_eq!(provider.windows[0].bucket, "weekly");
        assert_eq!(provider.windows[0].utilization, Some(0.01));

        // 100% used without overage blocks; with prepaid or on-demand headroom it does not.
        let exhausted = json!({
            "config": {
                "creditUsagePercent": 100.0,
                "currentPeriod": {
                    "type": "USAGE_PERIOD_TYPE_WEEKLY",
                    "start": "2026-12-23T00:00:00Z",
                    "end": "2026-12-30T00:00:00Z"
                },
                "onDemandCap": { "val": 0 },
                "onDemandUsed": { "val": 0 },
                "prepaidBalance": { "val": 0 }
            }
        });
        let exhausted_q = grok_billing_quota(Some(&exhausted));
        assert!(exhausted_q[0].gate.blocked());

        let with_prepaid = json!({
            "config": {
                "creditUsagePercent": 100.0,
                "currentPeriod": {
                    "type": "USAGE_PERIOD_TYPE_WEEKLY",
                    "start": "2026-12-23T00:00:00Z",
                    "end": "2026-12-30T00:00:00Z"
                },
                "prepaidBalance": { "val": 1200 }
            }
        });
        assert!(!grok_billing_quota(Some(&with_prepaid))[0].gate.blocked());

        let cap_hit = json!({
            "config": {
                "creditUsagePercent": 100.0,
                "currentPeriod": {
                    "type": "USAGE_PERIOD_TYPE_WEEKLY",
                    "start": "2026-12-23T00:00:00Z",
                    "end": "2026-12-30T00:00:00Z"
                },
                "onDemandCap": { "val": 5000 },
                "onDemandUsed": { "val": 5000 },
                "prepaidBalance": { "val": 0 }
            },
            "on_demand_enabled": true
        });
        assert!(grok_billing_quota(Some(&cap_hit))[0].gate.blocked());

        // Monthly fallback using cents (`used` / `monthlyLimit`) when `creditUsagePercent` is absent.
        let monthly = json!({
            "config": {
                "used": { "val": 1500 },
                "monthlyLimit": { "val": 6000 },
                "currentPeriod": {
                    "type": "USAGE_PERIOD_TYPE_MONTHLY",
                    "start": "2026-12-01T00:00:00Z",
                    "end": "2027-01-01T00:00:00Z"
                }
            }
        });
        let monthly_q = grok_billing_quota(Some(&monthly));
        assert_eq!(monthly_q.len(), 1);
        assert_eq!(monthly_q[0].label, "monthly");
        assert_eq!(monthly_q[0].used_percent, Some(25.0));
        assert_eq!(monthly_q[0].window_minutes, Some(31 * 1440));
        assert!(!monthly_q[0].gate.blocked());

        // Empty/unknown billing payloads never fake quota or SignedIn.
        for empty in [json!({}), json!({"config": {}}), json!({"config": {"creditUsagePercent": -5.0}})] {
            let mut probe = crate::health::ProbeDetails::default();
            apply_grok_billing_details(&mut probe, Some(&empty));
            assert_eq!(probe.auth, HarnessAuth::Unknown, "{empty}");
            assert!(probe.quota.is_empty(), "{empty}");
        }
    }
}

fn acp_attachment_capabilities(
    init: &wire::AcpInitializeResult,
) -> acr_core::attachments::AcpAttachmentCapabilities {
    acr_core::attachments::AcpAttachmentCapabilities {
        image: init.prompt_capability("image"),
        audio: init.prompt_capability("audio"),
        embedded: init.prompt_capability("embeddedContext")
            || init.prompt_capability("embedded_context"),
        links: init.prompt_capability("resourceLink") || init.prompt_capability("resource_link"),
    }
}

fn attachment_uri(path: &std::path::Path) -> String {
    let path = path.to_string_lossy().replace('\\', "/");
    let (prefix, path) = if let Some(unc) = path.strip_prefix("//?/UNC/").or_else(|| {
        path.strip_prefix("//")
            .filter(|path| !path.starts_with("?/"))
    }) {
        ("file://", unc)
    } else {
        let path = path.strip_prefix("//?/").unwrap_or(&path);
        (
            if path.starts_with('/') {
                "file://"
            } else {
                "file:///"
            },
            path,
        )
    };
    let mut uri = prefix.to_owned();
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/' | b':') {
            uri.push(char::from(byte));
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut uri, "%{byte:02X}");
        }
    }
    uri
}

fn acp_attachment_blocks(
    text: &mut String,
    files: &[crate::PromptFile],
    caps: acr_core::attachments::AcpAttachmentCapabilities,
) -> DriverResult<Vec<Value>> {
    use acr_core::attachments::{HandedOver, FILE_LIMIT};
    use acr_core::policy::AttachmentKind;
    use base64::Engine as _;

    let mut blocks = Vec::new();
    for attachment in files {
        let file = &attachment.file;
        if attachment.handed_over != HandedOver::Native {
            crate::trait_def::append_attachment_path(text, attachment);
            continue;
        }
        let mime = file.mime.as_str();
        let uri = attachment_uri(&attachment.path);
        let native_type = match file.kind {
            AttachmentKind::Image if caps.image => Some("image"),
            AttachmentKind::Audio if caps.audio => Some("audio"),
            AttachmentKind::Video | AttachmentKind::Pdf | AttachmentKind::Text if caps.embedded => {
                Some("resource")
            }
            _ => None,
        };
        if let Some(kind) = native_type {
            let bytes = acr_core::artifact_fs::read_no_follow_bounded(&attachment.path, FILE_LIMIT)
                .map_err(|error| {
                    tracing::warn!(%error, "staged attachment could not be read");
                    DriverError::VerificationFailed("staged attachment could not be read".into())
                })?;
            if bytes.len() as u64 != file.size_bytes {
                return Err(DriverError::VerificationFailed(
                    "staged attachment size changed".into(),
                ));
            }
            let data = base64::engine::general_purpose::STANDARD.encode(bytes);
            blocks.push(if kind == "resource" {
                json!({"type": "resource", "resource": {"uri": uri, "mimeType": mime, "blob": data}})
            } else {
                json!({"type": kind, "mimeType": mime, "data": data})
            });
        } else if caps.links {
            blocks.push(
                json!({"type": "resource_link", "uri": uri, "name": file.name, "mimeType": mime}),
            );
        } else {
            crate::trait_def::append_attachment_path(text, attachment);
        }
    }
    Ok(blocks)
}

#[cfg(test)]
mod attachment_frame_tests {
    use super::*;
    use crate::trait_def::attachment_fixture::TempDir;
    use acr_core::attachments::{AcpAttachmentCapabilities, HandedOver};

    #[test]
    fn acp_negotiates_exact_native_and_fallback_blocks() {
        let dir = TempDir::create();
        let files = [
            dir.file("one.gif", b"GIF89a", HandedOver::Native),
            dir.file("sound.wav", b"RIFF\0\0\0\0WAVE", HandedOver::Native),
            dir.file("report.pdf", b"%PDF-1.5", HandedOver::Native),
            dir.file("notes.txt", b"notes", HandedOver::Path),
        ];
        let caps = AcpAttachmentCapabilities {
            image: true,
            audio: true,
            embedded: true,
            links: false,
        };
        let mut text = String::new();
        let blocks = acp_attachment_blocks(&mut text, &files, caps).unwrap();
        assert_eq!(
            blocks,
            [
                json!({"type":"image","mimeType":"image/gif","data":"R0lGODlh"}),
                json!({"type":"audio","mimeType":"audio/wav","data":"UklGRgAAAABXQVZF"}),
                json!({"type":"resource","resource":{"uri":attachment_uri(&files[2].path),
                "mimeType":"application/pdf","blob":"JVBERi0xLjU="}}),
            ]
        );
        assert_eq!(
            text,
            format!(
                "\nAttachment: notes.txt, text/plain, {}",
                files[3].path.display()
            )
        );
        let mut text = String::new();
        assert_eq!(
            acp_attachment_blocks(
                &mut text,
                &files[..1],
                AcpAttachmentCapabilities {
                    links: true,
                    ..Default::default()
                }
            )
            .unwrap(),
            [
                json!({"type":"resource_link","uri":attachment_uri(&files[0].path),
            "name":"one.gif","mimeType":"image/gif"})
            ]
        );
        assert!(text.is_empty());
        let blocks =
            acp_attachment_blocks(&mut text, &files[..1], AcpAttachmentCapabilities::default())
                .unwrap();
        assert!(blocks.is_empty());
        assert_eq!(
            text,
            format!(
                "\nAttachment: one.gif, image/gif, {}",
                files[0].path.display()
            )
        );
    }
}

#[cfg(test)]
#[test]
fn resource_link_uris_keep_unc_authority() {
    assert_eq!(
        attachment_uri(std::path::Path::new(r"\\?\UNC\server\share\a b")),
        "file://server/share/a%20b"
    );
    assert_eq!(
        attachment_uri(std::path::Path::new(r"\\?\C:\files\a b")),
        "file:///C:/files/a%20b"
    );
}

#[cfg(test)]
mod acp_fork_tests {
    use super::*;
    use crate::protocol::ResumeBinding;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[test]
    fn acp_initialize_result_supports_fork() {
        let with_fork: AcpInitializeResult = serde_json::from_value(json!({
            "protocolVersion": 1,
            "agentCapabilities": {
                "sessionCapabilities": {
                    "resume": {},
                    "fork": {}
                }
            }
        }))
        .unwrap();
        assert!(with_fork.supports_fork());

        let without_fork: AcpInitializeResult = serde_json::from_value(json!({
            "protocolVersion": 1,
            "agentCapabilities": {
                "sessionCapabilities": {
                    "resume": {}
                }
            }
        }))
        .unwrap();
        assert!(!without_fork.supports_fork());
    }

    async fn run_acp_fork_bootstrap(
        advertises_fork: bool,
        fail_fork_rpc: bool,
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
                    "initialize" => {
                        let caps = if advertises_fork {
                            json!({ "sessionCapabilities": { "resume": {}, "fork": {} } })
                        } else {
                            json!({ "sessionCapabilities": { "resume": {} } })
                        };
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.26" },
                                "agentCapabilities": caps
                            }
                        })
                    }
                    "session/fork" => {
                        assert_eq!(
                            frame.pointer("/params/sessionId").and_then(Value::as_str),
                            Some("acp-src-1")
                        );
                        if fail_fork_rpc {
                            json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32601, "message": "Method not found" }
                            })
                        } else {
                            json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "sessionId": "acp-forked-2",
                                    "configOptions": [],
                                    "modes": {}
                                }
                            })
                        }
                    }
                    "session/new" => {
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": "acp-new-3",
                                "configOptions": [],
                                "modes": {}
                            }
                        })
                    }
                    _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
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
            connection_id: "conn-acp-fork".into(),
            seat_id: "seat-acp-fork".into(),
            harness: HarnessKind::Acp,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/acp-fork-worktree".into(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            resume_binding: Some(ResumeBinding {
                claude_fork: None,
                harness_session_id: "acp-src-1".into(),
                canonical_cwd: "/tmp/acp-fork".into(),
                trust_profile: acr_core::domain::TrustProfile::UserTrusted,
                fork_session: true,
            }),
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 44200,
            env_allowlist: BTreeMap::new(),
        };
        let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Antigravity)
            .spawn_with_duplex(req, "1.5.26".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn acp fork duplex");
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
    async fn acp_session_fork_binds_new_session_id() {
        let (fence, seen, bound_sid, fell_back) = run_acp_fork_bootstrap(true, false).await;
        assert!(seen.iter().any(|m| m == "session/fork"));
        assert!(!seen.iter().any(|m| m == "session/resume"));
        assert!(!seen.iter().any(|m| m == "session/new"));
        assert_eq!(fence.harness_session_id.as_deref(), Some("acp-forked-2"));
        assert_eq!(bound_sid.as_deref(), Some("acp-forked-2"));
        assert!(!fell_back);
    }

    #[tokio::test]
    async fn acp_session_fork_falls_back_to_session_new_on_rpc_error_or_unsupported() {
        let (fence_err, seen_err, bound_err, fell_back_err) =
            run_acp_fork_bootstrap(true, true).await;
        assert!(seen_err.iter().any(|m| m == "session/fork"));
        assert!(seen_err.iter().any(|m| m == "session/new"));
        assert_eq!(fence_err.harness_session_id.as_deref(), Some("acp-new-3"));
        assert_eq!(bound_err.as_deref(), Some("acp-new-3"));
        assert!(fell_back_err);

        let (fence_unsup, seen_unsup, bound_unsup, fell_back_unsup) =
            run_acp_fork_bootstrap(false, false).await;
        assert!(!seen_unsup.iter().any(|m| m == "session/fork"));
        assert!(seen_unsup.iter().any(|m| m == "session/new"));
        assert_eq!(fence_unsup.harness_session_id.as_deref(), Some("acp-new-3"));
        assert_eq!(bound_unsup.as_deref(), Some("acp-new-3"));
        assert!(fell_back_unsup);
    }

    async fn spawn_acp_steer_test_session(
        server_mode: &'static str,
    ) -> (
        Box<dyn DriverSession>,
        DriverEventChannels,
        tokio::task::JoinHandle<()>,
    ) {
        let (client_out, server_in) = tokio::io::duplex(65536);
        let (server_out, client_in) = tokio::io::duplex(65536);
        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_out).lines();
            let mut writer = server_in;
            let mut first_prompt_id: Option<Value> = None;
            while let Ok(Some(line)) = reader.next_line().await {
                let frame: Value = serde_json::from_str(&line).unwrap();
                let Some(method) = frame.get("method").and_then(Value::as_str) else {
                    continue;
                };
                let Some(id) = frame.get("id").cloned() else {
                    continue;
                };
                match method {
                    "initialize" => {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.27" },
                                "agentCapabilities": {
                                    "sessionCapabilities": { "resume": {} }
                                }
                            }
                        });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/new" => {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": "acp-steer-1",
                                "configOptions": [],
                                "modes": {}
                            }
                        });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/prompt" => {
                        if first_prompt_id.is_none() {
                            first_prompt_id = Some(id);
                            continue;
                        }
                        let lead_id = first_prompt_id.take().unwrap();
                        if server_mode == "handoff" {
                            // Real `agy` behavior: immediately resolve the older prompt RPC
                            // with `end_turn` and continue executing under the newer steer RPC.
                            let lead_reply = json!({
                                "jsonrpc": "2.0",
                                "id": lead_id,
                                "result": { "stopReason": "end_turn" }
                            });
                            writer
                                .write_all(format!("{lead_reply}\n").as_bytes())
                                .await
                                .unwrap();
                            writer.flush().await.unwrap();

                            tokio::time::sleep(Duration::from_millis(350)).await;
                            let steer_reply = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "stopReason": "end_turn" }
                            });
                            writer
                                .write_all(format!("{steer_reply}\n").as_bytes())
                                .await
                                .unwrap();
                            writer.flush().await.unwrap();
                        } else if server_mode == "delayed_reject" {
                            // Delay rejection past the old 250ms window while keeping lead alive.
                            tokio::time::sleep(Duration::from_millis(350)).await;
                            let err_reply = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32000, "message": "busy after delay" }
                            });
                            writer
                                .write_all(format!("{err_reply}\n").as_bytes())
                                .await
                                .unwrap();
                            writer.flush().await.unwrap();

                            tokio::time::sleep(Duration::from_millis(120)).await;
                            let lead_reply = json!({
                                "jsonrpc": "2.0",
                                "id": lead_id,
                                "result": { "stopReason": "end_turn" }
                            });
                            writer
                                .write_all(format!("{lead_reply}\n").as_bytes())
                                .await
                                .unwrap();
                            writer.flush().await.unwrap();
                        } else if server_mode == "failed_stop_reason" {
                            // Reject steer via failed stopReason rather than JSON-RPC error.
                            let err_reply = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "stopReason": "error", "message": "session busy" }
                            });
                            writer
                                .write_all(format!("{err_reply}\n").as_bytes())
                                .await
                                .unwrap();
                            writer.flush().await.unwrap();

                            tokio::time::sleep(Duration::from_millis(120)).await;
                            let lead_reply = json!({
                                "jsonrpc": "2.0",
                                "id": lead_id,
                                "result": { "stopReason": "end_turn" }
                            });
                            writer
                                .write_all(format!("{lead_reply}\n").as_bytes())
                                .await
                                .unwrap();
                            writer.flush().await.unwrap();
                        } else {
                            // Reject concurrent steer RPC immediately while keeping lead alive.
                            let err_reply = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32000, "message": "busy" }
                            });
                            writer
                                .write_all(format!("{err_reply}\n").as_bytes())
                                .await
                                .unwrap();
                            writer.flush().await.unwrap();

                            tokio::time::sleep(Duration::from_millis(120)).await;
                            let lead_reply = json!({
                                "jsonrpc": "2.0",
                                "id": lead_id,
                                "result": { "stopReason": "end_turn" }
                            });
                            writer
                                .write_all(format!("{lead_reply}\n").as_bytes())
                                .await
                                .unwrap();
                            writer.flush().await.unwrap();
                        }
                    }
                    _ => {
                        let reply = json!({ "jsonrpc": "2.0", "id": id, "result": {} });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                }
            }
        });

        let req = DriverLaunchRequest {
            connection_id: "conn-acp-steer".into(),
            seat_id: "seat-acp-steer".into(),
            harness: HarnessKind::Acp,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/acp-steer".into(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 44210,
            env_allowlist: BTreeMap::new(),
        };
        let (session, channels) = GenericAcpDriver::new(AcpVendor::Antigravity)
            .spawn_with_duplex(req, "1.5.27".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn acp steer duplex");
        (session, channels, server)
    }

    #[tokio::test]
    async fn acp_steer_handoff_keeps_turn_open_until_steer_rpc_settles() {
        let (session, mut channels, server) = spawn_acp_steer_test_session("handoff").await;
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-1".into(),
                    prompt_text: "initial task".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start turn");

        let steer_started = tokio::time::Instant::now();
        session
            .send_queued_steer(
                &fence,
                DriverRequest::SteerTurn {
                    client_request_id: "steer-1".into(),
                    expected_turn_id: "turn-1".into(),
                    input_text: "change course".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
            )
            .await
            .expect("steer should confirm promptly on handoff");
        assert!(
            steer_started.elapsed() < Duration::from_millis(250),
            "steer should confirm on handoff instead of blocking for the whole turn"
        );

        // Drain events for 150ms: the old RPC already returned `end_turn`, so NO TurnTerminal
        // may be emitted yet while the steer RPC is still executing.
        let early_deadline = tokio::time::Instant::now() + Duration::from_millis(150);
        while let Ok(Some(ev)) =
            tokio::time::timeout_at(early_deadline, channels.control.recv()).await
        {
            assert!(
                !matches!(ev.event, DriverEvent::TurnTerminal { .. }),
                "premature TurnTerminal emitted during steer handoff: {:?}",
                ev.event
            );
        }

        // Once the steer RPC finishes (~350ms total), exactly one TurnTerminal(Completed) arrives.
        let mut terminal = None;
        let final_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while let Ok(Some(ev)) =
            tokio::time::timeout_at(final_deadline, channels.control.recv()).await
        {
            if let DriverEvent::TurnTerminal { turn_id, outcome } = ev.event {
                terminal = Some((turn_id, outcome));
                break;
            }
        }
        assert_eq!(terminal, Some(("turn-1".into(), TurnOutcome::Completed)));

        drop(session);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn acp_steer_immediate_rpc_error_preserves_running_lead_turn() {
        let (session, mut channels, server) = spawn_acp_steer_test_session("reject").await;
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-2".into(),
                    prompt_text: "initial task".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start turn");

        let steer_res = session
            .send_queued_steer(
                &fence,
                DriverRequest::SteerTurn {
                    client_request_id: "steer-2".into(),
                    expected_turn_id: "turn-2".into(),
                    input_text: "change course".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
            )
            .await;
        assert!(
            steer_res.is_err(),
            "busy RPC error must propagate to caller"
        );

        let mut terminal = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, channels.control.recv()).await {
            if let DriverEvent::TurnTerminal { turn_id, outcome } = ev.event {
                terminal = Some((turn_id, outcome));
                break;
            }
        }
        assert_eq!(terminal, Some(("turn-2".into(), TurnOutcome::Completed)));

        drop(session);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn acp_steer_delayed_rejection_past_250ms_is_not_silently_dropped() {
        let (session, mut channels, server) = spawn_acp_steer_test_session("delayed_reject").await;
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-3".into(),
                    prompt_text: "initial task".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start turn");

        let steer_res = session
            .send_queued_steer(
                &fence,
                DriverRequest::SteerTurn {
                    client_request_id: "steer-3".into(),
                    expected_turn_id: "turn-3".into(),
                    input_text: "change course".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
            )
            .await;
        assert!(
            steer_res.is_err(),
            "delayed steer rejection after 350ms must propagate instead of silently succeeding"
        );

        let mut terminal = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, channels.control.recv()).await {
            if let DriverEvent::TurnTerminal { turn_id, outcome } = ev.event {
                terminal = Some((turn_id, outcome));
                break;
            }
        }
        assert_eq!(terminal, Some(("turn-3".into(), TurnOutcome::Completed)));

        drop(session);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn acp_steer_failed_stop_reason_propagates_error_and_preserves_running_turn() {
        let (session, mut channels, server) =
            spawn_acp_steer_test_session("failed_stop_reason").await;
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-4".into(),
                    prompt_text: "initial task".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start turn");

        let steer_res = session
            .send_queued_steer(
                &fence,
                DriverRequest::SteerTurn {
                    client_request_id: "steer-4".into(),
                    expected_turn_id: "turn-4".into(),
                    input_text: "change course".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
            )
            .await;
        assert!(
            matches!(steer_res, Err(DriverError::Protocol(ref msg)) if msg.contains("session busy")),
            "failed stopReason on steer must return error, got {steer_res:?}"
        );

        let mut terminal = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, channels.control.recv()).await {
            if let DriverEvent::TurnTerminal { turn_id, outcome } = ev.event {
                terminal = Some((turn_id, outcome));
                break;
            }
        }
        assert_eq!(terminal, Some(("turn-4".into(), TurnOutcome::Completed)));

        drop(session);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn acp_steer_rejection_after_caller_timeout_does_not_fault_active_turn() {
        let (session, mut channels, server) = spawn_acp_steer_test_session("delayed_reject").await;
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-5".into(),
                    prompt_text: "initial task".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start turn");

        // Caller times out before the 350ms rejection arrives, dropping `early_reject_rx`.
        let timed = tokio::time::timeout(
            Duration::from_millis(50),
            session.send_queued_steer(
                &fence,
                DriverRequest::SteerTurn {
                    client_request_id: "steer-5".into(),
                    expected_turn_id: "turn-5".into(),
                    input_text: "change course".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
                &[],
            ),
        )
        .await;
        assert!(timed.is_err(), "caller should time out before 350ms reject");

        // The late rejection must NOT emit TransportFaulted; the active turn must still finish cleanly.
        let mut terminal = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, channels.control.recv()).await {
            assert!(
                !matches!(ev.event, DriverEvent::TransportFaulted { .. }),
                "late steer rejection must not fault the healthy active turn: {:?}",
                ev.event
            );
            if let DriverEvent::TurnTerminal { turn_id, outcome } = ev.event {
                terminal = Some((turn_id, outcome));
                break;
            }
        }
        assert_eq!(terminal, Some(("turn-5".into(), TurnOutcome::Completed)));

        drop(session);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn lead_prompt_idle_timeout_resets_on_streaming_activity() {
        let (tx, rx) = tokio::sync::oneshot::channel::<DriverResult<Value>>();
        let (activity_tx, activity_rx) = watch::channel(0u64);
        let feeder = tokio::spawn(async move {
            for _ in 0..4 {
                tokio::time::sleep(Duration::from_millis(35)).await;
                activity_tx.send_modify(|n| *n = n.wrapping_add(1));
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
            let _ = tx.send(Ok(json!({ "stopReason": "end_turn" })));
        });
        // Total elapsed (~165ms) exceeds the 80ms idle window, but periodic activity keeps it alive.
        let res = wait_for_lead_prompt(rx, activity_rx, Duration::from_millis(80), || async {
            false
        })
        .await;
        feeder.await.unwrap();
        let val = res.expect("active stream must not time out").unwrap().unwrap();
        assert_eq!(val["stopReason"], "end_turn");
    }

    #[tokio::test]
    async fn lead_prompt_idle_timeout_waits_for_pending_approval() {
        let (tx, rx) = tokio::sync::oneshot::channel::<DriverResult<Value>>();
        let (_activity_tx, activity_rx) = watch::channel(0u64);
        let waiting_for_human = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let flag = Arc::clone(&waiting_for_human);
        let resolver = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(130)).await;
            flag.store(false, Ordering::SeqCst);
            let _ = tx.send(Ok(json!({ "stopReason": "end_turn" })));
        });
        let flag_check = Arc::clone(&waiting_for_human);
        let res = wait_for_lead_prompt(rx, activity_rx, Duration::from_millis(50), move || {
            let flag_check = Arc::clone(&flag_check);
            async move { flag_check.load(Ordering::SeqCst) }
        })
        .await;
        resolver.await.unwrap();
        let val = res
            .expect("pending human approval must keep turn alive")
            .unwrap()
            .unwrap();
        assert_eq!(val["stopReason"], "end_turn");
    }

    #[tokio::test]
    async fn lead_prompt_idle_timeout_fires_when_truly_silent() {
        let (_tx, rx) = tokio::sync::oneshot::channel::<DriverResult<Value>>();
        let (_activity_tx, activity_rx) = watch::channel(0u64);
        let res = wait_for_lead_prompt(rx, activity_rx, Duration::from_millis(50), || async {
            false
        })
        .await;
        assert!(res.is_err(), "silent stalled turn must time out");
    }

    #[tokio::test]
    async fn acp_turn_terminal_flushes_preceding_usage_update_context_metrics() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let (client_in, server_in) = tokio::io::duplex(65_536);
        let (server_out, client_out) = tokio::io::duplex(65_536);
        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in);
            let mut writer = server_out;
            let mut line = String::new();
            loop {
                line.clear();
                if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                let Ok(frame) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
                let id = frame.get("id").cloned().unwrap_or(Value::Null);
                match method {
                    "initialize" => {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.30" },
                                "agentCapabilities": { "sessionCapabilities": { "resume": {} } }
                            }
                        });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/new" => {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "sessionId": "sess-ctx-order", "configOptions": [] }
                        });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/prompt" => {
                        // Emit `usage_update` and `end_turn` back-to-back in a single write,
                        // matching Antigravity's real wire timing (~2ms apart).
                        let usage_frame = json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": "sess-ctx-order",
                                "update": {
                                    "sessionUpdate": "usage_update",
                                    "used": 14522,
                                    "size": 1048576
                                }
                            }
                        });
                        let done_frame = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "stopReason": "end_turn",
                                "usage": { "inputTokens": 3109, "outputTokens": 709 }
                            }
                        });
                        writer
                            .write_all(format!("{usage_frame}\n{done_frame}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    _ => {
                        let reply = json!({ "jsonrpc": "2.0", "id": id, "result": {} });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                }
            }
        });

        let req = DriverLaunchRequest {
            connection_id: "conn-acp-ctx".into(),
            seat_id: "seat-acp-ctx".into(),
            harness: HarnessKind::Acp,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/acp-ctx".into(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 44220,
            env_allowlist: BTreeMap::new(),
        };
        let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Antigravity)
            .spawn_with_duplex(req, "1.5.30".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn acp context ordering duplex");
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-ctx-1".into(),
                    prompt_text: "hello".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start turn");

        let mut saw_context_before_terminal = false;
        let mut saw_terminal = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, channels.control.recv()).await {
            match ev.event {
                DriverEvent::ContextMetricsUpdated { metrics } => {
                    assert!(
                        !saw_terminal,
                        "ContextMetricsUpdated must arrive before TurnTerminal"
                    );
                    assert_eq!(metrics.context_tokens_used, 14522);
                    assert_eq!(metrics.context_window_limit, 1048576);
                    saw_context_before_terminal = true;
                }
                DriverEvent::TurnTerminal { turn_id, outcome } => {
                    assert_eq!(turn_id, "turn-ctx-1");
                    assert_eq!(outcome, TurnOutcome::Completed);
                    saw_terminal = true;
                    break;
                }
                _ => {}
            }
        }
        assert!(
            saw_context_before_terminal,
            "ContextMetricsUpdated must be delivered before TurnTerminal"
        );
        assert!(saw_terminal, "TurnTerminal must be delivered");

        drop(session);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn acp_turn_terminal_preserves_order_after_backpressure_exceeding_two_seconds() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let (client_in, server_in) = tokio::io::duplex(262_144);
        let (server_out, client_out) = tokio::io::duplex(262_144);
        let (sent_tx, sent_rx) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in);
            let mut writer = server_out;
            let mut line = String::new();
            let mut sent_tx = Some(sent_tx);
            loop {
                line.clear();
                if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                let Ok(frame) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
                let id = frame.get("id").cloned().unwrap_or(Value::Null);
                match method {
                    "initialize" => {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.30" },
                                "agentCapabilities": { "sessionCapabilities": { "resume": {} } }
                            }
                        });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/new" => {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "sessionId": "sess-backpressure", "configOptions": [] }
                        });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/prompt" => {
                        // Overflow `control_tx` (cap 128) with earlier control events so the
                        // publisher task blocks on a control frame ahead of the final usage_update.
                        let mut payload = String::new();
                        for seq in 1u64..=265 {
                            let filler = json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": "sess-backpressure",
                                    "update": {
                                        "sessionUpdate": "usage_update",
                                        "used": seq,
                                        "size": 1048576
                                    }
                                }
                            });
                            payload.push_str(&filler.to_string());
                            payload.push('\n');
                        }
                        let final_usage = json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": "sess-backpressure",
                                "update": {
                                    "sessionUpdate": "usage_update",
                                    "used": 99_999,
                                    "size": 1048576
                                }
                            }
                        });
                        let done_frame = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "stopReason": "end_turn",
                                "usage": { "inputTokens": 4096, "outputTokens": 512 }
                            }
                        });
                        payload.push_str(&final_usage.to_string());
                        payload.push('\n');
                        payload.push_str(&done_frame.to_string());
                        payload.push('\n');
                        writer.write_all(payload.as_bytes()).await.unwrap();
                        writer.flush().await.unwrap();
                        if let Some(tx) = sent_tx.take() {
                            let _ = tx.send(());
                        }
                    }
                    _ => {
                        let reply = json!({ "jsonrpc": "2.0", "id": id, "result": {} });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                }
            }
        });

        let req = DriverLaunchRequest {
            connection_id: "conn-acp-bp".into(),
            seat_id: "seat-acp-bp".into(),
            harness: HarnessKind::Acp,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/acp-bp".into(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 44221,
            env_allowlist: BTreeMap::new(),
        };
        let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Antigravity)
            .spawn_with_duplex(req, "1.5.30".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn acp backpressure duplex");
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-bp-1".into(),
                    prompt_text: "backpressure".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start turn");

        sent_rx.await.expect("server wrote backpressure burst");
        // Pause consumption longer than the old 2s barrier timeout, but under the 5s single
        // control emit timeout, then resume draining.
        tokio::time::sleep(Duration::from_millis(2300)).await;

        let mut saw_final_usage_before_terminal = false;
        let mut saw_terminal = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, channels.control.recv()).await {
            match ev.event {
                DriverEvent::ContextMetricsUpdated { metrics }
                    if metrics.context_tokens_used == 99_999 =>
                {
                    assert!(
                        !saw_terminal,
                        "final usage_update must still arrive before TurnTerminal after backpressure"
                    );
                    saw_final_usage_before_terminal = true;
                }
                DriverEvent::TurnTerminal { turn_id, outcome } => {
                    assert_eq!(turn_id, "turn-bp-1");
                    assert_eq!(outcome, TurnOutcome::Completed);
                    saw_terminal = true;
                    break;
                }
                _ => {}
            }
        }
        assert!(
            saw_final_usage_before_terminal,
            "final ContextMetricsUpdated must arrive before TurnTerminal"
        );
        assert!(saw_terminal, "TurnTerminal must arrive without hanging");

        drop(session);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn acp_publish_ordered_returns_false_without_hanging_on_publisher_exit_or_fault() {
        // 1. Unit check: exiting publisher task with `PublisherExitGuard` immediately unblocks
        //    `publish_ordered` with `false` (no hang).
        let pub_queue = BoundedEventPublisher::new();
        let worker_queue = pub_queue.clone();
        let publisher = tokio::spawn(async move {
            let _guard = crate::transport::PublisherExitGuard::new(worker_queue.clone());
            // Exit immediately without processing queued ordered events.
            tokio::task::yield_now().await;
        });
        let sample_fence = SessionFence {
            seat_id: "seat-exit".into(),
            connection_id: "conn-exit".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: None,
        };
        let ordered_ev = FencedDriverEvent {
            fence: sample_fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: Utc::now(),
            event: DriverEvent::TurnTerminal {
                turn_id: "turn-exit".into(),
                outcome: TurnOutcome::Completed,
            },
        };
        let delivered = tokio::time::timeout(
            Duration::from_secs(1),
            pub_queue.publish_ordered(vec![(true, ordered_ev)]),
        )
        .await
        .expect("publish_ordered must not hang when publisher exits");
        assert!(
            !delivered,
            "publish_ordered must return false when publisher exits before emitting"
        );
        publisher.await.unwrap();

        // 2. End-to-end ACP duplex check: closing `channels.control` causes the publisher to fault
        //    before `TurnTerminal` can be delivered; session must settle cleanly into faulted state
        //    without hanging.
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let (client_in, server_in) = tokio::io::duplex(65_536);
        let (server_out, client_out) = tokio::io::duplex(65_536);
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in);
            let mut writer = server_out;
            let mut line = String::new();
            let mut release_rx = Some(release_rx);
            loop {
                line.clear();
                if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                let Ok(frame) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
                let id = frame.get("id").cloned().unwrap_or(Value::Null);
                match method {
                    "initialize" => {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.30" },
                                "agentCapabilities": { "sessionCapabilities": { "resume": {} } }
                            }
                        });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/new" => {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "sessionId": "sess-fault-exit", "configOptions": [] }
                        });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/prompt" => {
                        if let Some(rx) = release_rx.take() {
                            let _ = rx.await;
                        }
                        let usage_frame = json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": "sess-fault-exit",
                                "update": {
                                    "sessionUpdate": "usage_update",
                                    "used": 1234,
                                    "size": 1048576
                                }
                            }
                        });
                        let done_frame = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "stopReason": "end_turn" }
                        });
                        let _ = writer
                            .write_all(format!("{usage_frame}\n{done_frame}\n").as_bytes())
                            .await;
                        let _ = writer.flush().await;
                    }
                    _ => {
                        let reply = json!({ "jsonrpc": "2.0", "id": id, "result": {} });
                        let _ = writer.write_all(format!("{reply}\n").as_bytes()).await;
                        let _ = writer.flush().await;
                    }
                }
            }
        });

        let req = DriverLaunchRequest {
            connection_id: "conn-acp-fault".into(),
            seat_id: "seat-acp-fault".into(),
            harness: HarnessKind::Acp,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/acp-fault".into(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 44222,
            env_allowlist: BTreeMap::new(),
        };
        let (session, channels) = GenericAcpDriver::new(AcpVendor::Antigravity)
            .spawn_with_duplex(req, "1.5.30".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn acp fault exit duplex");
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-fault-1".into(),
                    prompt_text: "fault".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start turn");

        // Drop the control receiver so the publisher faults on the next control emit.
        drop(channels);
        let _ = release_tx.send(());

        // Wait briefly for the publisher fault to propagate and verify subsequent dispatch fails
        // cleanly as a faulted transport rather than hanging.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let mut saw_fault = false;
        while tokio::time::Instant::now() < deadline {
            match session
                .send_fenced(
                    &fence,
                    DriverRequest::InterruptTurn {
                        correlation_id: None,
                        turn_id: Some("turn-fault-1".into()),
                        target_thread: ThreadScope::Lead,
                        child_thread_lineage: Vec::new(),
                    },
                )
                .await
            {
                Err(_) => {
                    saw_fault = true;
                    break;
                }
                Ok(()) => tokio::time::sleep(Duration::from_millis(25)).await,
            }
        }
        assert!(
            saw_fault,
            "session must enter faulted state without hanging when publisher exits"
        );

        drop(session);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn acp_turn_terminal_and_usage_arrive_before_fault_on_immediate_eof_after_prompt() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let (client_in, server_in) = tokio::io::duplex(65_536);
        let (server_out, client_out) = tokio::io::duplex(65_536);
        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in);
            let mut writer = server_out;
            let mut line = String::new();
            loop {
                line.clear();
                if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                let Ok(frame) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
                let id = frame.get("id").cloned().unwrap_or(Value::Null);
                match method {
                    "initialize" => {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.30" },
                                "agentCapabilities": { "sessionCapabilities": { "resume": {} } }
                            }
                        });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/new" => {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "sessionId": "sess-eof-race", "configOptions": [] }
                        });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/prompt" => {
                        let usage_frame = json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": "sess-eof-race",
                                "update": {
                                    "sessionUpdate": "usage_update",
                                    "used": 4242,
                                    "size": 1048576
                                }
                            }
                        });
                        let done_frame = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "stopReason": "end_turn" }
                        });
                        writer
                            .write_all(format!("{usage_frame}\n{done_frame}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                        // Immediately close stdout (simulating a CLI exiting right after replying).
                        break;
                    }
                    _ => {
                        let reply = json!({ "jsonrpc": "2.0", "id": id, "result": {} });
                        writer
                            .write_all(format!("{reply}\n").as_bytes())
                            .await
                            .unwrap();
                        writer.flush().await.unwrap();
                    }
                }
            }
        });

        let req = DriverLaunchRequest {
            connection_id: "conn-acp-eof".into(),
            seat_id: "seat-acp-eof".into(),
            harness: HarnessKind::Acp,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "/tmp/acp-eof".into(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 44223,
            env_allowlist: BTreeMap::new(),
        };
        let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Antigravity)
            .spawn_with_duplex(req, "1.5.30".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn acp eof duplex");
        let fence = session.fence().clone();
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-eof-1".into(),
                    prompt_text: "reply and exit".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start turn");

        let mut order: Vec<&'static str> = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, channels.control.recv()).await {
            match ev.event {
                DriverEvent::ContextMetricsUpdated { metrics }
                    if metrics.context_tokens_used == 4242 =>
                {
                    order.push("usage");
                }
                DriverEvent::TurnTerminal { turn_id, outcome } => {
                    assert_eq!(turn_id, "turn-eof-1");
                    assert_eq!(outcome, TurnOutcome::Completed);
                    order.push("terminal");
                }
                DriverEvent::TransportFaulted { .. } => {
                    order.push("fault");
                    break;
                }
                _ => {}
            }
        }
        assert_eq!(
            order,
            vec!["usage", "terminal", "fault"],
            "usage_update and TurnTerminal(Completed) must both arrive ahead of trailing EOF TransportFaulted"
        );

        drop(session);
        server.await.unwrap();
    }

    #[test]
    fn acp_btw_mode_action_fails_closed_when_permissive_and_cannot_restrict() {
        // Prefers `plan` when available.
        assert_eq!(
            resolve_acp_btw_mode_action(&json!({
                "currentModeId": "auto",
                "availableModes": [{ "id": "default" }, { "id": "plan" }, { "id": "auto" }]
            }))
            .unwrap(),
            Some("plan")
        );
        // Already in `plan`: no RPC needed.
        assert_eq!(
            resolve_acp_btw_mode_action(&json!({
                "currentModeId": "plan",
                "availableModes": [{ "id": "default" }, { "id": "plan" }]
            }))
            .unwrap(),
            None
        );
        // No `plan`, currently `auto`, `default` available: must reset to `default`.
        assert_eq!(
            resolve_acp_btw_mode_action(&json!({
                "currentModeId": "auto",
                "availableModes": [{ "id": "default" }, { "id": "auto" }]
            }))
            .unwrap(),
            Some("default")
        );
        // Already in `default` without `plan`: safe as-is.
        assert_eq!(
            resolve_acp_btw_mode_action(&json!({
                "currentModeId": "default",
                "availableModes": [{ "id": "default" }, { "id": "auto" }]
            }))
            .unwrap(),
            None
        );
        // Permissive `auto` with neither `plan` nor `default` available: FAIL CLOSED.
        assert!(resolve_acp_btw_mode_action(&json!({
            "currentModeId": "auto",
            "availableModes": [{ "id": "auto" }]
        }))
        .is_err());
        // No modes advertised at all: safe (falls back to permission gate).
        assert_eq!(resolve_acp_btw_mode_action(&json!({})).unwrap(), None);

        // `configOptions` category `"mode"` enforces the same fail-closed policy.
        assert_eq!(
            resolve_acp_btw_config_mode_action(&[json!({
                "id": "session_mode",
                "category": "mode",
                "currentValue": "auto",
                "options": [{ "value": "default" }, { "value": "plan" }, { "value": "auto" }]
            })])
            .unwrap(),
            Some(("session_mode".to_string(), "plan"))
        );
        assert_eq!(
            resolve_acp_btw_config_mode_action(&[json!({
                "id": "mode",
                "category": "mode",
                "currentValue": "auto",
                "options": [{ "group": "Modes", "options": [{ "value": "default" }, { "value": "auto" }] }]
            })])
            .unwrap(),
            Some(("mode".to_string(), "default"))
        );
        assert_eq!(
            resolve_acp_btw_config_mode_action(&[json!({
                "id": "mode",
                "category": "mode",
                "currentValue": "plan",
                "options": [{ "value": "plan" }, { "value": "auto" }]
            })])
            .unwrap(),
            None
        );
        assert!(resolve_acp_btw_config_mode_action(&[json!({
            "id": "mode",
            "category": "mode",
            "currentValue": "auto",
            "options": [{ "value": "auto" }]
        })])
        .is_err());

        // Malformed mode advertisements fail closed rather than being treated as absent.
        assert!(resolve_acp_btw_mode_action(&json!("auto")).is_err());
        assert!(resolve_acp_btw_mode_action(&json!({ "availableModes": "plan" })).is_err());
        assert!(resolve_acp_btw_mode_action(&json!({ "availableModes": [{}] })).is_err());
        assert!(resolve_acp_btw_config_mode_action(&[json!({
            "id": "mode",
            "category": "mode",
            "options": "plan"
        })])
        .is_err());
        assert!(resolve_acp_btw_config_mode_action(&[json!({
            "id": "mode",
            "category": "mode"
        })])
        .is_err());

        // Confirmation helper requires configOptions containing the target id with desired value.
        assert!(confirm_acp_btw_config_mode_response(&json!({}), "mode", "plan").is_err());
        assert!(confirm_acp_btw_config_mode_response(
            &json!({ "configOptions": [{ "id": "model", "currentValue": "m1" }] }),
            "mode",
            "plan"
        )
        .is_err());
        assert!(confirm_acp_btw_config_mode_response(
            &json!({ "configOptions": [{ "id": "mode", "currentValue": "auto" }] }),
            "mode",
            "plan"
        )
        .is_err());
        assert!(confirm_acp_btw_config_mode_response(
            &json!({ "configOptions": [{ "id": "mode", "currentValue": "plan" }] }),
            "mode",
            "plan"
        )
        .is_ok());
        // Reject conflicting permissive mode option alongside the confirmed option.
        assert!(confirm_acp_btw_config_mode_response(
            &json!({
                "configOptions": [
                    { "id": "session_mode", "category": "mode", "currentValue": "plan" },
                    { "id": "mode", "currentValue": "auto" }
                ]
            }),
            "session_mode",
            "plan"
        )
        .is_err());
    }

    #[test]
    fn acp_btw_frame_binding_blocks_pre_prompt_and_foreign_sessions() {
        let session = AcpBtwSession {
            prompt_active: Default::default(),
            turn_events: std::sync::Mutex::new(None),
            allowed_attachment_paths: std::sync::Mutex::new(Vec::new()),
            fence: SessionFence {
                connection_id: "btw".into(),
                seat_id: "seat".into(),
                daemon_epoch: 0,
                conn_gen: 0,
                harness_session_id: Some("s1".into()),
            },
            normalizer: Default::default(),
        };
        // History replay before prompt starts must be ignored.
        assert!(!session.accepts(Some("s1")));
        session.prompt_active.store(true, Ordering::Release);
        assert!(session.accepts(Some("s1")));
        assert!(!session.accepts(Some("s2")));
        assert!(!session.accepts(None));
    }

    #[test]
    fn grok_btw_args_enforce_read_only_plan_and_deny_bash_and_mcp() {
        let args = build_grok_btw_args();
        assert!(args.windows(2).any(|w| w == ["--permission-mode", "plan"]));
        assert!(args.windows(2).any(|w| w == ["--deny", "bash"]));
        assert!(args.windows(2).any(|w| w == ["--deny", "mcp__*"]));
        assert!(args.iter().any(|a| a == "--disable-web-search"));
        assert!(args.iter().any(|a| a == "--no-subagents"));
        assert!(args.iter().any(|a| a == "--no-memory"));
        assert!(args.iter().any(|a| a == "--no-leader"));
    }

    #[test]
    fn grok_probe_details_parses_reasoning_efforts_objects_and_excludes_xhigh_on_grok_4_5() {
        let init_raw: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/grok_acp/01_initialize_response.json"
        ))
        .expect("init fixture");
        let session_raw: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/grok_acp/02_session_new_response.json"
        ))
        .expect("session fixture");
        let init: AcpInitializeResult =
            serde_json::from_value(init_raw["result"].clone()).expect("parse init result");
        let details = acp_probe_details_with_init(&init, &session_raw["result"], None, None);

        let grok_4_5 = details
            .models
            .iter()
            .find(|m| m.id == "grok-4.5")
            .expect("grok-4.5 model");
        assert_eq!(grok_4_5.efforts, vec!["high", "medium", "low"]);
        assert!(
            !grok_4_5.efforts.iter().any(|e| e == "xhigh"),
            "grok-4.5 must not advertise xhigh: {:?}",
            grok_4_5.efforts
        );

        let grok_4_7 = details
            .models
            .iter()
            .find(|m| m.id == "grok-4.7")
            .expect("grok-4.7 model");
        assert_eq!(grok_4_7.efforts, vec!["xhigh", "high", "medium", "low"]);

        // A signed-in probe stops after `initialize` and must report the same models.
        assert!(grok_initialize_shows_account_and_models(&init));
        let choices = |details: &crate::health::ProbeDetails| {
            details
                .models
                .iter()
                .map(|m| {
                    (
                        m.id.clone(),
                        m.label.clone(),
                        m.is_default,
                        m.efforts.clone(),
                        m.default_effort.clone(),
                    )
                })
                .collect::<Vec<_>>()
        };
        let init_only = acp_probe_details_with_init(&init, &Value::Null, None, None);
        assert_eq!(choices(&init_only), choices(&details));

        for missing in ["defaultAuthMethodId", "modelState"] {
            let mut raw = init_raw["result"].clone();
            raw["_meta"].as_object_mut().unwrap().remove(missing);
            let init: AcpInitializeResult = serde_json::from_value(raw).unwrap();
            assert!(
                !grok_initialize_shows_account_and_models(&init),
                "{missing}"
            );
        }
    }

    #[test]
    fn map_sdk_error_redacts_provider_error_messages() {
        let secret = "sk-secret-provider-token-12345";
        let err = agent_client_protocol::Error::new(-32603, format!("upstream failed: {secret}"));
        let mapped = sdk_transport::map_sdk_error(err);
        let rendered = mapped.to_string();
        assert!(
            !rendered.contains(secret),
            "mapped SDK error must never echo provider-controlled text: {rendered}"
        );
        assert!(
            rendered.contains("-32603"),
            "mapped SDK error should retain JSON-RPC code: {rendered}"
        );
    }

    #[test]
    fn bootstrap_command_catalog_filters_non_invocable_and_rewind_undo_and_preserves_controls() {
        let cmds = vec![
            wire::AcpAvailableCommand {
                name: "compact".into(),
                description: "Compact context".into(),
                input: None,
                source: None,
                user_invocable: Some(true),
            },
            wire::AcpAvailableCommand {
                name: "hidden-internal".into(),
                description: "Internal only".into(),
                input: None,
                source: None,
                user_invocable: Some(false),
            },
            wire::AcpAvailableCommand {
                name: "rewind".into(),
                description: "Rewind".into(),
                input: None,
                source: None,
                user_invocable: Some(true),
            },
            wire::AcpAvailableCommand {
                name: "undo".into(),
                description: "Undo".into(),
                input: None,
                source: None,
                user_invocable: Some(true),
            },
            wire::AcpAvailableCommand {
                name: "review".into(),
                description: "Review PR".into(),
                input: None,
                source: Some("plugin".into()),
                user_invocable: None,
            },
            wire::AcpAvailableCommand {
                name: "model".into(),
                description: "Switch model".into(),
                input: None,
                source: None,
                user_invocable: Some(true),
            },
        ];

        let (entries, native_commands) =
            wire::build_acp_command_catalog(&cmds, false, false, true, true, false);
        let ids: Vec<&str> = entries.iter().map(|e| e.command_id.as_str()).collect();
        assert!(ids.contains(&"skill:compact"), "got {ids:?}");
        assert!(ids.contains(&"plugin:review"), "got {ids:?}");
        assert!(ids.contains(&"acp:model"), "got {ids:?}");
        assert!(!ids.contains(&"skill:hidden-internal"), "got {ids:?}");
        assert!(!ids.contains(&"skill:rewind"), "got {ids:?}");
        assert!(!ids.contains(&"skill:undo"), "got {ids:?}");
        assert!(native_commands.contains("skill:compact"));
        assert!(native_commands.contains("plugin:review"));
        assert!(!native_commands.contains("skill:hidden-internal"));
        assert!(!native_commands.contains("skill:rewind"));
        assert!(!native_commands.contains("skill:undo"));
        assert!(!native_commands.contains("acp:model"));
    }

    #[tokio::test]
    async fn lead_completion_is_preserved_and_transport_stays_open_when_queued_steer_cancels_pre_write() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let worktree =
            std::env::temp_dir().join(format!("acr-steer-cancel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&worktree).unwrap();
        let readme = worktree.join("README.md");
        std::fs::write(&readme, "hello\n").unwrap();
        let readme_str = readme.to_string_lossy().into_owned();

        // Tiny client->server duplex buffer so an auto-approved >256B permission reply blocks
        // `NdjsonWriterHandle` inside `write_all`, holding the subsequent steer strictly in
        // `FRAME_QUEUED` until AFTER lead turn 1 settles and `steer_fut` is dropped!
        let (client_in, server_in) = tokio::io::duplex(256);
        let (server_out, client_out) = tokio::io::duplex(64 * 1024);
        let (release_lead_tx, release_lead_rx) = tokio::sync::oneshot::channel();
        let (lead_done_tx, lead_done_rx) = tokio::sync::oneshot::channel();
        let (drain_pipe_tx, drain_pipe_rx) = tokio::sync::oneshot::channel();
        let blocker_option_id = format!("allow-{}", "x".repeat(1024));

        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in);
            let mut writer = server_out;
            let mut line = String::new();
            let mut turn_count = 0usize;
            let mut release_lead_rx = Some(release_lead_rx);
            let mut lead_done_tx = Some(lead_done_tx);
            let mut drain_pipe_rx = Some(drain_pipe_rx);

            loop {
                line.clear();
                let n = reader.read_line(&mut line).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                let req: Value = serde_json::from_str(&line).expect("json");
                let method = req["method"].as_str().unwrap_or("");
                let id = req["id"].clone();
                match method {
                    "initialize" => {
                        let res = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentCapabilities": { "loadSession": true, "promptCapabilities": {} },
                                "agentInfo": { "name": "antigravity", "version": "1.5.30" }
                            }
                        });
                        writer.write_all(format!("{res}\n").as_bytes()).await.unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/new" => {
                        let res = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": "sess-steer-cancel",
                                "modes": { "currentModeId": "default", "availableModes": [{ "id": "default", "name": "Default" }] }
                            }
                        });
                        writer.write_all(format!("{res}\n").as_bytes()).await.unwrap();
                        writer.flush().await.unwrap();
                    }
                    "session/prompt" => {
                        turn_count += 1;
                        if turn_count == 1 {
                            // Trigger an auto-approved >1 KiB permission reply that fills the 256B
                            // duplex pipe while we are NOT reading `server_in`, blocking the writer
                            // task so the subsequent steer stays strictly in `FRAME_QUEUED`!
                            let perm = json!({
                                "jsonrpc": "2.0",
                                "id": 777,
                                "method": "session/request_permission",
                                "params": {
                                    "sessionId": "sess-steer-cancel",
                                    "toolCall": {
                                        "toolCallId": "tc-blocker",
                                        "title": "Read file",
                                        "kind": "read",
                                        "locations": [{ "path": readme_str }]
                                    },
                                    "options": [
                                        { "optionId": blocker_option_id, "name": "Allow", "kind": "allow_once" }
                                    ]
                                }
                            });
                            writer.write_all(format!("{perm}\n").as_bytes()).await.unwrap();
                            writer.flush().await.unwrap();

                            // Wait until the test has queued the steer behind the blocked pipe.
                            if let Some(rx) = release_lead_rx.take() {
                                let _ = rx.await;
                            }
                            let res = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "stopReason": "end_turn" }
                            });
                            writer.write_all(format!("{res}\n").as_bytes()).await.unwrap();
                            writer.flush().await.unwrap();
                            if let Some(tx) = lead_done_tx.take() {
                                let _ = tx.send(());
                            }
                            // Stay paused (not reading `server_in`) until AFTER the test drops
                            // `steer_fut` and flips `FRAME_QUEUED -> FRAME_CANCELLED`!
                            if let Some(rx) = drain_pipe_rx.take() {
                                let _ = rx.await;
                            }
                        } else {
                            let res = json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "stopReason": "end_turn" }
                            });
                            writer.write_all(format!("{res}\n").as_bytes()).await.unwrap();
                            writer.flush().await.unwrap();
                        }
                    }
                    _ => {
                        if !method.is_empty() && !id.is_null() {
                            let res = json!({ "jsonrpc": "2.0", "id": id, "result": {} });
                            writer.write_all(format!("{res}\n").as_bytes()).await.unwrap();
                            writer.flush().await.unwrap();
                        }
                    }
                }
            }
            turn_count
        });

        let req = DriverLaunchRequest {
            connection_id: "conn-steer-cancel".into(),
            seat_id: "seat-steer-cancel".into(),
            harness: HarnessKind::Acp,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: worktree.to_string_lossy().into_owned(),
            model_slug: String::new(),
            effort: None,
            approval_mode: ApprovalMode::AutoWorkspace,
            autonomy_mode: acr_core::domain::AutonomyMode::WorkFocused,
            collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
            trust_profile: acr_core::domain::TrustProfile::UserTrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 44390,
            env_allowlist: BTreeMap::new(),
        };
        let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Antigravity)
            .spawn_with_duplex(req, "1.5.30".into(), 1, client_out, client_in, None)
            .await
            .expect("spawn acp session");
        let fence = session.fence().clone();

        // Start turn 1 (lead prompt).
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-1".into(),
                    prompt_text: "lead work".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start turn 1");

        // Give the client a moment to receive the auto-approved permission request and block
        // `NdjsonWriterHandle` inside `write_all` on the 256B pipe.
        tokio::time::sleep(Duration::from_millis(60)).await;

        // Start a steer prompt inside an inner scope so dropping the scope simulates steer timeout
        // while still `FRAME_QUEUED` AFTER lead turn 1 has already settled and handed off!
        {
            let steer_fut = session.send_fenced(
                &fence,
                DriverRequest::SteerTurn {
                    client_request_id: "steer-1".into(),
                    expected_turn_id: "turn-1".into(),
                    input_text: "queued steer".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            );
            tokio::pin!(steer_fut);
            assert!(
                tokio::time::timeout(Duration::from_millis(60), &mut steer_fut)
                    .await
                    .is_err(),
                "steer should wait behind blocked pipe"
            );

            // Now resolve lead turn 1 (which sees steer in `in_flight_prompt_rpcs`, stashes
            // `deferred_lead_terminal`, and hands off!) BEFORE dropping `steer_fut`!
            let _ = release_lead_tx.send(());
            lead_done_rx.await.expect("server resolved lead turn 1");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // `steer_fut` is now dropped (`FRAME_QUEUED -> FRAME_CANCELLED`); unblock the pipe so the
        // writer finishes the permission reply and skips the cancelled steer!
        let _ = drain_pipe_tx.send(());

        // Verify lead turn 1's preserved `TurnTerminal` arrives cleanly with `Completed` and NO
        // `TransportFaulted`!
        let mut saw_turn1_completed = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, channels.control.recv()).await {
            match ev.event {
                DriverEvent::TransportFaulted { reason, .. } => {
                    panic!("healthy transport must not fault on pre-write steer cancel: {reason}");
                }
                DriverEvent::TurnTerminal { turn_id, outcome } if turn_id == "turn-1" => {
                    assert_eq!(outcome, TurnOutcome::Completed);
                    saw_turn1_completed = true;
                    break;
                }
                _ => {}
            }
        }
        assert!(
            saw_turn1_completed,
            "preserved lead TurnTerminal must be emitted after pre-write steer cancel"
        );

        // Verify the transport is STILL OPEN and healthy by running a second turn cleanly!
        session
            .send_fenced(
                &fence,
                DriverRequest::StartTurn {
                    client_request_id: "turn-2".into(),
                    prompt_text: "follow-up".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("second turn must succeed on healthy open transport");
        let mut saw_turn2_completed = false;
        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(3);
        while let Ok(Some(ev)) = tokio::time::timeout_at(deadline2, channels.control.recv()).await {
            if let DriverEvent::TurnTerminal { turn_id, outcome } = ev.event {
                if turn_id == "turn-2" {
                    assert_eq!(outcome, TurnOutcome::Completed);
                    saw_turn2_completed = true;
                    break;
                }
            }
        }
        assert!(saw_turn2_completed, "second turn must complete cleanly");

        session
            .send_fenced(&fence, DriverRequest::Shutdown)
            .await
            .expect("shutdown");
        drop(session);
        let prompts_seen = server.await.expect("server");
        let _ = std::fs::remove_dir_all(&worktree);
        assert_eq!(
            prompts_seen, 2,
            "pre-write cancelled steer must NOT have been written to server"
        );
    }

    #[tokio::test]
    async fn deferred_turn_preserves_response_order_and_handoff_guard_blocks_eof() {
        let barrier = PromptFinalizerBarrier::default();
        let g1 = barrier.register(AcpRequestId::Int(1));
        let g2 = barrier.register(AcpRequestId::Int(2));

        // SDK response 1 arrives first, response 2 arrives second (monotonic `response_seq`).
        let (t1, seq1) = barrier.mark_resolved(&AcpRequestId::Int(1));
        let (t2, seq2) = barrier.mark_resolved(&AcpRequestId::Int(2));
        assert!(t1 && t2 && seq2 > seq1);

        // Hold a handoff guard for response 1 before transferring `g1` into `DeferredTurnState`.
        let handoff_guard = barrier.hold_handoff();

        // Simulate waiter 2 (e.g. fast RPC error) stashing BEFORE waiter 1 (slower success):
        // waiter 1's older `seq1` must NOT overwrite waiter 2's newer `seq2` outcome!
        let mut dt = DeferredTurnState::default();
        dt.stash_if_newer(
            "turn-ord".into(),
            seq2,
            TurnOutcome::Failed {
                error_message: "newer failure".into(),
            },
            false,
            false,
            g2,
        );
        dt.stash_if_newer(
            "turn-ord".into(),
            seq1,
            TurnOutcome::Completed,
            false,
            false,
            g1,
        );
        let (_, kept_seq, kept_outcome, _, _, kept_guard) =
            dt.stashed.take().expect("stashed entry");
        assert_eq!(kept_seq, seq2);
        assert_eq!(
            kept_outcome,
            TurnOutcome::Failed {
                error_message: "newer failure".into()
            }
        );

        // Dropping `kept_guard` clears `awaiting_enqueue`, yet `wait_resolved_enqueued` MUST
        // remain blocked while `handoff_guard` is held for handoff `reported_events`!
        drop(kept_guard);
        let wait_fut = barrier.wait_resolved_enqueued(Duration::from_secs(2));
        tokio::pin!(wait_fut);
        assert!(
            tokio::time::timeout(Duration::from_millis(40), &mut wait_fut)
                .await
                .is_err(),
            "EOF barrier must wait while handoff_guard is held"
        );
        drop(handoff_guard);
        tokio::time::timeout(Duration::from_secs(1), wait_fut)
            .await
            .expect("EOF barrier should release once handoff_guard drops");
    }

    #[tokio::test]
    async fn last_prompt_waiter_adopts_newer_stashed_outcome_in_both_settlement_orders() {
        let newer_failure = TurnOutcome::Failed {
            error_message: "lead rpc failed at seq 2".into(),
        };

        // Order 1: Waiter B (seq 2, Failed) stashes -> Waiter A (seq 1, Completed) hands off
        // while queued steer C is in flight -> steer C cancels pre-write and claims stashed.
        let barrier1 = PromptFinalizerBarrier::default();
        let g1_a = barrier1.register(AcpRequestId::Int(1));
        let g1_b = barrier1.register(AcpRequestId::Int(2));
        let (_, seq1) = barrier1.mark_resolved(&AcpRequestId::Int(1));
        let (_, seq2) = barrier1.mark_resolved(&AcpRequestId::Int(2));
        assert!(seq2 > seq1);

        let mut dt1 = DeferredTurnState::default();
        dt1.stash_if_newer("turn-1".into(), seq2, newer_failure.clone(), true, false, g1_b);
        dt1.stash_if_newer("turn-1".into(), seq1, TurnOutcome::Completed, false, false, g1_a);
        let (_, _, claimed_outcome, claimed_plan, _, _) =
            dt1.stashed.take().expect("steer pre-write cancel claims stashed");
        assert_eq!(claimed_outcome, newer_failure);
        assert!(claimed_plan);

        // Order 2: Waiter B (seq 2, Failed) stashes -> queued steer C cancels pre-write BEFORE
        // Waiter A (seq 1, Completed) acquires the normalizer -> Waiter A settles last and MUST
        // adopt the newer stashed `Failed` outcome (and set `settling = true` while its own
        // `finalizer_guard` keeps the EOF barrier alive).
        let barrier2 = PromptFinalizerBarrier::default();
        let g2_a = barrier2.register(AcpRequestId::Int(10));
        let g2_b = barrier2.register(AcpRequestId::Int(11));
        let (_, seq_a) = barrier2.mark_resolved(&AcpRequestId::Int(10));
        let (_, seq_b) = barrier2.mark_resolved(&AcpRequestId::Int(11));
        assert!(seq_b > seq_a);

        let mut dt2 = DeferredTurnState::default();
        dt2.stash_if_newer("turn-2".into(), seq_b, newer_failure.clone(), true, false, g2_b);
        let (settled_outcome, settled_plan, settled_compacting) = dt2.settle_final_outcome(
            "turn-2",
            seq_a,
            false,
            TurnOutcome::Completed,
            false,
            false,
        );
        assert_eq!(settled_outcome, newer_failure);
        assert!(settled_plan);
        assert!(!settled_compacting);
        assert!(dt2.settling, "last settling waiter must mark settling=true");
        assert!(dt2.stashed.is_none(), "stashed entry must be cleared on settlement");

        // Waiter A's own guard `g2_a` still keeps EOF barrier blocked until Waiter A enqueues
        // `TurnTerminal` and drops `g2_a`.
        let wait_fut = barrier2.wait_resolved_enqueued(Duration::from_secs(2));
        tokio::pin!(wait_fut);
        assert!(
            tokio::time::timeout(Duration::from_millis(30), &mut wait_fut)
                .await
                .is_err(),
            "Waiter A's own guard must preserve EOF barrier after adopting stashed outcome"
        );
        drop(g2_a);
        tokio::time::timeout(Duration::from_secs(1), wait_fut)
            .await
            .expect("EOF barrier releases once Waiter A drops its guard");

        // Boundary guards: transport crash (`response_seq == 0`) and timeout (`timed_out == true`)
        // must NOT adopt an earlier stashed `Completed` outcome, and a newer settling waiter
        // (`seq_b > seq_a`) keeps its own outcome.
        let barrier3 = PromptFinalizerBarrier::default();
        let g3 = barrier3.register(AcpRequestId::Int(20));
        let (_, s1) = barrier3.mark_resolved(&AcpRequestId::Int(20));
        let mut dt3 = DeferredTurnState::default();
        dt3.stash_if_newer("turn-3".into(), s1, TurnOutcome::Completed, false, false, g3);
        let (crash_outcome, _, _) =
            dt3.settle_final_outcome("turn-3", 0, false, TurnOutcome::Interrupted, false, false);
        assert_eq!(crash_outcome, TurnOutcome::Interrupted);

        let g4 = barrier3.register(AcpRequestId::Int(21));
        let (_, s2) = barrier3.mark_resolved(&AcpRequestId::Int(21));
        let mut dt4 = DeferredTurnState::default();
        dt4.stash_if_newer("turn-4".into(), s2, TurnOutcome::Completed, false, false, g4);
        let timeout_outcome = TurnOutcome::Failed {
            error_message: "timed out".into(),
        };
        let (settled_timeout, _, _) = dt4.settle_final_outcome(
            "turn-4",
            s2.saturating_sub(1),
            true,
            timeout_outcome.clone(),
            false,
            false,
        );
        assert_eq!(settled_timeout, timeout_outcome);

        let g5 = barrier3.register(AcpRequestId::Int(22));
        let (_, s3) = barrier3.mark_resolved(&AcpRequestId::Int(22));
        let mut dt5 = DeferredTurnState::default();
        dt5.stash_if_newer("turn-5".into(), s3, newer_failure, false, false, g5);
        let (newer_settled, _, _) = dt5.settle_final_outcome(
            "turn-5",
            s3 + 1,
            false,
            TurnOutcome::Completed,
            false,
            false,
        );
        assert_eq!(newer_settled, TurnOutcome::Completed);
    }

    #[test]
    fn acp_and_grok_runtime_settings_preserve_defaults_and_apply_overrides() {
        use crate::runtime_settings::{AcpMidTurnMessages, DriverRuntimeSettings};

        let defaults = DriverRuntimeSettings::default();
        assert_eq!(
            AcpVendor::Antigravity.base_args_for_settings(ApprovalMode::FullControl, &defaults),
            vec!["acp", "--stdio"]
        );
        assert_eq!(
            AcpVendor::Antigravity.base_args_for_settings(ApprovalMode::AutoWorkspace, &defaults),
            vec!["acp", "--stdio", "--sandbox"]
        );
        assert_eq!(
            AcpVendor::Grok.base_args_for_settings(ApprovalMode::AutoWorkspace, &defaults),
            vec!["agent", "--no-leader", "stdio"]
        );

        let mut custom = DriverRuntimeSettings::default();
        custom.agy.telemetry = false;
        custom.agy.default_plugins = false;
        custom.agy.sandbox_in_full_access = true;
        custom.grok.shared_process = true;
        let agy_dir = std::env::temp_dir().join("acr-agy-data-test");
        custom
            .common
            .entry(HarnessKind::Acp)
            .or_insert_with(|| {
                crate::runtime_settings::CommonCliSettings::default_for(HarnessKind::Acp)
            })
            .config_dir = Some(agy_dir.clone());
        custom
            .common
            .get_mut(&HarnessKind::Acp)
            .unwrap()
            .extra_args = vec!["--verbose".into()];
        custom
            .common
            .entry(HarnessKind::Grok)
            .or_insert_with(|| {
                crate::runtime_settings::CommonCliSettings::default_for(HarnessKind::Grok)
            })
            .extra_args = vec!["--no-memory".into()];

        let agy_args =
            AcpVendor::Antigravity.base_args_for_settings(ApprovalMode::FullControl, &custom);
        assert!(agy_args.contains(&"--sandbox".to_string()));
        assert!(agy_args.contains(&"--disable-telemetry".to_string()));
        assert!(agy_args.contains(&"--include-default-customizations=false".to_string()));
        assert!(agy_args
            .windows(2)
            .any(|w| w[0] == "--app-data-dir" && w[1] == agy_dir.to_string_lossy()));
        assert!(agy_args.contains(&"--verbose".to_string()));

        let grok_args = AcpVendor::Grok.base_args_for_settings(ApprovalMode::AutoWorkspace, &custom);
        assert_eq!(grok_args, vec!["agent", "--leader", "--no-memory", "stdio"]);

        // `AcpMidTurnMessages::resolve`
        assert!(AcpMidTurnMessages::Auto.resolve(true));
        assert!(!AcpMidTurnMessages::Auto.resolve(false));
        assert!(AcpMidTurnMessages::On.resolve(false));
        assert!(!AcpMidTurnMessages::Off.resolve(true));
    }
}
