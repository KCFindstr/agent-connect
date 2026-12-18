use acr_core::artifact_fs::read_no_follow_bounded;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::policy::Principal;
use acr_core::review::*;
use std::path::{Path, PathBuf};

use crate::{file_mentions::path_segments, repository_inspection::ReviewGit, DaemonHandle};

impl DaemonHandle {
    pub async fn list_rewind_points(
        &self,
        principal: &Principal,
        seat_id: &str,
    ) -> CoreResult<Vec<RewindPoint>> {
        self.require_desktop(principal, None)?;
        let seat = self.store().get_seat(&seat_id.to_owned()).await?;
        let support = crate::runtime_manager::rewind_support(seat.harness);
        if !support.conversation && !support.files {
            return Ok(Vec::new());
        }
        let Some((session, _, _)) = self.store().load_latest_resume_tuple(&seat.seat_id).await?
        else {
            return Ok(Vec::new());
        };
        let points = self
            .store()
            .rewind_targets(&seat.seat_id, &session, 50)
            .await?;
        Ok(points
            .into_iter()
            .map(|point| RewindPoint {
                turn_id: point.turn_id,
                started_at: point.started_at,
                prompt: point.prompt.chars().take(200).collect(),
                conversation: support.conversation,
                files: support.files && point.checkpoint.is_some(),
            })
            .collect())
    }

    pub async fn rewind_seat(
        &self,
        principal: &Principal,
        request: RewindRequest,
    ) -> CoreResult<RewindResult> {
        self.require_desktop(principal, None)?;
        let runtime = self.runtime().clone();
        tokio::spawn(async move { runtime.rewind_native(request).await })
            .await
            .map_err(|error| CoreError::Storage(error.to_string()))?
    }

    pub async fn list_turn_changes(
        &self,
        principal: &Principal,
        query: &TurnChangesQuery,
    ) -> CoreResult<Vec<TurnChangeSet>> {
        self.require_desktop(principal, None)?;
        self.store().get_seat(&query.seat_id).await?;
        self.store().list_turn_changes(query).await
    }

    pub async fn get_turn_file_diff(
        &self,
        principal: &Principal,
        query: &TurnFileDiffQuery,
    ) -> CoreResult<FileDiff> {
        self.require_desktop(principal, None)?;
        path_segments(&query.path)?;
        self.store().get_turn_file_diff(query).await
    }

    pub async fn get_working_tree_changes(
        &self,
        principal: &Principal,
        query: &WorkingTreeQuery,
    ) -> CoreResult<WorkingTreeChanges> {
        self.require_desktop(principal, None)?;
        let folder = self
            .mention_folder(&query.project_id, query.seat_id.as_deref())
            .await?;
        let Some(git) = ReviewGit::open(folder).await? else {
            return Ok(WorkingTreeChanges {
                git: false,
                branch: None,
                files: Vec::new(),
                truncated: false,
            });
        };
        git.changes().await
    }

    pub async fn get_working_tree_file_diff(
        &self,
        principal: &Principal,
        query: &WorkingTreeFileQuery,
    ) -> CoreResult<FileDiff> {
        self.require_desktop(principal, None)?;
        path_segments(&query.path)?;
        let folder = self
            .mention_folder(&query.tree.project_id, query.tree.seat_id.as_deref())
            .await?;
        let git = ReviewGit::open(folder).await?.ok_or_else(file_not_found)?;
        git.file_diff(&query.path, query.scope).await
    }

    pub async fn list_git_branches(
        &self,
        principal: &Principal,
        query: &WorkingTreeQuery,
    ) -> CoreResult<Vec<GitBranchInfo>> {
        self.require_desktop(principal, None)?;
        let folder = self
            .mention_folder(&query.project_id, query.seat_id.as_deref())
            .await?;
        crate::git_actions::list_git_branches(folder).await
    }

