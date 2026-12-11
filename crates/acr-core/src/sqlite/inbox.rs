use chrono::{DateTime, Utc};
use sqlx::{Row, SqliteConnection};
use uuid::Uuid;

use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::history::HistoryPage;
use crate::inbox::InboxKind;
use crate::inbox::{
    CausalChain, ChainQuery, ChainQueueEntry, ChainStarter, ChainState, ChainWaitReason, InboxItem,
    InboxState,
};
use crate::policy::Principal;

use super::{enum_str, parse_enum, SqliteStore};

pub const PEER_MESSAGE_LIMIT: usize = 16_000;
const TRUNCATION_MARKER: &str = " [truncated]";

const DELIVERY_ITEMS: i64 = 10;
const DELIVERY_CHARS: usize = 24_000;
const INBOX_LIMIT: i64 = 500;
const CREDIT_PER_TURN: i64 = 60_000;

pub enum WakeAdmission {
    Queued,
    Rate(i64),
    Unavailable,
}

fn storage(error: sqlx::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

fn timestamp(ms: i64) -> CoreResult<DateTime<Utc>> {
    DateTime::from_timestamp_millis(ms)
        .ok_or_else(|| CoreError::Storage("invalid inbox timestamp".into()))
}

fn optional_timestamp(ms: Option<i64>) -> CoreResult<Option<DateTime<Utc>>> {
    ms.map(timestamp).transpose()
}

pub fn clean_peer_text(text: &str, limit: usize) -> String {
    let text: String = crate::redaction::strip_bidi_overrides(text)
        .chars()
        .filter(|ch| !ch.is_control() || matches!(ch, '\n' | '\t'))
        .collect();
    let text = crate::redaction::redact_sensitive_text(&text);
    text.trim().chars().take(limit).collect()
}

pub fn prepare_peer_message(text: &str) -> (String, bool) {
    let mut text = clean_peer_text(text, PEER_MESSAGE_LIMIT + 1);
    if text.chars().count() <= PEER_MESSAGE_LIMIT {
        return (text, false);
    }
    let end = text
        .char_indices()
        .nth(PEER_MESSAGE_LIMIT - TRUNCATION_MARKER.len())
        .unwrap()
        .0;
    text.truncate(end);
    text.push_str(TRUNCATION_MARKER);
    (text, true)
}

pub(super) fn chain_preview(text: &str) -> String {
    clean_peer_text(text, 160)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub(super) async fn insert_human_root(
    conn: &mut SqliteConnection,
    root: &str,
    project: &str,
    principal: &Principal,
    text: &str,
    now: DateTime<Utc>,
) -> CoreResult<()> {
    let device_label: Option<String> = if let Principal::RemoteDevice { device_id, .. } = principal
    {
        sqlx::query_scalar("SELECT label FROM device_grants WHERE device_id = ?")
            .bind(device_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(storage)?
    } else {
        None
    };
    sqlx::query(
        "INSERT INTO causal_roots (root_id, project_id, device_label, preview, created_at, created_at_ms, activity_ms)
         VALUES (?, ?, ?, NULLIF(?, ''), ?, ?, ?)",
    )
    .bind(root).bind(project).bind(device_label.map(|label| clean_peer_text(&label, 120))).bind(chain_preview(text))
    .bind(now.to_rfc3339()).bind(now.timestamp_millis()).bind(now.timestamp_millis())
    .execute(conn).await.map_err(storage)?;
    Ok(())
}

pub(super) async fn note_seat(
    conn: &mut SqliteConnection,
    root: &str,
    seat: &str,
) -> CoreResult<()> {
    sqlx::query("INSERT OR IGNORE INTO chain_seats (root_id, seat_id) VALUES (?, ?)")
        .bind(root)
        .bind(seat)
        .execute(conn)
        .await
        .map_err(storage)?;
    Ok(())
}

/// Derive lineage from the exact live operation bound to the authenticated MCP connection.
pub(super) async fn sender_lineage(
    conn: &mut SqliteConnection,
    seat: &str,
    project: &str,
    connection: &str,
    epoch: i64,
) -> CoreResult<Option<(String, i64)>> {
    sqlx::query_as(
        "SELECT o.root_causal_id, o.causal_depth
         FROM operations o JOIN harness_sessions h ON h.connection_id = o.connection_id
         WHERE o.seat_id = ? AND o.project_id = ? AND o.connection_id = ? AND o.daemon_epoch = ?
           AND h.daemon_epoch = o.daemon_epoch AND h.conn_gen = o.conn_gen AND h.closed_at IS NULL
           AND o.state IN ('dispatching', 'accepted')",
    )
    .bind(seat)
    .bind(project)
    .bind(connection)
    .bind(epoch)
    .fetch_optional(conn)
    .await
    .map_err(storage)
}

pub(super) async fn inbox_has_room(conn: &mut SqliteConnection, target: &str) -> CoreResult<bool> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM agent_inbox WHERE target_seat_id = ? AND state = 'pending'",
    )
    .bind(target)
    .fetch_one(conn)
    .await
    .map_err(storage)?;
    Ok(count < INBOX_LIMIT)
}

pub(super) struct NewInboxMessage<'a> {
    pub project: &'a str,
    pub sender: Option<&'a str>,
    pub name: &'a str,
    pub text: &'a str,
    pub post: &'a str,
    pub root: &'a str,
    pub depth: i64,
    pub kind: InboxKind,
    pub now: DateTime<Utc>,
}

