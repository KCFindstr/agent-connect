//! Where each seat works: the project's own folder, a worktree of it, or a folder this app made.

use std::collections::HashMap;
use std::path::Path;

use acr_core::domain::{ProjectPod, SeatInstance};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{DaemonEpoch, SeatId};
use acr_core::policy::Principal;
use acr_core::runtime::{SeatWorkspaceView, WorkspaceKind};
use acr_core::sqlite::workspaces::MAX_PROJECT_WORKTREES;
use acr_core::sqlite::world::{canonical_repo_path, detect_git_branch_safe, repo_paths_equal};
use acr_core::sqlite::{ManagedWorktree, SeatWorkspaceLookup, SqliteStore};
use serde::{Deserialize, Serialize};

use crate::state::DaemonHandle;
use crate::worktree::{WorktreeContents, WorktreeManager};

/// The folder one turn runs in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Workspace {
    pub kind: WorkspaceKind,
    pub path: String,
    pub repo_common_dir: String,
    pub branch_ref: String,
    pub base_oid: String,
}

impl Workspace {
    fn folder(kind: WorkspaceKind, path: String) -> Self {
        Self {
            kind,
            repo_common_dir: path.clone(),
            path,
            branch_ref: "HEAD".into(),
            base_oid: "HEAD".into(),
        }
    }

    fn worktree(worktree: ManagedWorktree) -> Self {
        Self {
            kind: WorkspaceKind::Worktree,
            path: worktree.worktree_path,
            repo_common_dir: worktree.repo_common_dir,
            branch_ref: worktree.branch_ref,
            base_oid: worktree.base_oid,
        }
    }
}

pub(crate) enum WorkspaceChoice {
    Ready(Workspace),
    /// Another seat works in this folder, which cannot be split.
    Wait(String),
}

/// Decides where a seat's next turn runs. The caller holds the seat's supervisor lock.
pub(crate) async fn choose_workspace(
    store: &SqliteStore,
    worktrees: &WorktreeManager,
    seat: &SeatInstance,
    project: &ProjectPod,
) -> CoreResult<WorkspaceChoice> {
    let bound = match store.lookup_seat_workspace(&seat.seat_id).await? {
        SeatWorkspaceLookup::ActiveWorktree(path) => Some(path),
        SeatWorkspaceLookup::NoBinding => None,
        SeatWorkspaceLookup::InactiveWorktree { state } => {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!("seat worktree binding is inactive (`{state}`)"),
            ))
        }
    };
    let Some(repo) = project.repo_path.clone() else {
        let path = worktrees.ensure_app_folder(&project.id).await?;
        let path = path.to_string_lossy().into_owned();
        return shared_folder(store, seat, WorkspaceKind::AppFolder, path).await;
    };
    if let Some(path) = &bound {
        let own = store.seat_managed_worktree(&seat.seat_id, path).await?;
        if let Some(worktree) = own.filter(|worktree| worktree.repo_path == repo) {
            if let Some(ready) = existing_worktree(store, worktrees, worktree).await? {
                return Ok(WorkspaceChoice::Ready(ready));
            }
        }
    }
    check_shared_folder(&repo).await?;
    if store.reserve_workspace(&seat.seat_id, &repo).await? {
        return Ok(WorkspaceChoice::Ready(Workspace::folder(
            WorkspaceKind::Repository,
            repo,
        )));
    }
    // "No worktrees": seats share the project folder and take turns. A seat that already has its
    // own worktree keeps it above, since its conversation and edits live there.
    if !project.use_worktrees {
        return shared_folder(store, seat, WorkspaceKind::Repository, repo).await;
    }
    let Some(split) = worktrees.split_repo(&repo).await else {
        return shared_folder(store, seat, WorkspaceKind::Repository, repo).await;
    };
    let _project_guard = worktrees.lock_project(&project.id).await;
    if store.count_project_worktrees(&project.id).await? >= MAX_PROJECT_WORKTREES {
        return Err(CoreError::rejected(
            RejectionCode::WorktreeLimit,
            "this project already has the most worktrees it can have; remove one first",
        ));
    }
    let worktree = match worktrees
        .create(
            &split,
            &project.id,
            &seat.seat_id,
            project.worktree_base_branch.as_deref(),
            project.worktree_branch_prefix.as_deref(),
        )
        .await
    {
        Ok(worktree) => worktree,
        Err(err)
            if project.worktree_base_branch.is_some()
                || project.worktree_branch_prefix.is_some() =>
        {
            return Err(err)
        }
        Err(err) => {
            tracing::warn!(seat_id = %seat.seat_id, error = %err, "no worktree; using the shared folder in turns");
            return shared_folder(store, seat, WorkspaceKind::Repository, repo).await;
        }
    };
    store.record_managed_worktree(&worktree).await?;
    Ok(WorkspaceChoice::Ready(Workspace::worktree(worktree)))
}