    pub async fn list_git_commits(
        &self,
        principal: &Principal,
        query: &GitCommitHistoryQuery,
    ) -> CoreResult<GitCommitHistory> {
        self.require_desktop(principal, None)?;
        let skip = query.skip.unwrap_or(0);
        if skip > GIT_HISTORY_MAX_SKIP {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Commit history page is too deep",
            ));
        }
        let folder = self
            .mention_folder(&query.tree.project_id, query.tree.seat_id.as_deref())
            .await?;
        crate::git_actions::list_git_commits(folder, skip, query.page_size()).await
    }

    pub async fn get_git_commit_detail(
        &self,
        principal: &Principal,
        query: &GitCommitQuery,
    ) -> CoreResult<GitCommitDetail> {
        self.require_desktop(principal, None)?;
        let folder = self
            .mention_folder(&query.tree.project_id, query.tree.seat_id.as_deref())
            .await?;
        crate::git_actions::git_commit_detail(folder, &query.sha).await
    }

    pub async fn get_git_commit_file_diff(
        &self,
        principal: &Principal,
        query: &GitCommitFileQuery,
    ) -> CoreResult<FileDiff> {
        self.require_desktop(principal, None)?;
        path_segments(&query.path)?;
        let tree = &query.commit.tree;
        let folder = self
            .mention_folder(&tree.project_id, tree.seat_id.as_deref())
            .await?;
        crate::git_actions::git_commit_file_diff(folder, &query.commit.sha, &query.path).await
    }

    pub async fn run_git_action(
        &self,
        principal: &Principal,
        request: GitActionRequest,
    ) -> CoreResult<GitActionResult> {
        self.require_desktop(principal, Some(request.expected_daemon_epoch))?;
        let folder = self
            .mention_folder(&request.tree.project_id, request.tree.seat_id.as_deref())
            .await?;
        let blocks_active_turn = matches!(
            request.action,
            GitAction::DiscardFiles { .. }
                | GitAction::Commit { .. }
                | GitAction::CheckoutBranch { .. }
        );
        if blocks_active_turn && self.runtime().has_active_turn_in_folder(&folder).await {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "An agent is currently working in this folder. Wait for the turn to finish or stop it before running this Git action.",
            ));
        }
        let project = self.store().get_project(&request.tree.project_id).await?;
        if !project.trusted {
            return Err(CoreError::rejected(
                RejectionCode::UntrustedWorkspace,
                "Trust this workspace before running Git actions.",
            ));
        }
        crate::git_actions::run_git_action_with_trust(folder, request.action, project.trusted)
            .await
    }
}

pub(crate) fn file_not_found() -> CoreError {
    CoreError::rejected(RejectionCode::NotFound, "No change for that workspace file")
}

pub(crate) fn untracked_content(root: &Path, name: &str) -> CoreResult<Option<Vec<u8>>> {
    let path = path_segments(name)?
        .into_iter()
        .fold(PathBuf::from(root), |p, part| p.join(part));
    let meta = std::fs::symlink_metadata(&path).map_err(|_| file_not_found())?;
    if acr_core::artifact_fs::is_symlink_or_reparse(&meta) {
        return Err(file_not_found());
    }
    acr_core::artifact_fs::reject_symlink_or_reparse_ancestors_existing(&path)
        .map_err(|_| file_not_found())?;
    if !meta.is_file() || meta.len() > FILE_DIFF_LIMIT as u64 {
        return Ok(None);
    }
    read_no_follow_bounded(&path, FILE_DIFF_LIMIT)
        .map(Some)
        .map_err(|_| file_not_found())
}

