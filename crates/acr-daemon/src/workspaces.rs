//! Where each seat works: the project's own folder, a worktree of it, or a folder this app made.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Mutex as StdMutex, OnceLock};

use acr_core::domain::{HarnessKind, ProjectPod, SeatInstance};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{DaemonEpoch, SeatId};
use acr_core::policy::Principal;
use acr_core::runtime::{SeatWorkspaceView, WorkspaceKind};
use acr_core::sqlite::workspaces::MAX_PROJECT_WORKTREES;
use acr_core::sqlite::world::{canonical_repo_path, detect_git_branch_safe, repo_paths_equal};
use acr_core::sqlite::{ManagedWorktree, SeatWorkspaceLookup, SeatWorkspaceRow, SqliteStore};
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

/// Decides where a seat's next turn runs. The caller holds the seat's supervisor lock.
pub(crate) async fn choose_workspace(
    store: &SqliteStore,
    worktrees: &WorktreeManager,
    seat: &SeatInstance,
    project: &ProjectPod,
) -> CoreResult<Workspace> {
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
        return shared_folder(WorkspaceKind::AppFolder, path).await;
    };
    if let Some(path) = &bound {
        let own = store.seat_managed_worktree(&seat.seat_id, path).await?;
        if let Some(worktree) = own.filter(|worktree| worktree.repo_path == repo) {
            if let Some(ready) = existing_worktree(store, worktrees, worktree, project.trusted).await? {
                return Ok(ready);
            }
        }
    }
    check_shared_folder(&repo).await?;
    // "No worktrees": seats share the project folder directly without occupation blocking.
    // A seat that already has its own worktree keeps it above, since its edits live there.
    if !project.use_worktrees {
        return shared_folder(WorkspaceKind::Repository, repo).await;
    }
    if store.reserve_workspace(&seat.seat_id, &repo).await? {
        return Ok(Workspace::folder(WorkspaceKind::Repository, repo));
    }
    let split = worktrees
        .split_repo_for_project(&repo, project.trusted)
        .await
        .ok_or_else(|| {
        CoreError::rejected(
            RejectionCode::Conflict,
            "Cannot isolate this folder. Use a supported Git repository with a commit or turn off Use worktrees to share it.",
        )
    })?;
    let _project_guard = worktrees.lock_project(&project.id).await;
    if store.count_project_worktrees(&project.id).await? >= MAX_PROJECT_WORKTREES {
        return Err(CoreError::rejected(
            RejectionCode::WorktreeLimit,
            "this project already has the most worktrees it can have; remove one first",
        ));
    }
    let worktree = worktrees
        .create_for_project(
            &split,
            &project.id,
            &seat.seat_id,
            project.worktree_base_branch.as_deref(),
            project.worktree_branch_prefix.as_deref(),
            project.trusted,
        )
        .await?;
    store.record_managed_worktree(&worktree).await?;
    Ok(Workspace::worktree(worktree))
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
    let Some(split) = worktrees
        .split_repo_for_project(&repo, project.trusted)
        .await
    else {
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
        .create_fork_for_project(
            &split,
            &project.id,
            &fork.seat_id,
            Path::new(&source_dir),
            project.worktree_branch_prefix.as_deref(),
            project.trusted,
        )
        .await?;
    store.record_managed_worktree(&worktree).await?;
    Ok(true)
}

