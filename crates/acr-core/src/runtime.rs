use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::domain::SubagentSummary;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{
    ApprovalId, ClientRequestId, ConnGen, ConnectionId, DaemonEpoch, NativeRequestId, OperationId,
    PrincipalId, RootCausalId, SeatId,
};

/// Axis 1a: Transport lifecycle state (§5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TransportState {
    #[default]
    Stopped,
    Starting,
    Connected,
    Draining,
    Backoff,
    Faulted,
}

/// Axis 1b: Harness session binding state (§5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SessionBindingState {
    #[default]
    Unbound,
    Binding,
    Bound,
}

/// Complete monotonic fencing tuple carried on every write, approval, and notification (P0-2).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionFence {
    pub connection_id: ConnectionId,
    pub seat_id: SeatId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub harness_session_id: Option<String>,
}

/// Explicit thread scope for operation slots and driver events (P0-2).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ThreadScope {
    Lead,
    Child {
        child_id: String,
        native_thread_id: Option<String>,
    },
}

impl ThreadScope {
    /// Deterministic storage key used for per-seat-thread unique active slot enforcement.
    pub fn storage_key(&self) -> String {
        match self {
            Self::Lead => "lead".to_string(),
            Self::Child { child_id, .. } => format!("child:{child_id}"),
        }
    }
}

/// Axis 2: Durable operation slot state (§5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationState {
    Queued,
    Dispatching,
    Accepted,
    Cancelling,
    Indeterminate,
    Completed,
    Failed,
    Interrupted,
}

impl OperationState {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Interrupted)
    }

    pub fn is_live_slot_holder(self) -> bool {
        !self.is_terminal()
    }

    /// Whether this operation is actively executing a turn right now (as opposed to waiting
    /// in the queue, settled terminally, or lingering as crash-recovery `Indeterminate`).
    pub fn is_actively_running(self) -> bool {
        matches!(self, Self::Dispatching | Self::Accepted | Self::Cancelling)
    }

    /// Strict finite-state transition guard (§5.1, P0-2).
    pub fn can_transition_to(self, next: Self) -> bool {
        use OperationState::*;
        match (self, next) {
            (Queued, Dispatching | Interrupted | Failed) => true,
            (Dispatching, Accepted | Indeterminate | Failed | Interrupted) => true,
            (Accepted, Cancelling | Indeterminate | Completed | Failed | Interrupted) => true,
            (Cancelling, Completed | Failed | Interrupted | Indeterminate) => true,
            (Indeterminate, Completed | Failed | Interrupted) => true,
            _ => false,
        }
    }

    pub fn validate_transition(self, next: Self) -> CoreResult<()> {
        if self.can_transition_to(next) {
            Ok(())
        } else {
            Err(CoreError::InvalidTransition(format!(
                "cannot transition operation from {self:?} to {next:?}"
            )))
        }
    }
}

/// Kind of Guild-dispatched operation occupying a seat's operation slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationKind {
    UserPrompt,
    SlashCommand,
    AgentWake,
    ScheduledWake,
    ProjectTalk,
    SubagentDirectTurn,
    SubagentRelaySteer,
}

/// Durable operation record (`operations`, P0-1 & P0-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationRecord {
    pub op_id: OperationId,
    pub seat_id: SeatId,
    pub principal_id: PrincipalId,
    pub client_request_id: ClientRequestId,
    pub request_digest: String,
    pub root_causal_id: RootCausalId,
    pub target_thread: ThreadScope,
    pub kind: OperationKind,
    pub state: OperationState,
    pub connection_id: Option<ConnectionId>,
    pub conn_gen: Option<ConnGen>,
    pub harness_session_id: Option<String>,
    pub harness_turn_id: Option<String>,
    pub daemon_epoch: DaemonEpoch,
    pub input_ref: Option<String>,
    pub summary: Option<String>,
    pub created_at: DateTime<Utc>,
    pub terminal_at: Option<DateTime<Utc>>,
}

/// Risk classification driving desktop and remote approval policies (§10.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalRiskClass {
    Low,
    Medium,
    High,
}

/// Normalized approval decision choices across Claude, Codex, and ACP.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalChoice {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
    Cancel,
}

/// Offered choice preserving vendor-native opaque option IDs (e.g., ACP `optionId`, P1-1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfferedApprovalChoice {
    pub choice_id: String,
    pub normalized_choice: ApprovalChoice,
    pub label: String,
}

/// Option inside a multi-question interactive prompt (`requestUserInput` / `AskUserQuestion`, P1-1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveQuestionOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}

/// Single question item inside a multi-question request (P1-1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveQuestion {
    pub question_id: String,
    pub prompt: String,
    pub options: Vec<InteractiveQuestionOption>,
    pub multi_select: bool,
    pub allow_freeform: bool,
    /// When true, client masks input and daemon excludes answer values from logs/replay/broadcasts.
    pub is_secret: bool,
    /// When true, the question may be left unanswered (an optional field of an MCP form).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
}

