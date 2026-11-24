use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::domain::{ProjectPod, SeatInstance, TownObject, TownTile};
use crate::error::CoreResult;
use crate::ids::{ConnGen, DaemonEpoch, ProjectId, SeatId};
use crate::ledgers::{
    AccountQuotaRecord, ModelCareerView, RewardEvent, SessionContextMetrics, UsageSample,
};
use crate::runtime::{ApprovalRecord, OperationRecord, SeatRuntimeSnapshot};
use crate::whiteboard::{OutboxDelivery, WhiteboardArtifact, WhiteboardPost, WhiteboardTask};

/// Current SQLite schema version enforced on boot (blocks incompatible rollbacks, §5.3).
pub const SCHEMA_VERSION: u32 = 1;

/// Embedded initial SQLite WAL migration DDL.
pub const MIGRATION_0001_INIT_SQL: &str = include_str!("../migrations/0001_init.sql");

/// Migration descriptor for WAL-aware pre-migration backup + sequential upgrades.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SchemaMigration {
    pub version: u32,
    pub name: &'static str,
    pub sql: &'static str,
}

pub const MIGRATIONS: &[SchemaMigration] = &[SchemaMigration {
    version: 1,
    name: "0001_init",
    sql: MIGRATION_0001_INIT_SQL,
}];

/// Append-only normalized agent event envelope (`agent_events`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventRecord {
    pub seq: i64,
    pub seat_id: SeatId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub turn_id: Option<String>,
    pub normalized_kind: String,
    pub payload: serde_json::Value,
    pub created_at: DateTime<Utc>,
}

/// Complete serializable Campus state snapshot delivered to Desktop & Companion UIs.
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
    pub generated_at: DateTime<Utc>,
}

/// Authoritative Event Log, Operation, Approval, and Outbox storage contract (§5.3).
#[async_trait]
pub trait EventStore: Send + Sync {
    async fn current_daemon_epoch(&self) -> CoreResult<DaemonEpoch>;
    async fn bump_daemon_epoch(&self) -> CoreResult<DaemonEpoch>;
    async fn append_event(&self, event: &AgentEventRecord) -> CoreResult<i64>;
    async fn upsert_operation(&self, op: &OperationRecord) -> CoreResult<()>;
    async fn upsert_approval(&self, approval: &ApprovalRecord) -> CoreResult<()>;
    async fn expire_approvals_before_epoch(&self, epoch: DaemonEpoch) -> CoreResult<u64>;
    async fn enqueue_outbox(&self, delivery: &OutboxDelivery) -> CoreResult<()>;
}

/// Storage contract for the 4 strictly separated measurement ledgers (§5.3).
#[async_trait]
pub trait LedgerStore: Send + Sync {
    async fn upsert_account_quota(&self, record: &AccountQuotaRecord) -> CoreResult<()>;
    async fn list_account_quotas(&self) -> CoreResult<Vec<AccountQuotaRecord>>;
    async fn record_usage_sample(&self, sample: &UsageSample) -> CoreResult<()>;
    async fn upsert_session_context(&self, metrics: &SessionContextMetrics) -> CoreResult<()>;
    async fn append_reward_event(&self, reward: &RewardEvent) -> CoreResult<()>;
    async fn list_model_careers(&self) -> CoreResult<Vec<ModelCareerView>>;
}

/// Storage contract for Project Pod Whiteboards & Campus Snapshots.
#[async_trait]
pub trait WorldStore: Send + Sync {
    async fn load_campus_snapshot(&self) -> CoreResult<CampusSnapshot>;
    async fn list_whiteboard_posts(
        &self,
        project_id: &ProjectId,
        after_seq: i64,
        guild_only: bool,
        limit: u32,
    ) -> CoreResult<Vec<WhiteboardPost>>;
    async fn list_whiteboard_tasks(&self, project_id: &ProjectId) -> CoreResult<Vec<WhiteboardTask>>;
    async fn list_whiteboard_artifacts(
        &self,
        project_id: &ProjectId,
    ) -> CoreResult<Vec<WhiteboardArtifact>>;
}
