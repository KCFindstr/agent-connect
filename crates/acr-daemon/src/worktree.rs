//! Out-of-Repo Git Worktree Manager & Serialized Pod Integrator Merge Queue (§7.3, P1-9, G7).
//!
//! Guarantees:
//! - Managed seat worktrees ALWAYS live outside the repository under
//!   `~/.agent-connect/worktrees/<repo-hash>/<seat-id>` (never `.worktrees/` inside repo).
//! - Sets `core.longpaths=true` on Windows.
//! - Serializes all Git ref mutations per `repo_common_dir` via an async mutex map.
//! - Reconciles persisted worktree bindings against `git worktree list --porcelain` on boot.
//! - Pod Integrator merges seat branches serially onto the Pod base branch and surfaces
//!   any merge conflicts as actionable Quest cards on the Pod Whiteboard.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{validate_single_component_id, ConnectionId, DaemonEpoch, ProjectId, SeatId};
use acr_core::sqlite::SqliteStore;
use acr_core::whiteboard::WhiteboardTask;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

/// Lifecycle state of a managed out-of-repo seat worktree (§7.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeState {
    Active,
    Quarantined,
    Orphaned,
    Removing,
}

/// Persisted binding between a Seat and its immutable out-of-repo worktree (`worktree_bindings`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeBinding {
    pub seat_id: SeatId,
    pub repo_common_dir: PathBuf,
    pub worktree_path: PathBuf,
    pub branch_ref: String,
    pub base_oid: String,
    pub state: WorktreeState,
    pub lease_holder_connection_id: Option<ConnectionId>,
    pub writer_lease_epoch: DaemonEpoch,
    pub process_tree_verified_dead: bool,
}

/// Startup reconciliation verdict comparing persisted bindings vs `git worktree list` (§7.3, P0-7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum WorktreeReconcileStatus {
    Adopted { seat_id: SeatId },
    Quarantined { seat_id: SeatId, reason: String },
    Missing { seat_id: SeatId },
}

/// Outcome of a Pod Integrator merge queue operation (§7.3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum IntegrationOutcome {
    Merged {
        seat_id: SeatId,
        branch_ref: String,
        target_branch: String,
    },
    ConflictQuestCreated {
        seat_id: SeatId,
        branch_ref: String,
        conflict_task: WhiteboardTask,
    },
}

/// Manages out-of-repo worktrees under `~/.agent-connect/worktrees/<repo-hash>/<seat-id>`.
pub struct WorktreeManager {
    root_dir: PathBuf,
    repo_locks: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
}

