//! Git worktrees this app creates so several seats can work on one repository, and the folders it
//! makes for projects without one.
//!
//! The user's own checkout is never touched: no checkout, merge, reset, config write or prune runs
//! there. A worktree starts at the commit the checkout is on, on its own new branch. Git runs
//! without hooks, fsmonitor, network or lazy fetches, and a repository whose own configuration
//! names a filter program or includes other files is not split.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::validate_single_component_id;
use acr_core::sqlite::ManagedWorktree;
use chrono::Utc;
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, OwnedMutexGuard};

use crate::repository_inspection::{git_binary, resolve, run_git, Scratch};

const GIT_TIMEOUT: Duration = Duration::from_secs(120);
const GIT_OUTPUT: u64 = 1024 * 1024;
const MAX_BRANCH_SUFFIX: u32 = 99;

/// A repository that can be split into worktrees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SplitRepo {
    path: PathBuf,
    pub common_dir: PathBuf,
    /// The commit the user's checkout is on.
    pub head_oid: String,
}

/// What a worktree holds that removing it could lose.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WorktreeContents {
    pub missing: bool,
    pub head_oid: Option<String>,
    /// `None` when the status could not be read.
    pub dirty: Option<bool>,
    pub contents_token: Option<String>,
    /// Commits no other branch holds, `None` when that could not be counted.
    pub unmerged_commits: Option<u32>,
}

pub struct WorktreeManager {
    root_dir: PathBuf,
    workspaces_dir: PathBuf,
    repo_locks: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
    project_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

fn failed(what: &str) -> CoreError {
    CoreError::rejected(
        RejectionCode::ServiceUnavailable,
        format!("git could not {what}"),
    )
}

fn arg(text: &str) -> &OsStr {
    OsStr::new(text)
}

fn is_oid(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A folder only this user can open. An existing one must be a real folder, not a link.
fn ensure_private_dir(path: &Path) -> CoreResult<()> {
    let unusable = || {
        CoreError::rejected(
            RejectionCode::ServiceUnavailable,
            "the app's own workspace folder cannot be used",
        )
    };
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.is_dir() || acr_core::artifact_fs::is_symlink_or_reparse(&meta) {
                return Err(unusable());
            }
            return Ok(());
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(unusable()),
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| unusable())?;
    }
    let made = acr_drivers::process::create_owner_only_dir(path);
    // Another seat may have made it first.
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !acr_core::artifact_fs::is_symlink_or_reparse(&meta) => Ok(()),
        _ => Err(made.err().map_or_else(unusable, |_| unusable())),
    }
}

