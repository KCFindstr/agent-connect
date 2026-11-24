use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::domain::SubagentSummary;
use crate::ids::{ApprovalId, ClientRequestId, ConnGen, DaemonEpoch, OperationId, SeatId};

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

/// Monotonic fencing tuple carried on every write, approval, and notification (§5.1).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionFence {
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub harness_session_id: Option<String>,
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
}

/// Kind of Guild-dispatched operation occupying a seat's operation slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationKind {
    UserPrompt,
    SlashCommand,
    AgentWake,
    ProjectTalk,
    SubagentDirectTurn,
    PtyHandoff,
}

/// Durable operation record (`operations`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationRecord {
    pub op_id: OperationId,
    pub seat_id: SeatId,
    pub client_request_id: ClientRequestId,
    pub kind: OperationKind,
    pub state: OperationState,
    pub harness_turn_id: Option<String>,
    pub daemon_epoch: DaemonEpoch,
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

/// Approval lifecycle state with atomic Pending -> Decided CAS (§5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalState {
    Pending,
    Decided,
    Expired,
    ResolvedByVendor,
}

/// Axis 3: Single concurrent approval or interactive question entry (`approvals`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRecord {
    pub approval_id: ApprovalId,
    pub seat_id: SeatId,
    pub child_id: Option<String>,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub native_request_id: String,
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub item_id: Option<String>,
    pub title: String,
    /// Full canonical, non-truncated command or diff payload (§10.2).
    pub canonical_payload: String,
    pub payload_byte_len: usize,
    pub canonical_action_digest: String,
    pub cwd: Option<String>,
    pub risk_class: ApprovalRiskClass,
    pub allowed_choices: Vec<ApprovalChoice>,
    pub state: ApprovalState,
    pub chosen: Option<ApprovalChoice>,
    pub decided_by: Option<String>,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

/// Axis 4: Workspace writer lease decoupled from process liveness (§5.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceWriterLease {
    pub worktree_path: String,
    pub holder_seat_id: SeatId,
    pub lease_epoch: DaemonEpoch,
    pub process_tree_verified_dead: bool,
    pub acquired_at: DateTime<Utc>,
}

/// Axis 5: First-class provider/account auth & quota health state (§5.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "kind", rename_all = "snake_case")]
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

/// Derived 4-label animation view state strictly for PixiJS visuals (§5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DerivedAnimationState {
    IdleSleeping,
    ReadyHot,
    RunningTurn,
    AwaitingApproval,
}

/// Complete 5-axis runtime snapshot for one Seat sent to UI & Companion clients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatRuntimeSnapshot {
    pub seat_id: SeatId,
    pub transport: TransportState,
    pub binding: SessionBindingState,
    pub fence: SessionFence,
    pub user_paused: bool,
    pub active_operation: Option<OperationRecord>,
    pub pending_approvals: Vec<ApprovalRecord>,
    pub writer_lease: Option<WorkspaceWriterLease>,
    pub auth_state: AuthState,
    pub subagents: Vec<SubagentSummary>,
    pub derived_animation: DerivedAnimationState,
    pub updated_at: DateTime<Utc>,
}

impl SeatRuntimeSnapshot {
    /// Derives the 4-state PixiJS visual animation label from the 5 orthogonal axes.
    pub fn compute_derived_animation(
        transport: TransportState,
        active_operation: Option<&OperationRecord>,
        pending_approvals: &[ApprovalRecord],
    ) -> DerivedAnimationState {
        if pending_approvals
            .iter()
            .any(|a| a.state == ApprovalState::Pending)
        {
            return DerivedAnimationState::AwaitingApproval;
        }
        if let Some(op) = active_operation {
            if !op.state.is_terminal() {
                return DerivedAnimationState::RunningTurn;
            }
        }
        match transport {
            TransportState::Connected | TransportState::Starting => DerivedAnimationState::ReadyHot,
            TransportState::Stopped
            | TransportState::Draining
            | TransportState::Backoff
            | TransportState::Faulted => DerivedAnimationState::IdleSleeping,
        }
    }
}
