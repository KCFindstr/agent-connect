//! Turns stopped by a usage limit, kept so the daemon can continue them once the limit resets.

use chrono::{DateTime, Utc};
use sqlx::{Row, SqliteConnection};
use uuid::Uuid;

use super::history::storage;
use super::operations::PersistedDispatchIntent;
use super::prompt_queue::{queue_access, stop_access};
use super::SqliteStore;
use crate::commands::PromptInputEnvelope;
use crate::error::CoreResult;
use crate::ids::SeatId;
use crate::policy::Principal;
use crate::runtime::{AuthState, QuotaResume};

/// Row `q` can still continue: its chain runs, its conversation was not rewound or replaced, and
/// the agent and its project are still there.
macro_rules! resumable_sql {
    () => {
        concat!(
            "EXISTS (SELECT 1 FROM operations o
                 JOIN causal_roots c ON c.root_id = o.root_causal_id
                 JOIN seat_instances s ON s.seat_id = q.seat_id
                 JOIN projects p ON p.id = s.project_id
                 WHERE o.op_id = q.operation_id AND o.rewound_conversation = 0 AND ",
            quota_resume_allowed_sql!(),
            " AND q.harness_session_id = (SELECT h.harness_session_id FROM harness_sessions h
                     WHERE h.seat_id = q.seat_id AND length(trim(h.harness_session_id)) > 0
                     ORDER BY h.created_at_ms DESC, h.conn_gen DESC LIMIT 1))"
        )
    };
}

/// Row `q` waits for nothing but the limit.
macro_rules! seat_free_sql {
    () => {
        "EXISTS (SELECT 1 FROM seat_instances s WHERE s.seat_id = q.seat_id
             AND s.user_paused = 0 AND s.user_asleep = 0)
         AND NOT EXISTS (SELECT 1 FROM operations live WHERE live.seat_id = q.seat_id
             AND (live.state IN ('queued', 'dispatching', 'accepted', 'cancelling')
                  OR (live.state = 'indeterminate' AND live.process_ended = 0)))"
    };
}

/// What [`SqliteStore::sweep_quota_resumes`] found.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct QuotaResumeSweep {
    /// These can never continue and were removed.
    pub dropped: Vec<SeatId>,
    /// These can start as soon as the CLI takes work again.
    pub ready: Vec<SeatId>,
}