impl WorktreeManager {
    pub fn new(root_dir: PathBuf, workspaces_dir: PathBuf) -> CoreResult<Self> {
        if !root_dir.is_absolute() || !workspaces_dir.is_absolute() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "worktree and workspace roots must be absolute paths",
            ));
        }
        Ok(Self {
            root_dir,
            workspaces_dir,
            repo_locks: Mutex::new(HashMap::new()),
            project_locks: Mutex::new(HashMap::new()),
        })
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    /// The folder of a project without one of its own.
    pub fn app_folder_path(&self, project_id: &str) -> CoreResult<PathBuf> {
        let id = validate_single_component_id("project_id", project_id)?;
        Ok(self.workspaces_dir.join(id))
    }

    pub(crate) async fn ensure_app_folder(&self, project_id: &str) -> CoreResult<PathBuf> {
        let path = self.app_folder_path(project_id)?;
        let root = self.workspaces_dir.clone();
        tokio::task::spawn_blocking(move || {
            for folder in [&root, &path] {
                if matches!(folder.symlink_metadata(), Err(err) if err.kind() == std::io::ErrorKind::NotFound) {
                    ensure_private_dir(folder)?;
                }
                crate::workspaces::verify_shared_folder(folder)?;
            }
            Ok(path)
        })
        .await
        .map_err(|_| CoreError::Storage("app workspace task failed".into()))?
    }

    fn repo_hash(repo: &Path) -> String {
        let digest = Sha256::digest(repo.to_string_lossy().to_lowercase().as_bytes());
        hex::encode(digest)[..16].to_string()
    }

    /// Where a worktree goes: always directly below `<root>/<repo hash>/`.
    pub fn seat_worktree_path(&self, repo_hash: &str, name: &str) -> CoreResult<PathBuf> {
        let repo_hash = validate_single_component_id("repo_hash", repo_hash)?;
        let name = validate_single_component_id("worktree name", name)?;
        Ok(self.root_dir.join(repo_hash).join(name))
    }

    /// One Git ref change at a time per repository.
    async fn lock_repo(&self, repo: &Path) -> OwnedMutexGuard<()> {
        let lock = self
            .repo_locks
            .lock()
            .await
            .entry(repo.to_path_buf())
            .or_default()
            .clone();
        lock.lock_owned().await
    }

    /// Serializes the limit check, Git creation and recording for each project.
    pub(crate) async fn lock_project(&self, project_id: &str) -> OwnedMutexGuard<()> {
        let lock = self
            .project_locks
            .lock()
            .await
            .entry(project_id.to_owned())
            .or_default()
            .clone();
        lock.lock_owned().await
    }

    /// The repository of a folder, or `None` when it cannot be split into worktrees.
    pub(crate) async fn split_repo(&self, repo: &str) -> Option<SplitRepo> {
        let path = PathBuf::from(repo);
        let common_dir = path.join(".git");
        if !has_expected_common_dir(&path, &common_dir).await {
            return None;
        }
        let top = git(&path, &[arg("rev-parse"), arg("--show-toplevel")])
            .await
            .ok()?;
        if fs::canonicalize(top.trim()).ok()? != fs::canonicalize(&path).ok()? {
            return None;
        }
        let head = git(
            &path,
            &[
                arg("rev-parse"),
                arg("--verify"),
                arg("--quiet"),
                arg("HEAD^{commit}"),
            ],
        )
        .await
        .ok()?;
        let head = head.trim();
        is_oid(head).then(|| SplitRepo {
            path,
            common_dir,
            head_oid: head.to_owned(),
        })
    }

    /// Creates a worktree for a seat on a new branch. Nothing is recorded yet.
    pub(crate) async fn create(
        &self,
        repo: &SplitRepo,
        project_id: &str,
        seat_id: &str,
        base_branch: Option<&str>,
        branch_prefix: Option<&str>,
    ) -> CoreResult<ManagedWorktree> {
        let head_oid = match base_branch {
            Some(branch) => {
                let reference = if branch.starts_with("refs/heads/") {
                    branch.to_owned()
                } else {
                    format!("refs/heads/{branch}")
                };
                self.ref_oid(&repo.path, &reference)
                    .await
                    .ok_or_else(|| failed("resolve the configured base branch"))?
            }
            None => repo.head_oid.clone(),
        };
        self.create_at(repo, project_id, seat_id, head_oid, branch_prefix)
            .await
    }

    /// Creates a worktree for a forked seat holding the source folder's current files: the
    /// source's commit, plus its uncommitted edits and new (not ignored) files left uncommitted.
    /// The source folder is read through a temporary index, so nothing in it changes.
    pub(crate) async fn create_fork(
        &self,
        repo: &SplitRepo,
        project_id: &str,
        seat_id: &str,
        source_dir: &Path,
        branch_prefix: Option<&str>,
    ) -> CoreResult<ManagedWorktree> {
        let (head_oid, tree) = snapshot_tree(source_dir).await?;
        let worktree = self
            .create_at(repo, project_id, seat_id, head_oid.clone(), branch_prefix)
            .await?;
        let target = PathBuf::from(&worktree.worktree_path);
        if let Err(err) = overlay_tree(&target, &tree).await {
            // Nothing has used the new folder or branch yet, so nothing can be lost.
            let _guard = self.lock_repo(&repo.path).await;
            discard_new_worktree(&repo.path, &target, &worktree.branch_ref, &head_oid).await;
            return Err(err);
        }
        Ok(worktree)
    }

    async fn create_at(
        &self,
        repo: &SplitRepo,
        project_id: &str,
        seat_id: &str,
        head_oid: String,
        branch_prefix: Option<&str>,
    ) -> CoreResult<ManagedWorktree> {
        let _guard = self.lock_repo(&repo.path).await;
        if !has_expected_common_dir(&repo.path, &repo.common_dir).await {
            return Err(failed("use the original repository Git directory"));
        }
        let short = short_seat_id(seat_id);
        let branch = self
            .free_branch(repo, &short, branch_prefix.unwrap_or("acr/"))
            .await?;
        let worktree_id = format!("wt-{}", uuid::Uuid::new_v4().simple());
        let hash = Self::repo_hash(&repo.path);
        let name = format!("{short}-{}", &worktree_id[3..11]);
        let path = self.seat_worktree_path(&hash, &name)?;
        ensure_private_dir(&self.root_dir)?;
        ensure_private_dir(&self.root_dir.join(&hash))?;
        let added = git(
            &repo.path,
            &[
                arg("worktree"),
                arg("add"),
                arg("--no-track"),
                arg("-b"),
                arg(&branch),
                path.as_os_str(),
                arg(&head_oid),
            ],
        )
        .await;
        let branch_ref = format!("refs/heads/{branch}");
        if let Err(err) = added {
            // No agent has used this folder or branch, so nothing can be lost.
            discard_new_worktree(&repo.path, &path, &branch_ref, &head_oid).await;
            return Err(err);
        }
        Ok(ManagedWorktree {
            worktree_id,
            project_id: project_id.to_owned(),
            seat_id: seat_id.to_owned(),
            repo_path: repo.path.to_string_lossy().into_owned(),
            repo_common_dir: repo.common_dir.to_string_lossy().into_owned(),
            worktree_path: path.to_string_lossy().into_owned(),
            branch_ref,
            base_oid: head_oid,
            created_at: Utc::now().to_rfc3339(),
        })
    }

    async fn free_branch(&self, repo: &SplitRepo, short: &str, prefix: &str) -> CoreResult<String> {
        let names = git(
            &repo.path,
            &[
                arg("for-each-ref"),
                arg("--format=%(refname)"),
                arg("refs/heads/"),
            ],
        )
        .await?;
        (1..=MAX_BRANCH_SUFFIX)
            .map(|n| {
                if n == 1 {
                    format!("{prefix}{short}")
                } else {
                    format!("{prefix}{short}-{n}")
                }
            })
            .find(|branch| {
                let full = format!("refs/heads/{branch}");
                // Branch names are compared without case, as Windows and macOS store them.
                !names.lines().any(|name| name.eq_ignore_ascii_case(&full))
            })
            .ok_or_else(|| failed("find a free branch name"))
    }

    /// The worktree's folder is there and still belongs to its repository.
    pub(crate) fn is_intact(&self, worktree: &ManagedWorktree) -> bool {
        let path = Path::new(&worktree.worktree_path);
        let Ok(text) = fs::read_to_string(path.join(".git")) else {
            return false;
        };
        let Some(git_dir) = text.trim().strip_prefix("gitdir: ") else {
            return false;
        };
        let resolved_git_dir = resolve(path, git_dir);
        let administrative = Path::new(&worktree.repo_common_dir).join("worktrees");
        match (
            fs::canonicalize(resolved_git_dir),
            fs::canonicalize(administrative),
        ) {
            (Ok(git_dir), Ok(administrative)) => git_dir.parent() == Some(&administrative),
            _ => false,
        }
    }

    /// Makes a deleted worktree folder again from its branch. Returns false when the branch is gone.
    pub(crate) async fn restore(&self, worktree: &ManagedWorktree) -> CoreResult<bool> {
        let repo = PathBuf::from(&worktree.repo_path);
        let _guard = self.lock_repo(&repo).await;
        if !config_is_plain(Path::new(&worktree.repo_common_dir)).await {
            return Err(failed("use a repository with its own filter programs"));
        }
        if self.ref_oid(&repo, &worktree.branch_ref).await.is_none() {
            return Ok(false);
        }
        let path = Path::new(&worktree.worktree_path);
        let parent = path.parent().filter(|p| p.parent() == Some(&self.root_dir));
        let parent = parent.ok_or_else(|| failed("recreate a folder outside the app's own"))?;
        ensure_private_dir(&self.root_dir)?;
        ensure_private_dir(parent)?;
        let branch = short_branch(&worktree.branch_ref);
        git(
            &repo,
            &[
                arg("worktree"),
                arg("add"),
                arg("--force"),
                path.as_os_str(),
                arg(branch),
            ],
        )
        .await?;
        Ok(true)
    }

    async fn ref_oid(&self, repo: &Path, reference: &str) -> Option<String> {
        let full = format!("{reference}^{{commit}}");
        let out = git(
            repo,
            &[
                arg("rev-parse"),
                arg("--verify"),
                arg("--quiet"),
                arg("--end-of-options"),
                arg(&full),
            ],
        )
        .await
        .ok()?;
        let oid = out.trim();
        is_oid(oid).then(|| oid.to_owned())
    }

    /// Commits reachable from `oid` that no branch but `own` and no remote branch holds.
    async fn unmerged(&self, repo: &Path, oid: &str, own: &str) -> Option<u32> {
        let exclude = format!("--exclude={}", glob_literal(short_branch(own)));
        let out = git(
            repo,
            &[
                arg("rev-list"),
                arg("--count"),
                arg(oid),
                arg("--not"),
                arg(&exclude),
                arg("--branches"),
                arg("--remotes"),
            ],
        )
        .await
        .ok()?;
        out.trim().parse().ok()
    }

    pub(crate) async fn contents(&self, worktree: &ManagedWorktree) -> WorktreeContents {
        let repo = Path::new(&worktree.repo_path);
        let path = Path::new(&worktree.worktree_path);
        let missing = matches!(fs::symlink_metadata(path),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound);
        let tip = self.ref_oid(repo, &worktree.branch_ref).await;
        if missing {
            let unmerged_commits = match &tip {
                Some(oid) => self.unmerged(repo, oid, &worktree.branch_ref).await,
                None => Some(0),
            };
            return WorktreeContents {
                missing,
                head_oid: tip,
                dirty: Some(false),
                contents_token: Some(hex::encode(Sha256::digest([]))),
                unmerged_commits,
            };
        }
        if !self.is_intact(worktree) {
            // An empty managed directory without `.git` holds no uncommitted files and can be cleaned safely.
            let is_empty_dir = fs::symlink_metadata(path).is_ok_and(|meta| {
                meta.is_dir() && !acr_core::artifact_fs::is_symlink_or_reparse(&meta)
            }) && fs::read_dir(path)
                .ok()
                .and_then(|mut entries| entries.next().transpose().ok())
                .is_some_and(|first| first.is_none());
            if is_empty_dir {
                let unmerged_commits = match &tip {
                    Some(oid) => self.unmerged(repo, oid, &worktree.branch_ref).await,
                    None => Some(0),
                };
                return WorktreeContents {
                    missing: true,
                    head_oid: tip,
                    dirty: Some(false),
                    contents_token: Some(hex::encode(Sha256::digest([]))),
                    unmerged_commits,
                };
            }
            tracing::warn!(
                worktree_id = %worktree.worktree_id,
                branch = %worktree.branch_ref,
                path = %worktree.worktree_path,
                "worktree verification failed: directory is not an intact Git worktree"
            );
            return WorktreeContents {
                missing,
                head_oid: None,
                dirty: None,
                contents_token: None,
                unmerged_commits: None,
            };
        }
        let head_oid = self.ref_oid(path, "HEAD").await;
        let current = git(path, &[arg("symbolic-ref"), arg("--quiet"), arg("HEAD")])
            .await
            .ok()
            .map(|name| name.trim().to_owned());
        let mut unmerged_commits = match &head_oid {
            Some(oid) => {
                let own = current.as_deref().unwrap_or(&worktree.branch_ref);
                self.unmerged(repo, oid, own).await
            }
            None => None,
        };
        // An agent may have switched branches, so the first one can hold work of its own.
        if let (Some(oid), true) = (&tip, current.as_deref() != Some(&worktree.branch_ref)) {
            let first = self.unmerged(repo, oid, &worktree.branch_ref).await;
            unmerged_commits = match (unmerged_commits, first) {
                (Some(a), Some(b)) => Some(a.saturating_add(b)),
                _ => None,
            };
        }
        let (dirty, contents_token) =
            crate::repository_inspection::inspect_worktree_status(&worktree.worktree_path).await;
        if dirty.is_none() || unmerged_commits.is_none() {
            tracing::warn!(
                worktree_id = %worktree.worktree_id,
                branch = %worktree.branch_ref,
                path = %worktree.worktree_path,
                head_oid = ?head_oid,
                dirty = ?dirty,
                unmerged_commits = ?unmerged_commits,
                "worktree contents could not be verified"
            );
        }
        WorktreeContents {
            missing,
            head_oid,
            dirty,
            contents_token,
            unmerged_commits,
        }
    }

    /// Removes a worktree whose contents still match what was agreed to. Returns whether its branch
    /// was kept because it holds commits nothing else does.
    pub(crate) async fn remove(
        &self,
        worktree: &ManagedWorktree,
        expected: &WorktreeContents,
        force: bool,
    ) -> CoreResult<bool> {
        let repo = PathBuf::from(&worktree.repo_path);
        let _guard = self.lock_repo(&repo).await;
        let current = self.contents(worktree).await;
        if force && current.contents_token.is_none() {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "the worktree contents could not be verified; clean the folder by hand",
            ));
        }
        if current != *expected {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "the worktree changed; look at it again before removing it",
            ));
        }
        let path = Path::new(&worktree.worktree_path);
        let mut args = vec![arg("worktree"), arg("remove")];
        if force || expected.missing {
            args.push(arg("--force"));
        }
        args.push(path.as_os_str());
        let removed = git(&repo, &args).await;
        if removed.is_err() && expected.missing && path.exists() {
            // An empty managed directory without `.git` won't be removed by `git worktree remove`.
            let _ = fs::remove_dir(path);
            let _ = git(&repo, &[arg("worktree"), arg("prune")]).await;
        }
        if removed.is_err() && (!expected.missing || path.exists()) {
            return Err(failed("remove the worktree"));
        }
        let Some(tip) = self.ref_oid(&repo, &worktree.branch_ref).await else {
            return Ok(false);
        };
        let in_use = git(
            &repo,
            &[arg("worktree"), arg("list"), arg("--porcelain"), arg("-z")],
        )
        .await
        .map(|list| {
            let line = format!("branch {}", worktree.branch_ref);
            list.split('\0').any(|entry| entry == line)
        })
        .unwrap_or(true);
        if in_use
            || !worktree.branch_ref.starts_with("refs/heads/acr/")
            || self.unmerged(&repo, &tip, &worktree.branch_ref).await != Some(0)
        {
            return Ok(true);
        }
        let deleted = git(
            &repo,
            &[
                arg("update-ref"),
                arg("-d"),
                arg(&worktree.branch_ref),
                arg(&tip),
            ],
        )
        .await;
        Ok(deleted.is_err())
    }
}

