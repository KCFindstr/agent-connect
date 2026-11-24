use std::collections::BTreeMap;

use agc_core::commands::CommandEntry;
use agc_core::domain::{
    ApprovalMode, AutonomyMode, ChildAddressHandle, CollaborationMode, HarnessKind,
    SubagentAction, SubagentInteractionTier, TrustProfile,
};
use agc_core::ids::{
    ConnGen, ConnectionId, DaemonEpoch, NativeRequestId, PolicyRevision, RedactedSecret, SeatId,
};
use agc_core::ledgers::{AccountQuotaRecord, SessionContextMetrics, UsageSample};
use agc_core::runtime::{
    ApprovalChoice, ApprovalRiskClass, AuthState, InteractiveQuestion, OfferedApprovalChoice,
    SessionFence, ThreadScope,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::manifest::DriverCapabilities;

/// Driver-layer errors (distinct from core policy rejections).
#[derive(Debug, Error)]
pub enum DriverError {
    #[error("harness binary unavailable or refused: {0}")]
    BinaryUnavailable(String),

    #[error("schema drift or init verification oracle failed: {0}")]
    VerificationFailed(String),

    #[error("session fence mismatch: {0}")]
    FenceMismatch(String),

    #[error("duplicate driver registration for harness {0:?}")]
    DuplicateHarness(HarnessKind),

    #[error("transport I/O error: {0}")]
    Transport(String),

    #[error("protocol framing error: {0}")]
    Protocol(String),

    #[error("unsupported driver request: {0}")]
    Unsupported(String),

    #[error("session already closed")]
    Closed,
}

pub type DriverResult<T> = Result<T, DriverError>;

/// Exact immutable resume binding required to safely pass `--resume` / `thread/resume` (P1-4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeBinding {
    pub harness_session_id: String,
    pub canonical_cwd: String,
    pub trust_settings_hash: String,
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
    pub approval_mode: ApprovalMode,
    pub autonomy_mode: AutonomyMode,
    pub collaboration_mode: CollaborationMode,
    pub trust_profile: TrustProfile,
    /// SHA-256 fingerprint of approved workspace hooks/MCPs (required for `UserTrusted`, P1-4).
    pub approved_trust_settings_hash: Option<String>,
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

/// Verified launch plan produced ONLY after compatibility & trust validation passes (P1-4).
/// `AgentDriver::spawn_session` accepts ONLY a `VerifiedLaunchPlan`, preventing callers from
/// bypassing schema/trust verification.
#[derive(Debug, Clone)]
pub struct VerifiedLaunchPlan {
    pub executable_path: String,
    pub verified_cli_version: String,
    pub verified_schema_hash: String,
    pub negotiated_capabilities: DriverCapabilities,
    pub request: DriverLaunchRequest,
}

/// Normalized requests sent from the daemon into a live `DriverSession` (P0-2, P1-1..P1-3).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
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
        target_thread: ThreadScope,
        child_handle: Option<ChildAddressHandle>,
    },
    InterruptTurn {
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
    },
    SubmitUserInput {
        native_request_id: NativeRequestId,
        /// Map of `questionId -> selected/entered answer values` (supports multi-select & arrays, P1-1).
        answers: BTreeMap<String, Vec<String>>,
        contains_secret: bool,
    },
    SetApprovalMode {
        approval_mode: ApprovalMode,
    },
    ReconcileHistory {
        scope: ReconcileScope,
    },
    Shutdown,
}

/// Scope for crash/sleep reconciliation queries (P1-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum ReconcileScope {
    Session,
    Turn { turn_id: String },
    Thread { thread_id: String },
}

/// Authoritative outcome reported by harness history reconciliation (P1-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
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
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum TurnOutcome {
    Completed,
    Failed { error_message: String },
    Interrupted,
    Cancelled,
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
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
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
    },
    Completed {
        child_id: String,
        summary: Option<String>,
    },
}

/// Normalized events emitted by any `DriverSession` inside a `FencedDriverEvent` (P0-2, P1-2, P1-11).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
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
    AssistantDelta {
        turn_id: String,
        child_id: Option<String>,
        text_delta: String,
    },
    ToolStarted {
        turn_id: String,
        child_id: Option<String>,
        tool_call_id: String,
        tool_name: String,
        input: serde_json::Value,
    },
    ToolCompleted {
        turn_id: String,
        child_id: Option<String>,
        tool_call_id: String,
        succeeded: bool,
        output_summary: Option<String>,
    },
    DiffUpdated {
        turn_id: String,
        unified_diff: String,
    },
    ApprovalRequested {
        payload: ApprovalRequestPayload,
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
        outcome: ReconcileOutcome,
    },
    TransportFaulted {
        reason: String,
        recoverable: bool,
    },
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

/// Receipt proving a structured harness session released ownership cleanly for PTY handoff (P1-6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionReleaseReceipt {
    pub connection_id: ConnectionId,
    pub harness_session_id: Option<String>,
    pub same_session_resumable: bool,
    pub released_at: DateTime<Utc>,
}

/// OS-verified proof that a seat's child process tree has fully terminated (P0-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessTreeTerminationProof {
    pub connection_id: ConnectionId,
    pub process_tree_id: Option<String>,
    pub verified_dead: bool,
    pub verified_at: DateTime<Utc>,
}
