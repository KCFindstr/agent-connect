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
    pub fn child_id(&self) -> Option<&str> {
        match self {
            Self::Lead => None,
            Self::Child { child_id, .. } => Some(child_id),
        }
    }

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
    /// Continues a turn that a usage limit stopped.
    QuotaResume,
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

/// What a lead stop request expects to find running. A field left unset is not checked.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExpectedTurn {
    /// Known as soon as a prompt is dispatched, before the CLI reports a turn ID.
    pub operation_id: Option<OperationId>,
    pub turn_id: Option<String>,
}

impl From<Option<String>> for ExpectedTurn {
    fn from(turn_id: Option<String>) -> Self {
        Self {
            operation_id: None,
            turn_id,
        }
    }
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
    /// Answer shown prefilled on the card (option ids, or the text for a freeform question).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub default_answers: Vec<String>,
    /// Limits an answer must meet before it is sent back (from an MCP form's field schema).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<AnswerRules>,
}

/// The kind of number a freeform answer must be.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnswerValueType {
    Number,
    Integer,
}

/// A string format a freeform answer must match.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AnswerFormat {
    Email,
    Uri,
    Date,
    DateTime,
}

/// Limits on a question's answer. Text limits apply to each trimmed value, item limits to the count.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerRules {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value_type: Option<AnswerValueType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_length: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<AnswerFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maximum: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_items: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_items: Option<u64>,
}

impl AnswerRules {
    /// True when no limit is set.
    pub fn is_empty(&self) -> bool {
        self == &Self::default()
    }

    /// Checks one question's answer values; the error never quotes the value (it may be secret).
    pub fn check(&self, values: &[String]) -> Result<(), String> {
        let count = values.len() as u64;
        if let Some(min) = self.min_items {
            if count < min {
                return Err(format!("needs at least {min} choices"));
            }
        }
        if let Some(max) = self.max_items {
            if count > max {
                return Err(format!("allows at most {max} choices"));
            }
        }
        for value in values {
            let value = value.trim();
            let length = value.chars().count() as u64;
            if let Some(min) = self.min_length {
                if length < min {
                    return Err(format!("needs at least {min} characters"));
                }
            }
            if let Some(max) = self.max_length {
                if length > max {
                    return Err(format!("allows at most {max} characters"));
                }
            }
            if let Some(format) = self.format {
                if !answer_matches_format(format, value) {
                    let name = match format {
                        AnswerFormat::Email => "an email address",
                        AnswerFormat::Uri => "a URI",
                        AnswerFormat::Date => "a date (YYYY-MM-DD)",
                        AnswerFormat::DateTime => "a date and time (RFC 3339)",
                    };
                    return Err(format!("needs {name}"));
                }
            }
            let number = match self.value_type {
                Some(AnswerValueType::Integer) => match value.parse::<i64>() {
                    Ok(number) => Some(number as f64),
                    Err(_) => return Err("needs a whole number".into()),
                },
                Some(AnswerValueType::Number) => match value.parse::<f64>() {
                    Ok(number) if number.is_finite() => Some(number),
                    _ => return Err("needs a number".into()),
                },
                None => None,
            };
            if let Some(number) = number {
                if let Some(min) = self.minimum.as_ref().and_then(serde_json::Number::as_f64) {
                    if number < min {
                        return Err(format!(
                            "needs a number of at least {}",
                            self.minimum
                                .as_ref()
                                .map(ToString::to_string)
                                .unwrap_or_default()
                        ));
                    }
                }
                if let Some(max) = self.maximum.as_ref().and_then(serde_json::Number::as_f64) {
                    if number > max {
                        return Err(format!(
                            "needs a number of at most {}",
                            self.maximum
                                .as_ref()
                                .map(ToString::to_string)
                                .unwrap_or_default()
                        ));
                    }
                }
            }
        }
        Ok(())
    }
}

/// Whether `value` matches `format`, loosely for email and URI, strictly for dates.
pub fn answer_matches_format(format: AnswerFormat, value: &str) -> bool {
    if value.chars().any(char::is_whitespace) {
        return false;
    }
    match format {
        AnswerFormat::Email => {
            let mut parts = value.split('@');
            let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next())
            else {
                return false;
            };
            !local.is_empty()
                && domain.contains('.')
                && !domain.starts_with('.')
                && !domain.ends_with('.')
                && !domain.contains("..")
        }
        AnswerFormat::Uri => {
            let Some((scheme, rest)) = value.split_once(':') else {
                return false;
            };
            let mut chars = scheme.chars();
            chars.next().is_some_and(|c| c.is_ascii_alphabetic())
                && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
                && !rest.is_empty()
        }
        AnswerFormat::Date => {
            value.len() == 10
                && chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
                && value.bytes().enumerate().all(|(idx, byte)| {
                    if idx == 4 || idx == 7 {
                        byte == b'-'
                    } else {
                        byte.is_ascii_digit()
                    }
                })
        }
        AnswerFormat::DateTime => chrono::DateTime::parse_from_rfc3339(value).is_ok(),
    }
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