fn short_branch(branch_ref: &str) -> &str {
    branch_ref.strip_prefix("refs/heads/").unwrap_or(branch_ref)
}

/// Git reads `--exclude` as a glob.
fn glob_literal(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if matches!(ch, '*' | '?' | '[' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn short_seat_id(seat_id: &str) -> String {
    let id: String = seat_id
        .strip_prefix("seat-")
        .unwrap_or(seat_id)
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|ch| ch.to_ascii_lowercase())
        .take(8)
        .collect();
    if id.len() == 8 {
        return id;
    }
    hex::encode(Sha256::digest(seat_id.as_bytes()))[..8].to_string()
}

async fn has_expected_common_dir(checkout: &Path, expected: &Path) -> bool {
    use acr_core::sqlite::world::{canonical_repo_path, repo_paths_equal};

    if !expected
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_dir() && !acr_core::artifact_fs::is_symlink_or_reparse(&meta))
        || !config_is_plain(expected).await
    {
        return false;
    }
    let Ok(out) = git(checkout, &[arg("rev-parse"), arg("--git-common-dir")]).await else {
        return false;
    };
    let reported = resolve(checkout, out.trim_end_matches(['\r', '\n']));
    match (
        canonical_repo_path(&reported),
        canonical_repo_path(expected),
    ) {
        (Ok(reported), Ok(expected)) => repo_paths_equal(&reported, &expected),
        _ => false,
    }
}