impl NewInboxMessage<'_> {
    pub async fn enqueue(
        &self,
        conn: &mut SqliteConnection,
        targets: &[String],
    ) -> CoreResult<Vec<InboxItem>> {
        let text = prepare_peer_message(self.text).0;
        if text.is_empty() {
            return Ok(Vec::new());
        }
        let stopped: bool = sqlx::query_scalar(
            "SELECT stopped_at_ms IS NOT NULL FROM causal_roots WHERE root_id = ?",
        )
        .bind(self.root)
        .fetch_one(&mut *conn)
        .await
        .map_err(storage)?;
        let mut added = Vec::new();
        for target in targets {
            if self.sender == Some(target.as_str()) || !inbox_has_room(conn, target).await? {
                continue;
            }
            let row = sqlx::query(
                "INSERT OR IGNORE INTO agent_inbox
                 (id, target_seat_id, from_seat_id, sender_name, kind, text, post_id, root_id, depth, created_at_ms, wait_reason, drop_reason)
                 SELECT ?, s.seat_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                 FROM seat_instances s WHERE s.seat_id = ? AND s.project_id = ?
                 RETURNING *",
            )
            .bind(Uuid::new_v4().to_string()).bind(self.sender).bind(clean_peer_text(self.name, 120))
            .bind(enum_str(&self.kind)?).bind(&text).bind(self.post).bind(self.root)
            .bind(self.depth).bind(self.now.timestamp_millis())
            .bind(if stopped { "next_turn" } else { "debounce" })
            .bind(stopped.then_some("chain_stopped")).bind(target).bind(self.project)
            .fetch_optional(&mut *conn).await.map_err(storage)?;
            if let Some(row) = row {
                added.push(inbox_item(&row)?);
            }
        }
        if let Some(sender) = self.sender.filter(|_| !added.is_empty()) {
            note_seat(conn, self.root, sender).await?;
        }
        for item in &added {
            note_seat(conn, self.root, &item.target_seat_id).await?;
        }
        Ok(added)
    }
}

fn inbox_item(row: &sqlx::sqlite::SqliteRow) -> CoreResult<InboxItem> {
    Ok(InboxItem {
        id: row.get("id"),
        target_seat_id: row.get("target_seat_id"),
        from_seat_id: row.get("from_seat_id"),
        sender_name: row.get("sender_name"),
        kind: parse_enum(row.get("kind"))?,
        text: row.get("text"),
        post_id: row.get("post_id"),
        root_id: row.get("root_id"),
        depth: row.get("depth"),
        created_at: timestamp(row.get("created_at_ms"))?,
        state: parse_enum(row.get("state"))?,
        delivered_at: optional_timestamp(row.get("delivered_at_ms"))?,
        delivered_op_id: row.get("delivered_op_id"),
        drop_reason: row.get("drop_reason"),
    })
}

#[derive(Debug, sqlx::FromRow)]
pub struct InboxSeat {
    pub seat_id: String,
    pub project_id: String,
    pub oldest_ms: i64,
    pub steer_oldest_ms: Option<i64>,
    pub last_steer_ms: Option<i64>,
    pub busy: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct DeliveryWindow {
    pub now: DateTime<Utc>,
    pub debounce_seconds: u32,
}

impl DeliveryWindow {
    pub fn ready_at(self, oldest_ms: i64, last_ms: Option<i64>) -> i64 {
        let delay = i64::from(self.debounce_seconds.min(120)) * 1000;
        oldest_ms.max(last_ms.unwrap_or(oldest_ms)) + delay
    }
}

fn available_credit(credit: i64, saved_ms: i64, now_ms: i64, rate: i64) -> i64 {
    (rate * CREDIT_PER_TURN)
        .min(credit.saturating_add(now_ms.saturating_sub(saved_ms).max(0).saturating_mul(rate)))
}

async fn check_rate(
    conn: &mut SqliteConnection,
    project: &str,
    rate: i64,
    now: i64,
) -> CoreResult<(i64, i64, Option<i64>)> {
    let bucket: Option<(i64, i64)> =
        sqlx::query_as("SELECT credit, updated_ms FROM project_wake_buckets WHERE project_id = ?")
            .bind(project)
            .fetch_optional(conn)
            .await
            .map_err(storage)?;
    let (credit, saved_ms) = bucket.unwrap_or((rate * CREDIT_PER_TURN, now));
    let available = available_credit(credit, saved_ms, now, rate);
    let next = (available < CREDIT_PER_TURN)
        .then(|| now.max(saved_ms) + (CREDIT_PER_TURN - available + rate - 1) / rate);
    Ok((available, now.max(saved_ms), next))
}

impl SqliteStore {
    pub async fn inbox_seats(&self) -> CoreResult<Vec<InboxSeat>> {
        sqlx::query_as(
            "SELECT i.target_seat_id AS seat_id, s.project_id, MIN(i.created_at_ms) AS oldest_ms,
                MIN(CASE WHEN i.kind != 'notify' AND i.steer_rejected = 0 THEN i.created_at_ms END) AS steer_oldest_ms, d.last_steer_ms,
                EXISTS (SELECT 1 FROM operations o WHERE o.seat_id = s.seat_id
                    AND (o.state IN ('queued', 'dispatching', 'accepted', 'cancelling')
                        OR (o.state = 'indeterminate' AND o.process_ended = 0))) AS busy
             FROM agent_inbox i JOIN seat_instances s ON s.seat_id = i.target_seat_id
             JOIN causal_roots c ON c.root_id = i.root_id
             LEFT JOIN agent_delivery_seats d ON d.seat_id = s.seat_id
             WHERE i.state = 'pending' AND c.stopped_at_ms IS NULL AND i.wait_reason != 'next_turn'
             GROUP BY i.target_seat_id
             ORDER BY COALESCE(d.last_wake_ms, 0), oldest_ms, i.target_seat_id",
        ).fetch_all(&self.pool).await.map_err(storage)
    }

