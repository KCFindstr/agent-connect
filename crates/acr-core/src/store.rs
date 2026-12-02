use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::causal::{CausalBranchContext, WakeDecision, WakeReservation};
use crate::domain::{ProjectPod, ProjectWorkspaceSummary, SeatInstance, TownObject, TownTile};
use crate::error::CoreResult;
use crate::ids::{
    ConnGen, ConnectionId, DaemonEpoch, GrantId, OperationId, PolicyRevision, ProjectId, SeatId,
    TaskId,
};
use crate::ledgers::{
    AccountQuotaRecord, ModelCareerView, RewardEvent, SessionContextMetrics, UsageSample,
};
use crate::policy::{
    ApprovalDecisionRequest, OperationAdmissionAck, OperationAdmissionRequest, Principal,
};
use crate::runtime::{
    ApprovalChoice, ApprovalDecisionState, ApprovalRecord, ApprovalRiskClass, OperationState,
    PendingRequestPayload, SeatRuntimeSnapshot, ThreadScope,
};
use crate::whiteboard::{
    GuildBoardDeltaPage, OutboxDelivery, WhiteboardArtifact, WhiteboardPost, WhiteboardTask,
    WhiteboardTaskStatus,
};

/// Current SQLite schema version enforced on boot (blocks incompatible rollbacks, §5.3, P0-02).
pub const SCHEMA_VERSION: u32 = 6;

/// Embedded initial SQLite WAL migration DDL (v1).
pub const MIGRATION_0001_INIT_SQL: &str = include_str!("../migrations/0001_init.sql");

/// Embedded v2 hardening migration replacing legacy v1 slot index, lease triggers,
/// topology triggers, and adding approval decision idempotency/resolution columns (P0-02, P0-04).
pub const MIGRATION_0002_HARDEN_SQL: &str =
    include_str!("../migrations/0002_harden_slots_and_triggers.sql");

/// Embedded v3 repair migration fixing `trg_seat_instances_protect_pinned_artifacts`, adding
/// reverse topology & integer storage guards, approval delivery claim columns, monotonic
/// whiteboard sequences, and durable undo log (P0-02, P0-04, P1-07, P1-09, P1-15, P1-18).
pub const MIGRATION_0003_REPAIR_SQL: &str =
    include_str!("../migrations/0003_repair_triggers_and_topology.sql");

/// Embedded v4 migration adding coordinator deletion guard and operations integer storage guards (P1-09, P1-15).
pub const MIGRATION_0004_COORD_DELETE_AND_COUNTERS_SQL: &str =
    include_str!("../migrations/0004_coordinator_delete_and_counter_guards.sql");

/// Embedded v5 migration adding `rug_pod` Project Carpet station kind & optional per-project budget caps.
pub const MIGRATION_0005_PROJECT_CARPETS_AND_BUDGETS_SQL: &str =
    include_str!("../migrations/0005_project_carpets_and_budgets.sql");

const MIGRATION_0006_ACTIVITY_LOG_SQL: &str = include_str!("../migrations/0006_activity_log.sql");

/// Migration descriptor for WAL-aware pre-migration backup + sequential upgrades.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SchemaMigration {
    pub version: u32,
    pub name: &'static str,
    pub sql: &'static str,
}

pub const MIGRATIONS: &[SchemaMigration] = &[
    SchemaMigration {
        version: 1,
        name: "0001_init",
        sql: MIGRATION_0001_INIT_SQL,
    },
    SchemaMigration {
        version: 2,
        name: "0002_harden_slots_and_triggers",
        sql: MIGRATION_0002_HARDEN_SQL,
    },
    SchemaMigration {
        version: 3,
        name: "0003_repair_triggers_and_topology",
        sql: MIGRATION_0003_REPAIR_SQL,
    },
    SchemaMigration {
        version: 4,
        name: "0004_coordinator_delete_and_counter_guards",
        sql: MIGRATION_0004_COORD_DELETE_AND_COUNTERS_SQL,
    },
    SchemaMigration {
        version: 5,
        name: "0005_project_carpets_and_budgets",
        sql: MIGRATION_0005_PROJECT_CARPETS_AND_BUDGETS_SQL,
    },
    SchemaMigration {
        version: 6,
        name: "0006_activity_log",
        sql: MIGRATION_0006_ACTIVITY_LOG_SQL,
    },
];

