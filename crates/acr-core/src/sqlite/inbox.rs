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
    /// A scheduled cron retry whose deadline passed before it could queue.
    Expired,
}

/// Shared eligibility predicate for both inbox-triggered wakes (`enqueue_inbox_wake`) and
/// scheduled auto wakes (`enqueue_scheduled_wake`), so the two never drift apart. A seat that waits
/// to continue a stopped turn does that first, with its waiting messages.
macro_rules! wake_eligible_seat_sql {
    () => {
        "s.lifecycle_state = 'active' AND s.user_paused = 0 AND s.user_asleep = 0
         AND s.autonomy_mode != 'silent'
         AND p.agent_wakes = 1 AND p.orphaned_at IS NULL
         AND (NULLIF(p.repo_path, '') IS NULL OR NULLIF(p.repo_trust_hash, '') IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM operations pending_wake WHERE pending_wake.project_id = p.id
           AND pending_wake.kind IN ('agent_wake', 'scheduled_wake') AND pending_wake.state = 'dispatching')
         AND NOT EXISTS (SELECT 1 FROM quota_resumes q WHERE q.seat_id = s.seat_id AND q.continued_by IS NULL
           AND q.paused = 0)
         AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.seat_id = s.seat_id
           AND (o.state IN ('queued', 'dispatching', 'accepted', 'cancelling')
             OR (o.state = 'indeterminate' AND o.process_ended = 0)))"
    };
}

/// Persisted auto-wake schedule state joined with live seat/project metadata.
#[derive(Debug, Clone)]
pub struct ScheduledWakeRecord {
    pub seat_id: String,
    pub project_id: String,
    pub next_scheduled_wake_ms: Option<i64>,
    pub last_scheduled_wake_ms: Option<i64>,
    pub last_turn_tree_token: Option<String>,
    pub last_skip_reason: Option<String>,
    pub last_turn_end_ms: Option<i64>,
    pub project_created_at_ms: i64,
    pub busy: bool,
    /// Last logical cron occurrence the scheduler consumed.
    pub last_cron_occurrence_ms: Option<i64>,
    /// The seat's stored config text, exactly as read. Scheduler writes are tied to it.
    pub auto_wake_config_json: Option<String>,
    /// Eligibility inputs, read in the same query as the config and due time.
    pub lifecycle_state: String,
    pub autonomy_mode: String,
    pub user_paused: bool,
    pub user_asleep: bool,
    pub project_agent_wakes: bool,
    pub project_orphaned: bool,
    pub project_repo_path: Option<String>,
    pub project_repo_trust_hash: Option<String>,
}

impl ScheduledWakeRecord {
    /// Whether the seat may schedule wakes, apart from its config: active, not Silent, not
    /// paused or asleep, and its project has agent wakes on, is not in storage and is trusted.
    pub fn may_wake(&self) -> bool {
        self.lifecycle_state == "active"
            && self.autonomy_mode != "silent"
            && !self.user_paused
            && !self.user_asleep
            && self.project_agent_wakes
            && !self.project_orphaned
            && !self.project_untrusted()
    }

    /// A project folder without a review hash. Decided here from this snapshot; the SQL recheck in
    /// [`SqliteStore::clear_ineligible_schedule`] only accepts it while the project's repo path
    /// and trust hash are unchanged.
    pub fn project_untrusted(&self) -> bool {
        self.project_repo_path
            .as_deref()
            .is_some_and(|path| !path.is_empty())
            && !self
                .project_repo_trust_hash
                .as_deref()
                .is_some_and(crate::management::is_workspace_review_hash)
    }
}

/// One scheduler decision's write: the seat's new due time (and the cron occurrence it consumed),
/// applied only while the seat still has the config text and due time the decision was based on.
/// A config replaced or a schedule recomputed in between makes the write a no-op.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduleAdvance {
    pub expected_config_json: Option<String>,
    pub expected_next_ms: Option<i64>,
    pub next_ms: Option<i64>,
    pub cron_occurrence_ms: Option<i64>,
    /// For a cron retry: the last instant it may still queue. Enqueue checks it against its own
    /// `now`.
    pub retry_deadline_ms: Option<i64>,
}

impl ScheduleAdvance {
    /// Advances from what `record` read to `next_ms`.
    pub fn from_record(
        record: &ScheduledWakeRecord,
        next_ms: Option<i64>,
        cron_occurrence_ms: Option<i64>,
    ) -> Self {
        Self {
            expected_config_json: record.auto_wake_config_json.clone(),
            expected_next_ms: record.next_scheduled_wake_ms,
            next_ms,
            cron_occurrence_ms,
            retry_deadline_ms: None,
        }
    }
}

fn auto_wake_enabled(raw: Option<&str>) -> bool {
    crate::auto_wake::decode_seat_auto_wake(raw).is_some_and(|config| config.enabled)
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
    prepare_peer_message_with_limit(text, PEER_MESSAGE_LIMIT)
}

