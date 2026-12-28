//! Core driver protocol contracts, immutable `VerifiedLaunchPlan` (`P0.1`), typed `DriverError`
//! taxonomy (`P2.3`), secret-redacted `Debug` views (`P0.7`), and lifecycle correlation events (`P1.2`).

use std::collections::BTreeMap;

use acr_core::commands::CommandEntry;
use acr_core::domain::{
    ApprovalMode, AutonomyMode, ChildAddressHandle, CollaborationMode, HarnessKind, SubagentAction,
    SubagentInteractionTier, SubagentLifecycleState, TrustProfile,
};
use acr_core::ids::{
    ConnGen, ConnectionId, DaemonEpoch, NativeRequestId, PolicyRevision, RedactedSecret, SeatId,
};
use acr_core::ledgers::{AccountQuotaRecord, SessionContextMetrics, UsageSample};
use acr_core::runtime::{
    ApprovalChoice, ApprovalRiskClass, AuthState, InteractiveQuestion, OfferedApprovalChoice,
    SessionFence, ThreadScope,
};
use acr_core::tool_command::{ParsedToolCommand, ParsedToolOutput};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::manifest::DriverCapabilities;

/// Typed driver-layer errors so daemon callers can branch without parsing provider prose (`P2.3`).
#[derive(Debug, Error)]
pub enum DriverError {
    #[error("harness binary unavailable or refused: {0}")]
    BinaryUnavailable(String),

    #[error("harness binary not found")]
    HarnessNotFound,

    #[error("schema drift or init verification oracle failed: {0}")]
    VerificationFailed(String),

    #[error("harness cannot launch: {0:?}")]
    HarnessRejected(acr_core::error::RejectionCode),

    #[error("harness requires sign-in")]
    AuthRequired,

    #[error("schema drift detected (cli={cli_version}): {reason}")]
    SchemaDrift { cli_version: String, reason: String },

    #[error("session fence mismatch: {0}")]
    FenceMismatch(String),

    #[error("duplicate driver registration for harness {0:?}")]
    DuplicateHarness(HarnessKind),

    #[error("stale expected turn `{expected}` (active: `{active:?}`)")]
    StaleTurn {
        expected: String,
        active: Option<String>,
    },

    #[error("approval or user-input resolution rejected: {0}")]
    ApprovalRejected(String),

    #[error("invalid approval or user-input selection: {0}")]
    InvalidApprovalChoice(String),

    #[error("invalid endpoint configuration: {0}")]
    InvalidEndpoint(String),

    #[error("driver policy violation: {0}")]
    PolicyViolation(String),

    #[error("driver operation timed out: {0}")]
    Timeout(String),

    #[error("missing API key in secret store for vendor `{vendor}`")]
    MissingApiKey { vendor: String },

    #[error("control channel backpressure overflow: {0}")]
    ControlBackpressure(String),

    #[error("transport I/O error: {0}")]
    Transport(String),

    #[error("protocol framing error: {0}")]
    Protocol(String),

    #[error("unsupported driver request: {0}")]
    Unsupported(String),

    #[error("session already closed or draining")]
    Closed,

    /// Bootstrap or bind failed AFTER an OS child process was already spawned (R8 P1 #4).
    /// Carries the actual `ProcessTreeTerminationProof` (if any) so callers NEVER fabricate
    /// `PreSpawnNoProcess` and ONLY release workspace leases on verified process-tree death!
    #[error("post-spawn bootstrap failed: {reason}")]
    PostSpawnFailed {
        reason: String,
        rejection_code: Option<acr_core::error::RejectionCode>,
        termination_proof: Option<ProcessTreeTerminationProof>,
    },
}

