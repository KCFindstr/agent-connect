use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

pub const FILE_DIFF_LIMIT: usize = 256 * 1024;
pub const TURN_DIFF_LIMIT: usize = 2 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RewindSupport {
    pub conversation: bool,
    pub files: bool,
    pub together: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindPoint {
    pub turn_id: String,
    pub started_at: DateTime<Utc>,
    pub prompt: String,
    pub conversation: bool,
    pub files: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindRequest {
    pub seat_id: String,
    pub turn_id: String,
    pub conversation: bool,
    pub files: bool,
    pub expected_daemon_epoch: crate::ids::DaemonEpoch,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RewindOutcome {
    Rewound,
    Partial,
    Unsupported,
    Busy,
    Stale,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindResult {
    pub outcome: RewindOutcome,
    pub restored_prompt: Option<String>,
    pub files_restored: Option<u64>,
    pub skipped: Vec<String>,
}

impl RewindResult {
    pub fn empty(outcome: RewindOutcome) -> Self {
        Self {
            outcome,
            restored_prompt: None,
            files_restored: None,
            skipped: Vec::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnFileChange {
    pub path: String,
    pub old_path: Option<String>,
    pub kind: FileChangeKind,
    pub additions: u64,
    pub deletions: u64,
    pub truncated: bool,
    pub binary: bool,
    #[serde(default)]
    pub pruned: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnChangeSet {
    pub turn_id: String,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub rewound_at: Option<DateTime<Utc>>,
    pub files: Vec<TurnFileChange>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnChangesQuery {
    pub seat_id: String,
    pub limit: Option<u32>,
    pub before_turn_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnFileDiffQuery {
    pub seat_id: String,
    pub turn_id: String,
    pub path: String,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct FileDiff {
    pub diff: String,
    pub truncated: bool,
    pub pruned: bool,
}

impl FileDiff {
    pub fn bound(mut diff: String, limit: usize) -> Self {
        let truncated = diff.len() > limit;
        if truncated {
            diff.truncate(diff.floor_char_boundary(limit));
        }
        Self {
            diff,
            truncated,
            pruned: false,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTreeQuery {
    pub project_id: String,
    pub seat_id: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkingTreeDiffScope {
    #[default]
    Combined,
    Staged,
    Unstaged,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTreeFileQuery {
    #[serde(flatten)]
    pub tree: WorkingTreeQuery,
    pub path: String,
    #[serde(default)]
    pub scope: WorkingTreeDiffScope,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkingTreeStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Untracked,
    Conflicted,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTreeSideChange {
    pub status: WorkingTreeStatus,
    pub old_path: Option<String>,
    pub additions: u64,
    pub deletions: u64,
    pub binary: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTreeFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: WorkingTreeStatus,
    pub additions: u64,
    pub deletions: u64,
    pub binary: bool,
    #[serde(default)]
    pub staged: bool,
    #[serde(default)]
    pub unstaged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged_change: Option<WorkingTreeSideChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unstaged_change: Option<WorkingTreeSideChange>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct WorkingTreeChanges {
    pub git: bool,
    pub branch: Option<String>,
    pub files: Vec<WorkingTreeFile>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchInfo {
    pub name: String,
    pub is_current: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GitDiscardScope {
    #[default]
    Unstaged,
    All,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum GitAction {
    StageFiles {
        paths: Vec<String>,
    },
    UnstageFiles {
        paths: Vec<String>,
    },
    StageAll,
    UnstageAll,
    DiscardFiles {
        paths: Vec<String>,
        #[serde(default)]
        scope: GitDiscardScope,
    },
    Commit {
        message: String,
    },
    PreviewPush,
    Push {
        target: GitPushTarget,
    },
    CheckoutBranch {
        name: String,
        #[serde(default)]
        create: bool,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitActionRequest {
    #[serde(flatten)]
    pub tree: WorkingTreeQuery,
    pub action: GitAction,
    pub expected_daemon_epoch: crate::ids::DaemonEpoch,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushTarget {
    pub branch: String,
    pub commit: String,
    pub remote: String,
    pub destination: String,
    pub repository: String,
    pub fingerprint: String,
    pub publish: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitActionResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push: Option<GitPushTarget>,
    pub ok: bool,
    pub message: String,
    pub commit_sha: Option<String>,
    pub branch: Option<String>,
}
