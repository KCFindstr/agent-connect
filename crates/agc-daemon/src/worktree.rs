use std::path::{Path, PathBuf};

use agc_core::error::{CoreError, CoreResult, RejectionCode};
use agc_core::ids::{validate_single_component_id, ConnectionId, DaemonEpoch, SeatId};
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
    pub lease_holder_connection_id: Option<ConnectionId>,
    pub writer_lease_epoch: DaemonEpoch,
    pub process_tree_verified_dead: bool,
}

/// Startup reconciliation verdict comparing persisted bindings vs `git worktree list` (§7.3, P0-7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum WorktreeReconcileStatus {
    Adopted { seat_id: SeatId },
    Quarantined { seat_id: SeatId, reason: String },
    Missing { seat_id: SeatId },
}

/// Manages out-of-repo worktrees under `~/.agent-connect/worktrees/<repo-hash>/<seat-id>`.
/// Enforces absolute managed root and single-component ID validation (P1-9).
pub struct WorktreeManager {
    root_dir: PathBuf,
}

impl WorktreeManager {
    pub fn new(root_dir: PathBuf) -> CoreResult<Self> {
        if !root_dir.is_absolute() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "WorktreeManager root_dir must be an absolute path",
            ));
        }
        Ok(Self { root_dir })
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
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
}
