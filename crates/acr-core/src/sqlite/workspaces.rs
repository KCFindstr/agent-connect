//! Workspaces of seats: worktrees this app created, seats waiting for a shared folder, and recovery
//! of turns whose process is proven to be gone.

use chrono::Utc;
use sqlx::Row;

use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{DaemonEpoch, OperationId, SeatId};
use crate::sqlite::{OsReapMechanism, SqliteStore, VerifiedProcessTreeDeath};

/// Worktrees one project may have at a time.
pub const MAX_PROJECT_WORKTREES: i64 = 16;
/// Prompts one seat may have queued while it waits for a folder.
pub const MAX_WAITING_PROMPTS: i64 = 32;

const LEASED: &str = "(lease_holder_connection_id IS NOT NULL OR process_tree_verified_dead = 0)";

fn storage(err: sqlx::Error) -> CoreError {
    CoreError::Storage(err.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedWorktree {
    pub worktree_id: String,
    pub project_id: String,
    pub seat_id: SeatId,
    pub repo_path: String,
    pub repo_common_dir: String,
    pub worktree_path: String,
    pub branch_ref: String,
    pub base_oid: String,
    pub created_at: String,
}

fn row_to_worktree(row: &sqlx::sqlite::SqliteRow) -> ManagedWorktree {
    ManagedWorktree {
        worktree_id: row.get("worktree_id"),
        project_id: row.get("project_id"),
        seat_id: row.get("seat_id"),
        repo_path: row.get("repo_path"),
        repo_common_dir: row.get("repo_common_dir"),
        worktree_path: row.get("worktree_path"),
        branch_ref: row.get("branch_ref"),
        base_oid: row.get("base_oid"),
        created_at: row.get("created_at"),
    }
}

/// What the store knows about one active seat's workspace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeatWorkspaceRow {
    pub seat_id: SeatId,
    pub project_id: String,
    pub repo_path: Option<String>,
    /// The folder of this seat's worktree, when it has one.
    pub worktree_path: Option<String>,
    /// The folder this seat used last.
    pub bound_path: Option<String>,
    pub waiting_path: Option<String>,
    pub waiting_for_seat_id: Option<SeatId>,
    pub queue_position: Option<u32>,
}

/// A process of an earlier daemon, with what is needed to recognise it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DaemonRun {
    pub daemon_epoch: DaemonEpoch,
    pub pid: u32,
    pub process_started: String,
}