    pub async fn inbox_wait(
        &self,
        seat: &str,
        reason: ChainWaitReason,
        next: Option<i64>,
        detail: Option<&str>,
    ) -> CoreResult<bool> {
        let result = sqlx::query(
            "UPDATE agent_inbox SET wait_reason = ?, next_start_ms = ?, drop_reason = ?
             WHERE target_seat_id = ? AND state = 'pending' AND wait_reason != 'next_turn'
               AND (wait_reason IS NOT ? OR next_start_ms IS NOT ? OR drop_reason IS NOT ?)",
        )
        .bind(enum_str(&reason)?)
        .bind(next)
        .bind(detail)
        .bind(seat)
        .bind(enum_str(&reason)?)
        .bind(next)
        .bind(detail)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(result.rows_affected() > 0)
    }

    /// Re-opens pending inbox messages in `project_id` that were parked solely because the project
    /// was untrusted, clearing the stale `project_untrusted` reason once the project is trusted.
    pub async fn requeue_untrusted_project_inbox(&self, project_id: &str) -> CoreResult<u64> {
        let result = sqlx::query(
            "UPDATE agent_inbox
             SET wait_reason = 'debounce', next_start_ms = NULL, drop_reason = NULL
             WHERE state = 'pending'
               AND drop_reason = 'project_untrusted'
               AND target_seat_id IN (SELECT seat_id FROM seat_instances WHERE project_id = ?)
               AND EXISTS (
                   SELECT 1 FROM causal_roots c
                   WHERE c.root_id = agent_inbox.root_id AND c.stopped_at_ms IS NULL
               )",
        )
        .bind(project_id)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(result.rows_affected())
    }