impl SqliteStore {
    /// Remembers a turn that failed at a usage limit. Only the agent's own turns continue. A
    /// continuation that fails again is kept only for a later reset, so it runs once per window.
    /// `paused` is written in the same transaction so `quota.autoContinue = false` never leaves
    /// an active resume window before being paused.
    pub async fn record_quota_resume(
        &self,
        operation_id: &str,
        turn_id: &str,
        hold: &AuthState,
        now: DateTime<Utc>,
        paused: bool,
    ) -> CoreResult<bool> {
        let Some((_, reset_at)) = hold.limit() else {
            return Ok(false);
        };
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let Some(row) = sqlx::query(
            "SELECT o.seat_id, o.kind, h.harness_session_id, q.hold_json
             FROM operations o
             JOIN harness_sessions h ON h.connection_id = o.connection_id
             LEFT JOIN quota_resumes q ON q.continued_by = o.op_id
             WHERE o.op_id = ? AND o.target_thread_key = 'lead' AND o.stop_request_id IS NULL
               AND o.kind IN ('user_prompt', 'agent_wake', 'scheduled_wake', 'quota_resume')
               AND length(trim(h.harness_session_id)) > 0",
        )
        .bind(operation_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?
        else {
            return Ok(false);
        };
        if row.get::<&str, _>("kind") == "quota_resume" {
            let previous = row
                .get::<Option<&str>, _>("hold_json")
                .map(serde_json::from_str::<AuthState>)
                .transpose()?;
            let previous_reset = previous
                .as_ref()
                .and_then(AuthState::limit)
                .and_then(|(_, at)| at);
            if reset_at.is_none() || reset_at <= previous_reset {
                return Ok(false);
            }
        }
        sqlx::query(
            "INSERT OR REPLACE INTO quota_resumes
                 (seat_id, operation_id, turn_id, harness_session_id, hold_json, paused, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(row.get::<&str, _>("seat_id"))
        .bind(operation_id)
        .bind(turn_id)
        .bind(row.get::<&str, _>("harness_session_id"))
        .bind(serde_json::to_string(hold)?)
        .bind(i64::from(paused))
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(true)
    }

    /// The stopped turn this agent still waits to continue, with the limit it met.
    pub async fn quota_resume(&self, seat_id: &str) -> CoreResult<Option<(QuotaResume, AuthState)>> {
        let row = sqlx::query(
            "SELECT q.operation_id, q.turn_id, q.hold_json, q.paused FROM quota_resumes q
             LEFT JOIN operations next ON next.op_id = q.continued_by
             WHERE q.seat_id = ? AND (q.continued_by IS NULL OR next.state = 'queued')",
        )
        .bind(seat_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let hold: AuthState = serde_json::from_str(row.get("hold_json"))?;
        Ok(Some((
            QuotaResume {
                operation_id: row.get("operation_id"),
                turn_id: row.get("turn_id"),
                resume_at: hold.limit().and_then(|(_, at)| at),
                enabled: !row.get::<bool, _>("paused"),
            },
            hold,
        )))
    }

    pub async fn sweep_quota_resumes(&self) -> CoreResult<QuotaResumeSweep> {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM quota_resumes WHERE continued_by IS NULL)",
        )
        .fetch_one(&self.pool)
        .await
        .map_err(storage)?;
        if !waiting {
            return Ok(QuotaResumeSweep::default());
        }
        let dropped = sqlx::query_scalar(concat!(
            "DELETE FROM quota_resumes AS q WHERE q.continued_by IS NULL AND NOT ",
            resumable_sql!(),
            " RETURNING seat_id",
        ))
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        let ready = sqlx::query_scalar(concat!(
            "SELECT q.seat_id FROM quota_resumes q
             WHERE q.continued_by IS NULL AND q.paused = 0 AND ",
            seat_free_sql!(),
        ))
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        Ok(QuotaResumeSweep { dropped, ready })
    }

    /// Queues the turn that continues this agent's stopped one, in the same chain. False when it
    /// may not start now. The operation carries the CLI session it needs.
    pub async fn enqueue_quota_resume(
        &self,
        seat_id: &str,
        prompt: String,
        now: DateTime<Utc>,
    ) -> CoreResult<bool> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let source = sqlx::query(concat!(
            "SELECT source.root_causal_id, source.causal_depth, q.harness_session_id, seat.project_id
             FROM quota_resumes q
             JOIN operations source ON source.op_id = q.operation_id
             JOIN seat_instances seat ON seat.seat_id = q.seat_id
             WHERE q.seat_id = ? AND q.continued_by IS NULL AND q.paused = 0 AND ",
            seat_free_sql!(),
            " AND ",
            resumable_sql!(),
        ))
        .bind(seat_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?;
        let Some(source) = source else {
            return Ok(false);
        };
        let intent = PersistedDispatchIntent {
            input: PromptInputEnvelope::LiteralPrompt {
                text: prompt,
                attributed_context: Vec::new(),
            },
            child_handle: None,
            relay_child_id: None,
            expected_turn_id: None,
            mentions: Vec::new(),
            wake_prompt_key: None,
            auto_wake_config: None,
        };
        let op_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id,
                 target_thread_key, kind, state, harness_session_id, daemon_epoch, input_ref, created_at, created_at_ms, project_id, causal_depth)
             VALUES (?, ?, 'system:quota_resume', ?, 'quota_resume', ?, 'lead', 'quota_resume', 'queued', ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&op_id)
        .bind(seat_id)
        .bind(&op_id)
        .bind(source.get::<&str, _>("root_causal_id"))
        .bind(source.get::<&str, _>("harness_session_id"))
        .bind(self.daemon_epoch)
        .bind(serde_json::to_string(&intent)?)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(source.get::<&str, _>("project_id"))
        .bind(source.get::<i64, _>("causal_depth"))
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        sqlx::query("UPDATE quota_resumes SET continued_by = ? WHERE seat_id = ?")
            .bind(&op_id)
            .bind(seat_id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(true)
    }

    /// Turns the continuation of `operation_id` off or on again. False when it already started, or
    /// another turn took over.
    pub async fn set_quota_resume(
        &self,
        principal: &Principal,
        seat_id: &str,
        operation_id: &str,
        enabled: bool,
    ) -> CoreResult<bool> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        if enabled {
            queue_access(&mut tx, principal, seat_id, "companion:write").await?;
        } else {
            stop_access(&mut tx, principal, seat_id).await?;
        }
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM quota_resumes q
                 LEFT JOIN operations next ON next.op_id = q.continued_by
                 WHERE q.seat_id = ? AND q.operation_id = ?
                   AND (q.continued_by IS NULL OR next.state = 'queued'))",
        )
        .bind(seat_id)
        .bind(operation_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(storage)?;
        if waiting && enabled {
            sqlx::query("UPDATE quota_resumes SET paused = 0 WHERE seat_id = ?")
                .bind(seat_id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
        } else if waiting {
            interrupt_queued_continuation_tx(&mut tx, seat_id).await?;
            sqlx::query(
                "UPDATE quota_resumes SET paused = 1, continued_by = NULL WHERE seat_id = ?",
            )
            .bind(seat_id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        }
        tx.commit().await.map_err(storage)?;
        Ok(waiting)
    }
}

async fn interrupt_queued_continuation_tx(
    conn: &mut SqliteConnection,
    seat_id: &str,
) -> CoreResult<()> {
    let now = Utc::now();
    sqlx::query(
        "UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ?
         WHERE state = 'queued'
           AND op_id = (SELECT continued_by FROM quota_resumes WHERE seat_id = ?)",
    )
    .bind(now.to_rfc3339())
    .bind(now.timestamp_millis())
    .bind(seat_id)
    .execute(&mut *conn)
    .await
    .map_err(storage)?;
    Ok(())
}

/// Forgets the agent's stopped turn, with its continuation if that still waits in the queue.
/// `starting` is the operation that starts now: when it is the continuation, the row stays so a
/// second limit can be compared with the first.
pub(super) async fn drop_quota_resume_tx(
    conn: &mut SqliteConnection,
    seat_id: &str,
    starting: Option<&str>,
) -> CoreResult<()> {
    interrupt_queued_continuation_tx(conn, seat_id).await?;
    sqlx::query(
        "DELETE FROM quota_resumes
         WHERE seat_id = ?1 AND (?2 IS NULL OR continued_by IS NOT ?2)",
    )
    .bind(seat_id)
    .bind(starting)
    .execute(&mut *conn)
    .await
    .map_err(storage)?;
    Ok(())
}