pub fn prepare_peer_message_with_limit(text: &str, max_chars: usize) -> (String, bool) {
    let limit = max_chars.clamp(4_000, 128_000);
    let mut text = clean_peer_text(text, limit + 1);
    if text.chars().count() <= limit {
        return (text, false);
    }
    let end = text
        .char_indices()
        .nth(limit - TRUNCATION_MARKER.len())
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

/// Derive lineage from the exact live operation bound to the authenticated MCP connection,
/// falling back to the latest completed operation on a still-open (pinned) harness session
/// when the CLI wakes autonomously (e.g. an internal timer or background task completion).
pub(super) async fn sender_lineage(
    conn: &mut SqliteConnection,
    seat: &str,
    project: &str,
    connection: &str,
    epoch: i64,
) -> CoreResult<Option<(String, i64)>> {
    let active: Option<(String, i64)> = sqlx::query_as(
        "SELECT o.root_causal_id, o.causal_depth
         FROM operations o JOIN harness_sessions h ON h.connection_id = o.connection_id
         WHERE o.seat_id = ? AND o.project_id = ? AND o.connection_id = ? AND o.daemon_epoch = ?
           AND h.seat_id = o.seat_id AND h.daemon_epoch = o.daemon_epoch
           AND h.conn_gen = o.conn_gen AND h.closed_at IS NULL
           AND o.state IN ('dispatching', 'accepted')
         LIMIT 1",
    )
    .bind(seat)
    .bind(project)
    .bind(connection)
    .bind(epoch)
    .fetch_optional(&mut *conn)
    .await
    .map_err(storage)?;
    if active.is_some() {
        return Ok(active);
    }
    sqlx::query_as(
        "SELECT o.root_causal_id, o.causal_depth
         FROM operations o
         JOIN harness_sessions h ON h.connection_id = o.connection_id
         JOIN seat_instances s ON s.seat_id = o.seat_id
         WHERE o.seat_id = ? AND o.project_id = ? AND o.connection_id = ? AND o.daemon_epoch = ?
           AND h.seat_id = o.seat_id AND h.daemon_epoch = o.daemon_epoch
           AND h.conn_gen = o.conn_gen AND h.closed_at IS NULL
           AND s.project_id = o.project_id AND s.lifecycle_state = 'active'
           AND s.user_paused = 0
           AND o.state = 'completed'
         ORDER BY COALESCE(o.terminal_at_ms, o.created_at_ms) DESC, o.rowid DESC
         LIMIT 1",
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
    pub epoch: crate::ids::DaemonEpoch,
    pub project: &'a str,
    /// The sending agent; `None` for the user.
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
        self.enqueue_with_stopped(conn, targets, false).await
    }

    pub async fn enqueue_with_stopped(
        &self,
        conn: &mut SqliteConnection,
        targets: &[String],
        force_stopped: bool,
    ) -> CoreResult<Vec<InboxItem>> {
        let text = prepare_peer_message(self.text).0;
        if text.is_empty() {
            return Ok(Vec::new());
        }
        let stopped: bool = force_stopped
            || sqlx::query_scalar::<_, bool>(
                "SELECT r.stopped_at_ms IS NOT NULL OR COALESCE(f.stopped_at_ms IS NOT NULL, 0)
                 FROM causal_roots r
                 LEFT JOIN causal_roots f ON f.root_id = r.origin_root_id
                 WHERE r.root_id = ?",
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
                 (id, target_seat_id, from_seat_id, from_user, sender_name, kind, text, post_id, root_id, depth, created_at_ms, wait_reason, drop_reason)
                 SELECT ?, s.seat_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                 FROM seat_instances s WHERE s.seat_id = ? AND s.project_id = ?
                 RETURNING *",
            )
            .bind(Uuid::new_v4().to_string()).bind(self.sender).bind(self.sender.is_none())
            .bind(clean_peer_text(self.name, 120))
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
        persist_exchange_chat_entries_tx(conn, self.epoch, &added).await?;
        Ok(added)
    }
}

async fn active_seat_harness_session_tx(
    conn: &mut SqliteConnection,
    seat_id: &str,
) -> CoreResult<Option<String>> {
    sqlx::query_scalar(
        "SELECT harness_session_id FROM harness_sessions
         WHERE seat_id = ? AND closed_at IS NULL AND harness_session_id IS NOT NULL
         ORDER BY created_at_ms DESC LIMIT 1",
    )
    .bind(seat_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(storage)
}

async fn persist_exchange_chat_entries_tx(
    conn: &mut SqliteConnection,
    epoch: crate::ids::DaemonEpoch,
    items: &[InboxItem],
) -> CoreResult<()> {
    use super::chat::{
        bounded_chat_text, write_chat_entry_with_session, ChatContent, ChatEntry, ChatTurnStatus,
        CHAT_TEXT_BYTES,
    };

    for item in items {
        let (safe_text, truncated) = bounded_chat_text(&item.text, CHAT_TEXT_BYTES);
        if safe_text.trim().is_empty() {
            continue;
        }
        let mode = match item.kind {
            InboxKind::Ask => "ask",
            InboxKind::Answer => "answer",
            InboxKind::Handoff => "handoff",
            InboxKind::Notify | InboxKind::Mention => "notify",
        }
        .to_owned();
        let target_meta: Option<(String, String)> = sqlx::query_as(
            "SELECT project_id, display_name FROM seat_instances WHERE seat_id = ?",
        )
        .bind(&item.target_seat_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(storage)?;
        let Some((target_project_id, target_display_name)) = target_meta else {
            continue;
        };

        let op_id = format!("xchg:{}", item.id);
        let from_seat_id = item
            .from_seat_id
            .clone()
            .unwrap_or_else(|| "human".to_owned());

        // Sender's outgoing exchange card (`direction = "to"`).
        if let Some(sender_id) = item.from_seat_id.as_deref() {
            let sender_project: Option<String> = sqlx::query_scalar(
                "SELECT project_id FROM seat_instances WHERE seat_id = ?",
            )
            .bind(sender_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(storage)?;
            if let Some(sender_project_id) = sender_project {
                let sender_session = active_seat_harness_session_tx(conn, sender_id).await?;
                let to_entry = ChatEntry {
                    id: format!("xchg:{}:to", item.id),
                    seq: 0,
                    seat_id: sender_id.to_owned(),
                    project_id: sender_project_id,
                    thread_key: sender_id.to_owned(),
                    turn_id: op_id.clone(),
                    created_at: item.created_at,
                    updated_at: item.created_at,
                    rewound_at: None,
                    turn_status: ChatTurnStatus::Completed,
                    truncated,
                    attachments: Vec::new(),
                    content: ChatContent::AgentExchange {
                        delivery: None,
                        direction: "to".to_owned(),
                        from_seat_id: sender_id.to_owned(),
                        to_seat_id: item.target_seat_id.clone(),
                        peer_label: target_display_name.clone(),
                        mode: mode.clone(),
                        text: safe_text.clone(),
                        post_id: Some(item.post_id.clone()),
                    },
                };
                write_chat_entry_with_session(
                    conn,
                    &op_id,
                    epoch,
                    sender_session.as_deref(),
                    &to_entry,
                )
                .await?;
            }
        }

        // Recipient's incoming exchange card (`direction = "from"`).
        let target_session = active_seat_harness_session_tx(conn, &item.target_seat_id).await?;
        let sender_label = if item.sender_name.trim().is_empty() {
            super::devices::user_label_from(conn).await?
        } else {
            item.sender_name.clone()
        };
        let from_entry = ChatEntry {
            id: format!("xchg:{}:from", item.id),
            seq: 0,
            seat_id: item.target_seat_id.clone(),
            project_id: target_project_id,
            thread_key: item.target_seat_id.clone(),
            turn_id: op_id.clone(),
            created_at: item.created_at,
            updated_at: item.created_at,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated,
            attachments: Vec::new(),
            content: ChatContent::AgentExchange {
                delivery: None,
                direction: "from".to_owned(),
                from_seat_id,
                to_seat_id: item.target_seat_id.clone(),
                peer_label: sender_label,
                mode,
                text: safe_text,
                post_id: Some(item.post_id.clone()),
            },
        };
        write_chat_entry_with_session(
            conn,
            &op_id,
            epoch,
            target_session.as_deref(),
            &from_entry,
        )
        .await?;
    }
    Ok(())
}

fn inbox_item(row: &sqlx::sqlite::SqliteRow) -> CoreResult<InboxItem> {
    Ok(InboxItem {
        id: row.get("id"),
        target_seat_id: row.get("target_seat_id"),
        from_seat_id: row.get("from_seat_id"),
        from_user: row.get("from_user"),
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

/// Upper bound for per-project wake debounce override in seconds (matches project validation and UI).
pub const MAX_PROJECT_WAKE_DEBOUNCE_SECONDS: u32 = 300;

#[derive(Debug, Clone, Copy)]
pub struct DeliveryWindow {
    pub now: DateTime<Utc>,
    pub debounce_seconds: u32,
}

impl DeliveryWindow {
    pub fn ready_at(self, oldest_ms: i64, last_ms: Option<i64>) -> i64 {
        let delay = i64::from(self.debounce_seconds.min(MAX_PROJECT_WAKE_DEBOUNCE_SECONDS)) * 1000;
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
        sqlx::query_as(concat!(
            "SELECT i.target_seat_id AS seat_id, s.project_id, MIN(i.created_at_ms) AS oldest_ms,
                MIN(CASE WHEN i.kind != 'notify' AND i.steer_rejected = 0 THEN i.created_at_ms END) AS steer_oldest_ms, d.last_steer_ms,
                EXISTS (SELECT 1 FROM operations o WHERE o.seat_id = s.seat_id
                    AND (o.state IN ('queued', 'dispatching', 'accepted', 'cancelling')
                        OR (o.state = 'indeterminate' AND o.process_ended = 0))) AS busy
             FROM agent_inbox i JOIN seat_instances s ON s.seat_id = i.target_seat_id
             JOIN causal_roots c ON c.root_id = i.root_id
             LEFT JOIN agent_delivery_seats d ON d.seat_id = s.seat_id
             WHERE i.state = 'pending' AND i.wait_reason != 'next_turn' AND ",
            inbox_item_not_stopped_sql!("i", "c"),
            " GROUP BY i.target_seat_id
             ORDER BY COALESCE(d.last_wake_ms, 0), oldest_ms, i.target_seat_id",
        ))
        .fetch_all(&self.pool)
        .await
        .map_err(storage)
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
        let result = sqlx::query(concat!(
            "UPDATE agent_inbox
             SET wait_reason = 'debounce', next_start_ms = NULL, drop_reason = NULL
             WHERE state = 'pending'
               AND drop_reason = 'project_untrusted'
               AND target_seat_id IN (SELECT seat_id FROM seat_instances WHERE project_id = ?)
               AND EXISTS (
                   SELECT 1 FROM causal_roots c
                   WHERE c.root_id = agent_inbox.root_id AND ",
            inbox_item_not_stopped_sql!("agent_inbox", "c"),
            ")",
        ))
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
        let Some(row) = sqlx::query(concat!(
            "SELECT i.root_id, i.depth, i.from_seat_id, s.project_id, p.agent_turns_per_minute,
                    s.model_slug, s.effort
             FROM agent_inbox i JOIN causal_roots c ON c.root_id = i.root_id
             JOIN seat_instances s ON s.seat_id = i.target_seat_id
             JOIN projects p ON p.id = s.project_id AND p.id = c.project_id
             WHERE s.seat_id = ? AND i.state = 'pending' AND i.wait_reason != 'next_turn'
               AND ",
            inbox_item_not_stopped_sql!("i", "c"),
            " AND i.created_at_ms <= ?
               AND ",
            wake_eligible_seat_sql!(),
            " ORDER BY i.created_at_ms, i.rowid LIMIT 1",
        ))
        .bind(seat)
        .bind(now - i64::from(window.debounce_seconds.min(MAX_PROJECT_WAKE_DEBOUNCE_SECONDS)) * 1000)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?
        else {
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
        let rows: Vec<(String, String, i64)> = sqlx::query_as(
            "DELETE FROM chain_milestones RETURNING root_id, project_id, turns",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        let threshold = self
            .load_guild_settings()
            .await
            .ok()
            .map(|s| s.effective_opt_u32("collab.longChainTurns", None))
            .unwrap_or(Some(50));
        let Some(t) = threshold else {
            return Ok(Vec::new());
        };
        let t = i64::from(t.clamp(10, 500));
        Ok(rows
            .into_iter()
            .filter(|(_, _, turns)| *turns == t || (*turns >= t && *turns % (2 * t) == 0))
            .collect())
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
        let Some((root, project, rate)) = sqlx::query_as::<_, (String, String, Option<i64>)>(concat!(
            "SELECT o.root_causal_id, p.id, p.agent_turns_per_minute
             FROM operations o JOIN causal_roots c ON c.root_id = o.root_causal_id
             JOIN seat_instances s ON s.seat_id = o.seat_id JOIN projects p ON p.id = s.project_id
             WHERE o.op_id = ? AND o.seat_id = ? AND o.state = 'dispatching' AND o.daemon_epoch = ?
               AND (NOT ? OR (",
            chain_not_stopped_sql!("c"),
            " AND p.agent_wakes = 1 AND p.orphaned_at IS NULL
                 AND (NULLIF(p.repo_path, '') IS NULL OR NULLIF(p.repo_trust_hash, '') IS NOT NULL)
                 AND s.autonomy_mode != 'silent' AND s.lifecycle_state = 'active'
                 AND s.user_paused = 0 AND s.user_asleep = 0
                 AND EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id
                      AND i.target_seat_id = s.seat_id AND i.state = 'pending' AND i.wait_reason != 'next_turn'
                      AND ",
            inbox_item_not_stopped_sql!("i", "c"),
            ")))",
        ))
        .bind(operation)
        .bind(seat)
        .bind(self.daemon_epoch)
        .bind(wake)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)? else {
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

    /// Admits a durable `scheduled_wake` using the same eligibility SQL and rate-limit bucket
    /// as `enqueue_inbox_wake`, with a fresh causal root per wake.
    pub async fn enqueue_scheduled_wake(
        &self,
        seat: &str,
        prompt: String,
        prompt_key: Option<crate::auto_wake::BuiltinWakePrompt>,
        summary: String,
        now: impl FnOnce() -> DateTime<Utc>,
        advance: &ScheduleAdvance,
    ) -> CoreResult<WakeAdmission> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let Some(row) = sqlx::query(concat!(
            "SELECT s.project_id, p.agent_turns_per_minute, s.model_slug, s.effort, s.auto_wake_config_json
             FROM seat_instances s
             JOIN projects p ON p.id = s.project_id
             WHERE s.seat_id = ? AND ",
            wake_eligible_seat_sql!(),
            " LIMIT 1",
        ))
        .bind(seat)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?
        else {
            return Ok(WakeAdmission::Unavailable);
        };
        // A wake rendered from a config that has since been turned off or replaced, or from a
        // due time that has since been recomputed, never queues.
        let config_json: Option<String> = row.get("auto_wake_config_json");
        if config_json != advance.expected_config_json || !auto_wake_enabled(config_json.as_deref())
        {
            return Ok(WakeAdmission::Unavailable);
        }
        let current_next: Option<i64> = sqlx::query_scalar(
            "SELECT next_scheduled_wake_ms FROM agent_delivery_seats WHERE seat_id = ?",
        )
        .bind(seat)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?
        .flatten();
        if current_next != advance.expected_next_ms {
            return Ok(WakeAdmission::Unavailable);
        }
        // Read the clock only now, with the write lock held and right before the deadline and
        // rate checks, so waiting for the lock never makes an expired cron retry look current.
        let now = now();
        let now_ms = now.timestamp_millis();
        if advance
            .retry_deadline_ms
            .is_some_and(|deadline| now_ms > deadline)
        {
            return Ok(WakeAdmission::Expired);
        }
        let project: String = row.get("project_id");
        if let Some(rate) = row.get::<Option<i64>, _>("agent_turns_per_minute") {
            let (_, _, next) = check_rate(&mut tx, &project, rate, now_ms).await?;
            if let Some(next) = next {
                return Ok(WakeAdmission::Rate(next));
            }
        }
        let root_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO causal_roots (root_id, created_at, created_at_ms, project_id, starter_kind, starter_seat_id, preview)
             VALUES (?, ?, ?, ?, 'system', ?, ?)",
        )
        .bind(&root_id)
        .bind(now.to_rfc3339())
        .bind(now_ms)
        .bind(&project)
        .bind(seat)
        .bind(&summary)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;

        let intent = super::operations::PersistedDispatchIntent {
            input: crate::commands::PromptInputEnvelope::LiteralPrompt {
                text: prompt,
                attributed_context: Vec::new(),
            },
            child_handle: None,
            relay_child_id: None,
            expected_turn_id: None,
            mentions: Vec::new(),
            wake_prompt_key: prompt_key,
            auto_wake_config: config_json,
        };
        let input_ref = serde_json::to_string(&intent)?;
        let op_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id,
                 target_thread_key, kind, state, daemon_epoch, input_ref, created_at, created_at_ms, project_id, requested_model, effort, causal_depth)
             VALUES (?, ?, 'system:scheduled_wake', ?, 'scheduled_wake', ?, 'lead', 'scheduled_wake', 'queued', ?, ?, ?, ?, ?, NULLIF(?, ''), ?, 0)",
        )
        .bind(&op_id)
        .bind(seat)
        .bind(&op_id)
        .bind(&root_id)
        .bind(self.daemon_epoch)
        .bind(&input_ref)
        .bind(now.to_rfc3339())
        .bind(now_ms)
        .bind(&project)
        .bind(row.get::<&str, _>("model_slug"))
        .bind(row.get::<Option<&str>, _>("effort"))
        .execute(&mut *tx)
        .await
        .map_err(storage)?;

        sqlx::query(
            "INSERT INTO agent_delivery_seats (seat_id, last_wake_ms, next_scheduled_wake_ms, last_cron_occurrence_ms)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (seat_id) DO UPDATE SET
               last_wake_ms = excluded.last_wake_ms,
               next_scheduled_wake_ms = excluded.next_scheduled_wake_ms,
               last_skip_reason = NULL,
               last_cron_occurrence_ms = COALESCE(excluded.last_cron_occurrence_ms, agent_delivery_seats.last_cron_occurrence_ms)",
        )
        .bind(seat)
        .bind(now_ms)
        .bind(advance.next_ms)
        .bind(advance.cron_occurrence_ms)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;

        tx.commit().await.map_err(storage)?;
        Ok(WakeAdmission::Queued)
    }

    /// Atomically validates eligibility, spends one rate-limit token if applicable, and claims any
    /// pending inbox items for a `scheduled_wake` operation. Returns `Ok(None)` if the wake is no
    /// longer eligible or rate-limited; returns `Ok(Some(items))` (possibly empty) when ready.
    pub async fn claim_scheduled_wake_turn(
        &self,
        seat: &str,
        operation: &str,
        now: DateTime<Utc>,
    ) -> CoreResult<Option<Vec<InboxItem>>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let row: Option<(String, Option<i64>, Option<String>, Option<String>)> = sqlx::query_as(concat!(
            "SELECT p.id, p.agent_turns_per_minute, s.auto_wake_config_json, o.input_ref
             FROM operations o
             JOIN causal_roots c ON c.root_id = o.root_causal_id
             JOIN seat_instances s ON s.seat_id = o.seat_id
             JOIN projects p ON p.id = s.project_id
             WHERE o.op_id = ? AND o.seat_id = ? AND o.kind = 'scheduled_wake'
               AND o.state = 'dispatching' AND o.daemon_epoch = ?
               AND ",
            chain_not_stopped_sql!("c"),
            " AND p.agent_wakes = 1 AND p.orphaned_at IS NULL
               AND (NULLIF(p.repo_path, '') IS NULL OR NULLIF(p.repo_trust_hash, '') IS NOT NULL)
               AND s.autonomy_mode != 'silent' AND s.lifecycle_state = 'active'
               AND s.user_paused = 0 AND s.user_asleep = 0",
        ))
        .bind(operation)
        .bind(seat)
        .bind(self.daemon_epoch)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?;
        let Some((project, rate, auto_wake, input_ref)) = row else {
            return Ok(None);
        };
        // Revalidate at claim time: a wake whose seat config was turned off or replaced since it
        // was queued never runs, so its prompt is not sent and no rate credit or inbox item is spent.
        let queued_config = input_ref
            .as_deref()
            .and_then(|raw| {
                serde_json::from_str::<super::operations::PersistedDispatchIntent>(raw).ok()
            })
            .and_then(|intent| intent.auto_wake_config);
        if queued_config.is_none()
            || queued_config != auto_wake
            || !auto_wake_enabled(auto_wake.as_deref())
        {
            return Ok(None);
        }
        if let Some(rate) = rate {
            let (credit, saved_ms, next) =
                check_rate(&mut tx, &project, rate, now.timestamp_millis()).await?;
            if next.is_some() {
                return Ok(None);
            }
            sqlx::query(
                "INSERT INTO project_wake_buckets (project_id, credit, updated_ms) VALUES (?, ?, ?)
                 ON CONFLICT (project_id) DO UPDATE SET credit = excluded.credit, updated_ms = excluded.updated_ms",
            )
            .bind(&project)
            .bind(credit - CREDIT_PER_TURN)
            .bind(saved_ms)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        }
        let items = deliver(&mut tx, seat, operation, now, InboxState::InNextTurn, None).await?;
        tx.commit().await.map_err(storage)?;
        Ok(Some(items))
    }

    /// Fast check to skip full sweep queries when no seat has auto-wake turned on.
    pub async fn has_any_auto_wake_configured(&self) -> CoreResult<bool> {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM seat_instances
                 WHERE CASE WHEN json_valid(auto_wake_config_json)
                            THEN COALESCE(json_extract(auto_wake_config_json, '$.enabled'), 1) != 0
                            ELSE 0 END)",
        )
        .fetch_one(&self.pool)
        .await
        .map_err(storage)
    }

    pub async fn list_scheduled_wake_records(&self) -> CoreResult<Vec<ScheduledWakeRecord>> {
        let rows = sqlx::query(
            "SELECT s.seat_id, s.project_id,
                    d.next_scheduled_wake_ms, d.last_scheduled_wake_ms, d.last_turn_tree_token,
                    d.last_skip_reason, d.last_cron_occurrence_ms, s.auto_wake_config_json,
                    s.lifecycle_state, s.autonomy_mode, s.user_paused, s.user_asleep,
                    p.agent_wakes, p.orphaned_at IS NOT NULL AS project_orphaned,
                    p.repo_path, p.repo_trust_hash,
                    (SELECT MAX(o.terminal_at_ms) FROM operations o
                     WHERE o.seat_id = s.seat_id AND o.terminal_at_ms IS NOT NULL
                       AND (o.state = 'completed' OR o.started_at_ms IS NOT NULL OR o.harness_turn_id IS NOT NULL)) AS last_turn_end_ms,
                    p.created_at_ms AS project_created_at_ms,
                    EXISTS (SELECT 1 FROM operations o WHERE o.seat_id = s.seat_id
                      AND (o.state IN ('queued', 'dispatching', 'accepted', 'cancelling')
                        OR (o.state = 'indeterminate' AND o.process_ended = 0))) AS busy
             FROM seat_instances s
             JOIN projects p ON p.id = s.project_id
             LEFT JOIN agent_delivery_seats d ON d.seat_id = s.seat_id
             ORDER BY s.rowid",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        Ok(rows
            .into_iter()
            .map(|row| ScheduledWakeRecord {
                seat_id: row.get("seat_id"),
                project_id: row.get("project_id"),
                next_scheduled_wake_ms: row.get("next_scheduled_wake_ms"),
                last_scheduled_wake_ms: row.get("last_scheduled_wake_ms"),
                last_turn_tree_token: row.get("last_turn_tree_token"),
                last_skip_reason: row.get("last_skip_reason"),
                last_turn_end_ms: row.get("last_turn_end_ms"),
                project_created_at_ms: row.get("project_created_at_ms"),
                busy: row.get::<i64, _>("busy") != 0,
                last_cron_occurrence_ms: row.get("last_cron_occurrence_ms"),
                auto_wake_config_json: row.get("auto_wake_config_json"),
                lifecycle_state: row.get("lifecycle_state"),
                autonomy_mode: row.get("autonomy_mode"),
                user_paused: row.get::<i64, _>("user_paused") != 0,
                user_asleep: row.get::<i64, _>("user_asleep") != 0,
                project_agent_wakes: row.get::<i64, _>("agent_wakes") != 0,
                project_orphaned: row.get::<i64, _>("project_orphaned") != 0,
                project_repo_path: row.get("repo_path"),
                project_repo_trust_hash: row.get("repo_trust_hash"),
            })
            .collect())
    }

    pub async fn get_scheduled_wake_record(
        &self,
        seat_id: &str,
    ) -> CoreResult<Option<ScheduledWakeRecord>> {
        let row = sqlx::query(
            "SELECT s.seat_id, s.project_id,
                    d.next_scheduled_wake_ms, d.last_scheduled_wake_ms, d.last_turn_tree_token,
                    d.last_skip_reason, d.last_cron_occurrence_ms, s.auto_wake_config_json,
                    s.lifecycle_state, s.autonomy_mode, s.user_paused, s.user_asleep,
                    p.agent_wakes, p.orphaned_at IS NOT NULL AS project_orphaned,
                    p.repo_path, p.repo_trust_hash,
                    (SELECT MAX(o.terminal_at_ms) FROM operations o
                     WHERE o.seat_id = s.seat_id AND o.terminal_at_ms IS NOT NULL
                       AND (o.state = 'completed' OR o.started_at_ms IS NOT NULL OR o.harness_turn_id IS NOT NULL)) AS last_turn_end_ms,
                    p.created_at_ms AS project_created_at_ms,
                    EXISTS (SELECT 1 FROM operations o WHERE o.seat_id = s.seat_id
                      AND (o.state IN ('queued', 'dispatching', 'accepted', 'cancelling')
                        OR (o.state = 'indeterminate' AND o.process_ended = 0))) AS busy
             FROM seat_instances s
             JOIN projects p ON p.id = s.project_id
             LEFT JOIN agent_delivery_seats d ON d.seat_id = s.seat_id
             WHERE s.seat_id = ?",
        )
        .bind(seat_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage)?;
        Ok(row.map(|row| ScheduledWakeRecord {
            seat_id: row.get("seat_id"),
            project_id: row.get("project_id"),
            next_scheduled_wake_ms: row.get("next_scheduled_wake_ms"),
            last_scheduled_wake_ms: row.get("last_scheduled_wake_ms"),
            last_turn_tree_token: row.get("last_turn_tree_token"),
            last_skip_reason: row.get("last_skip_reason"),
            last_turn_end_ms: row.get("last_turn_end_ms"),
            project_created_at_ms: row.get("project_created_at_ms"),
            busy: row.get::<i64, _>("busy") != 0,
            last_cron_occurrence_ms: row.get("last_cron_occurrence_ms"),
            auto_wake_config_json: row.get("auto_wake_config_json"),
            lifecycle_state: row.get("lifecycle_state"),
            autonomy_mode: row.get("autonomy_mode"),
            user_paused: row.get::<i64, _>("user_paused") != 0,
            user_asleep: row.get::<i64, _>("user_asleep") != 0,
            project_agent_wakes: row.get::<i64, _>("agent_wakes") != 0,
            project_orphaned: row.get::<i64, _>("project_orphaned") != 0,
            project_repo_path: row.get("repo_path"),
            project_repo_trust_hash: row.get("repo_trust_hash"),
        }))
    }

    pub async fn set_seat_scheduled_wake(
        &self,
        seat_id: &str,
        next_ms: Option<i64>,
        last_ms: Option<i64>,
        update_last: bool,
    ) -> CoreResult<()> {
        if update_last {
            sqlx::query(
                "INSERT INTO agent_delivery_seats (seat_id, next_scheduled_wake_ms, last_scheduled_wake_ms)
                 VALUES (?, ?, ?)
                 ON CONFLICT (seat_id) DO UPDATE SET
                   next_scheduled_wake_ms = excluded.next_scheduled_wake_ms,
                   last_scheduled_wake_ms = excluded.last_scheduled_wake_ms",
            )
            .bind(seat_id)
            .bind(next_ms)
            .bind(last_ms)
            .execute(&self.pool)
            .await
            .map_err(storage)?;
        } else {
            sqlx::query(
                "INSERT INTO agent_delivery_seats (seat_id, next_scheduled_wake_ms)
                 VALUES (?, ?)
                 ON CONFLICT (seat_id) DO UPDATE SET
                   next_scheduled_wake_ms = excluded.next_scheduled_wake_ms",
            )
            .bind(seat_id)
            .bind(next_ms)
            .execute(&self.pool)
            .await
            .map_err(storage)?;
        }
        Ok(())
    }

    pub async fn set_seat_scheduled_wake_skip_reason(
        &self,
        seat_id: &str,
        reason: Option<&str>,
    ) -> CoreResult<()> {
        sqlx::query(
            "INSERT INTO agent_delivery_seats (seat_id, last_skip_reason)
             VALUES (?, ?)
             ON CONFLICT (seat_id) DO UPDATE SET last_skip_reason = excluded.last_skip_reason",
        )
        .bind(seat_id)
        .bind(reason)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(())
    }

    /// Applies a scheduler decision (see [`ScheduleAdvance`]) in one statement: the new due time,
    /// the consumed cron occurrence, and for skips the skip time and reason. Returns `false`, with
    /// nothing written, when the seat's config text or due time no longer match what the decision
    /// read.
    pub async fn apply_schedule_advance(
        &self,
        seat_id: &str,
        advance: &ScheduleAdvance,
        skipped_at_ms: Option<i64>,
        skip_reason: Option<Option<&str>>,
    ) -> CoreResult<bool> {
        // `None` keeps the stored skip reason, `Some(None)` clears it, `Some(Some(r))` sets it.
        let (write_reason, reason) = (skip_reason.is_some(), skip_reason.flatten());
        let result = sqlx::query(
            "INSERT INTO agent_delivery_seats
                 (seat_id, next_scheduled_wake_ms, last_cron_occurrence_ms, last_scheduled_wake_ms, last_skip_reason)
             SELECT ?1, ?2, ?3, ?4, ?5
             WHERE EXISTS (SELECT 1 FROM seat_instances s
                           WHERE s.seat_id = ?1 AND s.auto_wake_config_json IS ?6)
               AND (SELECT d.next_scheduled_wake_ms FROM agent_delivery_seats d WHERE d.seat_id = ?1) IS ?7
             ON CONFLICT (seat_id) DO UPDATE SET
               next_scheduled_wake_ms = excluded.next_scheduled_wake_ms,
               last_cron_occurrence_ms = COALESCE(excluded.last_cron_occurrence_ms, agent_delivery_seats.last_cron_occurrence_ms),
               last_scheduled_wake_ms = COALESCE(excluded.last_scheduled_wake_ms, agent_delivery_seats.last_scheduled_wake_ms),
               last_skip_reason = CASE WHEN ?8 THEN excluded.last_skip_reason
                                       ELSE agent_delivery_seats.last_skip_reason END",
        )
        .bind(seat_id)
        .bind(advance.next_ms)
        .bind(advance.cron_occurrence_ms)
        .bind(skipped_at_ms)
        .bind(reason)
        .bind(advance.expected_config_json.as_deref())
        .bind(advance.expected_next_ms)
        .bind(write_reason)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(result.rows_affected() > 0)
    }

    /// Clears a due time because the seat may not wake. Like [`Self::apply_schedule_advance`] it
    /// requires the config text and due time the decision read; it also rechecks in SQL that the
    /// seat still may not wake, so a stale snapshot cannot clear a schedule that has since become
    /// eligible. `config_off` is bound by the config text. `untrusted_with` carries the project's
    /// repo path and trust hash the caller judged untrusted; it only counts while the project
    /// still has exactly those values.
    pub async fn clear_ineligible_schedule(
        &self,
        seat_id: &str,
        expected_config_json: Option<&str>,
        expected_next_ms: Option<i64>,
        config_off: bool,
        untrusted_with: Option<(Option<&str>, Option<&str>)>,
    ) -> CoreResult<bool> {
        let (repo_path, repo_trust_hash) = untrusted_with.unwrap_or_default();
        let result = sqlx::query(
            "UPDATE agent_delivery_seats SET next_scheduled_wake_ms = NULL, last_skip_reason = NULL
             WHERE seat_id = ?1 AND next_scheduled_wake_ms IS ?2
               AND EXISTS (SELECT 1 FROM seat_instances s JOIN projects p ON p.id = s.project_id
                           WHERE s.seat_id = ?1 AND s.auto_wake_config_json IS ?3
                             AND (?4 OR (?5 AND p.repo_path IS ?6 AND p.repo_trust_hash IS ?7)
                                  OR NOT (s.lifecycle_state = 'active'
                                  AND s.autonomy_mode != 'silent' AND s.user_paused = 0
                                  AND s.user_asleep = 0 AND p.agent_wakes = 1
                                  AND p.orphaned_at IS NULL)))",
        )
        .bind(seat_id)
        .bind(expected_next_ms)
        .bind(expected_config_json)
        .bind(config_off)
        .bind(untrusted_with.is_some())
        .bind(repo_path)
        .bind(repo_trust_hash)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(result.rows_affected() > 0)
    }

    /// Clears the skip reason unless it marks a pending retry (`rate`, `cli_not_ready`,
    /// `cli_limit`, see [`crate::auto_wake::AUTO_WAKE_RETRY_SKIP_REASONS`]), in one statement so a
    /// retry recorded concurrently is never wiped.
    pub async fn clear_non_retry_skip_reason(&self, seat_id: &str) -> CoreResult<()> {
        sqlx::query(
            "UPDATE agent_delivery_seats SET last_skip_reason = NULL
             WHERE seat_id = ? AND last_skip_reason IS NOT NULL
               AND last_skip_reason NOT IN ('rate', 'cli_not_ready', 'cli_limit')",
        )
        .bind(seat_id)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(())
    }

    pub async fn note_seat_scheduled_wake_started(
        &self,
        seat_id: &str,
        started_ms: i64,
    ) -> CoreResult<()> {
        sqlx::query(
            "INSERT INTO agent_delivery_seats (seat_id, last_scheduled_wake_ms, last_skip_reason)
             VALUES (?, ?, NULL)
             ON CONFLICT (seat_id) DO UPDATE SET
               last_scheduled_wake_ms = excluded.last_scheduled_wake_ms,
               last_skip_reason = NULL",
        )
        .bind(seat_id)
        .bind(started_ms)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(())
    }

    pub async fn set_seat_last_turn_tree_token(
        &self,
        seat_id: &str,
        token: Option<&str>,
    ) -> CoreResult<()> {
        sqlx::query(
            "INSERT INTO agent_delivery_seats (seat_id, last_turn_tree_token)
             VALUES (?, ?)
             ON CONFLICT (seat_id) DO UPDATE SET last_turn_tree_token = excluded.last_turn_tree_token",
        )
        .bind(seat_id)
        .bind(token)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(())
    }

    /// Daemon-only quietness check (no model call): returns `true` only when real non-scheduled-wake
    /// activity arrived after `since_ms` (user messages, board posts/tasks from non-scheduled turns,
    /// other agents' non-scheduled turns, or non-scheduled pending inbox items).
    pub async fn project_has_activity_since(
        &self,
        project_id: &str,
        seat_id: &str,
        since_ms: i64,
    ) -> CoreResult<bool> {
        let active: bool = sqlx::query_scalar(
            "SELECT
                EXISTS (
                    SELECT 1 FROM whiteboard_posts wp
                    LEFT JOIN causal_roots c ON c.root_id = wp.root_causal_id
                    WHERE wp.project_id = ?1 AND wp.created_at_ms > ?3 AND wp.notice_kind IS NULL
                      AND (wp.author_seat_id IS NULL OR wp.author_seat_id != ?2)
                      AND (c.root_id IS NULL OR c.starter_kind != 'system')
                )
             OR EXISTS (
                    SELECT 1 FROM whiteboard_tasks wt
                    LEFT JOIN causal_roots c ON c.root_id = wt.last_root_causal_id
                    WHERE wt.project_id = ?1 AND wt.updated_at_ms > ?3
                      AND (c.root_id IS NULL OR c.starter_kind != 'system')
                )
             OR EXISTS (
                    SELECT 1 FROM operations o
                    LEFT JOIN causal_roots c ON c.root_id = o.root_causal_id
                    WHERE o.project_id = ?1 AND o.seat_id != ?2
                      AND o.kind != 'scheduled_wake'
                      AND (c.root_id IS NULL OR c.starter_kind != 'system')
                      AND o.state IN ('accepted', 'completed')
                      AND COALESCE(o.terminal_at_ms, o.started_at_ms, o.created_at_ms) > ?3
                )
             OR EXISTS (
                    SELECT 1 FROM messages m
                    JOIN seat_instances s ON s.seat_id = m.seat_id
                    WHERE s.project_id = ?1 AND m.role = 'user' AND m.created_at_ms > ?3
                )
             OR EXISTS (
                    SELECT 1 FROM agent_inbox i
                    JOIN causal_roots c ON c.root_id = i.root_id
                    WHERE i.target_seat_id = ?2 AND i.state = 'pending'
                      AND c.starter_kind != 'system'
                )",
        )
        .bind(project_id)
        .bind(seat_id)
        .bind(since_ms)
        .fetch_one(&self.pool)
        .await
        .map_err(storage)?;
        Ok(active)
    }

    /// Drops queued `scheduled_wake` operations (e.g. on daemon start or OS sleep resume so
    /// missed wakes never replay as a backlog).
    pub async fn cancel_queued_scheduled_wakes(
        &self,
        seat_id: Option<&str>,
        now: DateTime<Utc>,
    ) -> CoreResult<u64> {
        let now_str = now.to_rfc3339();
        let now_ms = now.timestamp_millis();
        let res = if let Some(seat_id) = seat_id {
            sqlx::query(
                "UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ?
                 WHERE state = 'queued' AND kind = 'scheduled_wake' AND seat_id = ?",
            )
            .bind(&now_str)
            .bind(now_ms)
            .bind(seat_id)
            .execute(&self.pool)
            .await
            .map_err(storage)?
        } else {
            sqlx::query(
                "UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ?
                 WHERE state = 'queued' AND kind = 'scheduled_wake'",
            )
            .bind(&now_str)
            .bind(now_ms)
            .execute(&self.pool)
            .await
            .map_err(storage)?
        };
        Ok(res.rows_affected())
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
        let delay = i64::from(window.debounce_seconds.min(MAX_PROJECT_WAKE_DEBOUNCE_SECONDS)) * 1000;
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
                update_exchange_cards(&mut tx, &item.id, None).await?;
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
            let ids = sqlx::query_scalar::<_, String>(
                "UPDATE agent_inbox SET state = 'read_on_board', delivered_at_ms = ?
                 WHERE target_seat_id = ? AND post_id = ? AND state = 'pending' RETURNING id",
            )
            .bind(now_ms)
            .bind(seat)
            .bind(&post.post_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(storage)?;
            for id in ids {
                update_exchange_cards(conn, &id, Some(timestamp(now_ms)?)).await?;
            }
        }
        Ok(())
    }

    /// Messages that wait for the seat's turn to end, which the agent may read before.
    pub(super) async fn count_waiting_messages(
        conn: &mut SqliteConnection,
        seat: &str,
    ) -> CoreResult<i64> {
        sqlx::query_scalar(concat!(
            "SELECT COUNT(*) FROM agent_inbox i JOIN causal_roots c ON c.root_id = i.root_id
             JOIN seat_instances s ON s.seat_id = i.target_seat_id AND s.project_id = c.project_id
             WHERE i.target_seat_id = ? AND i.state = 'pending' AND i.wait_reason != 'next_turn'
               AND ",
            inbox_item_not_stopped_sql!("i", "c"),
        ))
        .bind(seat)
        .fetch_one(conn)
        .await
        .map_err(storage)
    }

    /// The waiting messages, oldest first, at most one delivery's worth. `mark_read` delivers
    /// them, so they do not arrive again after the turn.
    pub(super) async fn read_waiting_messages(
        conn: &mut SqliteConnection,
        seat: &str,
        mark_read: bool,
        now: DateTime<Utc>,
    ) -> CoreResult<Vec<InboxItem>> {
        let mut items = waiting_items(conn, seat, Waiting::Readable, None).await?;
        if mark_read {
            for item in &mut items {
                mark_delivered(conn, item, None, now, InboxState::ReadOnBoard).await?;
            }
        }
        Ok(items)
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
        let rows = sqlx::query(concat!(
            "SELECT c.* FROM causal_roots c
             WHERE c.project_id IS NOT NULL AND (? IS NULL OR c.project_id = ?)
               AND (? IS NULL OR c.project_id IN (SELECT value FROM json_each(?)))
               AND (c.activity_ms, c.root_id) < (?, ?)
               AND (c.turns > 0
                    OR EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id AND i.state = 'pending')
                    OR ",
            root_delivered_running_sql!("c.root_id"),
            " OR EXISTS (SELECT 1 FROM causal_roots b WHERE b.origin_root_id = c.root_id
                        AND (b.turns > 0 OR EXISTS (SELECT 1 FROM agent_inbox bi WHERE bi.root_id = b.root_id AND bi.state = 'pending')))
                    OR ",
            bridge_running_sql!("c.root_id"),
            ")
               AND (NOT ? OR (",
            chain_not_stopped_sql!("c"),
            " AND (
                  EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id AND i.state = 'pending' AND ",
            inbox_item_not_stopped_sql!("i", "c"),
            ")
                  OR ",
            root_running_sql!("c.root_id"),
            " OR ",
            bridge_waiting_sql!("c.root_id"),
            " OR ",
            bridge_running_sql!("c.root_id"),
            "
               )))
             ORDER BY c.activity_ms DESC, c.root_id DESC LIMIT ?",
        )).bind(&query.project_id).bind(&query.project_id)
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
        let project: String = sqlx::query_scalar(concat!(
            "SELECT project_id FROM causal_roots c WHERE root_id = ? AND project_id IS NOT NULL AND
             (turns > 0 OR stopped_at_ms IS NOT NULL
              OR EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id AND i.state = 'pending')
              OR ",
            root_delivered_running_sql!("c.root_id"),
            " OR EXISTS (SELECT 1 FROM causal_roots b WHERE b.origin_root_id = c.root_id))",
        )).bind(root).fetch_optional(&mut *tx).await.map_err(storage)?
         .ok_or_else(|| CoreError::NotFound("causal chain".into()))?;
        let principal = current_chain_principal(&mut tx, principal).await?;
        require_chain_stop(&mut tx, &principal, Some(&project)).await?;
        let (projects, _) = principal.resource_scopes();
        stop_roots(
            &mut tx,
            &[root.to_string()],
            projects.as_deref(),
            now.timestamp_millis(),
        )
        .await?;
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
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let ids: Vec<String> = sqlx::query_scalar(concat!(
            "SELECT root_id FROM causal_roots c WHERE project_id IS NOT NULL AND (? IS NULL OR project_id = ?)
             AND (? IS NULL OR project_id IN (SELECT value FROM json_each(?)))
             AND ",
            chain_not_stopped_sql!("c"),
            " AND (turns > 0
                OR EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id AND i.state = 'pending')
                OR ",
            root_delivered_running_sql!("c.root_id"),
            " OR EXISTS (SELECT 1 FROM causal_roots b WHERE b.origin_root_id = c.root_id))
             AND (EXISTS (SELECT 1 FROM agent_inbox i WHERE i.root_id = c.root_id AND i.state = 'pending' AND ",
            inbox_item_not_stopped_sql!("i", "c"),
            ")
                OR ",
            root_running_sql!("c.root_id"),
            " OR ",
            bridge_waiting_sql!("c.root_id"),
            " OR ",
            bridge_running_sql!("c.root_id"),
            ")",
        )).bind(project).bind(project).bind(&allowed).bind(&allowed).fetch_all(&mut *tx).await.map_err(storage)?;
        stop_roots(
            &mut tx,
            &ids,
            projects.as_deref(),
            now.timestamp_millis(),
        )
        .await?;
        tx.commit().await.map_err(storage)?;
        Ok(ids.len())
    }

    async fn inbox_has_updates(&self, query: &'static str) -> CoreResult<bool> {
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
        let mut seen = std::collections::HashSet::with_capacity(rows.len());
        let mut extra_root_ids = Vec::new();
        let mut changes = Vec::new();
        for row in &rows {
            let root_id: String = row.get("root_id");
            seen.insert(root_id.clone());
            if let Some(origin_id) = row.get::<Option<String>, _>("origin_root_id") {
                extra_root_ids.push(origin_id);
            }
            // When an unrelated root U finishes or transitions, any chain B whose message was
            // steered/merged into U's operation (plus B's cross-project origin A) must re-emit.
            let carried: Vec<(String, Option<String>)> = sqlx::query_as(
                "SELECT DISTINCT b.root_id, b.origin_root_id
                 FROM operations o
                 JOIN agent_inbox i ON i.delivered_op_id = o.op_id
                   AND i.state IN ('woke', 'steered', 'in_next_turn')
                 JOIN causal_roots b ON b.root_id = i.root_id
                 WHERE o.root_causal_id = ? AND b.root_id != o.root_causal_id",
            )
            .bind(&root_id)
            .fetch_all(&mut *tx)
            .await
            .map_err(storage)?;
            for (carried_root, carried_origin) in carried {
                extra_root_ids.push(carried_root);
                if let Some(origin_id) = carried_origin {
                    extra_root_ids.push(origin_id);
                }
            }
            changes.push(chain_from_row(&mut tx, row).await?);
        }
        // Re-emit origin roots (and carried bridge roots) whenever a bridge or host operation
        // transitions so every project's UI stays live.
        for extra_id in extra_root_ids {
            if !seen.insert(extra_id.clone()) {
                continue;
            }
            if let Some(extra_row) = sqlx::query(
                "SELECT * FROM causal_roots WHERE root_id = ? AND project_id IS NOT NULL",
            )
            .bind(&extra_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(storage)?
            {
                changes.push(chain_from_row(&mut tx, &extra_row).await?);
            }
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
    let which = if state == InboxState::Steered {
        Waiting::Steerable
    } else {
        Waiting::All
    };
    let mut items = waiting_items(conn, seat, which, preferred_root).await?;
    for item in &mut items {
        mark_delivered(conn, item, Some(op), now, state).await?;
    }
    Ok(items)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Waiting {
    All,
    /// What may join the running turn: no `notify`, and nothing from a stopped conversation.
    Steerable,
    /// What the agent may read itself during its turn: nothing from a stopped conversation.
    Readable,
}

/// The messages waiting for a seat, oldest first, at most one delivery's worth.
async fn waiting_items(
    conn: &mut SqliteConnection,
    seat: &str,
    which: Waiting,
    preferred_root: Option<&str>,
) -> CoreResult<Vec<InboxItem>> {
    let batch_size = super::devices::load_guild_settings_from(&mut *conn)
        .await
        .ok()
        .map(|s| i64::from(s.effective_u32("collab.batchSize", None).clamp(1, 50)))
        .unwrap_or(DELIVERY_ITEMS);
    let rows = sqlx::query(concat!(
        "SELECT i.id, i.target_seat_id, i.from_seat_id, i.from_user,
                COALESCE(sender.display_name, i.sender_name) AS sender_name,
                i.kind, i.text, i.post_id, i.root_id, i.depth, i.created_at_ms,
                i.state, i.delivered_at_ms, i.delivered_op_id, i.drop_reason
         FROM agent_inbox i JOIN causal_roots c ON c.root_id = i.root_id
         JOIN seat_instances s ON s.seat_id = i.target_seat_id AND s.project_id = c.project_id
         LEFT JOIN seat_instances sender ON sender.seat_id = i.from_seat_id
         WHERE i.target_seat_id = ?1 AND i.state = 'pending'
           AND (?2 OR (i.wait_reason != 'next_turn'
             AND (?3 OR (i.kind != 'notify' AND i.steer_rejected = 0)) AND ",
        inbox_item_not_stopped_sql!("i", "c"),
        "))
         ORDER BY (i.root_id IS ?4) DESC, i.created_at_ms, i.rowid LIMIT ?5",
    ))
    .bind(seat)
    .bind(which == Waiting::All)
    .bind(which == Waiting::Readable)
    .bind(preferred_root)
    .bind(batch_size)
    .fetch_all(&mut *conn)
    .await
    .map_err(storage)?;
    let mut chars = 0;
    let mut items = Vec::new();
    for row in rows {
        let item = inbox_item(&row)?;
        chars += item.text.chars().count();
        if chars > DELIVERY_CHARS {
            break;
        }
        items.push(item);
    }
    Ok(items)
}

async fn mark_delivered(
    conn: &mut SqliteConnection,
    item: &mut InboxItem,
    op: Option<&str>,
    now: DateTime<Utc>,
    state: InboxState,
) -> CoreResult<()> {
    sqlx::query("UPDATE agent_inbox SET state = ?, delivered_op_id = ?, delivered_at_ms = ? WHERE id = ?")
        .bind(enum_str(&state)?)
        .bind(op)
        .bind(now.timestamp_millis())
        .bind(&item.id)
        .execute(&mut *conn)
        .await
        .map_err(storage)?;
    update_exchange_cards(conn, &item.id, Some(now)).await?;
    item.state = state;
    item.delivered_op_id = op.map(str::to_owned);
    item.delivered_at = Some(now);
    Ok(())
}

// Keep the sent copy beside its tool call. Only the receiving timeline advances
// to the point of delivery. Both copies must supersede any earlier live echo.
async fn update_exchange_cards(
    conn: &mut SqliteConnection,
    id: &str,
    delivered: Option<DateTime<Utc>>,
) -> CoreResult<()> {
    let incoming = format!("xchg:{id}:from");
    if let Some(at) = delivered {
        super::chat::reposition_chat_entry_tx(conn, &incoming, at).await?;
    }
    // Repositioning already advanced the incoming copy. The sent copy keeps
    // its sequence, so its timestamp must advance even within a clock tick.
    let rows = sqlx::query("SELECT id, updated_at FROM chat_entries WHERE id = ? OR id = ?")
        .bind(format!("xchg:{id}:to"))
        .bind(delivered.is_none().then_some(incoming))
        .fetch_all(&mut *conn)
        .await
        .map_err(storage)?;
    for row in rows {
        let prev = super::parse_rfc3339(row.get("updated_at"))?;
        let updated = Utc::now().max(prev + chrono::Duration::microseconds(1));
        sqlx::query("UPDATE chat_entries SET updated_at = ? WHERE id = ?")
            .bind(updated.to_rfc3339())
            .bind(row.get::<&str, _>("id"))
            .execute(&mut *conn)
            .await
            .map_err(storage)?;
    }
    Ok(())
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

async fn stop_roots(
    conn: &mut SqliteConnection,
    ids: &[String],
    allowed_projects: Option<&[String]>,
    now: i64,
) -> CoreResult<()> {
    let allowed_json = allowed_projects.map(serde_json::to_string).transpose()?;
    for root in ids {
        sqlx::query(
            "UPDATE causal_roots SET stopped_at_ms = ?, activity_ms = MAX(activity_ms, ?), revision = revision + 1
             WHERE root_id = ? AND stopped_at_ms IS NULL",
        ).bind(now).bind(now).bind(root).execute(&mut *conn).await.map_err(storage)?;
        sqlx::query(
            "UPDATE agent_inbox SET wait_reason = 'next_turn', next_start_ms = NULL, drop_reason = 'chain_stopped'
             WHERE root_id = ? AND state = 'pending'",
        ).bind(root).execute(&mut *conn).await.map_err(storage)?;
        // Park & announce cross-project bridge roots only within projects this principal may write;
        // projects outside caller scope are never mutated while wake/steer/read queries honor origin.stopped_at_ms.
        let bridge_roots: Vec<String> = sqlx::query_scalar(
            "SELECT root_id FROM causal_roots
             WHERE origin_root_id = ?
               AND (? IS NULL OR project_id IN (SELECT value FROM json_each(?)))",
        )
        .bind(root)
        .bind(&allowed_json)
        .bind(&allowed_json)
        .fetch_all(&mut *conn)
        .await
        .map_err(storage)?;
        for bridge in bridge_roots {
            sqlx::query(
                "UPDATE causal_roots SET activity_ms = MAX(activity_ms, ?), revision = revision + 1
                 WHERE root_id = ?",
            )
            .bind(now)
            .bind(&bridge)
            .execute(&mut *conn)
            .await
            .map_err(storage)?;
            sqlx::query(
                "UPDATE agent_inbox SET wait_reason = 'next_turn', next_start_ms = NULL, drop_reason = 'chain_stopped'
                 WHERE root_id = ? AND state = 'pending'",
            )
            .bind(&bridge)
            .execute(&mut *conn)
            .await
            .map_err(storage)?;
        }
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
    let rows = sqlx::query(concat!(
        "SELECT i.target_seat_id, COUNT(*) AS items,
                CASE WHEN MIN(CASE WHEN i.wait_reason != 'next_turn' AND ",
        inbox_item_not_stopped_sql!("i", "c"),
        " THEN 0 ELSE 1 END) = 1 THEN 'next_turn'
                     ELSE MIN(CASE WHEN i.wait_reason != 'next_turn' AND ",
        inbox_item_not_stopped_sql!("i", "c"),
        " THEN i.wait_reason END) END AS wait_reason,
                MIN(CASE WHEN i.wait_reason != 'next_turn' AND ",
        inbox_item_not_stopped_sql!("i", "c"),
        " THEN i.next_start_ms END) AS next_start_ms
         FROM agent_inbox i
         JOIN causal_roots c ON c.root_id = i.root_id
         WHERE i.root_id = ? AND i.state = 'pending'
         GROUP BY i.target_seat_id ORDER BY MIN(i.created_at_ms), i.target_seat_id",
    ))
    .bind(root)
    .fetch_all(&mut *conn)
    .await
    .map_err(storage)?;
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
    let own_stopped_ms: Option<i64> = row.get("stopped_at_ms");
    let origin_root_id: Option<String> = row.get("origin_root_id");
    let origin_stopped_ms: Option<i64> = match origin_root_id.as_deref() {
        Some(origin_id) => sqlx::query_scalar(
            "SELECT stopped_at_ms FROM causal_roots WHERE root_id = ?",
        )
        .bind(origin_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(storage)?
        .flatten(),
        None => None,
    };
    let stopped_at = optional_timestamp(own_stopped_ms.or(origin_stopped_ms))?;
    // Summarize active cross-project bridge work onto the origin root's state WITHOUT
    // exposing the remote project's seat IDs, queue items, or message text.
    let bridge_running = if stopped_at.is_none() && running_seat_ids.is_empty() {
        sqlx::query_scalar::<_, bool>(concat!("SELECT ", bridge_running_sql!("?")))
            .bind(root)
            .fetch_one(&mut *conn)
            .await
            .map_err(storage)?
    } else {
        false
    };
    let bridge_waiting = if stopped_at.is_none()
        && running_seat_ids.is_empty()
        && !bridge_running
        && queue.is_empty()
    {
        sqlx::query_scalar::<_, bool>(concat!("SELECT ", bridge_waiting_sql!("?")))
            .bind(root)
            .fetch_one(&mut *conn)
            .await
            .map_err(storage)?
    } else {
        false
    };
    let state = if stopped_at.is_some() {
        ChainState::Stopped
    } else if !running_seat_ids.is_empty() || bridge_running {
        ChainState::Running
    } else if !queue.is_empty() || bridge_waiting {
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

/// Letters of scripts written without spaces between words (Han, kana, Thai and the like), after
/// which an `@` still starts a mention. Mirrors `NO_SPACE_SCRIPTS` in the web app's `mentions.ts`.
fn is_written_without_spaces(ch: char) -> bool {
    matches!(
        u32::from(ch),
        0x0E00..=0x0FFF // Thai, Lao, Tibetan
            | 0x1000..=0x109F // Myanmar
            | 0x1780..=0x17FF // Khmer
            | 0x1950..=0x19FF // Tai Le, New Tai Lue, Khmer symbols
            | 0x1A20..=0x1AAF // Tai Tham
            | 0x1B00..=0x1B7F // Balinese
            | 0x2E80..=0x2FDF // CJK radicals
            | 0x3005..=0x3007
            | 0x3021..=0x3029
            | 0x3038..=0x303B
            | 0x3040..=0x312F // Hiragana, Katakana, Bopomofo
            | 0x31A0..=0x31BF // Bopomofo extended
            | 0x31F0..=0x31FF // Katakana extensions
            | 0x3400..=0x4DBF // CJK extension A
            | 0x4E00..=0x9FFF // CJK unified ideographs
            | 0xA000..=0xA4CF // Yi
            | 0xA980..=0xA9FF // Javanese, Myanmar extended B
            | 0xAA60..=0xAADF // Myanmar extended A, Tai Viet
            | 0xF900..=0xFAFF // CJK compatibility ideographs
            | 0xFF66..=0xFF9F // halfwidth katakana
            | 0x1AFF0..=0x1B16F // kana supplement and extensions
            | 0x20000..=0x323AF // CJK extensions B and later
    )
}

/// End of the URL whose body starts at `from`. A `)` that closes a bracket opened before the URL
/// ends it.
fn url_end(text: &str, from: usize) -> usize {
    let mut depth = 0_i32;
    for (offset, ch) in text[from..].char_indices() {
        match ch {
            '<' | '>' | '"' | '\'' | '`' | '，' | '。' | '！' | '？' | '；' | '、' | '（'
            | '）' | '【' | '】' | '“' | '”' => return from + offset,
            '(' => depth += 1,
            ')' if depth == 0 => return from + offset,
            ')' => depth -= 1,
            _ if ch.is_whitespace() => return from + offset,
            _ => {}
        }
    }
    text.len()
}

/// The names written after each `@` that may start a mention: outside URLs, and not inside a word,
/// path, or address. The web app's `mentions.ts` follows the same rule for highlights, completion,
/// and rendered chips. Keep both sides and their shared test cases equal.
fn mention_tokens(text: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut at = 0;
    while let Some(found) = text[at..].find(['@', ':']) {
        let start = at + found;
        if let Some(url) = text[start..].strip_prefix("://") {
            at = url_end(text, text.len() - url.len());
            continue;
        }
        at = start + 1;
        if !text[start..].starts_with('@')
            || text[..start].chars().next_back().is_some_and(|ch| {
                matches!(ch, '_' | '/' | '\\' | '=' | '`' | '@')
                    || (ch.is_alphanumeric() && !is_written_without_spaces(ch))
            })
        {
            continue;
        }
        // The marks after `·` turn a longer word into something else: `@scope/name`, `@site.com`.
        let end = text[at..]
            .find(|ch: char| {
                !ch.is_alphanumeric() && !matches!(ch, '_' | '-' | '·' | '.' | '/' | '\\' | '=')
            })
            .map_or(text.len(), |len| at + len);
        let token = text[at..end].trim_end_matches(['.', '/']);
        if !token.is_empty() {
            tokens.push(token);
        }
    }
    tokens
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
    for token in mention_tokens(text) {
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