/// Gives a forked seat its own worktree holding the source seat's current files (its commit plus
/// uncommitted and new files), so the fork's memory of the conversation matches its folder.
/// Returns `false` when the project shares one folder, which already holds those files.
pub(crate) async fn prepare_fork_worktree(
    store: &SqliteStore,
    worktrees: &WorktreeManager,
    source: &SeatInstance,
    fork: &SeatInstance,
    project: &ProjectPod,
) -> CoreResult<bool> {
    let Some(repo) = project.repo_path.clone() else {
        return Ok(false);
    };
    if !project.use_worktrees {
        return Ok(false);
    }
    // Only folders this app knows: the source's own managed worktree, or the project folder.
    let source_dir = match store.lookup_seat_workspace(&source.seat_id).await? {
        SeatWorkspaceLookup::ActiveWorktree(path) => store
            .seat_managed_worktree(&source.seat_id, &path)
            .await?
            .filter(|worktree| worktree.repo_path == repo && worktrees.is_intact(worktree))
            .map_or_else(|| repo.clone(), |worktree| worktree.worktree_path),
        _ => repo.clone(),
    };
    check_shared_folder(&repo).await?;
    let Some(split) = worktrees.split_repo(&repo).await else {
        return Ok(false);
    };
    let _project_guard = worktrees.lock_project(&project.id).await;
    if store.count_project_worktrees(&project.id).await? >= MAX_PROJECT_WORKTREES {
        return Err(CoreError::rejected(
            RejectionCode::WorktreeLimit,
            "this project already has the most worktrees it can have",
        ));
    }
    let worktree = worktrees
        .create_fork(
            &split,
            &project.id,
            &fork.seat_id,
            Path::new(&source_dir),
            project.worktree_branch_prefix.as_deref(),
        )
        .await?;
    store.record_managed_worktree(&worktree).await?;
    Ok(true)
}

async fn shared_folder(
    store: &SqliteStore,
    seat: &SeatInstance,
    kind: WorkspaceKind,
    path: String,
) -> CoreResult<WorkspaceChoice> {
    check_shared_folder(&path).await?;
    Ok(match store.workspace_holder(&path, &seat.seat_id).await? {
        Some(_) => WorkspaceChoice::Wait(path),
        None => WorkspaceChoice::Ready(Workspace::folder(kind, path)),
    })
}

pub(crate) fn verify_shared_folder(path: &Path) -> CoreResult<()> {
    use acr_core::artifact_fs::{is_symlink_or_reparse, normalize_windows_verbatim_prefix};

    let intact = path
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_dir() && !is_symlink_or_reparse(&meta))
        && canonical_repo_path(path).is_ok_and(|canonical| {
            normalize_windows_verbatim_prefix(path)
                .is_ok_and(|stored| repo_paths_equal(&canonical, &stored))
        });
    if !intact {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "the workspace folder was moved or replaced; choose it again in the project settings",
        ));
    }
    Ok(())
}

pub(crate) fn project_directory_identity(path: &Path) -> CoreResult<String> {
    verify_shared_folder(path)?;
    acr_core::artifact_fs::directory_identity_no_follow(path).map(|identity| identity.storage_key())
}

async fn check_shared_folder(path: &str) -> CoreResult<()> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || verify_shared_folder(Path::new(&path)))
        .await
        .map_err(|_| CoreError::Storage("workspace check task failed".into()))?
}

/// The seat's worktree, made again from its branch when its folder was deleted. `None` when its
/// branch is gone too, so a new one is needed.
async fn existing_worktree(
    store: &SqliteStore,
    worktrees: &WorktreeManager,
    worktree: ManagedWorktree,
) -> CoreResult<Option<Workspace>> {
    let gone = matches!(std::fs::symlink_metadata(&worktree.worktree_path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound);
    if gone && !worktrees.restore(&worktree).await? {
        store.forget_managed_worktree(&worktree).await?;
        return Ok(None);
    }
    if !worktrees.is_intact(&worktree) {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "the seat's worktree no longer belongs to its repository",
        ));
    }
    Ok(Some(Workspace::worktree(worktree)))
}