impl DriverError {
    /// Maps a typed `DriverError` to a stable `acr_core::error::CoreError` rejection code with
    /// distinct, safe structured categories (never echoing untrusted URLs, secrets, or raw prose;
    /// `P2.3`, `P0.7`).
    pub fn to_core_error(&self) -> acr_core::error::CoreError {
        use acr_core::error::{CoreError, RejectionCode};
        match self {
            Self::FenceMismatch(_) => {
                CoreError::rejected(RejectionCode::StaleConnGen, "session fence mismatch")
            }
            Self::StaleTurn { expected, .. } => CoreError::rejected(
                RejectionCode::StaleExpectedTurn,
                format!("stale expected turn `{expected}`"),
            ),
            Self::ApprovalRejected(_) => CoreError::rejected(
                RejectionCode::AlreadyDecided,
                "approval request already decided, expired, or unknown",
            ),
            Self::InvalidApprovalChoice(_) => CoreError::rejected(
                RejectionCode::InvalidInput,
                "invalid approval choice or user-input selection",
            ),
            Self::InvalidEndpoint(_) => CoreError::rejected(
                RejectionCode::InvalidInput,
                "invalid or unauthorized provider endpoint",
            ),
            Self::HarnessRejected(code) => CoreError::rejected(*code, "harness cannot launch"),
            Self::AuthRequired => {
                CoreError::rejected(RejectionCode::HarnessSignedOut, "harness requires sign-in")
            }
            Self::VerificationFailed(_) => CoreError::rejected(
                RejectionCode::UntrustedWorkspace,
                "workspace trust or launch verification failed",
            ),
            Self::PolicyViolation(_) => CoreError::rejected(
                RejectionCode::PolicyDenied,
                "driver security policy denied operation",
            ),
            Self::SchemaDrift { cli_version, .. } => {
                // P0.7: Emit ONLY numeric `{major}.{minor}.{patch}` or static `"unrecognized"`
                // NEVER echo arbitrary raw prerelease or provider-controlled banner text on wire!
                let safe_ver = crate::discovery::SemVer::parse_from_banner(cli_version)
                    .map(|v| format!("{}.{}.{}", v.major, v.minor, v.patch))
                    .unwrap_or_else(|| "unrecognized".to_string());
                CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    format!("unsupported CLI schema drift ({safe_ver})"),
                )
            }
            Self::MissingApiKey { vendor } => CoreError::rejected(
                RejectionCode::Unauthorized,
                format!("missing API key for vendor `{vendor}`"),
            ),
            Self::DuplicateHarness(h) => CoreError::rejected(
                RejectionCode::Conflict,
                format!("duplicate driver registration for harness {h:?}"),
            ),
            Self::Unsupported(_) => CoreError::rejected(
                RejectionCode::InvalidInput,
                "operation unsupported by selected harness driver",
            ),
            Self::ControlBackpressure(_) => CoreError::rejected(
                RejectionCode::BudgetExhausted,
                "driver control channel backpressure budget exhausted",
            ),
            Self::Timeout(_) => CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "harness driver operation timed out",
            ),
            Self::BinaryUnavailable(_) | Self::HarnessNotFound => CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "verified harness binary unavailable",
            ),
            Self::PostSpawnFailed {
                rejection_code: Some(code),
                ..
            } => CoreError::rejected(*code, "harness bootstrap verification failed"),
            Self::Transport(_) | Self::Closed | Self::PostSpawnFailed { .. } => {
                CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "harness driver transport unavailable",
                )
            }
            Self::Protocol(_) => CoreError::rejected(
                RejectionCode::InvalidInput,
                "harness protocol validation failure",
            ),
        }
    }
}

/// Derives a deterministic, non-zero `PolicyRevision` fingerprinted from the launch request's
/// effective security policy tuple so native plans never hardcode revision `1` (`P1.3`).
pub fn derive_launch_policy_revision(request: &DriverLaunchRequest) -> PolicyRevision {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(format!(
        "{:?}|{:?}|{:?}|{:?}|{}|{}|{}",
        request.approval_mode,
        request.autonomy_mode,
        request.collaboration_mode,
        request.trust_profile,
        request.canonical_cwd,
        request.daemon_epoch,
        request.conn_gen,
    ));
    let digest = h.finalize();
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&digest[..8]);
    let rev = (u64::from_be_bytes(bytes) & (i64::MAX as u64)) as i64;
    if rev <= 0 {
        1
    } else {
        rev
    }
}

impl From<DriverError> for acr_core::error::CoreError {
    fn from(err: DriverError) -> Self {
        err.to_core_error()
    }
}

pub type DriverResult<T> = Result<T, DriverError>;

/// Exact immutable resume binding required to safely pass `--resume` / `thread/resume` (P1-4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeBinding {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_fork: Option<ClaudeFork>,
    pub harness_session_id: String,
    pub canonical_cwd: String,
    pub trust_profile: TrustProfile,
    #[serde(default)]
    pub fork_session: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeFork {
    pub resume_at: Option<String>,
    pub session_id: String,
}

#[derive(Debug, Default)]
pub struct NativeFileRewind {
    pub restored: Option<u64>,
    pub skipped: Vec<String>,
}