/// Discriminated pending-request payload unifying approvals and multi-question prompts (P1-1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum PendingRequestPayload {
    ToolApproval {
        canonical_payload: String,
        payload_byte_len: u32,
        canonical_action_digest: String,
        cwd: Option<String>,
        risk_class: ApprovalRiskClass,
        offered_choices: Vec<OfferedApprovalChoice>,
    },
    Plan {
        plan: String,
        offered_choices: Vec<OfferedApprovalChoice>,
    },
    UserInputQuestions {
        questions: Vec<InteractiveQuestion>,
    },
}

/// Legacy compatibility summary state derived from the three independent approval lifecycle axes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalState {
    Pending,
    Decided,
    Expired,
    ResolvedByVendor,
}

/// Independent Stage 1: Local decision CAS state (P0-3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecisionState {
    Pending,
    Decided,
    Expired,
}

/// Independent Stage 2: Outbound driver delivery status (P0-3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDeliveryState {
    NotSent,
    DispatchedToDriver,
    AckedByVendor,
    DeliveryFailed,
}

/// Independent Stage 3: Vendor-side resolution status (P0-3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VendorResolutionState {
    Open,
    ResolvedByVendor,
    Cancelled,
}

/// Typed resolution payload for either a tool approval or multi-question prompt (P1-1, P1-14).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum PendingRequestResolution {
    Approval {
        choice_id: Option<String>,
        choice: ApprovalChoice,
    },
    UserInput {
        /// Map of `questionId -> selected/entered answer values`.
        answers: BTreeMap<String, Vec<String>>,
        contains_secret: bool,
    },
}

impl std::fmt::Debug for PendingRequestResolution {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Approval { choice_id, choice } => f
                .debug_struct("PendingRequestResolution::Approval")
                .field("choice_id", choice_id)
                .field("choice", choice)
                .finish(),
            Self::UserInput {
                answers,
                contains_secret,
            } => f
                .debug_struct("PendingRequestResolution::UserInput")
                .field("question_ids", &answers.keys().collect::<Vec<_>>())
                .field("answers", &"[REDACTED]")
                .field("contains_secret", contains_secret)
                .finish(),
        }
    }
}

/// Axis 3: Single concurrent approval or interactive question entry (`approvals`, P0-3 & P1-1).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRecord {
    pub approval_id: ApprovalId,
    pub connection_id: ConnectionId,
    pub seat_id: SeatId,
    pub child_id: Option<String>,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub native_request_id: String,
    pub native_request_key: NativeRequestId,
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub item_id: Option<String>,
    pub title: String,
    /// Full canonical, non-truncated command/diff payload (desktop / authorized full read).
    pub canonical_payload: String,
    pub payload_byte_len: u32,
    pub canonical_action_digest: String,
    pub cwd: Option<String>,
    pub risk_class: ApprovalRiskClass,
    pub allowed_choices: Vec<ApprovalChoice>,
    pub offered_choices: Vec<OfferedApprovalChoice>,
    pub questions: Vec<InteractiveQuestion>,
    pub request_payload: PendingRequestPayload,
    pub state: ApprovalState,
    pub decision_state: ApprovalDecisionState,
    pub delivery_state: ApprovalDeliveryState,
    pub vendor_resolution: VendorResolutionState,
    pub chosen: Option<ApprovalChoice>,
    pub decided_by: Option<String>,
    pub created_at: DateTime<Utc>,
    pub expires_at: Option<DateTime<Utc>>,
}

impl std::fmt::Debug for ApprovalRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApprovalRecord")
            .field("approval_id", &self.approval_id)
            .field("connection_id", &self.connection_id)
            .field("seat_id", &self.seat_id)
            .field("daemon_epoch", &self.daemon_epoch)
            .field("conn_gen", &self.conn_gen)
            .field("title", &self.title)
            .field("canonical_payload", &"[REDACTED]")
            .field("payload_byte_len", &self.payload_byte_len)
            .field("canonical_action_digest", &self.canonical_action_digest)
            .field("risk_class", &self.risk_class)
            .field("decision_state", &self.decision_state)
            .field("delivery_state", &self.delivery_state)
            .field("vendor_resolution", &self.vendor_resolution)
            .field("chosen", &self.chosen)
            .finish()
    }
}

/// Axis 4: Workspace writer lease decoupled from process liveness (P0-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceWriterLease {
    pub worktree_path: String,
    pub holder_seat_id: SeatId,
    pub holder_connection_id: ConnectionId,
    pub lease_epoch: DaemonEpoch,
    pub process_tree_id: Option<String>,
    pub process_tree_verified_dead: bool,
    pub acquired_at: DateTime<Utc>,
    pub released_at: Option<DateTime<Utc>>,
}

impl WorkspaceWriterLease {
    /// Enforces §5.1 invariant: a lease cannot be released until OS-verified process-tree death.
    pub fn verify_releasable(&self) -> CoreResult<()> {
        if !self.process_tree_verified_dead {
            return Err(CoreError::rejected(
                RejectionCode::WriterLeaseHeld,
                format!(
                    "cannot release writer lease for seat `{}` until process tree is verified dead",
                    self.holder_seat_id
                ),
            ));
        }
        Ok(())
    }
}