    /// Admits a durable wake. Tokens are spent only when the prompt is ready to send.
    pub async fn enqueue_inbox_wake(
        &self,
        seat: &str,
        window: DeliveryWindow,
    ) -> CoreResult<WakeAdmission> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let now = window.now.timestamp_millis();
        let Some(row) = sqlx::query(
            "SELECT i.root_id, i.depth, i.from_seat_id, s.project_id, p.agent_turns_per_minute,
                    s.model_slug, s.effort
             FROM agent_inbox i JOIN causal_roots c ON c.root_id = i.root_id
             JOIN seat_instances s ON s.seat_id = i.target_seat_id
             JOIN projects p ON p.id = s.project_id AND p.id = c.project_id
             WHERE s.seat_id = ? AND i.state = 'pending' AND i.wait_reason != 'next_turn'
               AND c.stopped_at_ms IS NULL AND i.created_at_ms <= ?
               AND s.lifecycle_state = 'active' AND s.user_paused = 0 AND s.user_asleep = 0
               AND s.autonomy_mode != 'silent'
               AND p.agent_wakes = 1 AND p.orphaned_at IS NULL AND (NULLIF(p.repo_path, '') IS NULL OR NULLIF(p.repo_trust_hash, '') IS NOT NULL)
               AND NOT EXISTS (SELECT 1 FROM operations pending_wake WHERE pending_wake.project_id = p.id
                 AND pending_wake.kind = 'agent_wake' AND pending_wake.state = 'dispatching')
               AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.seat_id = s.seat_id
                 AND (o.state IN ('queued', 'dispatching', 'accepted', 'cancelling')
                   OR (o.state = 'indeterminate' AND o.process_ended = 0)))
             ORDER BY i.created_at_ms, i.rowid LIMIT 1",
        ).bind(seat).bind(now - i64::from(window.debounce_seconds.min(120)) * 1000)
          .fetch_optional(&mut *tx).await.map_err(storage)? else {
            return Ok(WakeAdmission::Unavailable);
        };
        let project: &str = row.get("project_id");
        if let Some(rate) = row.get::<Option<i64>, _>("agent_turns_per_minute") {
            let (_, _, next) = check_rate(&mut tx, project, rate, now).await?;
            if let Some(next) = next {
                return Ok(WakeAdmission::Rate(next));
            }
        }
        let op = Uuid::new_v4().to_string();
        let sender: Option<&str> = row.get("from_seat_id");
        let principal = sender.map_or_else(
            || "system:inbox".to_string(),
            |sender| format!("seat:{sender}"),
        );
        sqlx::query(
            "INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id,
                 target_thread_key, kind, state, daemon_epoch, created_at, created_at_ms, project_id, requested_model, effort, causal_depth)
             VALUES (?, ?, ?, ?, 'agent_inbox', ?, 'lead', 'agent_wake', 'queued', ?, ?, ?, ?, NULLIF(?, ''), ?, ?)",
        ).bind(&op).bind(seat).bind(principal).bind(&op).bind(row.get::<&str, _>("root_id"))
         .bind(self.daemon_epoch).bind(window.now.to_rfc3339()).bind(now).bind(project)
         .bind(row.get::<&str, _>("model_slug")).bind(row.get::<Option<&str>, _>("effort"))
         .bind(row.get::<i64, _>("depth")).execute(&mut *tx).await.map_err(storage)?;
        sqlx::query(
            "INSERT INTO agent_delivery_seats (seat_id, last_wake_ms) VALUES (?, ?)
             ON CONFLICT (seat_id) DO UPDATE SET last_wake_ms = excluded.last_wake_ms",
        )
        .bind(seat)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(WakeAdmission::Queued)
    }

    pub async fn take_chain_milestones(&self) -> CoreResult<Vec<(String, String, i64)>> {
        if !self
            .inbox_has_updates("SELECT EXISTS(SELECT 1 FROM chain_milestones)")
            .await?
        {
            return Ok(Vec::new());
        }
        sqlx::query_as("DELETE FROM chain_milestones RETURNING root_id, project_id, turns")
            .fetch_all(&self.pool)
            .await
            .map_err(storage)
    }

    pub async fn claim_inbox_turn(
        &self,
        seat: &str,
        operation: &str,
        wake: bool,
        now: DateTime<Utc>,
    ) -> CoreResult<Vec<InboxItem>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let Some((root, project, rate)) = sqlx::query_as::<_, (String, String, Option<i64>)>(
            "SELECT o.root_causal_id, p.id, p.agent_turns_per_minute
             FROM operations o JOIN causal_roots c ON c.root_id = o.root_causal_id
             JOIN seat_instances s ON s.seat_id = o.seat_id JOIN projects p ON p.id = s.project_id
             WHERE o.op_id = ? AND o.seat_id = ? AND o.state = 'dispatching' AND o.daemon_epoch = ?
               AND (NOT ? OR (c.stopped_at_ms IS NULL AND p.agent_wakes = 1 AND p.orphaned_at IS NULL
                 AND (NULLIF(p.repo_path, '') IS NULL OR NULLIF(p.repo_trust_hash, '') IS NOT NULL)
                 AND s.autonomy_mode != 'silent' AND s.lifecycle_state = 'active'
                 AND s.user_paused = 0 AND s.user_asleep = 0
                 AND EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id
                      AND i.target_seat_id = s.seat_id AND i.state = 'pending' AND i.wait_reason != 'next_turn')))",
        ).bind(operation).bind(seat).bind(self.daemon_epoch).bind(wake)
          .fetch_optional(&mut *tx).await.map_err(storage)? else {
            return Ok(Vec::new());
        };
        if let (true, Some(rate)) = (wake, rate) {
            let (credit, saved_ms, next) =
                check_rate(&mut tx, &project, rate, now.timestamp_millis()).await?;
            if next.is_some() {
                return Ok(Vec::new());
            }
            sqlx::query(
                "INSERT INTO project_wake_buckets (project_id, credit, updated_ms) VALUES (?, ?, ?)
                 ON CONFLICT (project_id) DO UPDATE SET credit = excluded.credit, updated_ms = excluded.updated_ms",
            ).bind(project).bind(credit - CREDIT_PER_TURN).bind(saved_ms)
             .execute(&mut *tx).await.map_err(storage)?;
        }
        let items = deliver(
            &mut tx,
            seat,
            operation,
            now,
            if wake {
                InboxState::Woke
            } else {
                InboxState::InNextTurn
            },
            wake.then_some(root.as_str()),
        )
        .await?;
        tx.commit().await.map_err(storage)?;
        Ok(items)
    }

    pub async fn claim_inbox_steer(
        &self,
        fence: &crate::runtime::SessionFence,
        turn: &str,
        window: DeliveryWindow,
    ) -> CoreResult<Vec<InboxItem>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        if fence.daemon_epoch != self.daemon_epoch {
            return Ok(Vec::new());
        }
        let Some(operation) = sqlx::query_scalar::<_, String>(
            "SELECT o.op_id FROM operations o JOIN seat_instances s ON s.seat_id = o.seat_id
             JOIN projects p ON p.id = s.project_id
             WHERE o.seat_id = ? AND o.connection_id = ? AND o.conn_gen = ? AND o.daemon_epoch = ?
               AND o.state = 'accepted' AND o.harness_turn_id = ? AND o.target_thread_key = 'lead'
               AND p.orphaned_at IS NULL AND (NULLIF(p.repo_path, '') IS NULL OR NULLIF(p.repo_trust_hash, '') IS NOT NULL)
               AND s.autonomy_mode != 'silent' AND s.lifecycle_state = 'active'
                AND s.user_paused = 0 AND o.stop_request_id IS NULL",
        )
        .bind(&fence.seat_id)
        .bind(&fence.connection_id)
        .bind(fence.conn_gen)
        .bind(fence.daemon_epoch)
        .bind(turn)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?
        else {
            return Ok(Vec::new());
        };
        let now = window.now.timestamp_millis();
        let delay = i64::from(window.debounce_seconds.min(120)) * 1000;
        let allowed = sqlx::query(
            "INSERT INTO agent_delivery_seats (seat_id, last_steer_ms) VALUES (?, ?)
             ON CONFLICT (seat_id) DO UPDATE SET last_steer_ms = excluded.last_steer_ms
             WHERE last_steer_ms IS NULL OR last_steer_ms <= ?",
        )
        .bind(&fence.seat_id)
        .bind(now)
        .bind(now - delay)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        if allowed.rows_affected() == 0 {
            return Ok(Vec::new());
        }
        let items = deliver(
            &mut tx,
            &fence.seat_id,
            &operation,
            window.now,
            InboxState::Steered,
            None,
        )
        .await?;
        if !items.is_empty() {
            tx.commit().await.map_err(storage)?;
        }
        Ok(items)
    }

    pub async fn settle_peer_delivery(
        &self,
        items: &[InboxItem],
        definitely_rejected: bool,
        reason: &str,
    ) -> CoreResult<Vec<InboxItem>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let mut settled = Vec::new();
        for item in items {
            if let Some(row) = sqlx::query(
                "UPDATE agent_inbox SET state = ?, wait_reason = ?, drop_reason = ?,
                  steer_rejected = MAX(steer_rejected, ?),
                  next_start_ms = NULL,
                  delivered_at_ms = CASE WHEN ? THEN NULL ELSE delivered_at_ms END,
                  delivered_op_id = CASE WHEN ? THEN NULL ELSE delivered_op_id END
                 WHERE id = ? AND state = ? AND delivered_op_id = ? RETURNING *",
            )
            .bind(if definitely_rejected {
                "pending"
            } else {
                "dropped"
            })
            .bind("busy")
            .bind(reason)
            .bind(definitely_rejected && item.state == InboxState::Steered)
            .bind(definitely_rejected)
            .bind(definitely_rejected)
            .bind(&item.id)
            .bind(enum_str(&item.state)?)
            .bind(&item.delivered_op_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(storage)?
            {
                settled.push(inbox_item(&row)?);
            }
        }
        tx.commit().await.map_err(storage)?;
        Ok(settled)
    }

    pub(super) async fn board_inbox_read(
        conn: &mut SqliteConnection,
        seat: &str,
        posts: &[crate::whiteboard::WhiteboardPost],
        now_ms: i64,
    ) -> CoreResult<()> {
        for post in posts {
            sqlx::query(
                "UPDATE agent_inbox SET state = 'read_on_board', delivered_at_ms = ?
                 WHERE target_seat_id = ? AND post_id = ? AND state = 'pending'",
            )
            .bind(now_ms)
            .bind(seat)
            .bind(&post.post_id)
            .execute(&mut *conn)
            .await
            .map_err(storage)?;
        }
        Ok(())
    }

    pub async fn list_causal_chains(
        &self,
        principal: &Principal,
        query: &ChainQuery,
    ) -> CoreResult<HistoryPage<CausalChain>> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let principal = current_chain_principal(&mut tx, principal).await?;
        let (projects, seats) = principal.resource_scopes();
        if seats.is_some() {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "causal chains require project scope",
            ));
        }
        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            &principal,
            "companion:read",
            query.project_id.as_deref(),
            None,
        )
        .await?;
        let limit = query.limit.unwrap_or(50).clamp(1, 200);
        let (cursor_ms, cursor_id) = decode_cursor(query.cursor.as_deref())?;
        let rows = sqlx::query(
            "SELECT c.* FROM causal_roots c
             WHERE c.project_id IS NOT NULL AND (? IS NULL OR c.project_id = ?)
               AND (? IS NULL OR c.project_id IN (SELECT value FROM json_each(?)))
               AND (c.activity_ms, c.root_id) < (?, ?)
               AND (c.turns > 0 OR EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id AND i.state = 'pending'))
               AND (NOT ? OR (c.stopped_at_ms IS NULL AND (
                  EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id AND i.state = 'pending')
                  OR EXISTS (SELECT 1 FROM operations o WHERE o.root_causal_id = c.root_id AND o.state IN ('dispatching', 'accepted', 'cancelling'))
               )))
             ORDER BY c.activity_ms DESC, c.root_id DESC LIMIT ?",
        ).bind(&query.project_id).bind(&query.project_id)
         .bind(projects.as_ref().map(serde_json::to_string).transpose()?)
         .bind(projects.as_ref().map(serde_json::to_string).transpose()?)
         .bind(cursor_ms).bind(cursor_id).bind(query.active_only).bind(limit + 1)
         .fetch_all(&mut *tx).await.map_err(storage)?;
        let mut items = Vec::new();
        for row in rows.iter().take(limit as usize) {
            items.push(chain_from_row(&mut tx, row).await?);
        }
        let next_cursor = (rows.len() > limit as usize).then(|| {
            let last = &rows[limit as usize - 1];
            format!(
                "{}:{}",
                last.get::<i64, _>("activity_ms"),
                last.get::<&str, _>("root_id")
            )
        });
        Ok(HistoryPage { items, next_cursor })
    }

    pub async fn stop_causal_chain(
        &self,
        principal: &Principal,
        root: &str,
        now: DateTime<Utc>,
    ) -> CoreResult<CausalChain> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let project: String = sqlx::query_scalar(
            "SELECT project_id FROM causal_roots c WHERE root_id = ? AND project_id IS NOT NULL AND
             (turns > 0 OR stopped_at_ms IS NOT NULL OR EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id AND i.state = 'pending'))",
        ).bind(root).fetch_optional(&mut *tx).await.map_err(storage)?
         .ok_or_else(|| CoreError::NotFound("causal chain".into()))?;
        let principal = current_chain_principal(&mut tx, principal).await?;
        require_chain_stop(&mut tx, &principal, Some(&project)).await?;
        stop_roots(&mut tx, &[root.to_string()], now.timestamp_millis()).await?;
        let row = sqlx::query("SELECT * FROM causal_roots WHERE root_id = ?")
            .bind(root)
            .fetch_one(&mut *tx)
            .await
            .map_err(storage)?;
        let chain = chain_from_row(&mut tx, &row).await?;
        tx.commit().await.map_err(storage)?;
        Ok(chain)
    }

    pub async fn stop_all_causal_chains(
        &self,
        principal: &Principal,
        project: Option<&str>,
        now: DateTime<Utc>,
    ) -> CoreResult<usize> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let principal = current_chain_principal(&mut tx, principal).await?;
        require_chain_stop(&mut tx, &principal, project).await?;
        let (projects, _) = principal.resource_scopes();
        let allowed = projects
            .map(|projects| serde_json::to_string(&projects))
            .transpose()?;
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT root_id FROM causal_roots c WHERE project_id IS NOT NULL AND (? IS NULL OR project_id = ?)
             AND (? IS NULL OR project_id IN (SELECT value FROM json_each(?)))
             AND stopped_at_ms IS NULL
             AND (turns > 0 OR EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id AND i.state = 'pending'))
             AND (EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id AND i.state = 'pending')
                OR EXISTS (SELECT 1 FROM operations o WHERE o.root_causal_id = c.root_id
                    AND o.state IN ('dispatching', 'accepted', 'cancelling')))",
        ).bind(project).bind(project).bind(&allowed).bind(&allowed).fetch_all(&mut *tx).await.map_err(storage)?;
        stop_roots(&mut tx, &ids, now.timestamp_millis()).await?;
        tx.commit().await.map_err(storage)?;
        Ok(ids.len())
    }

    async fn inbox_has_updates(&self, query: &str) -> CoreResult<bool> {
        sqlx::query_scalar(query)
            .fetch_one(&self.pool)
            .await
            .map_err(storage)
    }

    pub async fn inbox_updates(&self) -> CoreResult<Vec<InboxItem>> {
        if !self
            .inbox_has_updates("SELECT EXISTS(SELECT 1 FROM agent_inbox WHERE event_pending = 1)")
            .await?
        {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            "UPDATE agent_inbox SET event_pending = 0 WHERE event_pending = 1 RETURNING *",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        rows.iter().map(inbox_item).collect()
    }

    pub async fn chain_updates(&self, now: DateTime<Utc>) -> CoreResult<Vec<CausalChain>> {
        let cutoff = now.timestamp_millis() - 250;
        let pending = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM causal_roots WHERE project_id IS NOT NULL
             AND announced_revision != revision AND revision > 0
             AND (announced_at_ms IS NULL OR announced_at_ms <= ?))",
        )
        .bind(cutoff)
        .fetch_one(&self.pool)
        .await
        .map_err(storage)?;
        if !pending {
            return Ok(Vec::new());
        }
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let rows = sqlx::query(
            "UPDATE causal_roots SET announced_at_ms = ?, announced_revision = revision
             WHERE project_id IS NOT NULL AND announced_revision != revision AND revision > 0
             AND (announced_at_ms IS NULL OR announced_at_ms <= ?) RETURNING *",
        )
        .bind(now.timestamp_millis())
        .bind(cutoff)
        .fetch_all(&mut *tx)
        .await
        .map_err(storage)?;
        let mut changes = Vec::new();
        for row in &rows {
            changes.push(chain_from_row(&mut tx, row).await?);
        }
        tx.commit().await.map_err(storage)?;
        Ok(changes)
    }
}

