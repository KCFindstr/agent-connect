use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::domain::{
    ProjectPod, ProjectWorkspaceSummary, SeatInstance, TownObject, TownTile, TownWall,
};
use crate::ids::{ConnGen, ConnectionId, DaemonEpoch, PolicyRevision, ProjectId, SeatId};
use crate::runtime::{
    ApprovalChoice, ApprovalDecisionState, ApprovalRiskClass, PendingRequestPayload,
    SeatRuntimeSnapshot,
};

/// Newest SQLite schema step this app knows (the last entry of `MIGRATIONS` in `sqlite/mod.rs`).
pub const SCHEMA_VERSION: u32 = 16;

pub const INITIAL_SCHEMA_SQL: &str = include_str!("../migrations/0001_init.sql");

/// Complete serializable Desktop Guildhouse Campus snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CampusSnapshot {
    pub daemon_epoch: DaemonEpoch,
    pub schema_version: u32,
    /// Stable, non-sensitive opaque ID persisted inside this SQLite database (`daemon_meta['store_id']`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_id: Option<String>,
    pub tiles: Vec<TownTile>,
    /// Restyled back-wall segments (`town_walls`); unset segments use their side default.
    #[serde(default)]
    pub walls: Vec<TownWall>,
    pub objects: Vec<TownObject>,
    pub projects: Vec<ProjectPod>,
    pub seats: Vec<SeatInstance>,
    pub runtimes: Vec<SeatRuntimeSnapshot>,
    #[serde(default)]
    pub project_workspaces: Vec<ProjectWorkspaceSummary>,
    #[serde(default)]
    pub seat_personas: crate::persona::SeatPersonaMap,
    /// User-authored custom persona library persisted in SQLite (`custom_personas`).
    #[serde(default)]
    pub custom_personas: Vec<crate::persona::CustomPersona>,
    /// Filled in by the daemon. Empty when everything works.
    #[serde(default)]
    pub health_problems: Vec<HealthProblem>,
    pub generated_at: DateTime<Utc>,
}

/// Something wrong with this installation that the user should know.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthProblem {
    /// The `acr` program that gives agents their room tools is not beside the app.
    RoomToolsMissing,
}

/// Scope-filtered Companion summary of a pending approval (omits full `canonical_payload` & host paths, P1-13).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionPendingApprovalSummary {
    pub approval_id: String,
    pub seat_id: SeatId,
    pub connection_id: ConnectionId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub title: String,
    pub payload_byte_len: u32,
    pub canonical_action_digest: String,
    pub risk_class: ApprovalRiskClass,
    pub decision_state: ApprovalDecisionState,
    pub expires_at: Option<DateTime<Utc>>,
    /// Normalized allowed choices fallback when vendor offers no opaque choiceIds (FE-P0-06).
    #[serde(default)]
    pub allowed_choices: Vec<ApprovalChoice>,
    /// Tagged request variant preserving offered vendor `choiceId`s and `UserInputQuestions` (FE-P0-06).
    /// For `ToolApproval`, summary clears raw `canonicalPayload` & `cwd` until authorized full read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<PendingRequestPayload>,
}

/// Scope-filtered Companion Project Pod view (omits host filesystem `repoPath`, P1-13).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionProjectSummary {
    pub id: ProjectId,
    pub name: String,
    pub accent_color: String,
    pub shape_glyph: String,
    pub collaboration_mode: crate::domain::CollaborationMode,
    pub trusted: bool,
    pub default_approval_mode: Option<crate::domain::ApprovalMode>,
    pub agent_wakes: bool,
    pub agent_turns_per_minute: Option<u32>,
    #[serde(default)]
    pub use_worktrees: bool,
    #[serde(default)]
    pub default_autonomy_mode: Option<crate::domain::AutonomyMode>,
    #[serde(default)]
    pub wake_debounce_seconds: Option<u32>,
    #[serde(default)]
    pub max_concurrent_turns: Option<u32>,
    pub coordinator_seat_id: Option<SeatId>,
    pub policy_revision: PolicyRevision,
    #[serde(default)]
    pub rug_bounds: Option<crate::domain::ProjectRugBounds>,
}

