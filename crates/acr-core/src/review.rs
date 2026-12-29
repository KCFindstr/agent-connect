use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

pub const FILE_DIFF_LIMIT: usize = 256 * 1024;
pub const TURN_DIFF_LIMIT: usize = 2 * 1024 * 1024;
/// Maximum byte length loaded per side when serving full diff file contents for inline expansion.
pub const MAX_DIFF_FILE_CONTENT_BYTES: usize = 512 * 1024;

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

/// Default unified diff context lines when `context_lines` is omitted.
pub const DIFF_DEFAULT_CONTEXT_LINES: u32 = 3;
/// Maximum unified diff context lines accepted by Git diff endpoints.
pub const DIFF_MAX_CONTEXT_LINES: u32 = 20;

/// Resolves an optional diff context line count, defaulting to 3 and clamping to `0..=20`.
pub fn effective_diff_context_lines(context_lines: Option<u32>) -> u32 {
    context_lines
        .unwrap_or(DIFF_DEFAULT_CONTEXT_LINES)
        .min(DIFF_MAX_CONTEXT_LINES)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTreeFileQuery {
    #[serde(flatten)]
    pub tree: WorkingTreeQuery,
    pub path: String,
    #[serde(default)]
    pub scope: WorkingTreeDiffScope,
    #[serde(default)]
    pub ignore_whitespace: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_lines: Option<u32>,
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

/// Default page size for [`GitCommitHistoryQuery`].
pub const GIT_HISTORY_DEFAULT_LIMIT: u32 = 30;
/// Largest page [`GitCommitHistoryQuery::limit`] is clamped to.
pub const GIT_HISTORY_MAX_LIMIT: u32 = 100;
/// Deepest page [`GitCommitHistoryQuery::skip`] may ask for.
pub const GIT_HISTORY_MAX_SKIP: u32 = 100_000;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitHistoryQuery {
    #[serde(flatten)]
    pub tree: WorkingTreeQuery,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub skip: Option<u32>,
}

impl GitCommitHistoryQuery {
    /// The requested page size, clamped to `1..=GIT_HISTORY_MAX_LIMIT`.
    pub fn page_size(&self) -> u32 {
        self.limit
            .unwrap_or(GIT_HISTORY_DEFAULT_LIMIT)
            .clamp(1, GIT_HISTORY_MAX_LIMIT)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GitRefKind {
    /// A detached `HEAD`; an attached one is the current `Local` branch instead.
    Head,
    Local,
    Remote,
    Tag,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRefDecoration {
    pub kind: GitRefKind,
    /// Short name: `main`, `origin/main`, `v0.1.1`, or `HEAD`.
    pub name: String,
    /// The checked-out branch, the detached `HEAD`, or the current branch's upstream.
    pub is_current: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitSummary {
    pub sha: String,
    pub short_sha: String,
    pub parents: Vec<String>,
    pub subject: String,
    pub author_name: String,
    pub authored_at: String,
    pub refs: Vec<GitRefDecoration>,
    pub is_head: bool,
    /// Reachable from the upstream: `Some(true)` on upstream, `Some(false)` outgoing, `None` unknown.
    pub on_upstream: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitHistory {
    pub git: bool,
    pub head_sha: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub commits: Vec<GitCommitSummary>,
    pub has_more: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitQuery {
    #[serde(flatten)]
    pub tree: WorkingTreeQuery,
    pub sha: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitFileQuery {
    #[serde(flatten)]
    pub commit: GitCommitQuery,
    pub path: String,
    #[serde(default)]
    pub ignore_whitespace: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_lines: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "source", rename_all = "snake_case")]
pub enum DiffFileContentsSource {
    Worktree {
        #[serde(default)]
        scope: WorkingTreeDiffScope,
    },
    Commit {
        sha: String,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFileContentsQuery {
    #[serde(flatten)]
    pub tree: WorkingTreeQuery,
    #[serde(flatten)]
    pub source: DiffFileContentsSource,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFileContents {
    pub old_text: Option<String>,
    pub new_text: Option<String>,
    pub old_label: String,
    pub new_label: String,
    pub old_truncated: bool,
    pub new_truncated: bool,
    pub is_binary: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitFile {
    pub path: String,
    pub old_path: Option<String>,
    /// `added`, `modified`, `deleted` or `renamed`.
    pub status: WorkingTreeStatus,
    pub additions: u64,
    pub deletions: u64,
    pub binary: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitDetail {
    pub sha: String,
    pub parents: Vec<String>,
    /// Changes against the first parent (or the empty tree for a root commit).
    pub files: Vec<GitCommitFile>,
    pub truncated: bool,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_file_contents_query_roundtrips_worktree_and_commit_shapes() {
        let wt: DiffFileContentsQuery = serde_json::from_value(serde_json::json!({
            "projectId": "proj-1",
            "seatId": "seat-1",
            "source": "worktree",
            "scope": "staged",
            "path": "src/main.rs",
            "oldPath": "src/old.rs"
        }))
        .unwrap();
        assert_eq!(wt.tree.project_id, "proj-1");
        assert_eq!(wt.tree.seat_id.as_deref(), Some("seat-1"));
        assert_eq!(
            wt.source,
            DiffFileContentsSource::Worktree {
                scope: WorkingTreeDiffScope::Staged
            }
        );
        assert_eq!(wt.path, "src/main.rs");
        assert_eq!(wt.old_path.as_deref(), Some("src/old.rs"));

        let wt_default: DiffFileContentsQuery = serde_json::from_value(serde_json::json!({
            "projectId": "proj-1",
            "source": "worktree",
            "path": "README.md"
        }))
        .unwrap();
        assert_eq!(
            wt_default.source,
            DiffFileContentsSource::Worktree {
                scope: WorkingTreeDiffScope::Combined
            }
        );
        assert_eq!(wt_default.old_path, None);

        let commit: DiffFileContentsQuery = serde_json::from_value(serde_json::json!({
            "projectId": "proj-1",
            "source": "commit",
            "sha": "0123456",
            "path": "a.txt"
        }))
        .unwrap();
        assert_eq!(
            commit.source,
            DiffFileContentsSource::Commit {
                sha: "0123456".to_string()
            }
        );

        let contents = DiffFileContents {
            old_text: Some("a\n".into()),
            new_text: None,
            old_label: "HEAD".into(),
            new_label: "Working Tree".into(),
            old_truncated: false,
            new_truncated: true,
            is_binary: false,
        };
        let wire = serde_json::to_value(&contents).unwrap();
        assert_eq!(
            wire,
            serde_json::json!({
                "oldText": "a\n",
                "newText": null,
                "oldLabel": "HEAD",
                "newLabel": "Working Tree",
                "oldTruncated": false,
                "newTruncated": true,
                "isBinary": false
            })
        );
    }
}