pub enum ClaudeRewindParent {
    SessionStart,
    Message(String),
}

/// Sanitized launch inputs passed to `AgentDriver::prepare_launch` (P1-4 & P1-13).
/// Custom `Debug` implementation redacts environment values so secrets never leak to logs.
#[derive(Clone, PartialEq, Eq)]
pub struct DriverLaunchRequest {
    pub connection_id: ConnectionId,
    pub seat_id: SeatId,
    pub harness: HarnessKind,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub canonical_cwd: String,
    pub model_slug: String,
    pub effort: Option<String>,
    pub approval_mode: ApprovalMode,
    pub autonomy_mode: AutonomyMode,
    pub collaboration_mode: CollaborationMode,
    pub trust_profile: TrustProfile,
    pub resume_binding: Option<ResumeBinding>,
    /// Path to daemon-composed `0600`/owner-ACL MCP config (containing one-time nonce).
    pub mcp_config_path: Option<String>,
    /// Out-of-repo World skill / plugin directory (§4.4).
    pub world_skill_dir: Option<String>,
    /// Per-seat allocated PORT_BASE to avoid dev-server collisions (§5.2).
    pub port_base: u16,
    /// Strict allowlisted environment overrides (redacted on Debug, never daemon secrets).
    pub env_allowlist: BTreeMap<String, RedactedSecret>,
}

impl std::fmt::Debug for DriverLaunchRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DriverLaunchRequest")
            .field("connection_id", &self.connection_id)
            .field("seat_id", &self.seat_id)
            .field("harness", &self.harness)
            .field("daemon_epoch", &self.daemon_epoch)
            .field("conn_gen", &self.conn_gen)
            .field("canonical_cwd", &self.canonical_cwd)
            .field("model_slug", &self.model_slug)
            .field("approval_mode", &self.approval_mode)
            .field("trust_profile", &self.trust_profile)
            .field("env_keys", &self.env_allowlist.keys().collect::<Vec<_>>())
            .finish()
    }
}

/// Crate-private proof binding executable identity, driver ID, cwd, trust hash, and resume tuple (`P0.1`).
#[derive(Debug, Clone)]
pub(crate) struct LaunchVerificationProof {
    pub(crate) driver_id: String,
    pub(crate) canonical_executable_path: Option<String>,
    pub(crate) policy_revision: PolicyRevision,
}

/// Immutable, unforgeable launch plan produced ONLY by `AgentDriver::prepare_launch` (`P0.1`, `F5`).
///
/// All fields are crate-private so callers outside `acr-drivers` can neither construct nor
/// mutate `request`, `executable_path`, `verified_cli_version`, `verified_schema_hash`, or
/// `negotiated_capabilities` after verification.
#[derive(Debug, Clone)]
pub struct VerifiedLaunchPlan {
    pub(crate) prompt_suggestions: bool,
    pub(crate) executable_path: String,
    pub(crate) verified_cli_version: String,
    pub(crate) verified_schema_hash: String,
    pub(crate) negotiated_capabilities: DriverCapabilities,
    pub(crate) request: DriverLaunchRequest,
    pub(crate) isolate_project_config: bool,
    pub(crate) accepted_claude_settings: Option<BTreeMap<String, String>>,
    pub(crate) proof: LaunchVerificationProof,
}

impl VerifiedLaunchPlan {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new_verified(
        driver_id: impl Into<String>,
        executable_path: String,
        canonical_executable_path: Option<String>,
        verified_cli_version: String,
        verified_schema_hash: String,
        negotiated_capabilities: DriverCapabilities,
        request: DriverLaunchRequest,
        policy_revision: PolicyRevision,
    ) -> Self {
        Self {
            executable_path,
            verified_cli_version,
            verified_schema_hash,
            negotiated_capabilities,
            request,
            prompt_suggestions: false,
            isolate_project_config: false,
            accepted_claude_settings: None,
            proof: LaunchVerificationProof {
                driver_id: driver_id.into(),
                canonical_executable_path,
                policy_revision,
            },
        }
    }

    pub fn with_prompt_suggestions(mut self, enabled: bool) -> Self {
        self.prompt_suggestions = enabled;
        self
    }

    pub fn with_isolated_project_config(mut self) -> Self {
        self.isolate_project_config = true;
        self
    }

    pub fn isolates_project_config(&self) -> bool {
        self.isolate_project_config
    }