/// Unsequenced event payload supplied to the single SQLite writer task (P0-1).
/// `seq` is strictly allocated by SQLite `AUTOINCREMENT` on commit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventInput {
    pub seat_id: SeatId,
    pub connection_id: ConnectionId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub turn_id: Option<String>,
    pub normalized_kind: String,
    /// Secret-redacted structured payload object.
    pub payload: Map<String, Value>,
    pub created_at: DateTime<Utc>,
}

/// Committed append-only agent event envelope carrying writer-assigned `seq` (P0-1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommittedAgentEvent {
    pub seq: i64,
    pub seat_id: SeatId,
    pub connection_id: ConnectionId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub turn_id: Option<String>,
    pub normalized_kind: String,
    pub payload: Map<String, Value>,
    pub created_at: DateTime<Utc>,
}

/// Complete serializable Desktop Guildhouse Campus snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CampusSnapshot {
    pub daemon_epoch: DaemonEpoch,
    pub schema_version: u32,
    pub tiles: Vec<TownTile>,
    pub objects: Vec<TownObject>,
    pub projects: Vec<ProjectPod>,
    pub seats: Vec<SeatInstance>,
    pub runtimes: Vec<SeatRuntimeSnapshot>,
    #[serde(default)]
    pub project_workspaces: Vec<ProjectWorkspaceSummary>,
    pub generated_at: DateTime<Utc>,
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
    pub expires_at: DateTime<Utc>,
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
    pub allow_multiple_seats_per_family: bool,
    pub coordinator_seat_id: Option<SeatId>,
    pub policy_revision: PolicyRevision,
    #[serde(default)]
    pub max_turns_per_hour: Option<u32>,
    #[serde(default)]
    pub max_tokens_per_hour: Option<i64>,
    #[serde(default)]
    pub max_spend_usd_per_day: Option<f64>,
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
            allow_multiple_seats_per_family: project.allow_multiple_seats_per_family,
            coordinator_seat_id: project.coordinator_seat_id,
            policy_revision: project.policy_revision,
            max_turns_per_hour: project.max_turns_per_hour,
            max_tokens_per_hour: project.max_tokens_per_hour,
            max_spend_usd_per_day: project.max_spend_usd_per_day,
            rug_bounds,
        }
    }
}

/// Scope-filtered Companion seat summary hydrating live `activeTurnId` for turn-fenced Stop (FE-P0-07).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionSeatSummary {
    #[serde(flatten)]
    pub seat: SeatInstance,
    #[serde(default)]
    pub active_turn_id: Option<String>,
}

/// Scope-filtered Remote Companion snapshot omitting host paths & raw approval payloads (P1-13).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionCampusSnapshot {
    pub daemon_epoch: DaemonEpoch,
    pub projects: Vec<CompanionProjectSummary>,
    pub seats: Vec<CompanionSeatSummary>,
    pub pending_approvals: Vec<CompanionPendingApprovalSummary>,
    /// Authoritative host remote approval policy readable by all scoped Companion grants (R2 P1 #3).
    #[serde(default)]
    pub remote_approval_policy: crate::policy::RemoteApprovalPolicy,
    /// Whether host Companion configuration requires step-up auth for high-risk approvals (R2 P1 #3).
    #[serde(default)]
    pub require_step_up_for_high_risk: bool,
    pub generated_at: DateTime<Utc>,
}

/// Authoritative transactional Event Log, Operation, Approval, and Outbox contract (P0-1..P0-3).
#[async_trait]
pub trait EventStore: Send + Sync {
    /// Opens WAL database, verifies pragmas/schema version, runs pre-migration backup, and persists fresh epoch.
    async fn open_and_advance_epoch(&self) -> CoreResult<DaemonEpoch>;

    async fn current_daemon_epoch(&self) -> CoreResult<DaemonEpoch>;

    /// Atomically validates target, deduplicates `(principal, client_request_id)` by request digest,
    /// allocates/reuses `root_causal_id`, and persists the queued operation + event in ONE transaction.
    async fn admit_operation(
        &self,
        principal: &Principal,
        request: &OperationAdmissionRequest,
        request_digest: &str,
    ) -> CoreResult<OperationAdmissionAck>;