/// The repository's own configuration runs no program during a checkout and reads no other file.
async fn config_is_plain(common_dir: &Path) -> bool {
    for name in ["config", "config.worktree"] {
        let file = common_dir.join(name);
        match fs::symlink_metadata(&file) {
            Ok(meta) if meta.is_file() && !acr_core::artifact_fs::is_symlink_or_reparse(&meta) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            _ => return false,
        }
        let listed = git(
            common_dir,
            &[
                arg("config"),
                arg("--file"),
                file.as_os_str(),
                arg("--no-includes"),
                arg("--name-only"),
                arg("-z"),
                arg("--list"),
            ],
        )
        .await;
        let Ok(keys) = listed else {
            return false;
        };
        let special = keys.split('\0').any(|key| {
            let key = key.to_ascii_lowercase();
            key.starts_with("filter.")
                || key.starts_with("include.")
                || key.starts_with("includeif.")
                || key.starts_with("remote.") && key.ends_with(".promisor")
                || matches!(
                    key.as_str(),
                    "core.worktree"
                        | "core.gvfs"
                        | "core.virtualfilesystem"
                        | "extensions.partialclone"
                )
        });
        if special {
            return false;
        }
    }
    true
}

/// Removes a worktree and branch made moments ago that nothing has used yet.
async fn discard_new_worktree(repo: &Path, path: &Path, branch_ref: &str, head_oid: &str) {
    let _ = git(
        repo,
        &[
            arg("worktree"),
            arg("remove"),
            arg("--force"),
            path.as_os_str(),
        ],
    )
    .await;
    let _ = git(
        repo,
        &[arg("update-ref"), arg("-d"), arg(branch_ref), arg(head_oid)],
    )
    .await;
}