    pub fn with_accepted_claude_settings(mut self, files: BTreeMap<String, String>) -> Self {
        self.accepted_claude_settings = Some(files);
        self
    }

    pub fn driver_id(&self) -> &str {
        &self.proof.driver_id
    }

    pub fn executable_path(&self) -> &str {
        &self.executable_path
    }

    pub fn canonical_executable_path(&self) -> Option<&str> {
        self.proof.canonical_executable_path.as_deref()
    }

    pub fn verified_cli_version(&self) -> &str {
        &self.verified_cli_version
    }

    pub fn verified_schema_hash(&self) -> &str {
        &self.verified_schema_hash
    }

    pub fn negotiated_capabilities(&self) -> &DriverCapabilities {
        &self.negotiated_capabilities
    }

    pub fn request(&self) -> &DriverLaunchRequest {
        &self.request
    }

    pub fn policy_revision(&self) -> PolicyRevision {
        self.proof.policy_revision
    }

    /// Re-verifies driver ownership and canonical path right before `spawn_session` executes.
    pub(crate) fn verify_for_driver(&self, expected_driver_id: &str) -> DriverResult<()> {
        if self.proof.driver_id != expected_driver_id {
            return Err(DriverError::VerificationFailed(format!(
                "VerifiedLaunchPlan belongs to driver `{}`, cannot spawn on `{expected_driver_id}`",
                self.proof.driver_id
            )));
        }
        if let Some(expected_canonical) = &self.proof.canonical_executable_path {
            let current_canonical = std::fs::canonicalize(&self.executable_path)
                .map_err(|err| {
                    DriverError::BinaryUnavailable(format!(
                        "verified executable `{}` disappeared before spawn: {err}",
                        self.executable_path
                    ))
                })?
                .to_string_lossy()
                .into_owned();
            if &current_canonical != expected_canonical {
                return Err(DriverError::VerificationFailed(format!(
                    "executable canonical path changed between prepare_launch and spawn (`{expected_canonical}` -> `{current_canonical}`)"
                )));
            }
        }
        Ok(())
    }
}

/// Normalized requests sent from the daemon into a live `DriverSession` (P0-2, P1-1..P1-3, F3, F14).
/// Custom `Debug` redacts prompt bodies and `SubmitUserInput.answers` so secrets never leak (`P0.7`).
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DriverRequest {
    StartTurn {
        client_request_id: String,
        prompt_text: String,
        attributed_context: Option<String>,
        target_thread: ThreadScope,
        child_handle: Option<ChildAddressHandle>,
    },
    SteerTurn {
        client_request_id: String,
        expected_turn_id: String,
        input_text: String,
        #[serde(default)]
        attributed_context: Option<String>,
        target_thread: ThreadScope,
        child_handle: Option<ChildAddressHandle>,
    },
    InterruptTurn {
        #[serde(default)]
        correlation_id: Option<String>,
        turn_id: Option<String>,
        target_thread: ThreadScope,
        /// When interrupting a Lead, include full active child thread lineage (Protocol §2.1).
        child_thread_lineage: Vec<String>,
    },
    InvokeMappedRpc {
        command_id: String,
        args: String,
        client_request_id: String,
    },
    ResolveApproval {
        native_request_id: NativeRequestId,
        choice_id: Option<String>,
        choice: ApprovalChoice,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    SubmitUserInput {
        native_request_id: NativeRequestId,
        /// Map of `questionId -> selected/entered answer values` (redacted on `Debug` & `Serialize`, `P0.7`).
        #[serde(serialize_with = "serialize_redacted_user_answers")]
        answers: BTreeMap<String, Vec<String>>,
        contains_secret: bool,
    },
    SetApprovalMode {
        approval_mode: ApprovalMode,
    },
    ReconcileHistory {
        #[serde(default)]
        correlation_id: Option<String>,
        scope: ReconcileScope,
    },
    Shutdown,
}

fn serialize_redacted_user_answers<S>(
    answers: &BTreeMap<String, Vec<String>>,
    serializer: S,
) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    let redacted: BTreeMap<&String, Vec<&'static str>> =
        answers.keys().map(|k| (k, vec!["[REDACTED]"])).collect();
    redacted.serialize(serializer)
}