    /// Atomically validates `OperationState::validate_transition`, fences `(connection_id, conn_gen)`,
    /// and enforces unique live slot per `(seat_id, target_thread)`.
    async fn transition_operation(
        &self,
        op_id: &OperationId,
        expected_state: OperationState,
        next_state: OperationState,
        target_thread: &ThreadScope,
        harness_turn_id: Option<&str>,
    ) -> CoreResult<()>;

    /// Persists a connection-scoped pending approval/question request.
    async fn record_pending_approval(&self, approval: &ApprovalRecord) -> CoreResult<()>;

    /// Atomic pending-state CAS verifying full fence, expiry, canonical digest, allowed choice,
    /// and optional one-use remote challenge consumption.
    async fn decide_pending_approval(
        &self,
        principal: &Principal,
        decision: &ApprovalDecisionRequest,
    ) -> CoreResult<ApprovalRecord>;

    async fn expire_approvals_before_epoch(&self, epoch: DaemonEpoch) -> CoreResult<u64>;

    /// Atomically commits redacted events (allocating `seq`) and transactional outbox deliveries
    /// with causal root budget reservation in a single SQLite writer transaction.
    async fn commit_events_and_outbox(
        &self,
        events: &[AgentEventInput],
        outbox: &[OutboxDelivery],
        branch: Option<&CausalBranchContext>,
    ) -> CoreResult<(
        Vec<CommittedAgentEvent>,
        Vec<(WakeDecision, Option<WakeReservation>)>,
    )>;
}

/// Storage contract for the 4 strictly separated measurement ledgers (§5.3, P1-11).
#[async_trait]
pub trait LedgerStore: Send + Sync {
    async fn upsert_account_quota(&self, record: &AccountQuotaRecord) -> CoreResult<()>;
    async fn list_account_quotas(&self) -> CoreResult<Vec<AccountQuotaRecord>>;
    async fn record_usage_sample(&self, sample: &UsageSample) -> CoreResult<()>;
    async fn upsert_session_context(&self, metrics: &SessionContextMetrics) -> CoreResult<()>;
    async fn append_reward_event(&self, reward: &RewardEvent) -> CoreResult<()>;
    async fn list_model_careers(&self) -> CoreResult<Vec<ModelCareerView>>;
}

/// Storage contract for Project Pod Whiteboards, Grants & Campus Snapshots (P1-8).
#[async_trait]
pub trait WorldStore: Send + Sync {
    async fn load_campus_snapshot(&self) -> CoreResult<CampusSnapshot>;
    async fn load_companion_snapshot(&self, device_id: &str)
        -> CoreResult<CompanionCampusSnapshot>;

    /// Strictly `[Guild]`-only bounded delta read advancing the seat's durable cursor (`board_read()`).
    async fn read_guild_board_deltas(
        &self,
        project_id: &ProjectId,
        seat_id: &SeatId,
        limit: u32,
    ) -> CoreResult<GuildBoardDeltaPage>;

    /// Strictly read-only UI projection of native vendor feeds (NEVER exposed to MCP `board_read()`).
    async fn list_native_projection_posts(
        &self,
        project_id: &ProjectId,
        limit: u32,
    ) -> CoreResult<Vec<WhiteboardPost>>;

    async fn list_whiteboard_tasks(
        &self,
        project_id: &ProjectId,
    ) -> CoreResult<Vec<WhiteboardTask>>;

    /// Optimistically locked task claim/status transition enforcing agent `REVIEW` cap (P1-8).
    async fn transition_whiteboard_task(
        &self,
        principal: &Principal,
        task_id: &TaskId,
        expected_version: i64,
        next_status: WhiteboardTaskStatus,
        claim_seat_id: Option<&SeatId>,
    ) -> CoreResult<WhiteboardTask>;

    async fn list_whiteboard_artifacts(
        &self,
        project_id: &ProjectId,
    ) -> CoreResult<Vec<WhiteboardArtifact>>;

    /// Atomic single-use cross-project grant consumption bound to exact actor/action/digest/policy (P1-8).
    async fn consume_cross_project_grant(
        &self,
        grant_id: &GrantId,
        from_seat_id: &SeatId,
        to_seat_id: &SeatId,
        action: &str,
        payload_digest: &str,
        policy_revision: PolicyRevision,
    ) -> CoreResult<()>;
}