/// The commit a folder is on and a tree of its current files: tracked edits plus new files that
/// are not ignored. Built in a temporary index, so the folder's own index and files stay as they are.
async fn snapshot_tree(dir: &Path) -> CoreResult<(String, String)> {
    let head = git(
        dir,
        &[
            arg("rev-parse"),
            arg("--verify"),
            arg("--quiet"),
            arg("HEAD^{commit}"),
        ],
    )
    .await?;
    let head = head.trim().to_owned();
    if !is_oid(&head) {
        return Err(failed("read the source folder's commit"));
    }
    let scratch = Scratch::new()?;
    let index = scratch.path().join("fork-index");
    let env = [("GIT_INDEX_FILE", index.as_os_str())];
    // Starting from the folder's own index keeps Git's file cache, so large folders stay quick.
    let own_index = git(
        dir,
        &[
            arg("rev-parse"),
            arg("--path-format=absolute"),
            arg("--git-path"),
            arg("index"),
        ],
    )
    .await?;
    if fs::copy(own_index.trim(), &index).is_err() {
        git_env(dir, &[arg("read-tree"), arg("HEAD")], &env).await?;
    }
    git_env(dir, &[arg("add"), arg("--all"), arg("--"), arg(".")], &env).await?;
    let tree = git_env(dir, &[arg("write-tree")], &env).await?;
    let tree = tree.trim().to_owned();
    if !is_oid(&tree) {
        return Err(failed("snapshot the source folder"));
    }
    Ok((head, tree))
}