impl std::fmt::Debug for DriverRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::StartTurn {
                client_request_id,
                target_thread,
                child_handle,
                ..
            } => f
                .debug_struct("StartTurn")
                .field("client_request_id", client_request_id)
                .field("target_thread", target_thread)
                .field("child_handle", child_handle)
                .finish(),
            Self::SteerTurn {
                client_request_id,
                expected_turn_id,
                target_thread,
                child_handle,
                ..
            } => f
                .debug_struct("SteerTurn")
                .field("client_request_id", client_request_id)
                .field("expected_turn_id", expected_turn_id)
                .field("target_thread", target_thread)
                .field("child_handle", child_handle)
                .finish(),
            Self::InterruptTurn {
                correlation_id,
                turn_id,
                target_thread,
                child_thread_lineage,
            } => f
                .debug_struct("InterruptTurn")
                .field("correlation_id", correlation_id)
                .field("turn_id", turn_id)
                .field("target_thread", target_thread)
                .field("child_lineage_len", &child_thread_lineage.len())
                .finish(),
            Self::InvokeMappedRpc {
                command_id,
                client_request_id,
                ..
            } => f
                .debug_struct("InvokeMappedRpc")
                .field("command_id", command_id)
                .field("client_request_id", client_request_id)
                .finish(),
            Self::ResolveApproval {
                native_request_id,
                choice_id,
                choice,
                ..
            } => f
                .debug_struct("ResolveApproval")
                .field("native_request_id", native_request_id)
                .field("choice_id", choice_id)
                .field("choice", choice)
                .finish(),
            Self::SubmitUserInput {
                native_request_id,
                answers,
                contains_secret,
            } => f
                .debug_struct("SubmitUserInput")
                .field("native_request_id", native_request_id)
                .field("question_ids", &answers.keys().collect::<Vec<_>>())
                .field("answers", &"[REDACTED]")
                .field("contains_secret", contains_secret)
                .finish(),
            Self::SetApprovalMode { approval_mode } => f
                .debug_struct("SetApprovalMode")
                .field("approval_mode", approval_mode)
                .finish(),
            Self::ReconcileHistory {
                correlation_id,
                scope,
            } => f
                .debug_struct("ReconcileHistory")
                .field("correlation_id", correlation_id)
                .field("scope", scope)
                .finish(),
            Self::Shutdown => f.write_str("Shutdown"),
        }
    }
}

/// Scope for crash/sleep reconciliation queries (`P1.2`: supports child thread turns explicitly).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ReconcileScope {
    Session,
    Turn {
        turn_id: String,
    },
    Thread {
        thread_id: String,
    },
    ChildTurn {
        child_id: String,
        native_thread_id: Option<String>,
        turn_id: String,
    },
}

/// Authoritative outcome reported by harness history reconciliation (P1-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ReconcileOutcome {
    TurnConfirmedTerminal {
        turn_id: String,
        outcome: TurnOutcome,
    },
    TurnStillRunning {
        turn_id: String,
    },
    UnresolvedIndeterminate {
        reason: String,
    },
}

/// Single typed terminal outcome for a turn (replaces ambiguous booleans, P1-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TurnOutcome {
    Completed,
    Failed { error_message: String },
    /// The CLI explicitly refused this turn for lack of quota. Account state alone
    /// is not evidence that a particular failed operation should run again.
    UsageLimit { error_message: String },
    Interrupted,
    Cancelled,
}

impl TurnOutcome {
    pub fn failure_message(&self) -> Option<&str> {
        match self {
            Self::Failed { error_message } | Self::UsageLimit { error_message } => Some(error_message),
            Self::Completed | Self::Interrupted | Self::Cancelled => None,
        }
    }
}

/// Origin of a normalized driver event (prevents replay/autonomous wakes settling wrong ops, P1-2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventOrigin {
    LiveTurn,
    AutonomousWake,
    HistoryReplay,
    Reconciliation,
}

/// Incoming tool/command approval prompt normalized across all harnesses (P0-3, P1-1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequestPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    pub native_request_id: NativeRequestId,
    pub child_id: Option<String>,
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub item_id: Option<String>,
    pub title: String,
    pub canonical_payload: String,
    pub cwd: Option<String>,
    pub risk_class: ApprovalRiskClass,
    pub offered_choices: Vec<OfferedApprovalChoice>,
    pub expires_at: Option<DateTime<Utc>>,
}

/// Multi-question interactive prompt emitted by a Lead or Subagent (P1-1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserInputRequestPayload {
    pub native_request_id: NativeRequestId,
    pub child_id: Option<String>,
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub title: String,
    pub questions: Vec<InteractiveQuestion>,
    pub deadline_at: Option<DateTime<Utc>>,
}