pub(crate) fn untracked_diff(name: &str, bytes: Option<&[u8]>) -> (u64, bool, FileDiff) {
    let Some(bytes) = bytes else {
        return (
            0,
            false,
            FileDiff {
                diff: String::new(),
                truncated: true,
                pruned: false,
            },
        );
    };
    let mut header = format!("diff --git a/{name} b/{name}\nnew file mode 100644\n");
    let Some(text) = std::str::from_utf8(bytes)
        .ok()
        .filter(|text| !text.contains('\0'))
    else {
        header.push_str(&format!("Binary files /dev/null and b/{name} differ\n"));
        return (0, true, FileDiff::bound(header, FILE_DIFF_LIMIT));
    };
    let count = text.lines().count() as u64;
    header.push_str(&format!("--- /dev/null\n+++ b/{name}\n"));
    if count > 0 {
        header.push_str(&format!("@@ -0,0 +1,{count} @@\n"));
        for line in text.split_inclusive('\n') {
            header.push('+');
            header.push_str(line);
        }
        if !text.ends_with('\n') {
            header.push_str("\n\\ No newline at end of file\n");
        }
    }
    (count, false, FileDiff::bound(header, FILE_DIFF_LIMIT))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rewind_is_epoch_fenced_and_desktop_only_and_acp_has_no_points() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat_id = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|seat| seat.harness == acr_core::domain::HarnessKind::Acp)
            .unwrap()
            .seat_id;
        let mut request = RewindRequest {
            seat_id: seat_id.clone(),
            turn_id: "fixture".into(),
            conversation: true,
            files: false,
            expected_daemon_epoch: daemon.daemon_epoch() + 1,
        };
        assert_eq!(
            daemon
                .rewind_seat(&Principal::Desktop, request.clone())
                .await
                .unwrap()
                .outcome,
            RewindOutcome::Stale
        );
        request.expected_daemon_epoch = daemon.daemon_epoch();
        assert_eq!(
            daemon
                .rewind_seat(&Principal::Desktop, request.clone())
                .await
                .unwrap()
                .outcome,
            RewindOutcome::Unsupported
        );
        let agent = Principal::SeatMcp {
            seat_id: seat_id.clone(),
            connection_id: "fixture".into(),
        };
        assert_eq!(
            daemon
                .rewind_seat(&agent, request)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );
        assert!(daemon
            .list_rewind_points(&Principal::Desktop, &seat_id)
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn git_actions_and_branches_enforce_desktop_only_and_epoch() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let query = WorkingTreeQuery {
            project_id: "missing-project".into(),
            seat_id: None,
        };
        let agent = Principal::SeatMcp {
            seat_id: "seat".into(),
            connection_id: "fixture".into(),
        };
        assert_eq!(
            daemon
                .list_git_branches(&agent, &query)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );
        let history = GitCommitHistoryQuery {
            tree: query.clone(),
            limit: Some(500),
            skip: None,
        };
        assert_eq!(history.page_size(), GIT_HISTORY_MAX_LIMIT);
        let commit = GitCommitQuery {
            tree: query.clone(),
            sha: "abcdef1".into(),
        };
        let commit_file = GitCommitFileQuery {
            commit: commit.clone(),
            path: "src/main.rs".into(),
        };
        let forbidden = |error: CoreError| error.to_wire_rejection().code;
        assert_eq!(
            forbidden(daemon.list_git_commits(&agent, &history).await.unwrap_err()),
            RejectionCode::Forbidden
        );
        assert_eq!(
            forbidden(
                daemon
                    .get_git_commit_detail(&agent, &commit)
                    .await
                    .unwrap_err()
            ),
            RejectionCode::Forbidden
        );
        assert_eq!(
            forbidden(
                daemon
                    .get_git_commit_file_diff(&agent, &commit_file)
                    .await
                    .unwrap_err()
            ),
            RejectionCode::Forbidden
        );
        let too_deep = GitCommitHistoryQuery {
            skip: Some(GIT_HISTORY_MAX_SKIP + 1),
            ..history
        };
        assert_eq!(
            forbidden(
                daemon
                    .list_git_commits(&Principal::Desktop, &too_deep)
                    .await
                    .unwrap_err()
            ),
            RejectionCode::InvalidInput
        );
        let traversal = GitCommitFileQuery {
            path: "../secret".into(),
            ..commit_file
        };
        assert!(daemon
            .get_git_commit_file_diff(&Principal::Desktop, &traversal)
            .await
            .is_err());
        let wire: GitCommitFileQuery = serde_json::from_value(serde_json::json!({
            "projectId": "p", "seatId": "s", "sha": "abcdef1", "path": "a.txt"
        }))
        .unwrap();
        assert_eq!(wire.commit.tree.seat_id.as_deref(), Some("s"));
        let wire: GitCommitHistoryQuery =
            serde_json::from_value(serde_json::json!({ "projectId": "p" })).unwrap();
        assert_eq!((wire.limit, wire.skip, wire.page_size()), (None, None, 30));
        let stale_req = GitActionRequest {
            tree: query,
            action: GitAction::StageAll,
            expected_daemon_epoch: daemon.daemon_epoch() + 1,
        };
        assert_eq!(
            daemon
                .run_git_action(&agent, stale_req.clone())
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );
        assert!(daemon
            .run_git_action(&Principal::Desktop, stale_req)
            .await
            .is_err());
    }
}
