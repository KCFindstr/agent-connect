use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::ids::{
    ArtifactId, DeliveryId, GrantId, PolicyRevision, ProjectId, RootCausalId, SeatId, TaskId,
};

/// Channel separation preventing native-to-guild feedback loops (§3.5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WhiteboardChannel {
    /// Authoritative cross-vendor Guild board returned by `board_read()`.
    Guild,
    /// Strictly read-only UI projection of vendor-native boards/teams.
    NativeProjection,
}

/// Post on a Project Pod's Whiteboard (`whiteboard_posts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiteboardPost {
    pub post_id: String,
    pub seq: i64,
    pub project_id: ProjectId,
    pub channel: WhiteboardChannel,
    pub source_instance_id: Option<String>,
    pub native_object_id: Option<String>,
    pub native_watermark: Option<String>,
    pub author_seat_id: Option<SeatId>,
    pub author_label: String,
    pub content_md: String,
    pub mention_seat_ids: Vec<SeatId>,
    pub root_causal_id: Option<RootCausalId>,
    pub created_at: DateTime<Utc>,
}

/// Bounded `[Guild]` delta page returned by `board_read()` with durable cursor advancement (P1-8).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuildBoardDeltaPage {
    pub project_id: ProjectId,
    pub seat_id: SeatId,
    pub previous_cursor_seq: i64,
    pub next_cursor_seq: i64,
    pub truncated_summary: Option<String>,
    pub posts: Vec<WhiteboardPost>,
}

/// Quest card lifecycle on the Whiteboard (`whiteboard_tasks`).
/// Agents updating a card to completion transition to `Review`; only the
/// Guild Master or passing CI may transition to `Done` (§6.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum WhiteboardTaskStatus {
    #[default]
    Todo,
    InProgress,
    Review,
    Blocked,
    Done,
}

/// Optimistically locked Quest card (`whiteboard_tasks`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiteboardTask {
    pub task_id: TaskId,
    pub project_id: ProjectId,
    pub title: String,
    pub description_md: String,
    pub status: WhiteboardTaskStatus,
    pub version: i64,
    pub claimed_by_seat_id: Option<SeatId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Explicit provenance for an immutable pinned artifact (P1-9).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ArtifactProvenance {
    Repository {
        branch: String,
        commit_sha: String,
        rel_path: String,
    },
    Generated {
        producer: String,
        rel_path: String,
    },
}

/// Public immutable SHA-256 content-addressed artifact metadata (`whiteboard_artifacts`, P1-9).
/// Deliberately omits internal host `blob_path` — clients fetch bytes via authorized `artifactId`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiteboardArtifact {
    pub artifact_id: ArtifactId,
    pub project_id: ProjectId,
    pub title: String,
    pub sha256: String,
    pub byte_size: i64,
    pub mime_type: String,
    pub provenance: ArtifactProvenance,
    pub source_branch: Option<String>,
    pub source_commit_sha: Option<String>,
    pub source_rel_path: String,
    pub pinned_by_seat_id: Option<SeatId>,
    pub created_at: DateTime<Utc>,
}

/// Inter-agent communication mode (`world_message_agent`) (§6.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageMode {
    Notify,
    Ask,
    Handoff,
}

/// Transactional outbox delivery status (`outbox_deliveries`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboxDeliveryStatus {
    Pending,
    Delivered,
    Acked,
    Expired,
}

/// Durable inter-agent delivery item (`outbox_deliveries`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxDelivery {
    pub delivery_id: DeliveryId,
    pub idempotency_key: String,
    pub root_id: RootCausalId,
    pub parent_delivery_id: Option<DeliveryId>,
    pub branch_ancestors: Vec<SeatId>,
    pub from_seat_id: SeatId,
    pub to_seat_id: SeatId,
    pub effect_kind: MessageMode,
    /// Structured JSON object payload (never raw scalar/array, P2-3).
    pub payload: Map<String, Value>,
    pub policy_revision: PolicyRevision,
    pub status: OutboxDeliveryStatus,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

/// One-shot scoped grant authorizing a single cross-project interaction (§6.5, P1-8).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossProjectGrant {
    pub grant_id: GrantId,
    pub from_seat_id: SeatId,
    pub to_seat_id: SeatId,
    pub action: String,
    pub payload_digest: String,
    pub artifact_ids: Vec<ArtifactId>,
    pub policy_revision: PolicyRevision,
    pub consumed_at: Option<DateTime<Utc>>,
    pub expires_at: DateTime<Utc>,
}