async fn deliver(
    conn: &mut SqliteConnection,
    seat: &str,
    op: &str,
    now: DateTime<Utc>,
    state: InboxState,
    preferred_root: Option<&str>,
) -> CoreResult<Vec<InboxItem>> {
    let steer = state == InboxState::Steered;
    let rows = sqlx::query(
        "SELECT i.id, i.target_seat_id, i.from_seat_id,
                COALESCE(sender.display_name, i.sender_name) AS sender_name,
                i.kind, i.text, i.post_id, i.root_id, i.depth, i.created_at_ms,
                i.state, i.delivered_at_ms, i.delivered_op_id, i.drop_reason
         FROM agent_inbox i JOIN causal_roots c ON c.root_id = i.root_id
         JOIN seat_instances s ON s.seat_id = i.target_seat_id AND s.project_id = c.project_id
         LEFT JOIN seat_instances sender ON sender.seat_id = i.from_seat_id
         WHERE i.target_seat_id = ? AND i.state = 'pending'
           AND (NOT ? OR (i.kind != 'notify' AND i.steer_rejected = 0 AND i.wait_reason != 'next_turn' AND c.stopped_at_ms IS NULL))
         ORDER BY (i.root_id IS ?) DESC, i.created_at_ms, i.rowid LIMIT ?",
    ).bind(seat).bind(steer).bind(preferred_root).bind(DELIVERY_ITEMS)
      .fetch_all(&mut *conn).await.map_err(storage)?;
    let mut chars = 0;
    let mut delivered = Vec::new();
    for row in rows {
        let mut item = inbox_item(&row)?;
        chars += item.text.chars().count();
        if chars > DELIVERY_CHARS {
            break;
        }
        sqlx::query("UPDATE agent_inbox SET state = ?, delivered_op_id = ?, delivered_at_ms = ? WHERE id = ?")
            .bind(enum_str(&state)?).bind(op).bind(now.timestamp_millis()).bind(&item.id)
            .execute(&mut *conn).await.map_err(storage)?;
        item.state = state;
        item.delivered_op_id = Some(op.to_owned());
        item.delivered_at = Some(now);
        delivered.push(item);
    }
    Ok(delivered)
}