impl CompanionProjectSummary {
    /// Projects a `ProjectPod` into the remote-safe Companion DTO, strictly omitting
    /// host filesystem `repo_path` and `repo_trust_hash` (P1-13).
    pub fn from_project_pod(
        project: ProjectPod,
        rug_bounds: Option<crate::domain::ProjectRugBounds>,
    ) -> Self {
        Self {
            id: project.id,
            name: project.name,
            accent_color: project.accent_color,
            shape_glyph: project.shape_glyph,
            collaboration_mode: project.collaboration_mode,
            trusted: project.trusted,
            default_approval_mode: project.default_approval_mode,
            agent_wakes: project.agent_wakes,
            agent_turns_per_minute: project.agent_turns_per_minute,
            use_worktrees: project.use_worktrees,
            default_autonomy_mode: project.default_autonomy_mode,
            wake_debounce_seconds: project.wake_debounce_seconds,
            max_concurrent_turns: project.max_concurrent_turns,
            coordinator_seat_id: project.coordinator_seat_id,
            policy_revision: project.policy_revision,
            rug_bounds,
        }
    }
}

/// Outcome of the latest settled turn on a seat, exposed in summary-only Companion snapshots so
/// Pocket Companion never misreports failed or cancelled turns as completed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompanionTurnOutcome {
    Completed,
    Failed,
    Cancelled,
}

/// Scope-filtered Companion seat summary hydrating live `activeTurnId` for turn-fenced Stop (FE-P0-07).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionSeatSummary {
    #[serde(flatten)]
    pub seat: SeatInstance,
    #[serde(default)]
    pub active_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn_outcome: Option<CompanionTurnOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_turn_kind: Option<crate::runtime::OperationKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_turn_thread_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_task_list: Option<crate::runtime::LiveTaskList>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub background_tasks: Vec<crate::runtime::BackgroundTaskSummary>,
    #[serde(default)]
    pub prompt_options: Option<crate::runtime::PromptOptions>,
    #[serde(default)]
    pub model_change: crate::runtime::ModelChange,
    #[serde(default)]
    pub workspace: Option<CompanionSeatWorkspace>,
    #[serde(default, flatten)]
    pub turn_times: crate::runtime::SeatTurnTimes,
    /// Which persona the seat wears, without any of its text.
    #[serde(default)]
    pub persona: Option<crate::persona::CompanionSeatPersona>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_scheduled_wake_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_resume: Option<crate::runtime::QuotaResume>,
    #[serde(default)]
    pub cli_restart_pending: bool,
}

/// A seat's workspace without any path on this computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionSeatWorkspace {
    pub kind: crate::runtime::WorkspaceKind,
    pub branch: Option<String>,
}

/// Scope-filtered Remote Companion snapshot omitting host paths & raw approval payloads (P1-13).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionCampusSnapshot {
    pub daemon_epoch: DaemonEpoch,
    /// Stable, non-sensitive opaque ID persisted inside this SQLite database (`daemon_meta['store_id']`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_id: Option<String>,
    pub projects: Vec<CompanionProjectSummary>,
    pub seats: Vec<CompanionSeatSummary>,
    pub pending_approvals: Vec<CompanionPendingApprovalSummary>,
    /// Authoritative host remote approval policy readable by all scoped Companion grants (R2 P1 #3).
    #[serde(default)]
    pub remote_approval_policy: crate::policy::RemoteApprovalPolicy,
    /// Whether host Companion configuration requires step-up auth for high-risk approvals (R2 P1 #3).
    #[serde(default)]
    pub require_step_up_for_high_risk: bool,
    #[serde(default)]
    pub quota_history_available: bool,
    pub seat_model: bool,
    #[serde(default)]
    pub project_approval_mode: bool,
    /// True when the authenticated device holds unrestricted `companion:desktop` authority.
    #[serde(default)]
    pub desktop_access: bool,
    /// True when the host supports toggling `keepAwakeOnAc` and the caller has desktop authority.
    #[serde(default)]
    pub keep_awake_available: bool,
    /// Unredacted full campus snapshot included ONLY for `companion:desktop` grants.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_snapshot: Option<CampusSnapshot>,
    pub generated_at: DateTime<Utc>,
}