impl SqliteStore {
    /// Gives a folder to a seat. Returns false while another active seat, or one whose process may
    /// still run, has it. The seat's own lease must be free.
    pub async fn reserve_workspace(&self, seat_id: &str, workspace_path: &str) -> CoreResult<bool> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let taken: bool = sqlx::query_scalar(&format!(
            "SELECT EXISTS(SELECT 1 FROM worktree_bindings w
             JOIN seat_instances s ON s.seat_id = w.seat_id
             WHERE w.worktree_path = ? AND w.seat_id != ?
               AND (s.lifecycle_state = 'active' OR {LEASED}))"
        ))
        .bind(workspace_path)
        .bind(seat_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(storage)?;
        if taken {
            return Ok(false);
        }
        sqlx::query("DELETE FROM worktree_bindings WHERE worktree_path = ? AND seat_id != ?")
            .bind(workspace_path)
            .bind(seat_id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        sqlx::query(
            "INSERT INTO worktree_bindings (seat_id, repo_common_dir, worktree_path, branch_ref,
                base_oid, state, writer_lease_epoch, process_tree_verified_dead)
             VALUES (?, ?, ?, 'HEAD', 'HEAD', 'active', 0, 1)
             ON CONFLICT(seat_id) DO UPDATE SET
               repo_common_dir = excluded.repo_common_dir,
               worktree_path = excluded.worktree_path,
               branch_ref = excluded.branch_ref,
               base_oid = excluded.base_oid
             WHERE worktree_bindings.worktree_path != excluded.worktree_path
               AND worktree_bindings.lease_holder_connection_id IS NULL
               AND worktree_bindings.process_tree_verified_dead = 1",
        )
        .bind(seat_id)
        .bind(workspace_path)
        .bind(workspace_path)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(true)
    }

    /// The seat whose process may still be working in a folder, other than `seat_id`.
    pub async fn workspace_holder(
        &self,
        workspace_path: &str,
        seat_id: &str,
    ) -> CoreResult<Option<SeatId>> {
        sqlx::query_scalar(&format!(
            "SELECT seat_id FROM worktree_bindings
             WHERE worktree_path = ? AND seat_id != ? AND {LEASED}"
        ))
        .bind(workspace_path)
        .bind(seat_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage)
    }

    /// Puts a claimed, unsent prompt back in the queue until the folder is free. It keeps its place,
    /// its idempotency key and its text.
    pub async fn requeue_for_workspace(
        &self,
        op_id: &OperationId,
        seat_id: &str,
        workspace_path: &str,
    ) -> CoreResult<()> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let moved = sqlx::query(
            "UPDATE operations SET state = 'queued'
             WHERE op_id = ? AND seat_id = ? AND state = 'dispatching' AND connection_id IS NULL",
        )
        .bind(op_id)
        .bind(seat_id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        if moved.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!("operation `{op_id}` is not an unbound dispatching operation"),
            ));
        }
        sqlx::query(
            "INSERT INTO workspace_waits (seat_id, workspace_path, since) VALUES (?, ?, ?)
             ON CONFLICT(seat_id) DO UPDATE SET workspace_path = excluded.workspace_path",
        )
        .bind(seat_id)
        .bind(workspace_path)
        .bind(Utc::now().to_rfc3339())
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)
    }

    pub async fn clear_workspace_wait(&self, seat_id: &str) -> CoreResult<bool> {
        let removed = sqlx::query("DELETE FROM workspace_waits WHERE seat_id = ?")
            .bind(seat_id)
            .execute(&self.pool)
            .await
            .map_err(storage)?;
        Ok(removed.rows_affected() > 0)
    }

    /// Stops the prompt a waiting seat would start next. It was never sent.
    pub async fn cancel_waiting_prompt(&self, seat_id: &str) -> CoreResult<Option<OperationId>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let op_id: Option<OperationId> = sqlx::query_scalar(
            "SELECT o.op_id FROM operations o
             JOIN workspace_waits w ON w.seat_id = o.seat_id
             WHERE o.seat_id = ? AND o.state = 'queued'
             ORDER BY o.created_at_ms, o.rowid LIMIT 1",
        )
        .bind(seat_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?;
        let Some(op_id) = op_id else {
            return Ok(None);
        };
        let now = Utc::now();
        sqlx::query(
            "UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ?
             WHERE op_id = ? AND state = 'queued'",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(&op_id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        sqlx::query(
            "DELETE FROM workspace_waits WHERE seat_id = ?
             AND NOT EXISTS (SELECT 1 FROM operations WHERE seat_id = ? AND state = 'queued')",
        )
        .bind(seat_id)
        .bind(seat_id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(Some(op_id))
    }

    pub async fn seat_workspace_rows(&self) -> CoreResult<Vec<SeatWorkspaceRow>> {
        let rows = sqlx::query(
            "SELECT s.seat_id, s.project_id, p.repo_path,
                    m.worktree_path AS worktree_path, b.worktree_path AS bound_path,
                    w.workspace_path AS waiting_path,
                    (SELECT MIN(o.created_at_ms) FROM operations o
                     WHERE o.seat_id = s.seat_id AND o.state = 'queued') AS first_queued
             FROM seat_instances s
             JOIN projects p ON p.id = s.project_id
             LEFT JOIN worktree_bindings b ON b.seat_id = s.seat_id
             LEFT JOIN managed_worktrees m
                    ON m.worktree_path = b.worktree_path AND m.removed_at IS NULL
             LEFT JOIN workspace_waits w ON w.seat_id = s.seat_id
             WHERE s.lifecycle_state = 'active'
             ORDER BY s.seat_id",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        let waiting: Vec<(SeatId, String, i64)> = rows
            .iter()
            .filter_map(|row| {
                Some((
                    row.get("seat_id"),
                    row.get::<Option<String>, _>("waiting_path")?,
                    row.get::<Option<i64>, _>("first_queued")?,
                ))
            })
            .collect();
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            let seat_id: SeatId = row.get("seat_id");
            let own = waiting.iter().find(|(id, _, _)| *id == seat_id);
            let (waiting_path, waiting_for_seat_id, queue_position) = match own {
                Some((_, path, since)) => {
                    let ahead = waiting
                        .iter()
                        .filter(|(id, other, at)| {
                            other == path && (*at, id.as_str()) < (*since, seat_id.as_str())
                        })
                        .count();
                    (
                        Some(path.clone()),
                        self.workspace_holder(path, &seat_id).await?,
                        Some(u32::try_from(ahead).unwrap_or(u32::MAX).saturating_add(1)),
                    )
                }
                None => (None, None, None),
            };
            out.push(SeatWorkspaceRow {
                seat_id,
                project_id: row.get("project_id"),
                repo_path: row.get("repo_path"),
                worktree_path: row.get("worktree_path"),
                bound_path: row.get("bound_path"),
                waiting_path,
                waiting_for_seat_id,
                queue_position,
            });
        }
        Ok(out)
    }

    /// Records a worktree and binds it to its seat. The folder must exist already.
    pub async fn record_managed_worktree(&self, worktree: &ManagedWorktree) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        sqlx::query(
            "INSERT INTO managed_worktrees (worktree_id, project_id, seat_id, repo_path,
                repo_common_dir, worktree_path, branch_ref, base_oid, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&worktree.worktree_id)
        .bind(&worktree.project_id)
        .bind(&worktree.seat_id)
        .bind(&worktree.repo_path)
        .bind(&worktree.repo_common_dir)
        .bind(&worktree.worktree_path)
        .bind(&worktree.branch_ref)
        .bind(&worktree.base_oid)
        .bind(&worktree.created_at)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        sqlx::query(
            "INSERT INTO worktree_bindings (seat_id, repo_common_dir, worktree_path, branch_ref,
                base_oid, state, writer_lease_epoch, process_tree_verified_dead)
             VALUES (?, ?, ?, ?, ?, 'active', 0, 1)
             ON CONFLICT(seat_id) DO UPDATE SET
               repo_common_dir = excluded.repo_common_dir,
               worktree_path = excluded.worktree_path,
               branch_ref = excluded.branch_ref,
               base_oid = excluded.base_oid,
               state = 'active'
             WHERE worktree_bindings.lease_holder_connection_id IS NULL
               AND worktree_bindings.process_tree_verified_dead = 1",
        )
        .bind(&worktree.seat_id)
        .bind(&worktree.repo_common_dir)
        .bind(&worktree.worktree_path)
        .bind(&worktree.branch_ref)
        .bind(&worktree.base_oid)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)
    }

    pub async fn count_project_worktrees(&self, project_id: &str) -> CoreResult<i64> {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM managed_worktrees WHERE project_id = ? AND removed_at IS NULL",
        )
        .bind(project_id)
        .fetch_one(&self.pool)
        .await
        .map_err(storage)
    }

    pub async fn list_managed_worktrees(
        &self,
        project_id: &str,
    ) -> CoreResult<Vec<ManagedWorktree>> {
        let rows = sqlx::query(
            "SELECT * FROM managed_worktrees WHERE project_id = ? AND removed_at IS NULL
             ORDER BY created_at, worktree_id",
        )
        .bind(project_id)
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        Ok(rows.iter().map(row_to_worktree).collect())
    }

    pub async fn get_managed_worktree(&self, worktree_id: &str) -> CoreResult<ManagedWorktree> {
        sqlx::query("SELECT * FROM managed_worktrees WHERE worktree_id = ? AND removed_at IS NULL")
            .bind(worktree_id)
            .fetch_optional(&self.pool)
            .await
            .map_err(storage)?
            .as_ref()
            .map(row_to_worktree)
            .ok_or_else(|| CoreError::NotFound(format!("worktree {worktree_id}")))
    }

    /// The worktree bound to a seat at one path.
    pub async fn seat_managed_worktree(
        &self,
        seat_id: &str,
        worktree_path: &str,
    ) -> CoreResult<Option<ManagedWorktree>> {
        let row = sqlx::query(
            "SELECT * FROM managed_worktrees
             WHERE seat_id = ? AND worktree_path = ? AND removed_at IS NULL",
        )
        .bind(seat_id)
        .bind(worktree_path)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage)?;
        Ok(row.as_ref().map(row_to_worktree))
    }

    pub async fn worktree_in_use(&self, worktree_path: &str) -> CoreResult<bool> {
        sqlx::query_scalar(&format!(
            "SELECT EXISTS(SELECT 1 FROM worktree_bindings WHERE worktree_path = ? AND {LEASED})"
        ))
        .bind(worktree_path)
        .fetch_one(&self.pool)
        .await
        .map_err(storage)
    }

    /// Forgets a worktree whose folder is gone, with its unheld binding.
    pub async fn forget_managed_worktree(&self, worktree: &ManagedWorktree) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let held: bool = sqlx::query_scalar(&format!(
            "SELECT EXISTS(SELECT 1 FROM worktree_bindings WHERE worktree_path = ? AND {LEASED})"
        ))
        .bind(&worktree.worktree_path)
        .fetch_one(&mut *tx)
        .await
        .map_err(storage)?;
        if held {
            return Err(CoreError::rejected(
                RejectionCode::WriterLeaseHeld,
                "the worktree is in use",
            ));
        }
        sqlx::query("DELETE FROM worktree_bindings WHERE worktree_path = ?")
            .bind(&worktree.worktree_path)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        sqlx::query("UPDATE managed_worktrees SET removed_at = ? WHERE worktree_id = ?")
            .bind(Utc::now().to_rfc3339())
            .bind(&worktree.worktree_id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        tx.commit().await.map_err(storage)
    }

    /// The turn's process tree ended and its lease is free. A turn whose outcome is unknown then no
    /// longer blocks the seat: the next prompt settles it as interrupted, and it is never repeated.
    pub async fn mark_operation_process_ended(&self, op_id: &str) -> CoreResult<()> {
        sqlx::query("UPDATE operations SET process_ended = 1 WHERE op_id = ?")
            .bind(op_id)
            .execute(&self.pool)
            .await
            .map_err(storage)?;
        Ok(())
    }

    pub async fn record_daemon_run(&self, pid: u32, process_started: &str) -> CoreResult<()> {
        sqlx::query(
            "INSERT INTO daemon_runs (daemon_epoch, pid, process_started, recorded_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(daemon_epoch) DO UPDATE SET pid = excluded.pid,
               process_started = excluded.process_started, recorded_at = excluded.recorded_at",
        )
        .bind(self.daemon_epoch)
        .bind(i64::from(pid))
        .bind(process_started)
        .bind(Utc::now().to_rfc3339())
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        // Rows are only needed while something of their epoch is still open.
        sqlx::query(
            "DELETE FROM daemon_runs WHERE daemon_epoch < ?
             AND NOT EXISTS (SELECT 1 FROM worktree_bindings w
                 WHERE w.writer_lease_epoch = daemon_runs.daemon_epoch
                   AND (w.lease_holder_connection_id IS NOT NULL
                        OR w.process_tree_verified_dead = 0))
             AND NOT EXISTS (SELECT 1 FROM operations o
                 WHERE o.daemon_epoch = daemon_runs.daemon_epoch
                   AND o.state = 'indeterminate' AND o.process_ended = 0)
             AND NOT EXISTS (SELECT 1 FROM harness_sessions h
                 WHERE h.daemon_epoch = daemon_runs.daemon_epoch AND h.closed_at IS NULL)",
        )
        .bind(self.daemon_epoch)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(())
    }

    pub async fn earlier_daemon_runs(&self) -> CoreResult<Vec<DaemonRun>> {
        let rows = sqlx::query(
            "SELECT daemon_epoch, pid, process_started FROM daemon_runs
             WHERE daemon_epoch < ? ORDER BY daemon_epoch",
        )
        .bind(self.daemon_epoch)
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        Ok(rows
            .iter()
            .filter_map(|row| {
                Some(DaemonRun {
                    daemon_epoch: row.get("daemon_epoch"),
                    pid: u32::try_from(row.get::<i64, _>("pid")).ok()?,
                    process_started: row.get("process_started"),
                })
            })
            .collect())
    }

    /// Frees what an earlier epoch left behind. Call only with proof that its daemon process ended
    /// and that its agents ended with it (`mechanism`). Returns the freed leases and turns.
    pub async fn release_ended_epoch(
        &self,
        epoch: DaemonEpoch,
        mechanism: OsReapMechanism,
    ) -> CoreResult<(u64, u64)> {
        if epoch >= self.daemon_epoch {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "only an earlier daemon epoch can be released",
            ));
        }
        let held = sqlx::query(
            "SELECT w.seat_id, w.lease_holder_connection_id AS holder, w.process_tree_id AS tree,
                    h.conn_gen AS conn_gen
             FROM worktree_bindings w
             JOIN harness_sessions h ON h.connection_id = w.lease_holder_connection_id
             WHERE w.writer_lease_epoch = ? AND h.daemon_epoch = ?",
        )
        .bind(epoch)
        .bind(epoch)
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        let mut leases = 0;
        for row in held {
            let seat_id: SeatId = row.get("seat_id");
            let tree: Option<String> = row.get("tree");
            let proof = VerifiedProcessTreeDeath::from_verified_reap(
                row.get("holder"),
                row.get("conn_gen"),
                tree.unwrap_or_default(),
                mechanism,
            )?;
            self.release_worktree_lease(&seat_id, &proof).await?;
            leases += 1;
        }
        let mut tx = self.pool.begin().await.map_err(storage)?;
        sqlx::query(
            "UPDATE harness_sessions SET closed_at = ?
             WHERE daemon_epoch = ? AND closed_at IS NULL",
        )
        .bind(Utc::now().to_rfc3339())
        .bind(epoch)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        let turns = sqlx::query(&format!(
            "UPDATE operations SET process_ended = 1
             WHERE daemon_epoch = ? AND state = 'indeterminate' AND process_ended = 0
               AND NOT EXISTS (SELECT 1 FROM worktree_bindings w
                   WHERE w.seat_id = operations.seat_id AND {LEASED})"
        ))
        .bind(epoch)
        .execute(&mut *tx)
        .await
        .map_err(storage)?
        .rows_affected();
        tx.commit().await.map_err(storage)?;
        Ok((leases, turns))
    }
}