/// Axis 5: First-class provider/account auth & quota health state (§5.1, P0-7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AuthState {
    Ok,
    Expired {
        reason: Option<String>,
    },
    RateLimited {
        bucket: String,
        reset_at: Option<DateTime<Utc>>,
    },
    QuotaExhausted {
        bucket: String,
        reset_at: Option<DateTime<Utc>>,
    },
    #[default]
    Unknown,
}

/// Derived 4-label campus animation state (§5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DerivedAnimationState {
    IdleSleeping,
    ReadyHot,
    RunningTurn,
    AwaitingApproval,
}

/// Where a seat works.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceKind {
    /// The project's own folder.
    Repository,
    /// A Git worktree this app created beside it.
    Worktree,
    /// A folder this app made for a project without one.
    AppFolder,
}

/// The seat's workspace as shown to people. A Companion never receives `display_path`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatWorkspaceView {
    pub kind: WorkspaceKind,
    pub display_path: Option<String>,
    pub branch: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelChange {
    #[default]
    NextTurn,
    NewSession,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptOptions {
    pub steer: PromptSteerOptions,
    pub attachments:
        Option<std::collections::BTreeMap<crate::policy::AttachmentKind, AttachmentMode>>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptSteerOptions {
    pub supported: bool,
    pub files: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentMode {
    Native,
    Path,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskListItemStatus {
    Pending,
    InProgress,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskListItem {
    pub content: String,
    pub status: TaskListItemStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveTaskList {
    pub turn_id: String,
    pub source_label: String,
    pub items: Vec<TaskListItem>,
    pub updated_at: DateTime<Utc>,
}

/// Kind of native CLI background job (timer, recurring schedule, shell/monitor, or background agent).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundTaskKind {
    Timer,
    Schedule,
    Command,
    Agent,
    Task,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundTaskStatus {
    Running,
    Waiting,
    Completed,
    Failed,
    Stopped,
}

impl BackgroundTaskStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::Waiting)
    }
}

/// Live summary of an active CLI-native background task, timer, or scheduled job on a Seat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTaskSummary {
    pub task_id: String,
    pub kind: BackgroundTaskKind,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Cron expression or timer duration label (e.g. `"*/5 * * * *"` or `"30s"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<String>,
    pub status: BackgroundTaskStatus,
    pub started_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Complete 5-axis runtime snapshot for one Seat sent to Desktop UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatRuntimeSnapshot {
    pub seat_id: SeatId,
    pub transport: TransportState,
    pub binding: SessionBindingState,
    pub fence: SessionFence,
    pub user_paused: bool,
    #[serde(default)]
    pub prompt_options: Option<PromptOptions>,
    #[serde(default)]
    pub rewind: Option<crate::review::RewindSupport>,
    #[serde(default)]
    pub model_change: ModelChange,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_task_list: Option<LiveTaskList>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub background_tasks: Vec<BackgroundTaskSummary>,
    pub active_operation: Option<OperationRecord>,
    pub pending_approvals: Vec<ApprovalRecord>,
    pub writer_lease: Option<WorkspaceWriterLease>,
    pub auth_state: AuthState,
    pub subagents: Vec<SubagentSummary>,
    pub derived_animation: DerivedAnimationState,
    pub updated_at: DateTime<Utc>,
    /// Filled in when a snapshot is read.
    #[serde(default)]
    pub workspace: Option<SeatWorkspaceView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_scheduled_wake_at: Option<DateTime<Utc>>,
}

impl SeatRuntimeSnapshot {
    /// Derives the 4-state campus animation label from the 5 orthogonal axes.
    pub fn compute_derived_animation(
        transport: TransportState,
        active_operation: Option<&OperationRecord>,
        pending_approvals: &[ApprovalRecord],
    ) -> DerivedAnimationState {
        Self::compute_derived_animation_with_stay_awake(
            transport,
            active_operation,
            pending_approvals,
            false,
        )
    }

    /// Derives the 4-state campus animation label, keeping stopped seats visually `ReadyHot`
    /// while inside the user's post-turn stay-awake window.
    pub fn compute_derived_animation_with_stay_awake(
        transport: TransportState,
        active_operation: Option<&OperationRecord>,
        pending_approvals: &[ApprovalRecord],
        stay_awake_active: bool,
    ) -> DerivedAnimationState {
        if pending_approvals
            .iter()
            .any(|a| a.decision_state == ApprovalDecisionState::Pending)
        {
            return DerivedAnimationState::AwaitingApproval;
        }
        if let Some(op) = active_operation {
            if op.state.is_actively_running() {
                return DerivedAnimationState::RunningTurn;
            }
        }
        match transport {
            TransportState::Connected | TransportState::Starting => DerivedAnimationState::ReadyHot,
            TransportState::Stopped if stay_awake_active => DerivedAnimationState::ReadyHot,
            TransportState::Stopped
            | TransportState::Draining
            | TransportState::Backoff
            | TransportState::Faulted => DerivedAnimationState::IdleSleeping,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliReviewDecision {
    pub review_id: String,
    pub turn_id: String,
    pub title: String,
    pub choice: ApprovalChoice,
    pub risk: ApprovalRiskClass,
}
