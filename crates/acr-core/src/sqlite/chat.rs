//! Durable, scoped chat history. The index gives messages, tools and diffs one sequence.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::sqlite::SqliteRow;
use sqlx::{Row, SqliteConnection, SqlitePool};

use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{DaemonEpoch, MAX_SAFE_JS_INT};
use crate::policy::Principal;
use crate::redaction::{redact_sensitive_text, strip_bidi_overrides};
use crate::runtime::OperationState;

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

pub const CHAT_TEXT_BYTES: usize = 16 * 1024;
pub const CHAT_IDENTIFIER_BYTES: usize = 256;
pub const CHAT_THREAD_KEY_BYTES: usize = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatTurnStatus {
    Streaming,
    Completed,
    Failed,
    Interrupted,
    Indeterminate,
}

impl From<OperationState> for ChatTurnStatus {
    fn from(state: OperationState) -> Self {
        match state {
            OperationState::Completed => Self::Completed,
            OperationState::Failed => Self::Failed,
            OperationState::Interrupted => Self::Interrupted,
            OperationState::Indeterminate => Self::Indeterminate,
            _ => Self::Streaming,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatUserDelivery {
    Sending,
    Queued,
    Delivered,
    Canceled,
    Failed,
    Unknown,
}

impl ChatUserDelivery {
    fn from_operation(state: OperationState, has_started: bool) -> Self {
        match state {
            OperationState::Queued => Self::Queued,
            OperationState::Dispatching => Self::Sending,
            OperationState::Accepted | OperationState::Cancelling | OperationState::Completed => {
                Self::Delivered
            }
            OperationState::Interrupted => {
                if has_started {
                    Self::Delivered
                } else {
                    Self::Canceled
                }
            }
            OperationState::Failed => {
                if has_started {
                    Self::Delivered
                } else {
                    Self::Failed
                }
            }
            OperationState::Indeterminate => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ChatContent {
    User {
        text: String,
        client_request_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delivery: Option<ChatUserDelivery>,
    },
    Assistant {
        text: String,
        author_label: String,
    },
    ToolCall {
        tool_name: String,
        input: String,
        output: Option<String>,
        succeeded: Option<bool>,
        /// The harness's own tool category (ACP `kind`), kept in the entry's `author_label` column.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        category: Option<String>,
    },
    Diff {
        summary: String,
    },
    Plan {
        text: String,
    },
    /// Model reasoning, shown collapsed.
    Thinking {
        text: String,
    },
    /// A native turn phase such as context compaction or an API retry.
    Activity {
        activity: ChatActivityKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_attempts: Option<u32>,
    },
    /// The harness's own live summary of the running turn. Drives the live status line only.
    Status {
        text: String,
    },
    /// System marker for an automated scheduled check-in turn (never shown as a user message).
    ScheduledWake {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_key: Option<crate::auto_wake::BuiltinWakePrompt>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatActivityKind {
    Compacting,
    Compacted,
    Retrying,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatEntry {
    pub id: String,
    pub seq: i64,
    pub seat_id: String,
    pub project_id: String,
    pub thread_key: String,
    pub turn_id: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewound_at: Option<DateTime<Utc>>,
    pub turn_status: ChatTurnStatus,
    pub truncated: bool,
    #[serde(default)]
    pub attachments: Vec<crate::policy::PromptAttachment>,
    #[serde(flatten)]
    pub content: ChatContent,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatHistoryRequest {
    pub expected_daemon_epoch: DaemonEpoch,
    pub thread_key: Option<String>,
    pub before_seq: Option<i64>,
    pub limit: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatHistoryPage {
    pub daemon_epoch: DaemonEpoch,
    pub threads: Vec<ChatThreadPage>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatThreadPage {
    pub thread_key: String,
    pub entries: Vec<ChatEntry>,
    pub next_cursor: Option<i64>,
}

pub fn bounded_chat_text(raw: &str, limit: usize) -> (String, bool) {
    let mut end = raw.len().min(limit);
    while !raw.is_char_boundary(end) {
        end -= 1;
    }
    // Drop the trailing partial token before applying the token redactor.
    if end < raw.len() && !raw[end..].starts_with(char::is_whitespace) {
        end = raw[..end].rfind(char::is_whitespace).unwrap_or(0);
    }
    (
        redact_sensitive_text(&strip_bidi_overrides(&raw[..end])),
        raw.len() > end,
    )
}

fn storage(error: sqlx::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

pub(super) async fn write_chat_entry(
    conn: &mut SqliteConnection,
    operation_id: &str,
    epoch: DaemonEpoch,
    entry: &ChatEntry,
) -> CoreResult<i64> {
    let seq = sqlx::query_scalar(
        "INSERT INTO chat_entries (id, seat_id, project_id, thread_key, operation_id, turn_id, daemon_epoch, status, truncated, author_label, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, truncated = excluded.truncated, author_label = excluded.author_label, updated_at = excluded.updated_at
         RETURNING seq",
    )
    .bind(&entry.id).bind(&entry.seat_id).bind(&entry.project_id).bind(&entry.thread_key)
    .bind(operation_id).bind(&entry.turn_id).bind(epoch).bind(enum_str(&entry.turn_status)?)
    .bind(entry.truncated).bind(match &entry.content {
        ChatContent::Assistant { author_label, .. } => author_label.as_str(),
        ChatContent::ToolCall { category, .. } => category.as_deref().unwrap_or(""),
        _ => "",
    }).bind(entry.created_at.to_rfc3339()).bind(entry.updated_at.to_rfc3339())
    .fetch_one(&mut *conn).await.map_err(storage)?;
    match &entry.content {
        ChatContent::User { text, .. } => {
            write_message(conn, epoch, seq, entry, "user", text).await?;
        }
        ChatContent::Assistant { text, .. } => {
            write_message(conn, epoch, seq, entry, "assistant", text).await?;
        }
        ChatContent::Plan { text } => {
            write_message(conn, epoch, seq, entry, "plan", text).await?;
        }
        ChatContent::Diff { summary } => {
            write_message(conn, epoch, seq, entry, "diff", summary).await?;
        }
        ChatContent::Thinking { text } => {
            write_message(conn, epoch, seq, entry, "thinking", text).await?;
        }
        ChatContent::Status { .. } => {
            // Live-only status summaries are broadcast over events and never stored in SQLite.
        }
        ChatContent::Activity { .. } => {
            let body = serde_json::to_string(&entry.content)?;
            write_message(conn, epoch, seq, entry, "activity", &body).await?;
        }
        ChatContent::ScheduledWake { .. } => {
            let body = serde_json::to_string(&entry.content)?;
            write_message(conn, epoch, seq, entry, "scheduled_wake", &body).await?;
        }
        ChatContent::ToolCall {
            tool_name,
            input,
            output,
            succeeded,
            ..
        } => {
            let status = match succeeded {
                Some(true) => "succeeded",
                Some(false) => "failed",
                None => "running",
            };
            sqlx::query(
                "INSERT INTO tool_calls (tool_call_id, seat_id, turn_id, tool_name, status, input_json, output_summary,
                    started_at, started_at_ms, completed_at, completed_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(tool_call_id) DO UPDATE SET tool_name = excluded.tool_name, status = excluded.status,
                    input_json = excluded.input_json, output_summary = excluded.output_summary,
                    completed_at = excluded.completed_at, completed_at_ms = excluded.completed_at_ms",
            )
            .bind(&entry.id).bind(&entry.seat_id).bind(&entry.turn_id).bind(tool_name).bind(status)
            .bind(serde_json::to_string(input)?).bind(output).bind(entry.created_at.to_rfc3339())
            .bind(entry.created_at.timestamp_millis()).bind(succeeded.map(|_| entry.updated_at.to_rfc3339()))
            .bind(succeeded.map(|_| entry.updated_at.timestamp_millis()))
            .execute(&mut *conn).await.map_err(storage)?;
        }
    }
    Ok(seq)
}

async fn write_message(
    conn: &mut SqliteConnection,
    epoch: DaemonEpoch,
    seq: i64,
    entry: &ChatEntry,
    role: &str,
    text: &str,
) -> CoreResult<()> {
    sqlx::query(
        "INSERT INTO messages (id, seat_id, turn_id, seq, process_epoch, cli_version, role, content_md, created_at, created_at_ms)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET content_md = excluded.content_md",
    )
    .bind(&entry.id).bind(&entry.seat_id).bind(&entry.turn_id).bind(seq).bind(epoch)
    .bind(role).bind(text)
    .bind(entry.created_at.to_rfc3339()).bind(entry.created_at.timestamp_millis())
    .execute(&mut *conn).await.map_err(storage)?;
    Ok(())
}

static CHAT_SELECT: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    let attachments = super::prompt_attachments::ATTACHMENTS_JSON_SQL;
    format!("SELECT c.*, CASE WHEN m.role = 'user' THEN {attachments} ELSE '[]' END AS attachments, m.role, m.content_md, t.tool_name, t.status AS tool_status, t.input_json, t.output_summary,
            o.harness_turn_id, o.started_at_ms, o.state AS operation_state, o.client_request_id, o.terminal_at, o.rewound_at
     FROM chat_entries c
     LEFT JOIN messages m ON m.id = c.id
     LEFT JOIN tool_calls t ON t.tool_call_id = c.id
     LEFT JOIN operations o ON o.op_id = c.operation_id")
});

fn decode_entry(row: &SqliteRow) -> CoreResult<ChatEntry> {
    let role: Option<String> = row.try_get("role").map_err(storage)?;
    let mut turn_status: ChatTurnStatus =
        parse_enum(row.try_get::<&str, _>("status").map_err(storage)?)?;
    let mut turn_id: String = row.try_get("turn_id").map_err(storage)?;
    let mut updated_at: String = row.try_get("updated_at").map_err(storage)?;
    let content = match role.as_deref() {
        Some("user") => {
            let operation_state = row
                .try_get::<Option<&str>, _>("operation_state")
                .map_err(storage)?
                .map(parse_enum::<OperationState>)
                .transpose()?;
            if let Some(state) = operation_state {
                turn_status = state.into();
            }
            let native_turn_id = row
                .try_get::<Option<String>, _>("harness_turn_id")
                .map_err(storage)?;
            let started_at_ms = row
                .try_get::<Option<i64>, _>("started_at_ms")
                .map_err(storage)?;
            let has_started = native_turn_id.is_some() || started_at_ms.is_some();
            if let Some(native) = native_turn_id {
                turn_id = native;
            }
            if let Some(terminal) = row
                .try_get::<Option<String>, _>("terminal_at")
                .map_err(storage)?
            {
                updated_at = terminal;
            }
            let delivery =
                operation_state.map(|state| ChatUserDelivery::from_operation(state, has_started));
            let request_id: Option<String> = row.try_get("client_request_id").map_err(storage)?;
            ChatContent::User {
                text: row.try_get("content_md").map_err(storage)?,
                client_request_id: request_id.filter(|id| {
                    crate::ids::validate_single_component_id("clientRequestId", id).is_ok()
                        && redact_sensitive_text(id) == *id
                }),
                delivery,
            }
        }
        Some("assistant") => ChatContent::Assistant {
            text: row.try_get("content_md").map_err(storage)?,
            author_label: row.try_get("author_label").map_err(storage)?,
        },
        Some("plan") => ChatContent::Plan {
            text: row.try_get("content_md").map_err(storage)?,
        },
        Some("diff") => ChatContent::Diff {
            summary: row.try_get("content_md").map_err(storage)?,
        },
        Some("thinking") => ChatContent::Thinking {
            text: row.try_get("content_md").map_err(storage)?,
        },
        Some("status") => ChatContent::Status {
            text: row.try_get("content_md").map_err(storage)?,
        },
        Some("activity") => {
            serde_json::from_str::<ChatContent>(row.try_get("content_md").map_err(storage)?)
                .ok()
                .filter(|content| matches!(content, ChatContent::Activity { .. }))
                .ok_or_else(|| CoreError::Storage("invalid chat activity".into()))?
        }
        Some("scheduled_wake") => {
            serde_json::from_str::<ChatContent>(row.try_get("content_md").map_err(storage)?)
                .ok()
                .filter(|content| matches!(content, ChatContent::ScheduledWake { .. }))
                .ok_or_else(|| CoreError::Storage("invalid scheduled wake chat entry".into()))?
        }
        None => ChatContent::ToolCall {
            tool_name: row.try_get("tool_name").map_err(storage)?,
            input: serde_json::from_str(row.try_get("input_json").map_err(storage)?)?,
            output: row.try_get("output_summary").map_err(storage)?,
            succeeded: match row.try_get::<&str, _>("tool_status").map_err(storage)? {
                "succeeded" => Some(true),
                "failed" => Some(false),
                _ => None,
            },
            category: Some(row.try_get::<String, _>("author_label").map_err(storage)?)
                .filter(|category| !category.is_empty()),
        },
        Some(_) => return Err(CoreError::Storage("invalid chat message role".into())),
    };
    Ok(ChatEntry {
        attachments: super::prompt_attachments::decode_attachment_json(row)?,
        id: row.try_get("id").map_err(storage)?,
        seq: row.try_get("seq").map_err(storage)?,
        seat_id: row.try_get("seat_id").map_err(storage)?,
        project_id: row.try_get("project_id").map_err(storage)?,
        thread_key: row.try_get("thread_key").map_err(storage)?,
        turn_id,
        created_at: parse_rfc3339(row.try_get("created_at").map_err(storage)?)?,
        updated_at: parse_rfc3339(&updated_at)?,
        rewound_at: row
            .try_get::<Option<&str>, _>("rewound_at")
            .map_err(storage)?
            .map(parse_rfc3339)
            .transpose()?,
        turn_status,
        truncated: row.try_get("truncated").map_err(storage)?,
        content,
    })
}

impl SqliteStore {
    pub async fn chat_user_entry(&self, operation_id: &str) -> CoreResult<Option<ChatEntry>> {
        let chat_select = &*CHAT_SELECT;
        sqlx::query(&format!("{chat_select} WHERE c.id = ?"))
            .bind(operation_id)
            .fetch_optional(&self.pool)
            .await
            .map_err(storage)?
            .as_ref()
            .map(decode_entry)
            .transpose()
    }

    pub async fn write_chat_batch(
        &self,
        operation_id: &str,
        entries: &mut [ChatEntry],
    ) -> CoreResult<()> {
        let mut has_persistent = false;
        for entry in entries.iter_mut() {
            if matches!(entry.content, ChatContent::Status { .. }) {
                // Live-only status rows drive the running turn indicator and never persist.
                entry.seq = entry.seq.max(1);
            } else {
                has_persistent = true;
            }
        }
        if !has_persistent {
            return Ok(());
        }
        let mut tx = self.pool.begin().await.map_err(storage)?;
        for entry in entries {
            if matches!(entry.content, ChatContent::Status { .. }) {
                continue;
            }
            entry.seq = write_chat_entry(&mut tx, operation_id, self.daemon_epoch, entry).await?;
        }
        tx.commit().await.map_err(storage)?;
        Ok(())
    }

    pub(super) async fn copy_seat_chat_history_tx(
        conn: &mut SqliteConnection,
        epoch: DaemonEpoch,
        source_seat_id: &str,
        target_seat_id: &str,
        project_id: &str,
    ) -> CoreResult<usize> {
        if source_seat_id == target_seat_id {
            return Ok(0);
        }
        let chat_select = &*CHAT_SELECT;
        let query = format!(
            "{chat_select}
             WHERE c.seat_id = ? AND c.thread_key = ? AND o.rewound_at IS NULL
             ORDER BY c.seq ASC"
        );
        let rows = sqlx::query(&query)
            .bind(source_seat_id)
            .bind(source_seat_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(storage)?;
        let mut copied = 0usize;
        for row in &rows {
            let mut entry = decode_entry(row)?;
            if matches!(entry.content, ChatContent::Status { .. }) {
                continue;
            }
            let new_id = if entry.id.starts_with("seat-fork-") {
                format!("seat-fork-{}", uuid::Uuid::new_v4().simple())
            } else {
                uuid::Uuid::new_v4().to_string()
            };
            entry.id = new_id.clone();
            entry.seq = 0;
            entry.seat_id = target_seat_id.to_owned();
            entry.project_id = project_id.to_owned();
            entry.thread_key = target_seat_id.to_owned();
            entry.rewound_at = None;
            if entry.turn_status == ChatTurnStatus::Streaming {
                entry.turn_status = ChatTurnStatus::Completed;
            }
            if let ChatContent::User {
                client_request_id,
                delivery,
                ..
            } = &mut entry.content
            {
                *client_request_id = None;
                *delivery = None;
            }
            write_chat_entry(conn, &new_id, epoch, &entry).await?;
            copied += 1;
        }
        Ok(copied)
    }

    pub(super) async fn recover_chat(pool: &SqlitePool, epoch: DaemonEpoch) -> CoreResult<()> {
        sqlx::query(
            "UPDATE chat_entries SET status = 'indeterminate', truncated = 1, updated_at = ?
             WHERE daemon_epoch < ? AND status = 'streaming' AND id <> operation_id",
        )
        .bind(Utc::now().to_rfc3339())
        .bind(epoch)
        .execute(pool)
        .await
        .map_err(storage)?;
        Ok(())
    }

    pub async fn chat_history(
        &self,
        principal: &Principal,
        request: ChatHistoryRequest,
    ) -> CoreResult<ChatHistoryPage> {
        if request.expected_daemon_epoch != self.daemon_epoch {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "stale chat history daemonEpoch",
            ));
        }
        let limit = request.limit.unwrap_or(32);
        if !(1..=100).contains(&limit)
            || request.before_seq.is_some_and(|seq| {
                request.thread_key.is_none() || !(1..=MAX_SAFE_JS_INT).contains(&seq)
            })
            || request.thread_key.as_ref().is_some_and(|key| {
                key.is_empty()
                    || key.len() > CHAT_THREAD_KEY_BYTES
                    || key.chars().any(char::is_control)
            })
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "invalid chat history page",
            ));
        }
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let (projects, seats, remote) = match principal {
            Principal::Desktop => (String::from("[]"), String::from("[]"), false),
            Principal::RemoteDevice { device_id, .. } => {
                super::devices::verify_remote_grant_and_scope_tx(
                    &mut tx,
                    principal,
                    "companion:read",
                    None,
                    None,
                )
                .await?;
                let raw: String = sqlx::query_scalar("SELECT scopes_json FROM device_grants WHERE device_id = ? AND revoked_at IS NULL")
                    .bind(device_id).fetch_one(&mut *tx).await.map_err(storage)?;
                let scopes: Vec<String> = serde_json::from_str(&raw)?;
                let projects: Vec<_> = scopes
                    .iter()
                    .filter_map(|scope| scope.strip_prefix("project:"))
                    .collect();
                let seats: Vec<_> = scopes
                    .iter()
                    .filter_map(|scope| scope.strip_prefix("seat:"))
                    .collect();
                (
                    serde_json::to_string(&projects)?,
                    serde_json::to_string(&seats)?,
                    !crate::policy::scopes_grant_desktop_authority(&scopes),
                )
            }
            _ => {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "principal cannot read chat history",
                ))
            }
        };
        let chat_select = &*CHAT_SELECT;
        let visibility = "c.seq < ?2
            AND (?3 = 0 OR s.project_id = c.project_id)
            AND (json_array_length(?4) = 0 OR c.project_id IN (SELECT value FROM json_each(?4)))
            AND (json_array_length(?5) = 0 OR c.seat_id IN (SELECT value FROM json_each(?5)))";
        let query = if request.thread_key.is_some() {
            // Direct index seek for pagination and export. Filter before counting the page.
            format!(
                "{chat_select} JOIN seat_instances s ON s.seat_id = c.seat_id
                WHERE c.thread_key = ?1 AND {visibility} ORDER BY c.seq DESC LIMIT ?6"
            )
        } else {
            format!(
                "WITH visible AS (
                    SELECT c.seq, ROW_NUMBER() OVER (PARTITION BY c.thread_key ORDER BY c.seq DESC) AS pos
                    FROM chat_entries c JOIN seat_instances s ON s.seat_id = c.seat_id
                    WHERE ?1 IS NULL AND {visibility}
                )
                {chat_select} JOIN visible v ON v.seq = c.seq WHERE v.pos <= ?6 ORDER BY c.seq DESC"
            )
        };
        let rows = sqlx::query(&query)
            .bind(request.thread_key)
            .bind(request.before_seq.unwrap_or(i64::MAX))
            .bind(remote)
            .bind(projects)
            .bind(seats)
            .bind(limit + 1)
            .fetch_all(&mut *tx)
            .await
            .map_err(storage)?;
        let mut grouped: BTreeMap<String, Vec<ChatEntry>> = BTreeMap::new();
        for row in &rows {
            let entry = decode_entry(row)?;
            grouped
                .entry(entry.thread_key.clone())
                .or_default()
                .push(entry);
        }
        let threads = grouped
            .into_iter()
            .map(|(thread_key, mut entries)| {
                let next_cursor = if entries.len() > limit as usize {
                    entries.pop();
                    entries.last().map(|entry| entry.seq)
                } else {
                    None
                };
                entries.reverse();
                ChatThreadPage {
                    thread_key,
                    entries,
                    next_cursor,
                }
            })
            .collect();
        Ok(ChatHistoryPage {
            daemon_epoch: self.daemon_epoch,
            threads,
        })
    }
}

impl SqliteStore {
    pub async fn read_app_turn_transcript(
        &self,
        session: &super::transcript::RecordedTurn,
    ) -> CoreResult<crate::transcript::TurnTranscript> {
        use crate::transcript::{
            TranscriptBuilder, TranscriptItem, TranscriptSource, TRANSCRIPT_ITEMS,
        };

        let mut log = TranscriptBuilder::new(TranscriptSource::App);
        let Some(ref op_id) = session.op_id else {
            let approvals = self.turn_transcript_approvals(session).await?;
            if approvals.is_empty() {
                return Err(super::transcript::unknown_session());
            }
            for (_, item) in approvals {
                if log.push(item).is_none() {
                    break;
                }
            }
            return Ok(log.finish());
        };
        let chat_select = &*CHAT_SELECT;
        let rows = sqlx::query(&format!(
            "{chat_select}
            WHERE c.operation_id = ? AND c.seat_id = ?
            ORDER BY c.seq ASC LIMIT ?"
        ))
        .bind(op_id)
        .bind(&session.seat_id)
        .bind((TRANSCRIPT_ITEMS + 1) as u32)
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        let mut items = Vec::new();
        for row in &rows {
            let entry = decode_entry(row)?;
            if entry.truncated {
                log.note_truncated();
            }
            let item = match entry.content {
                ChatContent::User { text, .. } => TranscriptItem::User { text },
                ChatContent::Assistant { text, .. } => TranscriptItem::AgentMessage { text },
                ChatContent::ToolCall {
                    tool_name,
                    input,
                    output,
                    ..
                } => TranscriptItem::ToolCall {
                    name: tool_name,
                    input: Some(input),
                    output,
                },
                ChatContent::Plan { text } => TranscriptItem::AgentMessage { text },
                ChatContent::Thinking { text } => TranscriptItem::ReasoningSummary { text },
                ChatContent::Activity { .. }
                | ChatContent::Status { .. }
                | ChatContent::ScheduledWake { .. } => continue,
                ChatContent::Diff { summary } => TranscriptItem::FileChange {
                    path: None,
                    summary: None,
                    diff: Some(summary),
                },
            };
            items.push((entry.created_at, item));
        }
        items.extend(self.turn_transcript_approvals(session).await?);
        items.sort_by_key(|(created_at, _)| *created_at);
        for (_, item) in items {
            if log.push(item).is_none() {
                break;
            }
        }
        Ok(log.finish())
    }
}

impl SqliteStore {
    pub async fn chat_history_around(
        &self,
        principal: &Principal,
        epoch: DaemonEpoch,
        request: &crate::history::ChatHistoryAroundQuery,
    ) -> CoreResult<crate::history::ChatHistoryAroundResult> {
        use crate::history::ChatHistoryAroundResult;
        if epoch != self.daemon_epoch {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "stale chat history daemonEpoch",
            ));
        }
        if request.thread_key.is_empty()
            || request.thread_key.len() > CHAT_THREAD_KEY_BYTES
            || request.thread_key.chars().any(char::is_control)
            || request.entry_id.is_empty()
            || request.entry_id.len() > CHAT_THREAD_KEY_BYTES
            || request.entry_id.chars().any(char::is_control)
            || request.before > 50
            || request.after > 50
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "invalid chat history window",
            ));
        }
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let (projects, seats) =
            super::history::history_scopes(&mut tx, principal, None, None).await?;
        let projects = projects
            .map(|ids| serde_json::to_string(&ids))
            .transpose()?;
        let seats = seats.map(|ids| serde_json::to_string(&ids)).transpose()?;
        let chat_select = &*CHAT_SELECT;
        let sql = format!(
            "WITH visible AS NOT MATERIALIZED (
                SELECT c.seq, c.id FROM chat_entries c JOIN seat_instances s ON s.seat_id = c.seat_id
                WHERE c.thread_key = ?1 AND (NOT ?2 OR s.project_id = c.project_id)
                  AND (?3 IS NULL OR c.project_id IN (SELECT value FROM json_each(?3)))
                  AND (?4 IS NULL OR c.seat_id IN (SELECT value FROM json_each(?4)))
             ), hit AS (SELECT seq FROM visible WHERE id = ?5),
             earlier AS (SELECT seq FROM visible WHERE seq < (SELECT seq FROM hit) ORDER BY seq DESC LIMIT ?6),
             later AS (SELECT seq FROM visible WHERE seq > (SELECT seq FROM hit) ORDER BY seq LIMIT ?7),
             selected AS (SELECT seq FROM earlier UNION ALL SELECT seq FROM hit UNION ALL SELECT seq FROM later)
             {chat_select} JOIN selected ON selected.seq = c.seq ORDER BY c.seq"
        );
        let rows = sqlx::query(&sql)
            .bind(&request.thread_key)
            .bind(!principal.has_desktop_authority())
            .bind(projects)
            .bind(seats)
            .bind(&request.entry_id)
            .bind(request.before)
            .bind(request.after)
            .fetch_all(&mut *tx)
            .await
            .map_err(storage)?;
        Ok(ChatHistoryAroundResult {
            entries: rows.iter().map(decode_entry).collect::<CoreResult<_>>()?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_delivery_separates_canceled_queue_from_stopped_and_failed_turns() {
        assert_eq!(
            ChatUserDelivery::from_operation(OperationState::Queued, false),
            ChatUserDelivery::Queued
        );
        assert_eq!(
            ChatUserDelivery::from_operation(OperationState::Dispatching, false),
            ChatUserDelivery::Sending
        );
        assert_eq!(
            ChatUserDelivery::from_operation(OperationState::Accepted, true),
            ChatUserDelivery::Delivered
        );
        assert_eq!(
            ChatUserDelivery::from_operation(OperationState::Interrupted, false),
            ChatUserDelivery::Canceled
        );
        assert_eq!(
            ChatUserDelivery::from_operation(OperationState::Interrupted, true),
            ChatUserDelivery::Delivered
        );
        assert_eq!(
            ChatUserDelivery::from_operation(OperationState::Failed, true),
            ChatUserDelivery::Delivered
        );
        assert_eq!(
            ChatUserDelivery::from_operation(OperationState::Failed, false),
            ChatUserDelivery::Failed
        );
        assert_eq!(
            ChatUserDelivery::from_operation(OperationState::Indeterminate, false),
            ChatUserDelivery::Unknown
        );
    }
}