impl AuthState {
    /// The usage limit in force: its bucket and when it resets.
    pub fn limit(&self) -> Option<(&str, Option<DateTime<Utc>>)> {
        match self {
            Self::RateLimited { bucket, reset_at } | Self::QuotaExhausted { bucket, reset_at } => {
                Some((bucket, *reset_at))
            }
            _ => None,
        }
    }
}

/// A turn that a usage limit stopped and that continues by itself once the limit resets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaResume {
    pub operation_id: OperationId,
    pub turn_id: String,
    /// `None` when the CLI gave no reset time.
    pub resume_at: Option<DateTime<Utc>>,
    /// False after the user turned it off. It can be turned on again until another turn starts.
    pub enabled: bool,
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
    /// A step the agent gave up on (Antigravity `update_steps` reports these).
    Failed,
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

/// When a seat last worked, and when the user last wrote to it. Null before the first one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatTurnTimes {
    /// The start or the end of its latest turn, whoever started it.
    #[serde(default)]
    pub last_turn_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub last_prompt_at: Option<DateTime<Utc>>,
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
    /// Native turn ID of an active autonomous wake when `active_operation` is `None`,
    /// allowing UI stop requests to fence against turn rollover.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_autonomous_turn_id: Option<String>,
    pub pending_approvals: Vec<ApprovalRecord>,
    pub writer_lease: Option<WorkspaceWriterLease>,
    pub auth_state: AuthState,
    pub subagents: Vec<SubagentSummary>,
    pub derived_animation: DerivedAnimationState,
    pub updated_at: DateTime<Utc>,
    /// Filled in when a snapshot is read.
    #[serde(default)]
    pub workspace: Option<SeatWorkspaceView>,
    /// Filled in when a snapshot is read.
    #[serde(default, flatten)]
    pub turn_times: SeatTurnTimes,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_scheduled_wake_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_resume: Option<QuotaResume>,
    /// Queued work (including project talk and commands) needs a fresh connection.
    #[serde(default)]
    pub cli_restart_pending: bool,
}

impl SeatRuntimeSnapshot {
    /// A reusable connection by itself is neither a running job nor a reason to stay awake.
    pub fn has_background_work(&self) -> bool {
        self.background_tasks
            .iter()
            .any(|task| task.status.is_active())
            || self
                .subagents
                .iter()
                .any(|child| child.lifecycle_state != crate::domain::SubagentLifecycleState::Idle)
            || self
                .pending_approvals
                .iter()
                .any(|a| a.state == ApprovalState::Pending)
            || self.active_autonomous_turn_id.is_some()
    }

    pub fn animation_for_activity(&self, stay_awake: bool) -> DerivedAnimationState {
        // A wake may publish its first frame before the transport snapshot catches up.
        if self.active_autonomous_turn_id.is_some()
            && self.active_operation.is_none()
            && self.pending_approvals.is_empty()
        {
            return DerivedAnimationState::RunningTurn;
        }
        let derived = Self::compute_derived_animation_with_stay_awake(
            self.transport,
            self.active_operation.as_ref(),
            &self.pending_approvals,
            stay_awake,
        );
        if self.transport == TransportState::Connected
            && self.binding == SessionBindingState::Bound
            && self.active_operation.is_none()
            && derived == DerivedAnimationState::ReadyHot
        {
            if !stay_awake && !self.has_background_work() {
                return DerivedAnimationState::IdleSleeping;
            }
        }
        derived
    }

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

#[cfg(test)]
mod answer_rules_tests {
    use super::*;

    fn check(rules: &AnswerRules, values: &[&str]) -> Result<(), String> {
        let values: Vec<String> = values.iter().map(|value| value.to_string()).collect();
        rules.check(&values)
    }