/// Brings a fresh worktree's files to `tree`, leaving the difference from its commit uncommitted.
async fn overlay_tree(worktree: &Path, tree: &str) -> CoreResult<()> {
    let head_tree = git(worktree, &[arg("rev-parse"), arg("HEAD^{tree}")]).await?;
    if head_tree.trim() == tree {
        return Ok(());
    }
    git(
        worktree,
        &[
            arg("read-tree"),
            arg("-m"),
            arg("-u"),
            arg("HEAD"),
            arg(tree),
        ],
    )
    .await?;
    // Unstage again: edits stay edits and new files stay untracked, as in the source folder.
    git(worktree, &[arg("reset"), arg("--quiet")]).await?;
    Ok(())
}

/// Runs Git with the user's own global settings but nothing a repository could start.
async fn git(dir: &Path, args: &[&OsStr]) -> CoreResult<String> {
    git_env(dir, args, &[]).await
}

/// `git`, plus a few Git variables of our own (such as a temporary index).
async fn git_env(dir: &Path, args: &[&OsStr], env: &[(&str, &OsStr)]) -> CoreResult<String> {
    let exe = git_binary()?;
    let scratch = Scratch::new()?;
    let hooks = scratch.path().join("no-hooks");
    fs::create_dir(&hooks).map_err(|_| failed("start"))?;
    let mut command = tokio::process::Command::new(exe);
    for (name, _) in std::env::vars_os() {
        if name
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
        {
            command.env_remove(name);
        }
    }
    command
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .env("LC_ALL", "C");
    for (name, value) in env {
        command.env(name, value);
    }
    for setting in [
        "core.fsmonitor=false",
        "core.untrackedCache=false",
        "gc.auto=0",
        "maintenance.auto=false",
        "submodule.recurse=false",
        #[cfg(windows)]
        "core.longpaths=true",
    ] {
        command.arg("-c").arg(setting);
    }
    command
        .arg("-c")
        .arg(format!("core.hooksPath={}", hooks.display()))
        .args(args)
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let what = args
        .iter()
        .take(2)
        .map(|part| part.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ");
    match tokio::time::timeout(GIT_TIMEOUT, run_git(command, GIT_OUTPUT)).await {
        Ok(Ok((true, out))) => String::from_utf8(out).map_err(|_| failed(&what)),
        _ => Err(failed(&what)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_git(dir: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git")
            .current_dir(dir)
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.test",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    fn test_repo(root: &Path) -> PathBuf {
        let repo = root.join("repo");
        fs::create_dir(&repo).unwrap();
        test_git(&repo, &["init", "--quiet", "-b", "main"]);
        test_git(&repo, &["commit", "--allow-empty", "--quiet", "-m", "test"]);
        repo
    }

    #[tokio::test]
    async fn redirected_common_dir_cannot_split_or_change_the_other_repo() {
        let temp = Scratch::new().unwrap();
        let repo = test_repo(temp.path());
        let other = temp.path().join("other");
        test_git(temp.path(), &["clone", "--quiet", "repo", "other"]);
        let manager =
            WorktreeManager::new(temp.path().join("worktrees"), temp.path().join("app")).unwrap();
        let first = manager.split_repo(repo.to_str().unwrap()).await.unwrap();
        let refs = test_git(&other, &["show-ref"]);
        let worktrees = test_git(&other, &["worktree", "list", "--porcelain"]);
        fs::write(repo.join(".git/commondir"), "../../other/.git\n").unwrap();
        assert_eq!(
            test_git(&repo, &["rev-parse", "HEAD"]),
            test_git(&other, &["rev-parse", "HEAD"])
        );
        assert!(manager.split_repo(repo.to_str().unwrap()).await.is_none());
        assert!(manager
            .create(&first, "project", "seat-a", None, None)
            .await
            .is_err());
        assert_eq!(test_git(&other, &["show-ref"]), refs);
        assert_eq!(
            test_git(&other, &["worktree", "list", "--porcelain"]),
            worktrees
        );
    }

    #[tokio::test]
    async fn a_fork_worktree_starts_from_the_source_folders_current_files() {
        let temp = Scratch::new().unwrap();
        let repo = test_repo(temp.path());
        fs::write(repo.join("kept.txt"), "committed").unwrap();
        fs::write(repo.join("gone.txt"), "committed").unwrap();
        fs::write(repo.join(".gitignore"), "ignored.log\n").unwrap();
        test_git(&repo, &["add", "."]);
        test_git(&repo, &["commit", "--quiet", "-m", "files"]);
        let manager =
            WorktreeManager::new(temp.path().join("worktrees"), temp.path().join("app")).unwrap();
        let split = manager.split_repo(repo.to_str().unwrap()).await.unwrap();

        // The source seat works in its own worktree: a commit on its branch plus uncommitted work.
        let source = manager
            .create(&split, "project", "seat-a", None, None)
            .await
            .unwrap();
        let source_dir = PathBuf::from(&source.worktree_path);
        fs::write(source_dir.join("branch.txt"), "committed on the branch").unwrap();
        test_git(&source_dir, &["add", "branch.txt"]);
        test_git(&source_dir, &["commit", "--quiet", "-m", "branch work"]);
        fs::write(source_dir.join("kept.txt"), "edited").unwrap();
        fs::remove_file(source_dir.join("gone.txt")).unwrap();
        fs::write(source_dir.join("new.txt"), "untracked").unwrap();
        fs::write(source_dir.join("staged.txt"), "staged").unwrap();
        test_git(&source_dir, &["add", "staged.txt"]);
        fs::write(source_dir.join("ignored.log"), "ignored").unwrap();
        let source_status = test_git(&source_dir, &["status", "--porcelain"]);

        let fork = manager
            .create_fork(&split, "project", "seat-b", &source_dir, None)
            .await
            .unwrap();
        let fork_dir = PathBuf::from(&fork.worktree_path);
        assert_eq!(
            test_git(&fork_dir, &["rev-parse", "HEAD"]),
            test_git(&source_dir, &["rev-parse", "HEAD"])
        );
        assert_eq!(
            fork.base_oid,
            test_git(&source_dir, &["rev-parse", "HEAD"]).trim()
        );
        let read = |name: &str| fs::read_to_string(fork_dir.join(name)).unwrap();
        assert_eq!(read("branch.txt"), "committed on the branch");
        assert_eq!(read("kept.txt"), "edited");
        assert_eq!(read("new.txt"), "untracked");
        assert_eq!(read("staged.txt"), "staged");
        assert!(!fork_dir.join("gone.txt").exists());
        assert!(!fork_dir.join("ignored.log").exists());
        // The fork's changes are left uncommitted and nothing is staged.
        let fork_status = test_git(&fork_dir, &["status", "--porcelain"]);
        assert!(fork_status.contains(" M kept.txt"), "{fork_status}");
        assert!(fork_status.contains(" D gone.txt"), "{fork_status}");
        assert!(fork_status.contains("?? new.txt"), "{fork_status}");
        assert!(fork_status.contains("?? staged.txt"), "{fork_status}");
        // The source folder, its index included, is exactly as it was.
        assert_eq!(
            test_git(&source_dir, &["status", "--porcelain"]),
            source_status
        );
    }

    #[tokio::test]
    async fn a_worktree_records_the_configured_base_commit() {
        let temp = Scratch::new().unwrap();
        let repo = test_repo(temp.path());
        test_git(&repo, &["branch", "base"]);
        test_git(
            &repo,
            &["commit", "--allow-empty", "--quiet", "-m", "advance main"],
        );
        let manager =
            WorktreeManager::new(temp.path().join("worktrees"), temp.path().join("app")).unwrap();
        let split = manager.split_repo(repo.to_str().unwrap()).await.unwrap();
        let worktree = manager
            .create(&split, "project", "seat-a", Some("base"), None)
            .await
            .unwrap();
        let base = test_git(&repo, &["rev-parse", "base"]);
        assert_ne!(split.head_oid, base.trim());
        assert_eq!(worktree.base_oid, base.trim());
        assert_eq!(
            test_git(Path::new(&worktree.worktree_path), &["rev-parse", "HEAD"]),
            base
        );
    }

    #[tokio::test]
    async fn removal_rechecks_the_confirmation_under_the_repository_lock() {
        let temp = Scratch::new().unwrap();
        let repo = test_repo(temp.path());
        let manager =
            WorktreeManager::new(temp.path().join("worktrees"), temp.path().join("app")).unwrap();
        let split = manager.split_repo(repo.to_str().unwrap()).await.unwrap();
        let worktree = manager
            .create(&split, "project", "seat-a", None, None)
            .await
            .unwrap();
        let path = Path::new(&worktree.worktree_path);
        fs::write(path.join("first.txt"), "dirty").unwrap();
        let confirmed = manager.contents(&worktree).await;
        assert_eq!(confirmed.dirty, Some(true));
        fs::write(path.join("later.txt"), "changed after listing").unwrap();
        let err = manager
            .remove(&worktree, &confirmed, true)
            .await
            .unwrap_err();
        assert_eq!(err.to_wire_rejection().code, RejectionCode::Conflict);
        assert!(path.join("later.txt").is_file());
    }

    #[tokio::test]
    async fn concurrent_creations_cannot_both_take_the_last_project_slot() {
        use crate::workspaces::{choose_workspace, WorkspaceChoice};
        use acr_core::sqlite::{workspaces::MAX_PROJECT_WORKTREES, SqliteStore};

        let temp = Scratch::new().unwrap();
        let repo = test_repo(temp.path());
        let manager =
            WorktreeManager::new(temp.path().join("worktrees"), temp.path().join("app")).unwrap();
        let store = SqliteStore::open(Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let mut project = store
            .get_project(&"proj-starter-guild".into())
            .await
            .unwrap();
        let repo = acr_core::sqlite::world::canonical_repo_path(&repo).unwrap();
        let repo_path = repo.to_str().unwrap();
        project.repo_path = Some(repo_path.to_owned());
        project.no_worktrees = false;
        let a = store.get_seat("seat-claude-lead").await.unwrap();
        let b = store.get_seat("seat-gpt-lead").await.unwrap();
        assert!(store
            .reserve_workspace("seat-gemini-lead", repo_path)
            .await
            .unwrap());

        for n in 1..MAX_PROJECT_WORKTREES {
            sqlx::query(
                "INSERT INTO managed_worktrees (worktree_id, project_id, seat_id, repo_path,
                         repo_common_dir, worktree_path, branch_ref, base_oid, created_at)
                         VALUES (?, ?, 'retired-seat', ?, '', ?, '', '', '')",
            )
            .bind(format!("worktree-{n}"))
            .bind(&project.id)
            .bind(repo_path)
            .bind(format!("unused-{n}"))
            .execute(store.pool())
            .await
            .unwrap();
        }
        let (a, b) = tokio::join!(
            choose_workspace(&store, &manager, &a, &project),
            choose_workspace(&store, &manager, &b, &project),
        );
        assert_eq!(
            store.count_project_worktrees(&project.id).await.unwrap(),
            MAX_PROJECT_WORKTREES
        );
        assert_eq!(
            [&a, &b]
                .into_iter()
                .filter(|result| matches!(result, Ok(WorkspaceChoice::Ready(_))))
                .count(),
            1
        );
        let err = a.err().or_else(|| b.err()).unwrap();
        assert_eq!(err.to_wire_rejection().code, RejectionCode::WorktreeLimit);
    }

    #[test]
    fn branch_names_are_short_and_safe() {
        assert_eq!(short_seat_id("seat-0A1b2C3d4e5f"), "0a1b2c3d");
        assert_eq!(short_seat_id("seat-../x").len(), 8);
        assert!(short_seat_id("seat-../x")
            .bytes()
            .all(|b| b.is_ascii_alphanumeric()));
        assert_eq!(glob_literal("a*b[c"), "a\\*b\\[c");
    }
}
