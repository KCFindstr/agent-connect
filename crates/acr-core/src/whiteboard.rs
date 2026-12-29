use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::ids::{ArtifactId, ProjectId, RootCausalId, SeatId, TaskId};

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
    /// The user wrote this post. A post whose author is unknown does not have it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub from_user: bool,
    pub content_md: String,
    pub mention_seat_ids: Vec<SeatId>,
    pub root_causal_id: Option<RootCausalId>,
    pub created_at: DateTime<Utc>,
    /// Set on non-essential notices (treats, headpats, gifts, arcade records). They show on the
    /// board but never reach `board_read()`, wake anyone or count as project activity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<crate::mailbox::WhiteboardNotice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiteboardPostResult {
    #[serde(flatten)]
    pub post: WhiteboardPost,
    pub undelivered: Vec<SeatId>,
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
    Archived,
}

fn deserialize_optional_nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(deserializer)?))
}

/// Optimistically locked patch for a Whiteboard Quest card (Desktop / Companion human edits).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateWhiteboardTaskRequest {
    pub task_id: TaskId,
    pub expected_version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description_md: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<WhiteboardTaskStatus>,
    /// Omitted (`None`) keeps the current assignee; `Some(None)` unassigns; `Some(Some(id))` assigns.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_nullable"
    )]
    pub claimed_by_seat_id: Option<Option<SeatId>>,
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
    /// Task `version` last seen by the current assignee (`0` when never seen / newly reassigned).
    #[serde(default)]
    pub assignee_seen_version: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Batch delivery result for sending selected Whiteboard tasks to their assigned owners.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendWhiteboardTasksResult {
    pub sent_task_count: u32,
    pub sent_seat_ids: Vec<SeatId>,
    pub skipped_unassigned: u32,
    pub undelivered_seat_ids: Vec<SeatId>,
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

fn default_artifact_pinned() -> bool {
    true
}

fn default_artifact_version() -> u32 {
    1
}

/// Public SHA-256 content-addressed artifact metadata (`whiteboard_artifacts`, P1-9).
/// Deliberately omits internal host `blob_path` - clients fetch bytes via authorized `artifactId`.
/// Updating an artifact keeps `artifact_id` and adds a new version, so links open the newest one.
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
    /// Missing in older payloads means pinned. Unpinned artifacts stay readable through their links.
    #[serde(default = "default_artifact_pinned")]
    pub pinned: bool,
    /// Newest version, counted from 1.
    #[serde(default = "default_artifact_version")]
    pub version: u32,
    /// When the newest version was saved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<DateTime<Utc>>,
}

/// One saved version of an artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersion {
    pub version: u32,
    pub sha256: String,
    pub byte_size: i64,
    pub mime_type: String,
    pub saved_by_seat_id: Option<SeatId>,
    pub created_at: DateTime<Utc>,
}

/// Maximum number of relative paths accepted in a single `check_workspace_paths` batch.
pub const MAX_CHECK_WORKSPACE_PATHS: usize = 32;

/// Default byte cap when reading a workspace file for preview (`512 KiB`).
pub const DEFAULT_WORKSPACE_FILE_BYTES: u64 = 512 * 1024;

/// Maximum byte size for an in-memory generated artifact (`2 MiB`).
pub const MAX_GENERATED_ARTIFACT_BYTES: u64 = 2 * 1024 * 1024;

/// Containment-verified workspace file preview DTO returned to desktop viewers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileView {
    pub rel_path: String,
    pub mime_type: String,
    pub byte_size: i64,
    pub truncated: bool,
    pub binary: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base64: Option<String>,
    /// The path names a containment-verified directory: no bytes are read, and viewers offer to
    /// open it in the OS file manager instead of previewing it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_directory: bool,
}

/// Cursor-paginated Whiteboard communications page (`before_seq` -> older posts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiteboardPostsPage {
    pub project_id: ProjectId,
    pub channel: Option<WhiteboardChannel>,
    pub items: Vec<WhiteboardPost>,
    pub next_before_seq: Option<i64>,
    pub has_more: bool,
}

/// Inter-agent communication mode (`world_message_agent`) (§6.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageMode {
    Notify,
    Ask,
    Handoff,
}