async fn current_chain_principal(
    conn: &mut SqliteConnection,
    principal: &Principal,
) -> CoreResult<Principal> {
    match principal {
        Principal::RemoteDevice { device_id, .. } => {
            let scopes: String = sqlx::query_scalar(
                "SELECT scopes_json FROM device_grants WHERE device_id = ? AND revoked_at IS NULL",
            )
            .bind(device_id)
            .fetch_optional(conn)
            .await
            .map_err(storage)?
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "Companion device grant revoked",
                )
            })?;
            Ok(Principal::RemoteDevice {
                device_id: device_id.clone(),
                scopes: serde_json::from_str(&scopes)?,
            })
        }
        Principal::SeatMcp { .. } => Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "agent tools cannot access chain management",
        )),
        _ => Ok(principal.clone()),
    }
}

async fn require_chain_stop(
    conn: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    principal: &Principal,
    project: Option<&str>,
) -> CoreResult<()> {
    let (_, seats) = principal.resource_scopes();
    if seats.is_some() {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "causal chain stopping requires project scope",
        ));
    }
    if super::devices::verify_remote_grant_and_scope_tx(
        conn,
        principal,
        "companion:write",
        project,
        None,
    )
    .await
    .is_ok()
    {
        return Ok(());
    }
    super::devices::verify_remote_grant_and_scope_tx(
        conn,
        principal,
        "companion:read",
        project,
        None,
    )
    .await
}