async fn shared_folder(kind: WorkspaceKind, path: String) -> CoreResult<Workspace> {
    check_shared_folder(&path).await?;
    Ok(Workspace::folder(kind, path))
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
    trusted: bool,
) -> CoreResult<Option<Workspace>> {
    let gone = matches!(std::fs::symlink_metadata(&worktree.worktree_path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound);
    if gone && !worktrees.restore_for_project(&worktree, trusted).await? {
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
                let own = row.bound_path.as_ref() == Some(repo);
                let taken = rows.iter().any(|other| {
                    other.seat_id != row.seat_id && other.bound_path.as_ref() == Some(repo)
                });
                if row.use_worktrees && taken && !own {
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

const MAX_TRANSCRIPT_PATH_CACHE_ENTRIES: usize = 256;

#[derive(Default)]
struct TranscriptPathCache {
    map: HashMap<(HarnessKind, String, Option<String>, Option<PathBuf>), PathBuf>,
    order: VecDeque<(HarnessKind, String, Option<String>, Option<PathBuf>)>,
}

fn transcript_path_cache() -> &'static StdMutex<TranscriptPathCache> {
    static CACHE: OnceLock<StdMutex<TranscriptPathCache>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(TranscriptPathCache::default()))
}

fn resolve_transcript_path_cached_blocking(
    harness: HarnessKind,
    session_id: String,
    canonical_cwd: Option<String>,
    driver_settings: &acr_drivers::DriverRuntimeSettings,
) -> Option<String> {
    let config_dir = driver_settings
        .config_dir_for(harness)
        .map(Path::to_path_buf);
    let key = (
        harness,
        session_id.clone(),
        canonical_cwd.clone(),
        config_dir,
    );
    if let Some(cached) = {
        let guard = transcript_path_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.map.get(&key).cloned()
    } {
        if cached.is_file()
            && acr_core::artifact_fs::reject_symlink_or_reparse_ancestors_existing(&cached).is_ok()
        {
            return Some(cached.to_string_lossy().into_owned());
        }
        let mut guard = transcript_path_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.map.remove(&key);
        guard.order.retain(|k| k != &key);
    }

    let resolved = acr_drivers::peer_access::resolve_seat_session_transcript_path_with_settings(
        harness,
        &session_id,
        canonical_cwd.as_deref().map(Path::new),
        driver_settings,
    )?;

    {
        let mut guard = transcript_path_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !guard.map.contains_key(&key) {
            if guard.map.len() >= MAX_TRANSCRIPT_PATH_CACHE_ENTRIES {
                while let Some(oldest) = guard.order.pop_front() {
                    if guard.map.remove(&oldest).is_some() {
                        break;
                    }
                }
            }
            guard.order.push_back(key.clone());
        }
        guard.map.insert(key, resolved.clone());
    }
    Some(resolved.to_string_lossy().into_owned())
}

/// Active read-only workspace and session transcript paths resolved for a peer seat (Issue #3).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ResolvedPeerPaths {
    pub workspace_path: Option<String>,
    pub session_path: Option<String>,
}

/// Resolves validated read-only `workspacePath` and `sessionPath` for each active seat, matching
/// the exact workspace/trust rules of normal dispatch (never exposing inactive worktrees, missing
/// folders, unowned shared checkouts when isolated worktrees are enabled, or trust-mismatched /
/// invalidated sessions).
pub(crate) async fn resolve_active_peer_paths(
    store: &SqliteStore,
    worktrees: Option<&WorktreeManager>,
    seats: &[SeatInstance],
    projects: &HashMap<String, ProjectPod>,
    live_sessions: &HashMap<SeatId, (String, String, acr_core::domain::TrustProfile)>,
    invalidated_conns: &std::collections::HashSet<String>,
) -> CoreResult<HashMap<SeatId, ResolvedPeerPaths>> {
    resolve_active_peer_paths_with_settings(
        store,
        worktrees,
        seats,
        projects,
        live_sessions,
        invalidated_conns,
        &acr_drivers::DriverRuntimeSettings::default(),
    )
    .await
}

pub(crate) async fn resolve_active_peer_paths_with_settings(
    store: &SqliteStore,
    worktrees: Option<&WorktreeManager>,
    seats: &[SeatInstance],
    projects: &HashMap<String, ProjectPod>,
    live_sessions: &HashMap<SeatId, (String, String, acr_core::domain::TrustProfile)>,
    invalidated_conns: &std::collections::HashSet<String>,
    driver_settings: &acr_drivers::DriverRuntimeSettings,
) -> CoreResult<HashMap<SeatId, ResolvedPeerPaths>> {
    let ws_rows = store.seat_workspace_rows().await?;
    let mut project_trust_verified: HashMap<String, bool> = HashMap::new();
    let mut out = HashMap::with_capacity(seats.len());
    for seat in seats {
        let Some(project) = projects.get(&seat.project_id) else {
            continue;
        };
        let has_review_hash = project
            .repo_trust_hash
            .as_deref()
            .is_some_and(acr_core::management::is_workspace_review_hash);
        let trusted_project = if let Some(&cached) = project_trust_verified.get(&project.id) {
            cached
        } else {
            let verified = if has_review_hash {
                if let Some(repo) = project.repo_path.as_deref() {
                    let repo_owned = repo.to_owned();
                    let identity = tokio::task::spawn_blocking(move || {
                        project_directory_identity(Path::new(&repo_owned)).ok()
                    })
                    .await
                    .ok()
                    .flatten();
                    match identity {
                        Some(id) => store
                            .verify_project_trust_identity(project, &id)
                            .await
                            .unwrap_or(false),
                        None => false,
                    }
                } else {
                    false
                }
            } else {
                false
            };
            project_trust_verified.insert(project.id.clone(), verified);
            verified
        };
        if has_review_hash && !trusted_project {
            out.insert(seat.seat_id.clone(), ResolvedPeerPaths::default());
            continue;
        }
        let workspace_path =
            resolve_existing_seat_workspace(store, worktrees, &ws_rows, seat, project).await?;
        let launch_trust = if trusted_project {
            seat.trust_profile
        } else {
            acr_core::domain::TrustProfile::Untrusted
        };
        let path_matches = |a: &str, b: &str| {
            a == b || repo_paths_equal(Path::new(a), Path::new(b))
        };

        let mut session_id: Option<String> = None;
        if seat.trust_profile == launch_trust {
            if let Some((sid, live_cwd, live_trust)) = live_sessions.get(&seat.seat_id) {
                if *live_trust == launch_trust
                    && workspace_path
                        .as_deref()
                        .is_some_and(|ws| path_matches(live_cwd, ws))
                    && !sid.trim().is_empty()
                {
                    session_id = Some(sid.clone());
                }
            }
            if session_id.is_none() {
                if let Some((conn_id, sid, prev_cwd, prev_trust)) =
                    store.load_latest_resume_tuple_with_connection(&seat.seat_id).await?
                {
                    if !invalidated_conns.contains(&conn_id)
                        && prev_trust == launch_trust
                        && workspace_path
                            .as_deref()
                            .is_some_and(|ws| path_matches(&prev_cwd, ws))
                    {
                        session_id = Some(sid);
                    }
                }
            }
        }

        let session_path = match session_id {
            Some(sid) => {
                let harness = seat.harness;
                let ws_clone = workspace_path.clone();
                let settings_clone = driver_settings.clone();
                tokio::task::spawn_blocking(move || {
                    resolve_transcript_path_cached_blocking(harness, sid, ws_clone, &settings_clone)
                })
                .await
                .ok()
                .flatten()
            }
            None => None,
        };

        out.insert(
            seat.seat_id.clone(),
            ResolvedPeerPaths {
                workspace_path,
                session_path,
            },
        );
    }
    Ok(out)
}

async fn resolve_existing_seat_workspace(
    store: &SqliteStore,
    worktrees: Option<&WorktreeManager>,
    ws_rows: &[SeatWorkspaceRow],
    seat: &SeatInstance,
    project: &ProjectPod,
) -> CoreResult<Option<String>> {
    let bound = match store.lookup_seat_workspace(&seat.seat_id).await? {
        SeatWorkspaceLookup::ActiveWorktree(path) => Some(path),
        SeatWorkspaceLookup::NoBinding => None,
        SeatWorkspaceLookup::InactiveWorktree { .. } => return Ok(None),
    };
    if let Some(repo) = project.repo_path.as_deref() {
        if let (Some(path), Some(wt_mgr)) = (bound.as_deref(), worktrees) {
            if let Some(wt) = store
                .seat_managed_worktree(&seat.seat_id, path)
                .await?
                .filter(|wt| {
                    wt.repo_path == repo
                        || repo_paths_equal(Path::new(&wt.repo_path), Path::new(repo))
                })
            {
                if wt_mgr.is_intact(&wt) {
                    return Ok(Some(wt.worktree_path));
                }
                return Ok(None);
            }
        }
        // Mirror `workspace_views`: when `use_worktrees` is enabled and another seat already owns
        // the main checkout, an unbound seat does not own that folder yet.
        let own = ws_rows.iter().any(|row| {
            row.seat_id == seat.seat_id
                && row
                    .bound_path
                    .as_deref()
                    .is_some_and(|p| p == repo || repo_paths_equal(Path::new(p), Path::new(repo)))
        });
        let taken = ws_rows.iter().any(|row| {
            row.seat_id != seat.seat_id
                && row
                    .bound_path
                    .as_deref()
                    .is_some_and(|p| p == repo || repo_paths_equal(Path::new(p), Path::new(repo)))
        });
        if project.use_worktrees && taken && !own {
            return Ok(None);
        }
        let repo_owned = repo.to_owned();
        let ok = tokio::task::spawn_blocking(move || {
            verify_shared_folder(Path::new(&repo_owned)).is_ok()
        })
        .await
        .unwrap_or(false);
        return Ok(ok.then(|| repo.to_owned()));
    }
    let Some(wt_mgr) = worktrees else {
        return Ok(None);
    };
    let Ok(app_path) = wt_mgr.app_folder_path(&project.id) else {
        return Ok(None);
    };
    let check = app_path.clone();
    let ok = tokio::task::spawn_blocking(move || verify_shared_folder(&check).is_ok())
        .await
        .unwrap_or(false);
    Ok(ok.then(|| app_path.to_string_lossy().into_owned()))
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
                self.runtime()
                    .invalidate_seat_resume_binding_for_cwd(
                        &worktree.seat_id,
                        &worktree.worktree_path,
                    )
                    .await;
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
        self.runtime()
            .invalidate_seat_resume_binding_for_cwd(&worktree.seat_id, &worktree.worktree_path)
            .await;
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