/// What is shown about every active seat's workspace. A seat that shares a repository and has not
/// run yet has none: its first turn decides.
pub(crate) async fn workspace_views(
    store: &SqliteStore,
    worktrees: &WorktreeManager,
) -> CoreResult<HashMap<SeatId, SeatWorkspaceView>> {
    let rows = store.seat_workspace_rows().await?;
    let mut views = HashMap::new();
    for row in &rows {
        let (kind, path) = match (&row.worktree_path, &row.repo_path) {
            (Some(path), _) => (WorkspaceKind::Worktree, path.clone()),
            (None, Some(repo)) => {
                let own = row.bound_path.as_ref() == Some(repo)
                    || row.waiting_path.as_ref() == Some(repo);
                let taken = rows.iter().any(|other| {
                    other.seat_id != row.seat_id && other.bound_path.as_ref() == Some(repo)
                });
                if taken && !own {
                    continue;
                }
                (WorkspaceKind::Repository, repo.clone())
            }
            (None, None) => (
                WorkspaceKind::AppFolder,
                worktrees
                    .app_folder_path(&row.project_id)?
                    .to_string_lossy()
                    .into_owned(),
            ),
        };
        views.insert(
            row.seat_id.clone(),
            SeatWorkspaceView {
                kind,
                display_path: Some(path),
                branch: None,
                queue_position: row.queue_position,
                waiting_for_seat_id: row.waiting_for_seat_id.clone(),
            },
        );
    }
    tokio::task::spawn_blocking(move || {
        let mut branches: HashMap<String, Option<String>> = HashMap::new();
        for view in views.values_mut() {
            let Some(path) = view.display_path.clone() else {
                continue;
            };
            if view.kind != WorkspaceKind::AppFolder {
                view.branch = branches
                    .entry(path)
                    .or_insert_with_key(|path| detect_git_branch_safe(path))
                    .clone();
            }
        }
        views
    })
    .await
    .map_err(|_| CoreError::Storage("workspace view task failed".into()))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorktree {
    pub worktree_id: String,
    pub project_id: String,
    pub seat_id: SeatId,
    /// `None` once the seat's record is gone.
    pub seat_name: Option<String>,
    pub branch: String,
    pub display_path: String,
    pub head_oid: Option<String>,
    /// `None` when it could not be read.
    pub dirty: Option<bool>,
    pub contents_token: Option<String>,
    /// Commits that no other branch holds, `None` when they could not be counted.
    pub unmerged_commits: Option<u32>,
    pub in_use: bool,
    /// The folder was deleted outside this app.
    pub missing: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveWorktreeRequest {
    pub worktree_id: String,
    pub expected_daemon_epoch: DaemonEpoch,
    pub expected_head: Option<String>,
    /// Needed when the worktree holds work that exists nowhere else, or that could not be checked.
    #[serde(default)]
    pub discard: bool,
    #[serde(default)]
    pub expected_dirty: Option<bool>,
    #[serde(default)]
    pub expected_contents_token: Option<String>,
    #[serde(default)]
    pub expected_unmerged_commits: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveWorktreeOutcome {
    pub worktree_id: String,
    pub branch: String,
    /// The branch stays because it holds commits nothing else does.
    pub branch_kept: bool,
}

#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneWorktreesResult {
    pub removed_count: u32,
    pub skipped_dirty_count: u32,
    pub errors: Vec<String>,
}

impl DaemonHandle {
    pub async fn prune_project_worktrees(
        &self,
        principal: &Principal,
        project_id: &str,
    ) -> CoreResult<PruneWorktreesResult> {
        self.require_desktop(principal, None)?;
        self.prune_clean_worktrees(project_id, None).await
    }

    pub(crate) async fn prune_clean_worktrees(
        &self,
        project_id: &str,
        retired_seat_id: Option<&str>,
    ) -> CoreResult<PruneWorktreesResult> {
        self.store().get_project(&project_id.to_owned()).await?;
        let mut result = PruneWorktreesResult::default();
        for worktree in self.store().list_managed_worktrees(project_id).await? {
            if retired_seat_id.is_some_and(|id| id != worktree.seat_id) {
                continue;
            }
            let removed = async {
                let Some(_guard) = self
                    .runtime()
                    .try_seat_supervisor_lock(&worktree.seat_id)
                    .await
                else {
                    return Ok(false);
                };
                if self
                    .store()
                    .worktree_in_use(&worktree.worktree_path)
                    .await?
                {
                    return Ok(false);
                }
                let contents = self.worktrees().contents(&worktree).await;
                match (contents.dirty, contents.unmerged_commits) {
                    (Some(false), Some(0)) => {}
                    (Some(true), _) | (_, Some(1..)) => {
                        result.skipped_dirty_count += 1;
                        return Ok(false);
                    }
                    _ => {
                        return Err(CoreError::rejected(
                            RejectionCode::Conflict,
                            "the worktree contents could not be verified",
                        ))
                    }
                }
                self.take_worktree_away(&worktree, &contents, false).await?;
                self.store().forget_managed_worktree(&worktree).await?;
                Ok::<_, CoreError>(true)
            }
            .await;
            match removed {
                Ok(true) => result.removed_count += 1,
                Ok(false) => {}
                Err(error) => result
                    .errors
                    .push(format!("{}: {error}", branch_name(&worktree.branch_ref))),
            }
        }
        if result.removed_count > 0 {
            self.management_updated("worktrees_pruned");
        }
        Ok(result)
    }

    pub async fn list_project_worktrees(
        &self,
        principal: &Principal,
        project_id: &str,
    ) -> CoreResult<Vec<ProjectWorktree>> {
        self.require_desktop(principal, None)?;
        self.store().get_project(&project_id.to_owned()).await?;
        let seats = self.store().list_seats().await?;
        let mut listed = Vec::new();
        for worktree in self.store().list_managed_worktrees(project_id).await? {
            let contents = self.worktrees().contents(&worktree).await;
            let in_use = self
                .store()
                .worktree_in_use(&worktree.worktree_path)
                .await?;
            listed.push(ProjectWorktree {
                seat_name: seats
                    .iter()
                    .find(|seat| seat.seat_id == worktree.seat_id)
                    .map(|seat| seat.display_name.clone()),
                branch: branch_name(&worktree.branch_ref),
                head_oid: contents.head_oid,
                dirty: contents.dirty,
                contents_token: contents.contents_token,
                unmerged_commits: contents.unmerged_commits,
                in_use,
                missing: contents.missing,
                worktree_id: worktree.worktree_id,
                project_id: worktree.project_id,
                seat_id: worktree.seat_id,
                display_path: worktree.worktree_path,
                created_at: worktree.created_at,
            });
        }
        Ok(listed)
    }

    pub async fn remove_worktree(
        &self,
        principal: &Principal,
        request: RemoveWorktreeRequest,
    ) -> CoreResult<RemoveWorktreeOutcome> {
        self.require_desktop(principal, Some(request.expected_daemon_epoch))?;
        let worktree = self
            .store()
            .get_managed_worktree(&request.worktree_id)
            .await?;
        let in_use = || {
            CoreError::rejected(
                RejectionCode::WriterLeaseHeld,
                "the worktree is in use; wait for its agent to finish",
            )
        };
        // No turn of the seat can start or run while its supervisor lock is held here.
        let _guard = self
            .runtime()
            .try_seat_supervisor_lock(&worktree.seat_id)
            .await
            .ok_or_else(in_use)?;
        if self
            .store()
            .worktree_in_use(&worktree.worktree_path)
            .await?
        {
            return Err(in_use());
        }
        let contents = self.worktrees().contents(&worktree).await;
        if contents.head_oid != request.expected_head {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "the worktree moved to another commit; look at it again",
            ));
        }
        let holds_work = contents.dirty != Some(false) || contents.unmerged_commits != Some(0);
        if holds_work && contents.contents_token.is_none() {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "the worktree contents could not be verified; clean the folder by hand",
            ));
        }
        if holds_work || request.discard {
            let agreed = request.discard
                && contents.contents_token.is_some()
                && request.expected_contents_token == contents.contents_token
                && request.expected_dirty == contents.dirty
                && request.expected_unmerged_commits == contents.unmerged_commits;
            if !agreed {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "the worktree holds work or its contents changed; look at it again",
                ));
            }
        }
        let branch_kept = self
            .take_worktree_away(&worktree, &contents, holds_work)
            .await?;
        self.store().forget_managed_worktree(&worktree).await?;
        self.management_updated("worktree_removed");
        Ok(RemoveWorktreeOutcome {
            worktree_id: worktree.worktree_id,
            branch: branch_name(&worktree.branch_ref),
            branch_kept,
        })
    }

    async fn take_worktree_away(
        &self,
        worktree: &ManagedWorktree,
        contents: &WorktreeContents,
        force: bool,
    ) -> CoreResult<bool> {
        // A repository that is gone has nothing left to remove but this record.
        if contents.missing && !Path::new(&worktree.repo_path).exists() {
            return Ok(false);
        }
        self.worktrees().remove(worktree, contents, force).await
    }
}

fn branch_name(branch_ref: &str) -> String {
    branch_ref
        .strip_prefix("refs/heads/")
        .unwrap_or(branch_ref)
        .to_owned()
}