async fn stop_roots(conn: &mut SqliteConnection, ids: &[String], now: i64) -> CoreResult<()> {
    for root in ids {
        sqlx::query(
            "UPDATE causal_roots SET stopped_at_ms = ?, activity_ms = MAX(activity_ms, ?), revision = revision + 1
             WHERE root_id = ? AND stopped_at_ms IS NULL",
        ).bind(now).bind(now).bind(root).execute(&mut *conn).await.map_err(storage)?;
        sqlx::query(
            "UPDATE agent_inbox SET wait_reason = 'next_turn', next_start_ms = NULL, drop_reason = 'chain_stopped'
             WHERE root_id = ? AND state = 'pending'",
        ).bind(root).execute(&mut *conn).await.map_err(storage)?;
    }
    Ok(())
}

fn decode_cursor(cursor: Option<&str>) -> CoreResult<(i64, String)> {
    if let Some(cursor) = cursor.filter(|value| value.len() <= 128) {
        if let Some((ms, id)) = cursor.split_once(':') {
            if let Ok(ms) = ms.parse() {
                return Ok((ms, id.to_owned()));
            }
        }
    } else if cursor.is_none() {
        return Ok((i64::MAX, String::new()));
    }
    Err(CoreError::rejected(
        RejectionCode::InvalidInput,
        "invalid causal chain cursor",
    ))
}