    #[test]
    fn text_limits_count_characters_of_the_trimmed_value() {
        let rules = AnswerRules {
            min_length: Some(2),
            max_length: Some(3),
            ..Default::default()
        };
        assert!(check(&rules, &["ab"]).is_ok());
        assert!(check(&rules, &["  日本語 "]).is_ok());
        assert!(check(&rules, &["a"]).is_err());
        assert!(check(&rules, &["abcd"]).is_err());
    }

    #[test]
    fn formats_accept_good_values_and_refuse_bad_ones() {
        let cases = [
            (AnswerFormat::Email, "ada@example.com", "ada@example"),
            (
                AnswerFormat::Email,
                "a.b+c@sub.example.org",
                "a@b@example.com",
            ),
            (AnswerFormat::Uri, "https://example.com/x", "example.com"),
            (AnswerFormat::Uri, "mailto:ada@example.com", "1http://x"),
            (AnswerFormat::Date, "2026-02-28", "2026-02-30"),
            (AnswerFormat::Date, "2024-02-29", "2026-2-3"),
            (
                AnswerFormat::DateTime,
                "2026-12-16T09:30:00Z",
                "2026-12-16 09:30",
            ),
            (
                AnswerFormat::DateTime,
                "2026-12-16T09:30:00-08:00",
                "2026-12-16",
            ),
        ];
        for (format, good, bad) in cases {
            assert!(
                answer_matches_format(format, good),
                "{format:?} should accept {good}"
            );
            assert!(
                !answer_matches_format(format, bad),
                "{format:?} should refuse {bad}"
            );
        }
        assert!(!answer_matches_format(
            AnswerFormat::Email,
            "ada @example.com"
        ));
    }

    #[test]
    fn number_limits_check_kind_and_range() {
        let integer = AnswerRules {
            value_type: Some(AnswerValueType::Integer),
            minimum: Some(1.into()),
            maximum: Some(10.into()),
            ..Default::default()
        };
        assert!(check(&integer, &["1"]).is_ok());
        assert!(check(&integer, &["10"]).is_ok());
        assert!(check(&integer, &["0"]).is_err());
        assert!(check(&integer, &["11"]).is_err());
        assert!(check(&integer, &["2.5"]).is_err());
        assert!(check(&integer, &["two"]).is_err());

        let number = AnswerRules {
            value_type: Some(AnswerValueType::Number),
            minimum: serde_json::Number::from_f64(0.5),
            ..Default::default()
        };
        assert!(check(&number, &["0.5"]).is_ok());
        assert!(check(&number, &["2.25"]).is_ok());
        assert!(check(&number, &["0.4"]).is_err());
        assert!(check(&number, &["NaN"]).is_err());
        assert!(check(&number, &["inf"]).is_err());
    }

    #[test]
    fn item_limits_count_the_choices() {
        let rules = AnswerRules {
            min_items: Some(2),
            max_items: Some(3),
            ..Default::default()
        };
        assert!(check(&rules, &["a"]).is_err());
        assert!(check(&rules, &["a", "b"]).is_ok());
        assert!(check(&rules, &["a", "b", "c", "d"]).is_err());
    }

    #[test]
    fn errors_never_quote_the_answer() {
        let rules = AnswerRules {
            max_length: Some(3),
            format: Some(AnswerFormat::Email),
            ..Default::default()
        };
        let error = check(&rules, &["hunter2-secret"]).unwrap_err();
        assert!(!error.contains("hunter2"));
    }

    #[test]
    fn questions_without_defaults_or_rules_serialize_as_before() {
        let question = InteractiveQuestion {
            question_id: "q".into(),
            prompt: "Q".into(),
            options: Vec::new(),
            multi_select: false,
            allow_freeform: true,
            is_secret: false,
            optional: false,
            default_answers: Vec::new(),
            rules: None,
        };
        let json = serde_json::to_value(&question).unwrap();
        assert!(json.get("defaultAnswers").is_none());
        assert!(json.get("rules").is_none());
        let with_rules = InteractiveQuestion {
            default_answers: vec!["x".into()],
            rules: Some(AnswerRules {
                format: Some(AnswerFormat::DateTime),
                min_items: Some(1),
                ..Default::default()
            }),
            ..question
        };
        let json = serde_json::to_value(&with_rules).unwrap();
        assert_eq!(json["defaultAnswers"], serde_json::json!(["x"]));
        assert_eq!(
            json["rules"],
            serde_json::json!({"format": "date-time", "minItems": 1})
        );
        let back: InteractiveQuestion = serde_json::from_value(json).unwrap();
        assert_eq!(back, with_rules);
    }
}
