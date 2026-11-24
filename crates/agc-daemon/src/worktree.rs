use std::path::{Path, PathBuf};

use agc_core::ids::{DaemonEpoch, SeatId};
use serde::{Deserialize, Serialize};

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
    pub writer_lease_epoch: DaemonEpoch,
}

/// Startup reconciliation verdict comparing persisted bindings vs `git worktree list` (§7.3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorktreeReconcileStatus {
    Adopted { seat_id: SeatId },
    Quarantined { seat_id: SeatId, reason: String },
    Missing { seat_id: SeatId },
}

/// Manages out-of-repo worktrees under `~/.agent-connect/worktrees/<repo-hash>/<seat-id>`.
/// Never nests `.worktrees/` inside a user's repository.
pub struct WorktreeManager {
    root_dir: PathBuf,
}

impl WorktreeManager {
    pub fn new(root_dir: PathBuf) -> Self {
        Self { root_dir }
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    /// Computes the deterministic out-of-repo worktree path for `(repo_hash, seat_id)`.
    pub fn seat_worktree_path(&self, repo_hash: &str, seat_id: &str) -> PathBuf {
        self.root_dir.join(repo_hash).join(seat_id)
    }
}