/// Lifecycle updates for native subagents & teammates (§3.1, §7.2, P1-3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SubagentEvent {
    Spawned {
        child_id: String,
        parent_child_id: Option<String>,
        nickname: String,
        role_label: String,
        native_thread_id: Option<String>,
        address_handle: ChildAddressHandle,
        interaction_tier: SubagentInteractionTier,
        supported_actions: Vec<SubagentAction>,
        depth: u8,
    },
    Updated {
        child_id: String,
        status_label: String,
        active_tool: Option<String>,
        /// Optional lifecycle transition (`Running` when active/woken, `Idle` when sleeping/standby).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lifecycle_state: Option<SubagentLifecycleState>,
    },
    Completed {
        child_id: String,
        summary: Option<String>,
    },
}

/// Normalized events emitted by any `DriverSession` inside a `FencedDriverEvent` (P0-2, P1-2, P1-11).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DriverEvent {
    SessionBound {
        harness_session_id: String,
        cli_version: String,
        canonical_cwd: String,
        policy_revision: PolicyRevision,
    },
    CommandCatalogDiscovered {
        entries: Vec<CommandEntry>,
    },
    /// Provider acknowledged the request (e.g. Codex `startedAt: null` queued turn).
    TurnAcknowledged {
        client_request_id: Option<String>,
        turn_id: String,
        queued: bool,
    },
    /// Execution actively started on the harness.
    TurnStarted {
        turn_id: String,
    },
    /// Correlated settlement for an explicit `InterruptTurn` stop operation (`P1.2`).
    InterruptSettled {
        correlation_id: String,
        target_thread: ThreadScope,
        turn_id: Option<String>,
        outcome: TurnOutcome,
    },
    AssistantDelta {
        turn_id: String,
        child_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
        text_delta: String,
    },
    /// Authoritative text for an entire turn (no item ID) or one completed assistant item.
    AssistantSnapshot {
        turn_id: String,
        item_id: Option<String>,
        text: String,
        truncated: bool,
    },
    /// Model reasoning streamed by the CLI. A snapshot replaces the item's text, otherwise the text
    /// is appended. Empty text only marks that thinking started (hidden or redacted reasoning).
    Thinking {
        turn_id: String,
        child_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
        text: String,
        #[serde(default)]
        snapshot: bool,
    },
    /// Native turn phases worth showing in the timeline (context compaction, API retries).
    TurnActivity {
        turn_id: String,
        activity: TurnActivity,
    },
    /// The harness's own one-line summary of what the turn is doing now (Claude `task_summary`).
    /// `None` clears it.
    TaskSummary {
        turn_id: String,
        text: Option<String>,
    },
    /// Task prompt or follow-up message sent from a lead agent to a subagent child thread.
    ChildPrompt {
        turn_id: String,
        child_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
        text: String,
    },
    ToolStarted {
        turn_id: String,
        child_id: Option<String>,
        tool_call_id: String,
        tool_name: String,
        /// Redacted JSON input (secret keys/tokens scrubbed before emission, `P0.7`).
        input: serde_json::Value,
        /// The harness's own tool category when it reports one (ACP `kind`: read, edit, execute...).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        category: Option<String>,
        /// Semantic command representation parsed by the originating CLI/vendor driver.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parsed_command: Option<ParsedToolCommand>,
    },
    ToolCompleted {
        turn_id: String,
        child_id: Option<String>,
        tool_call_id: String,
        succeeded: bool,
        output_summary: Option<String>,
        /// Decoded human-readable output parsed by the originating CLI/vendor driver.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parsed_output: Option<ParsedToolOutput>,
    },
    DiffUpdated {
        turn_id: String,
        unified_diff: String,
    },
    FileEdited {
        turn_id: String,
        path: String,
        before: Option<String>,
        after: Option<String>,
        patch: Option<String>,
        whole_file: bool,
        change_kind: Option<acr_core::review::FileChangeKind>,
        old_path: Option<String>,
    },
    CheckpointRecorded {
        turn_id: String,
    },
    TaskListUpdated {
        turn_id: String,
        source_label: String,
        items: Vec<acr_core::runtime::TaskListItem>,
    },
    PlanUpdated {
        turn_id: String,
        text: String,
    },
    ApprovalRequested {
        payload: ApprovalRequestPayload,
    },
    CliReviewDecided {
        review: acr_core::runtime::CliReviewDecision,
    },
    ApprovalResolvedExternally {
        native_request_id: NativeRequestId,
    },
    UserInputRequested {
        payload: UserInputRequestPayload,
    },
    Subagent {
        event: SubagentEvent,
    },
    /// Native CLI background task, timer, or recurring schedule started.
    BackgroundTaskStarted {
        task_id: String,
        task_kind: acr_core::runtime::BackgroundTaskKind,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        schedule: Option<String>,
    },
    /// Native CLI background task status or progress changed.
    BackgroundTaskUpdated {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        status: acr_core::runtime::BackgroundTaskStatus,
    },
    /// Native CLI background task, timer, or schedule ended or was cancelled.
    BackgroundTaskEnded {
        task_id: String,
        status: acr_core::runtime::BackgroundTaskStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    TurnModelReported {
        turn_id: String,
        actual_model: String,
    },
    UsageReported {
        sample: UsageSample,
    },
    ContextMetricsUpdated {
        metrics: SessionContextMetrics,
    },
    AccountQuotaUpdated {
        quota: AccountQuotaRecord,
    },
    AuthStateChanged {
        provider: String,
        account_id: String,
        auth_state: AuthState,
    },
    TurnTerminal {
        turn_id: String,
        outcome: TurnOutcome,
    },
    ReconciliationResult {
        scope: ReconcileScope,
        #[serde(default)]
        correlation_id: Option<String>,
        outcome: ReconcileOutcome,
    },
    TransportFaulted {
        reason: String,
        recoverable: bool,
    },
}