async fn chain_from_row(
    conn: &mut SqliteConnection,
    row: &sqlx::sqlite::SqliteRow,
) -> CoreResult<CausalChain> {
    let root: &str = row.get("root_id");
    let seat_ids: Vec<String> = sqlx::query_scalar(
        "SELECT seat_id FROM chain_seats WHERE root_id = ? ORDER BY seq LIMIT 64",
    )
    .bind(root)
    .fetch_all(&mut *conn)
    .await
    .map_err(storage)?;
    let running_seat_ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT o.seat_id FROM operations o WHERE o.state IN ('dispatching', 'accepted', 'cancelling')
         AND (o.root_causal_id = ? OR EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = ? AND i.delivered_op_id = o.op_id
           AND i.state IN ('woke', 'steered', 'in_next_turn'))) ORDER BY o.seat_id",
    ).bind(root).bind(root).fetch_all(&mut *conn).await.map_err(storage)?;
    let rows = sqlx::query(
        "SELECT target_seat_id, COUNT(*) AS items,
                CASE WHEN MIN(wait_reason = 'next_turn') THEN 'next_turn'
                     ELSE MIN(CASE WHEN wait_reason != 'next_turn' THEN wait_reason END) END AS wait_reason,
                MIN(next_start_ms) AS next_start_ms
         FROM agent_inbox WHERE root_id = ? AND state = 'pending'
         GROUP BY target_seat_id ORDER BY MIN(created_at_ms), target_seat_id",
    ).bind(root).fetch_all(conn).await.map_err(storage)?;
    let queue = rows
        .iter()
        .map(|entry| {
            Ok(ChainQueueEntry {
                seat_id: entry.get("target_seat_id"),
                items: entry.get("items"),
                reason: parse_enum(entry.get("wait_reason"))?,
                next_start_at: optional_timestamp(entry.get("next_start_ms"))?,
            })
        })
        .collect::<CoreResult<Vec<_>>>()?;
    let stopped_at = optional_timestamp(row.get("stopped_at_ms"))?;
    let state = if stopped_at.is_some() {
        ChainState::Stopped
    } else if !running_seat_ids.is_empty() {
        ChainState::Running
    } else if !queue.is_empty() {
        ChainState::Waiting
    } else {
        ChainState::Finished
    };
    Ok(CausalChain {
        root_id: root.to_owned(),
        project_id: row.get("project_id"),
        started_by: ChainStarter {
            kind: parse_enum(row.get("starter_kind"))?,
            seat_id: row.get("starter_seat_id"),
            device_label: row.get("device_label"),
        },
        preview: row.get("preview"),
        started_at: timestamp(row.get("created_at_ms"))?,
        last_turn_at: optional_timestamp(row.get("last_turn_ms"))?,
        turns: row.get("turns"),
        seat_ids,
        running_seat_ids,
        queue,
        state,
        stopped_at,
    })
}

pub(super) async fn mention_targets(
    conn: &mut SqliteConnection,
    project: &str,
    text: &str,
) -> CoreResult<Vec<String>> {
    if !text.contains('@') && !text.contains("acr://agent/") {
        return Ok(Vec::new());
    }
    let rows: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT s.seat_id, s.display_name, p.name, s.canonical_model_family FROM seat_instances s
         JOIN projects p ON p.id = s.project_id WHERE p.id = ? AND s.lifecycle_state = 'active'
         ORDER BY s.seat_role != 'lead', s.rowid",
    )
    .bind(project)
    .fetch_all(conn)
    .await
    .map_err(storage)?;
    let seats: Vec<_> = rows
        .into_iter()
        .map(|(seat, name, project, family)| {
            let mut compact = String::new();
            let mut parenthesis = false;
            for ch in name.chars() {
                match ch {
                    '(' => parenthesis = true,
                    ')' => parenthesis = false,
                    _ if !parenthesis && (ch.is_alphanumeric() || matches!(ch, '_' | '-')) => {
                        compact.push(ch)
                    }
                    _ => {}
                }
            }
            if compact.is_empty() {
                compact.push_str("Seat");
            }
            let slug = project
                .rsplit(|ch: char| !ch.is_alphanumeric())
                .find(|part| !part.is_empty())
                .unwrap_or("Guild");
            let handle = format!("{compact}·{slug}").to_lowercase();
            (seat, compact.to_lowercase(), handle, family)
        })
        .collect();
    let mut targets = Vec::new();
    for (offset, _) in text.match_indices('@') {
        if text[..offset]
            .chars()
            .next_back()
            .is_some_and(|ch| ch.is_alphanumeric() || ch == '_')
        {
            continue;
        }
        let token = text[offset + 1..]
            .split(|ch: char| ch.is_whitespace() || ch == '@')
            .next()
            .unwrap_or_default()
            .trim_end_matches([
                '.', ',', '!', '?', ';', ':', '，', '。', '！', '？', '；', '：',
            ]);
        let lower = token.to_lowercase();
        if let Some((id, ..)) = seats.iter().find(|(id, ..)| id == token) {
            targets.push(id.clone());
            continue;
        }
        let mut named = seats
            .iter()
            .filter(|(_, name, handle, _)| name == &lower || handle == &lower);
        if let Some((id, _, _, family)) = named.next() {
            if named.all(|(_, _, _, other)| other == family) {
                targets.push(id.clone());
            }
        }
    }
    // Also recognize stable `acr://agent/<seatId>` links so mentions survive partner renames.
    let mut rest = text;
    while let Some(idx) = rest.find("acr://agent/") {
        let after = &rest[idx + "acr://agent/".len()..];
        let seat_token: String = after
            .chars()
            .take_while(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
            .collect();
        if let Some((id, ..)) = seats.iter().find(|(id, ..)| id == &seat_token) {
            targets.push(id.clone());
        }
        rest = after;
    }
    targets.sort_unstable();
    targets.dedup();
    Ok(targets)
}

#[cfg(test)]
#[path = "inbox_tests.rs"]
mod tests;