impl WorktreeManager {
    pub fn new(root_dir: PathBuf) -> CoreResult<Self> {
        if !root_dir.is_absolute() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "WorktreeManager root_dir must be an absolute path",
            ));
        }
        Ok(Self {
            root_dir,
            repo_locks: Mutex::new(HashMap::new()),
        })
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    /// Computes a deterministic 16-char hex hash of a canonical repo directory.
    pub fn repo_hash(repo_dir: &Path) -> String {
        let mut hasher = Sha256::new();
        hasher.update(repo_dir.to_string_lossy().as_bytes());
        hex::encode(hasher.finalize())[..16].to_string()
    }

    /// Computes a containment-verified out-of-repo worktree path for `(repo_hash, seat_id)` (P1-9).
    pub fn seat_worktree_path(&self, repo_hash: &str, seat_id: &str) -> CoreResult<PathBuf> {
        let safe_repo_hash = validate_single_component_id("repo_hash", repo_hash)?;
        let safe_seat_id = validate_single_component_id("seat_id", seat_id)?;
        let candidate = self.root_dir.join(safe_repo_hash).join(safe_seat_id);
        if !candidate.starts_with(&self.root_dir) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "computed worktree path escapes managed worktrees_dir",
            ));
        }
        Ok(candidate)
    }

    /// Acquires the per-repository serialized Git ref mutation lock (§7.3).
    async fn repo_lock(&self, repo_dir: &Path) -> Arc<Mutex<()>> {
        let mut map = self.repo_locks.lock().await;
        map.entry(repo_dir.to_path_buf())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    /// Provisions an isolated out-of-repo Git worktree for a Seat under serialized ref locking.
    pub async fn provision_seat_worktree(
        &self,
        repo_dir: &Path,
        seat_id: &str,
        base_ref: &str,
    ) -> CoreResult<WorktreeBinding> {
        let lock = self.repo_lock(repo_dir).await;
        let _guard = lock.lock().await;

        let canonical_repo = std::fs::canonicalize(repo_dir).map_err(|e| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("cannot canonicalize repo `{}`: {e}", repo_dir.display()),
            )
        })?;
        let repo_hash = Self::repo_hash(&canonical_repo);
        let worktree_path = self.seat_worktree_path(&repo_hash, seat_id)?;
        if let Some(parent) = worktree_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                CoreError::Storage(format!("failed to create worktree parent dir: {e}"))
            })?;
        }

        // Enable core.longpaths=true on Windows (§7.3).
        #[cfg(windows)]
        {
            let _ = run_git(&canonical_repo, &["config", "core.longpaths", "true"]);
        }

        let base_oid = run_git(&canonical_repo, &["rev-parse", base_ref])?
            .trim()
            .to_string();
        let branch_name = format!("acr/{seat_id}");
        let branch_ref = format!("refs/heads/{branch_name}");

        if !worktree_path.exists() {
            let wt_str = worktree_path.to_string_lossy().to_string();
            run_git(
                &canonical_repo,
                &["worktree", "add", "-B", &branch_name, &wt_str, &base_oid],
            )?;
        }

        Ok(WorktreeBinding {
            seat_id: seat_id.to_string(),
            repo_common_dir: canonical_repo.join(".git"),
            worktree_path,
            branch_ref,
            base_oid,
            state: WorktreeState::Active,
            lease_holder_connection_id: None,
            writer_lease_epoch: 0,
            process_tree_verified_dead: true,
        })
    }

    /// Reconciles persisted worktree bindings against `git worktree list --porcelain` (§7.3).
    pub async fn reconcile_bindings(
        &self,
        repo_dir: &Path,
        bindings: &[WorktreeBinding],
    ) -> CoreResult<Vec<WorktreeReconcileStatus>> {
        let porcelain = run_git(repo_dir, &["worktree", "list", "--porcelain"])?;
        let discovered: Vec<PathBuf> = porcelain
            .lines()
            .filter_map(|line| line.strip_prefix("worktree "))
            .map(|p| std::fs::canonicalize(p.trim()).unwrap_or_else(|_| PathBuf::from(p.trim())))
            .collect();

        let mut results = Vec::with_capacity(bindings.len());
        for b in bindings {
            if !b.worktree_path.exists() {
                results.push(WorktreeReconcileStatus::Missing {
                    seat_id: b.seat_id.clone(),
                });
                continue;
            }
            let canon =
                std::fs::canonicalize(&b.worktree_path).unwrap_or_else(|_| b.worktree_path.clone());
            if discovered.iter().any(|d| d == &canon) {
                results.push(WorktreeReconcileStatus::Adopted {
                    seat_id: b.seat_id.clone(),
                });
            } else {
                results.push(WorktreeReconcileStatus::Quarantined {
                    seat_id: b.seat_id.clone(),
                    reason: "directory exists on disk but is not registered in `git worktree list`"
                        .to_string(),
                });
            }
        }
        Ok(results)
    }

    /// Pod Integrator serialized merge step: merges `seat_branch` onto `target_branch` inside
    /// `repo_dir`, aborting cleanly on conflict and creating an actionable Quest card (§7.3).
    pub async fn integrate_seat_branch(
        &self,
        store: &SqliteStore,
        project_id: &ProjectId,
        repo_dir: &Path,
        seat_id: &SeatId,
        seat_branch: &str,
        target_branch: &str,
    ) -> CoreResult<IntegrationOutcome> {
        let lock = self.repo_lock(repo_dir).await;
        let _guard = lock.lock().await;

        run_git(repo_dir, &["checkout", target_branch])?;
        let merge_res = run_git(repo_dir, &["merge", "--no-ff", "--no-edit", seat_branch]);
        match merge_res {
            Ok(_) => Ok(IntegrationOutcome::Merged {
                seat_id: seat_id.clone(),
                branch_ref: seat_branch.to_string(),
                target_branch: target_branch.to_string(),
            }),
            Err(err) => {
                let _ = run_git(repo_dir, &["merge", "--abort"]);
                let task = store
                    .create_whiteboard_task(
                        project_id,
                        &format!("Resolve merge conflict: {seat_branch} -> {target_branch}"),
                        &format!(
                            "Pod Integrator encountered a merge conflict integrating `{seat_branch}` from seat `{seat_id}` into `{target_branch}`:\n\n```text\n{err}\n```"
                        ),
                    )
                    .await?;
                Ok(IntegrationOutcome::ConflictQuestCreated {
                    seat_id: seat_id.clone(),
                    branch_ref: seat_branch.to_string(),
                    conflict_task: task,
                })
            }
        }
    }
}

fn run_git(cwd: &Path, args: &[&str]) -> CoreResult<String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd).args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd
        .output()
        .map_err(|e| CoreError::Storage(format!("failed executing git {args:?}: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        return Err(CoreError::Storage(format!(
            "git {args:?} failed: {stderr} {stdout}"
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}