/// A native turn phase reported by the CLI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TurnActivity {
    Compacting,
    Compacted,
    /// The harness gave up on a compaction; the turn may still go on.
    CompactionFailed,
    Retrying {
        attempt: u32,
        max_attempts: u32,
    },
}

/// Maximum retained assistant text in a normalized completion frame or one chat message.
pub const MAX_ASSISTANT_TEXT_BYTES: usize = 512 * 1024;

/// Appends UTF-8 text without splitting a code point. Returns whether text was left out.
pub fn append_bounded_text(output: &mut String, input: &str, limit: usize) -> bool {
    let mut end = input.len().min(limit.saturating_sub(output.len()));
    while !input.is_char_boundary(end) {
        end -= 1;
    }
    output.push_str(&input[..end]);
    end != input.len()
}

/// Immutable fenced envelope wrapping every event emitted by a driver session (P0-2, P1-2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FencedDriverEvent {
    pub fence: SessionFence,
    pub thread_scope: ThreadScope,
    pub origin: EventOrigin,
    pub emitted_at: DateTime<Utc>,
    pub event: DriverEvent,
}

/// OS-verified proof that a seat's child process tree has fully terminated (`P0.2`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessTreeTerminationProof {
    pub connection_id: ConnectionId,
    #[serde(default)]
    pub fence: Option<SessionFence>,
    pub process_tree_id: Option<String>,
    pub verified_dead: bool,
    pub verified_at: DateTime<Utc>,
}

pub(crate) const MAX_TASK_LIST_ITEMS: usize = 50;

pub(crate) fn task_status(raw: &str) -> Option<acr_core::runtime::TaskListItemStatus> {
    use acr_core::runtime::TaskListItemStatus::*;
    match raw {
        "pending" => Some(Pending),
        "in_progress" | "inProgress" => Some(InProgress),
        "completed" => Some(Completed),
        _ => None,
    }
}

pub(crate) fn task_content(raw: &str) -> Option<String> {
    let clean = acr_core::redaction::strip_bidi_overrides(raw);
    let clean = acr_core::redaction::redact_sensitive_text(&clean);
    let line = clean
        .split(|c: char| c.is_control() || c.is_whitespace())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let line = crate::edit_report::bounded(&line, 512);
    (!line.is_empty()).then_some(line)
}

pub(crate) fn task_list(
    entries: &[serde_json::Value],
    label_key: &str,
) -> Vec<acr_core::runtime::TaskListItem> {
    entries
        .iter()
        .take(MAX_TASK_LIST_ITEMS)
        .filter_map(|entry| {
            Some(acr_core::runtime::TaskListItem {
                content: task_content(entry[label_key].as_str()?)?,
                status: task_status(entry["status"].as_str()?)?,
            })
        })
        .collect()
}
