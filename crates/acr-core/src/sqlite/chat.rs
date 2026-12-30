//! Durable, scoped chat history. The index gives messages, tools and diffs one sequence.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::sqlite::SqliteRow;
use sqlx::{Row, SqliteConnection, SqlitePool};

use crate::commands::AttributedContextBlock;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{DaemonEpoch, MAX_SAFE_JS_INT};
use crate::policy::{FileMention, Principal};
use crate::redaction::{could_be_secret_token_prefix, redact_sensitive_text, strip_bidi_overrides};
use crate::runtime::OperationState;
use crate::tool_command::{ParsedToolCommand, ParsedToolOutput};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

pub const CHAT_TEXT_BYTES: usize = 512 * 1024;
pub const CHAT_IDENTIFIER_BYTES: usize = 256;
pub const CHAT_THREAD_KEY_BYTES: usize = 1024;
/// A path, title or comment shown next to a sent message.
const CHAT_REF_BYTES: usize = 2 * 1024;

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
    #[cfg(test)]
    fn from_operation(state: OperationState, has_started: bool) -> Self {
        Self::from_operation_with_error(state, has_started, None)
    }

    fn from_operation_with_error(
        state: OperationState,
        has_started: bool,
        error_code: Option<&str>,
    ) -> Self {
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
                } else if matches!(error_code, Some("INDETERMINATE" | "indeterminate")) {
                    Self::Unknown
                } else {
                    Self::Failed
                }
            }
            OperationState::Indeterminate => Self::Unknown,
        }
    }
}

/// A side chat as it was called when the message was sent. It may be closed by now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatBtwMention {
    pub btw_id: String,
    pub title: String,
}

/// A pinned artifact as it was called when the message was sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatArtifactMention {
    pub artifact_id: String,
    pub title: String,
}

/// A comment on lines or on an image region that went along with a message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSentComment {
    /// What it is about, such as `app.ts (L3-L9)`.
    pub label: String,
    pub text: String,
}

/// What a sent message names or took along, for the chat to show. The files are `attachments`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageRefs {
    /// The text starts with a `/command` that ran as one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_command: bool,
    /// Project files the text names as `@path`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub file_mentions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifact_mentions: Vec<ChatArtifactMention>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub comments: Vec<ChatSentComment>,
    /// The `/btw` side chats that went along.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub btw_mentions: Vec<ChatBtwMention>,
}

impl ChatMessageRefs {
    /// Reads the mentioned files, and the artifacts and comments among the context blocks.
    pub fn new(files: &[FileMention], blocks: &[AttributedContextBlock]) -> Self {
        let bounded = |text: &str| bounded_chat_text(text, CHAT_REF_BYTES).0;
        let mut refs = Self {
            file_mentions: files.iter().map(|file| bounded(&file.path)).collect(),
            ..Self::default()
        };
        for block in blocks {
            match block.source_kind.as_str() {
                "artifact_mention" => {
                    let content: serde_json::Value =
                        serde_json::from_str(&block.content).unwrap_or_default();
                    refs.artifact_mentions
                        .extend(
                            content["artifactId"]
                                .as_str()
                                .map(|id| ChatArtifactMention {
                                    artifact_id: id.to_owned(),
                                    title: bounded(&block.source_label),
                                }),
                        );
                }
                "artifact_comment" | "diff_comment" | "file_comment" | "image_annotation" => {
                    refs.comments
                        .extend(block.content.split_once("\nComment: ").map(|(_, text)| {
                            ChatSentComment {
                                label: bounded(&block.source_label),
                                text: bounded(text),
                            }
                        }));
                }
                _ => {}
            }
        }
        refs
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
        #[serde(flatten)]
        refs: ChatMessageRefs,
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
        /// Semantic command structure parsed by the originating CLI/vendor driver.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parsed_command: Option<ParsedToolCommand>,
        /// Decoded human-readable tool output (e.g. unwrapped MCP JSON fields).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parsed_output: Option<ParsedToolOutput>,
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
    /// Starts a turn that continues the work a usage limit stopped.
    QuotaResume {},
    /// Persisted inter-agent or Guild Master peer exchange card shown in both sender ("to")
    /// and recipient ("from") seat timelines across reloads and remote Companion sessions.
    AgentExchange {
        direction: String,
        from_seat_id: String,
        to_seat_id: String,
        peer_label: String,
        mode: String,
        text: String,
        /// The Whiteboard post this came from. A post to several agents has one card per recipient,
        /// each with its own delivery and visibility, and this shows that they belong together.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        post_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delivery: Option<ChatUserDelivery>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatActivityKind {
    Compacting,
    Compacted,
    CompactionFailed,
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
    // Drop the trailing partial token only when it could still be a truncated secret prefix,
    // so CJK / space-free text is not wiped back to the previous whitespace.
    if end < raw.len() && !raw[end..].starts_with(char::is_whitespace) {
        let ws_idx = raw[..end].rfind(char::is_whitespace);
        let tail_start = match ws_idx {
            Some(idx) => idx + raw[idx..end].chars().next().map_or(0, char::len_utf8),
            None => 0,
        };
        if could_be_secret_token_prefix(&raw[tail_start..end]) {
            end = ws_idx.unwrap_or(0);
        }
    }
    (
        redact_sensitive_text(&strip_bidi_overrides(&raw[..end])),
        raw.len() > end,
    )
}

fn storage(error: sqlx::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatEntryMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    parsed_command: Option<ParsedToolCommand>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    parsed_output: Option<ParsedToolOutput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    harness_session_id: Option<String>,
    #[serde(flatten)]
    refs: ChatMessageRefs,
}

fn decode_entry_metadata(row: &SqliteRow) -> ChatEntryMetadata {
    row.try_get::<String, _>("metadata_json")
        .ok()
        .filter(|raw| !raw.is_empty() && raw != "{}")
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn encode_entry_metadata(
    content: &ChatContent,
    harness_session_id: Option<&str>,
) -> CoreResult<String> {
    let (parsed_command, parsed_output) = match content {
        ChatContent::ToolCall {
            parsed_command,
            parsed_output,
            ..
        } => (parsed_command.clone(), parsed_output.clone()),
        _ => (None, None),
    };
    let refs = match content {
        ChatContent::User { refs, .. } => refs.clone(),
        _ => ChatMessageRefs::default(),
    };
    let session = harness_session_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    if parsed_command.is_none()
        && parsed_output.is_none()
        && session.is_none()
        && refs == ChatMessageRefs::default()
    {
        return Ok("{}".to_owned());
    }
    Ok(serde_json::to_string(&ChatEntryMetadata {
        parsed_command,
        parsed_output,
        harness_session_id: session,
        refs,
    })?)
}

pub(super) async fn write_chat_entry(
    conn: &mut SqliteConnection,
    operation_id: &str,
    epoch: DaemonEpoch,
    entry: &ChatEntry,
) -> CoreResult<i64> {
    write_chat_entry_with_session(conn, operation_id, epoch, None, entry).await
}

pub(super) async fn write_chat_entry_with_session(
    conn: &mut SqliteConnection,
    operation_id: &str,
    epoch: DaemonEpoch,
    harness_session_id: Option<&str>,
    entry: &ChatEntry,
) -> CoreResult<i64> {
    let metadata_json = encode_entry_metadata(&entry.content, harness_session_id)?;
    let seq = sqlx::query_scalar(
        "INSERT INTO chat_entries (id, seat_id, project_id, thread_key, operation_id, turn_id, daemon_epoch, status, truncated, author_label, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, truncated = excluded.truncated, author_label = excluded.author_label,
            metadata_json = CASE
                WHEN excluded.metadata_json = '{}' THEN chat_entries.metadata_json
                ELSE json_patch(
                    json_remove(
                        chat_entries.metadata_json,
                        CASE WHEN json_type(excluded.metadata_json, '$.parsedCommand') IS NOT NULL THEN '$.parsedCommand' ELSE '$.__noop__' END,
                        CASE WHEN json_type(excluded.metadata_json, '$.parsedOutput') IS NOT NULL THEN '$.parsedOutput' ELSE '$.__noop__' END
                    ),
                    excluded.metadata_json
                )
            END,
            updated_at = excluded.updated_at
         RETURNING seq",
    )
    .bind(&entry.id).bind(&entry.seat_id).bind(&entry.project_id).bind(&entry.thread_key)
    .bind(operation_id).bind(&entry.turn_id).bind(epoch).bind(enum_str(&entry.turn_status)?)
    .bind(entry.truncated).bind(match &entry.content {
        ChatContent::Assistant { author_label, .. } => author_label.as_str(),
        ChatContent::ToolCall { category, .. } => category.as_deref().unwrap_or(""),
        _ => "",
    }).bind(&metadata_json).bind(entry.created_at.to_rfc3339()).bind(entry.updated_at.to_rfc3339())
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
            let body = encode_activity_body(&entry.content)?;
            write_message(conn, epoch, seq, entry, "activity", &body).await?;
        }
        ChatContent::ScheduledWake { .. } => {
            let body = serde_json::to_string(&entry.content)?;
            write_message(conn, epoch, seq, entry, "scheduled_wake", &body).await?;
        }
        ChatContent::QuotaResume {} => {
            write_message(conn, epoch, seq, entry, "quota_resume", "").await?;
        }
        ChatContent::AgentExchange { .. } => {
            let body = serde_json::to_string(&entry.content)?;
            write_message(conn, epoch, seq, entry, "agent_exchange", &body).await?;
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

pub(super) async fn reposition_chat_entry_tx(
    conn: &mut SqliteConnection,
    entry_id: &str,
    now: DateTime<Utc>,
) -> CoreResult<Option<i64>> {
    let row = sqlx::query(
        "SELECT seq, seat_id, project_id, thread_key, operation_id, turn_id, daemon_epoch,
                status, truncated, author_label, metadata_json, updated_at
         FROM chat_entries
         WHERE id = ?",
    )
    .bind(entry_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(storage)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let old_seq: i64 = row.try_get("seq").map_err(storage)?;
    let thread_key: String = row.try_get("thread_key").map_err(storage)?;
    let has_later_in_thread: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM chat_entries WHERE thread_key = ? AND seq > ?)",
    )
    .bind(&thread_key)
    .bind(old_seq)
    .fetch_one(&mut *conn)
    .await
    .map_err(storage)?;
    if !has_later_in_thread && !entry_id.starts_with("xchg:") {
        return Ok(Some(old_seq));
    }

    let seat_id: String = row.try_get("seat_id").map_err(storage)?;
    let project_id: String = row.try_get("project_id").map_err(storage)?;
    let op_id: String = row.try_get("operation_id").map_err(storage)?;
    let turn_id: String = row.try_get("turn_id").map_err(storage)?;
    let daemon_epoch: i64 = row.try_get("daemon_epoch").map_err(storage)?;
    let status: String = row.try_get("status").map_err(storage)?;
    let truncated: bool = row.try_get("truncated").map_err(storage)?;
    let author_label: String = row.try_get("author_label").map_err(storage)?;
    let metadata_json: String = row.try_get("metadata_json").map_err(storage)?;
    let prev_updated_at: String = row.try_get("updated_at").map_err(storage)?;
    let prev_updated = parse_rfc3339(&prev_updated_at)?;
    let ts = now.max(prev_updated + chrono::Duration::microseconds(1));
    let ts_rfc3339 = ts.to_rfc3339();

    sqlx::query("DELETE FROM chat_entries WHERE id = ?")
        .bind(entry_id)
        .execute(&mut *conn)
        .await
        .map_err(storage)?;
    let new_seq: i64 = sqlx::query_scalar(
        "INSERT INTO chat_entries (id, seat_id, project_id, thread_key, operation_id, turn_id, daemon_epoch, status, truncated, author_label, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING seq",
    )
    .bind(entry_id)
    .bind(&seat_id)
    .bind(&project_id)
    .bind(&thread_key)
    .bind(&op_id)
    .bind(&turn_id)
    .bind(daemon_epoch)
    .bind(&status)
    .bind(truncated)
    .bind(&author_label)
    .bind(&metadata_json)
    .bind(&ts_rfc3339)
    .bind(&ts_rfc3339)
    .fetch_one(&mut *conn)
    .await
    .map_err(storage)?;

    sqlx::query("UPDATE messages SET seq = ?, created_at = ?, created_at_ms = ? WHERE id = ?")
        .bind(new_seq)
        .bind(&ts_rfc3339)
        .bind(ts.timestamp_millis())
        .bind(entry_id)
        .execute(&mut *conn)
        .await
        .map_err(storage)?;

    Ok(Some(new_seq))
}

/// Builds up to v0.1.1 know only the first three activity kinds and fail a whole history page on
/// any other. A failed compaction is therefore stored as `compacted` with `"failed": true`, which
/// those builds read as a finished compaction instead of an error.
fn encode_activity_body(content: &ChatContent) -> CoreResult<String> {
    let ChatContent::Activity {
        activity: ChatActivityKind::CompactionFailed,
        attempt,
        max_attempts,
    } = content
    else {
        return Ok(serde_json::to_string(content)?);
    };
    let mut body = serde_json::to_value(ChatContent::Activity {
        activity: ChatActivityKind::Compacted,
        attempt: *attempt,
        max_attempts: *max_attempts,
    })?;
    if let Some(map) = body.as_object_mut() {
        map.insert("failed".into(), serde_json::Value::Bool(true));
    }
    Ok(body.to_string())
}

fn decode_activity_body(body: &str) -> Option<ChatContent> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let failed = value.get("failed").and_then(serde_json::Value::as_bool) == Some(true);
    match serde_json::from_value::<ChatContent>(value).ok()? {
        ChatContent::Activity {
            activity: ChatActivityKind::Compacted,
            attempt,
            max_attempts,
        } if failed => Some(ChatContent::Activity {
            activity: ChatActivityKind::CompactionFailed,
            attempt,
            max_attempts,
        }),
        content @ ChatContent::Activity { .. } => Some(content),
        _ => None,
    }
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
        "INSERT INTO messages (id, seat_id, turn_id, seq, daemon_epoch, role, content_md, created_at, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            o.harness_turn_id, o.started_at_ms, o.state AS operation_state, o.kind AS operation_kind, o.error_code, o.client_request_id, o.terminal_at, o.rewound_at,
            peer.post_id AS inbox_post_id, peer.state AS inbox_state
     FROM chat_entries c
     LEFT JOIN messages m ON m.id = c.id
     LEFT JOIN agent_inbox peer ON m.role = 'agent_exchange' AND peer.id = substr(c.turn_id, length('xchg:') + 1)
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
            let error_code: Option<String> = row.try_get("error_code").map_err(storage)?;
            if let Some(state) = operation_state {
                turn_status = if state == OperationState::Failed
                    && matches!(error_code.as_deref(), Some("INDETERMINATE" | "indeterminate"))
                {
                    ChatTurnStatus::Indeterminate
                } else {
                    state.into()
                };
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
                let current_dt = parse_rfc3339(&updated_at)?;
                let terminal_dt = parse_rfc3339(&terminal)?;
                if terminal_dt >= current_dt {
                    updated_at = terminal;
                }
            }
            let delivery = operation_state.map(|state| {
                ChatUserDelivery::from_operation_with_error(
                    state,
                    has_started,
                    error_code.as_deref(),
                )
            });
            let request_id: Option<String> = row.try_get("client_request_id").map_err(storage)?;
            let mut text: String = row.try_get("content_md").map_err(storage)?;
            let operation_kind: Option<&str> = row.try_get("operation_kind").map_err(storage)?;
            if operation_kind == Some("slash_command") {
                if let Some(display) = crate::command_registry::legacy_command_display_text(&text) {
                    text = display;
                }
            }
            ChatContent::User {
                text,
                client_request_id: request_id.filter(|id| {
                    crate::ids::validate_single_component_id("clientRequestId", id).is_ok()
                        && redact_sensitive_text(id) == *id
                }),
                delivery,
                refs: decode_entry_metadata(row).refs,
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
        Some("activity") => decode_activity_body(row.try_get("content_md").map_err(storage)?)
            .ok_or_else(|| CoreError::Storage("invalid chat activity".into()))?,
        Some("scheduled_wake") => {
            serde_json::from_str::<ChatContent>(row.try_get("content_md").map_err(storage)?)
                .ok()
                .filter(|content| matches!(content, ChatContent::ScheduledWake { .. }))
                .ok_or_else(|| CoreError::Storage("invalid scheduled wake chat entry".into()))?
        }
        Some("quota_resume") => ChatContent::QuotaResume {},
        Some("agent_exchange") => {
            let mut content =
                serde_json::from_str::<ChatContent>(row.try_get("content_md").map_err(storage)?)
                    .ok()
                    .filter(|content| matches!(content, ChatContent::AgentExchange { .. }))
                    .ok_or_else(|| {
                        CoreError::Storage("invalid agent exchange chat entry".into())
                    })?;
            // Cards from before the post ID was stored still have it on their inbox message.
            if let ChatContent::AgentExchange {
                post_id, delivery, ..
            } = &mut content
            {
                *delivery = match row
                    .try_get::<Option<&str>, _>("inbox_state")
                    .map_err(storage)?
                {
                    Some("pending") => Some(ChatUserDelivery::Queued),
                    Some("woke" | "steered" | "in_next_turn" | "read_on_board") => {
                        Some(ChatUserDelivery::Delivered)
                    }
                    Some("dropped") => Some(ChatUserDelivery::Failed),
                    _ => None,
                };
                if post_id.is_none() {
                    *post_id = row.try_get("inbox_post_id").map_err(storage)?;
                }
            }
            content
        }
        None => {
            let meta = decode_entry_metadata(row);
            ChatContent::ToolCall {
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
                parsed_command: meta.parsed_command,
                parsed_output: meta.parsed_output,
            }
        }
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
    pub async fn reposition_queued_user_chat_entry(
        &self,
        operation_id: &str,
    ) -> CoreResult<Option<i64>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let seq = reposition_chat_entry_tx(&mut tx, operation_id, Utc::now()).await?;
        tx.commit().await.map_err(storage)?;
        Ok(seq)
    }

    /// Prediction never competes with admitted work, including a held user prompt.
    pub async fn prediction_turn_is_idle(&self, seat: &str, op: &str) -> CoreResult<bool> {
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM operations WHERE seat_id=? AND op_id=? AND state='completed'
                 AND rewound_at IS NULL AND COALESCE(rewound_conversation, 0) = 0)
             AND NOT EXISTS (SELECT 1 FROM operations WHERE seat_id=?
                 AND state IN ('queued', 'dispatching', 'accepted', 'cancelling'))",
        )
        .bind(seat).bind(op).bind(seat)
        .fetch_one(&self.pool).await.map_err(storage)
    }

    /// Only the bounded, visible exchange. No tool results, thought, attachment or child entries.
    pub async fn prediction_exchange(
        &self,
        seat: &str,
        op: &str,
    ) -> CoreResult<Option<(String, String)>> {
        sqlx::query_as(
            "SELECT substr(u.content_md, -2000), substr(a.content_md, -4000)
             FROM chat_entries c JOIN messages a ON a.id=c.id AND a.role='assistant'
             JOIN messages u ON u.id=c.operation_id AND u.role='user' AND u.seat_id=c.seat_id
             WHERE c.thread_key=? AND c.seat_id=? AND c.operation_id=? AND c.status='completed'
             ORDER BY c.seq DESC LIMIT 1",
        )
        .bind(seat)
        .bind(seat)
        .bind(op)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage)
    }

    pub async fn chat_user_entry(&self, operation_id: &str) -> CoreResult<Option<ChatEntry>> {
        let chat_select = &*CHAT_SELECT;
        sqlx::query(sqlx::AssertSqlSafe(format!("{chat_select} WHERE c.id = ?")))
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
        self.write_chat_batch_for_session(operation_id, None, entries)
            .await
    }

    pub async fn write_chat_batch_for_session(
        &self,
        operation_id: &str,
        harness_session_id: Option<&str>,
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
            entry.seq = write_chat_entry_with_session(
                &mut tx,
                operation_id,
                self.daemon_epoch,
                harness_session_id,
                entry,
            )
            .await?;
        }
        tx.commit().await.map_err(storage)?;
        Ok(())
    }

    /// Settles any previously flushed `streaming` chat rows belonging to `operation_id` (excluding
    /// the user prompt row itself, whose status follows `operations.state`) after a long turn that
    /// evicted earlier entries out of `ChatCapture`'s bounded live window.
    ///
    /// Each `(thread_key, turn_id)` with an explicit terminal outcome in `settled_turns` receives
    /// its own status (so a failed subagent never inherits a succeeded lead turn's status);
    /// otherwise only `target_thread_turn` (or all rows on `Interrupted`) takes `default_status`
    /// while unsettled side threads become `Indeterminate`.
    pub async fn settle_streaming_chat_entries(
        &self,
        operation_id: &str,
        target_thread_turn: Option<(&str, &str)>,
        default_status: ChatTurnStatus,
        settled_turns: &std::collections::HashMap<(String, String), ChatTurnStatus>,
    ) -> CoreResult<Vec<ChatEntry>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let rows_meta: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT id, thread_key, turn_id FROM chat_entries
             WHERE operation_id = ? AND status = 'streaming' AND id <> operation_id
             ORDER BY seq ASC",
        )
        .bind(operation_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(storage)?;
        if rows_meta.is_empty() {
            return Ok(Vec::new());
        }
        let now = Utc::now().to_rfc3339();
        let mut ids_by_status: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut all_ids = Vec::with_capacity(rows_meta.len());
        for (id, thread_key, turn_id) in rows_meta {
            let resolved = settled_turns
                .get(&(thread_key.clone(), turn_id.clone()))
                .copied()
                .unwrap_or_else(|| {
                    let is_target = target_thread_turn.is_some_and(|(t_thread, t_turn)| {
                        t_thread == thread_key && t_turn == turn_id
                    });
                    if is_target || default_status == ChatTurnStatus::Interrupted {
                        default_status
                    } else {
                        ChatTurnStatus::Indeterminate
                    }
                });
            let status_str = enum_str(&resolved)?.to_owned();
            ids_by_status
                .entry(status_str)
                .or_default()
                .push(id.clone());
            all_ids.push(id);
        }
        for (status_str, group_ids) in ids_by_status {
            let ids_json = serde_json::to_string(&group_ids)?;
            sqlx::query(
                "UPDATE chat_entries SET status = ?, updated_at = ?
                 WHERE operation_id = ? AND id IN (SELECT value FROM json_each(?))",
            )
            .bind(&status_str)
            .bind(&now)
            .bind(operation_id)
            .bind(&ids_json)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        }
        let chat_select = &*CHAT_SELECT;
        let ids_json = serde_json::to_string(&all_ids)?;
        let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "{chat_select}
             WHERE c.operation_id = ? AND c.id IN (SELECT value FROM json_each(?))
             ORDER BY c.seq ASC"
        )))
        .bind(operation_id)
        .bind(&ids_json)
        .fetch_all(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        rows.iter().map(decode_entry).collect()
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
               AND COALESCE(json_extract(c.metadata_json, '$.rewoundConversation'), 0) = 0
             ORDER BY c.seq ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(query.as_str()))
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
            } else if entry.id.starts_with("fork-handoff-") {
                format!("fork-handoff-{}", uuid::Uuid::new_v4().simple())
            } else if entry.id.starts_with("turn-error-") {
                format!("turn-error-{}", uuid::Uuid::new_v4().simple())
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
        let exchange_visibility = agent_exchange_visibility_sql("?4", "?5", false);
        let visibility = format!(
            "c.seq < ?2
            AND (?3 = 0 OR s.project_id = c.project_id)
            AND (json_array_length(?4) = 0 OR c.project_id IN (SELECT value FROM json_each(?4)))
            AND (json_array_length(?5) = 0 OR c.seat_id IN (SELECT value FROM json_each(?5)))
            AND {exchange_visibility}
            AND COALESCE(o.rewound_conversation, 0) = 0
            AND COALESCE(json_extract(c.metadata_json, '$.rewoundConversation'), 0) = 0"
        );
        let query = if request.thread_key.is_some() {
            // Direct index seek for pagination and export. Filter before counting the page.
            format!(
                "{chat_select} JOIN seat_instances s ON s.seat_id = c.seat_id
                WHERE c.thread_key = ?1 AND {visibility} ORDER BY c.seq DESC LIMIT ?6"
            )
        } else {
            // The newest rows of every thread, each read from the end of `idx_chat_thread_seq`. The store
            // has one connection, so ranking the whole table here would hold up everything else.
            format!(
                "WITH RECURSIVE threads(thread_key) AS (
                    SELECT MIN(thread_key) FROM chat_entries WHERE ?1 IS NULL
                    UNION ALL
                    SELECT (SELECT MIN(n.thread_key) FROM chat_entries n WHERE n.thread_key > threads.thread_key)
                    FROM threads WHERE threads.thread_key IS NOT NULL
                ), visible AS MATERIALIZED (
                    SELECT p.seq FROM threads JOIN chat_entries p ON p.seq IN (
                        SELECT c.seq FROM chat_entries c
                        JOIN seat_instances s ON s.seat_id = c.seat_id
                        LEFT JOIN messages m ON m.id = c.id
                        LEFT JOIN operations o ON o.op_id = c.operation_id
                        WHERE c.thread_key = threads.thread_key AND {visibility}
                        ORDER BY c.seq DESC LIMIT ?6
                    )
                    WHERE threads.thread_key IS NOT NULL
                )
                {chat_select} WHERE c.seq IN (SELECT seq FROM visible) ORDER BY c.seq DESC"
            )
        };
        let rows = sqlx::query(sqlx::AssertSqlSafe(query.as_str()))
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
        let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "{chat_select}
            WHERE c.operation_id = ? AND c.seat_id = ?
            ORDER BY c.seq ASC LIMIT ?"
        )))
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
                | ChatContent::ScheduledWake { .. }
                | ChatContent::QuotaResume {}
                | ChatContent::AgentExchange { .. } => continue,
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
        let exchange_visibility = agent_exchange_visibility_sql("?3", "?4", true);
        let sql = format!(
            "WITH visible AS NOT MATERIALIZED (
                SELECT c.seq, c.id FROM chat_entries c
                JOIN seat_instances s ON s.seat_id = c.seat_id
                LEFT JOIN messages m ON m.id = c.id
                LEFT JOIN operations o ON o.op_id = c.operation_id
                WHERE c.thread_key = ?1 AND (NOT ?2 OR s.project_id = c.project_id)
                  AND (?3 IS NULL OR c.project_id IN (SELECT value FROM json_each(?3)))
                  AND (?4 IS NULL OR c.seat_id IN (SELECT value FROM json_each(?4)))
                  AND {exchange_visibility}
                  AND COALESCE(o.rewound_conversation, 0) = 0
                  AND COALESCE(json_extract(c.metadata_json, '$.rewoundConversation'), 0) = 0
             ), hit AS (SELECT seq FROM visible WHERE id = ?5),
             earlier AS (SELECT seq FROM visible WHERE seq < (SELECT seq FROM hit) ORDER BY seq DESC LIMIT ?6),
             later AS (SELECT seq FROM visible WHERE seq > (SELECT seq FROM hit) ORDER BY seq LIMIT ?7),
             selected AS (SELECT seq FROM earlier UNION ALL SELECT seq FROM hit UNION ALL SELECT seq FROM later)
             {chat_select} JOIN selected ON selected.seq = c.seq ORDER BY c.seq"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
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

/// Shared SQL visibility predicate for persisted `agent_exchange` rows so paginated chat history,
/// `chat_history_around` windows, and live `AgentMessageSent` events enforce the exact same
/// both-endpoints authorization semantics before `LIMIT` / cursor counting.
fn agent_exchange_visibility_sql(
    projects_param: &str,
    seats_param: &str,
    null_means_unscoped: bool,
) -> String {
    let proj_unscoped = if null_means_unscoped {
        format!("{projects_param} IS NULL")
    } else {
        format!("json_array_length({projects_param}) = 0")
    };
    let seat_unscoped = if null_means_unscoped {
        format!("{seats_param} IS NULL")
    } else {
        format!("json_array_length({seats_param}) = 0")
    };
    format!(
        "(m.role IS NULL OR m.role != 'agent_exchange' OR (
            ({proj_unscoped} AND {seat_unscoped})
            OR (
                json_valid(m.content_md)
                AND typeof(json_extract(m.content_md, '$.toSeatId')) = 'text'
                AND json_extract(m.content_md, '$.toSeatId') != ''
                AND ({seat_unscoped} OR json_extract(m.content_md, '$.toSeatId') IN (SELECT value FROM json_each({seats_param})))
                AND ({proj_unscoped} OR EXISTS (
                    SELECT 1 FROM seat_instances peer_to
                    WHERE peer_to.seat_id = json_extract(m.content_md, '$.toSeatId')
                      AND peer_to.project_id IN (SELECT value FROM json_each({projects_param}))
                ))
                AND (
                    (json_extract(m.content_md, '$.fromSeatId') = 'human'
                     AND json_extract(m.content_md, '$.direction') = 'from')
                    OR (
                        typeof(json_extract(m.content_md, '$.fromSeatId')) = 'text'
                        AND json_extract(m.content_md, '$.fromSeatId') != ''
                        AND json_extract(m.content_md, '$.fromSeatId') != 'human'
                        AND ({seat_unscoped} OR json_extract(m.content_md, '$.fromSeatId') IN (SELECT value FROM json_each({seats_param})))
                        AND ({proj_unscoped} OR EXISTS (
                            SELECT 1 FROM seat_instances peer_from
                            WHERE peer_from.seat_id = json_extract(m.content_md, '$.fromSeatId')
                              AND peer_from.project_id IN (SELECT value FROM json_each({projects_param}))
                        ))
                    )
                )
            )
        ))"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_compactions_are_stored_in_a_form_older_builds_can_read() {
        let failed = ChatContent::Activity {
            activity: ChatActivityKind::CompactionFailed,
            attempt: None,
            max_attempts: None,
        };
        let body = encode_activity_body(&failed).unwrap();
        let stored: serde_json::Value = serde_json::from_str(&body).unwrap();
        // v0.1.1 knows only these activity kinds and fails the whole page on any other.
        assert!(matches!(
            stored["activity"].as_str(),
            Some("compacting" | "compacted" | "retrying")
        ));
        assert_eq!(decode_activity_body(&body), Some(failed.clone()));
        // Rows written before this change used the new kind directly.
        assert_eq!(
            decode_activity_body(r#"{"kind":"activity","activity":"compaction_failed"}"#),
            Some(failed)
        );
        let done = ChatContent::Activity {
            activity: ChatActivityKind::Compacted,
            attempt: None,
            max_attempts: None,
        };
        assert_eq!(
            decode_activity_body(&encode_activity_body(&done).unwrap()),
            Some(done)
        );
    }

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
        assert_eq!(
            ChatUserDelivery::from_operation_with_error(
                OperationState::Failed,
                false,
                Some("INDETERMINATE"),
            ),
            ChatUserDelivery::Unknown
        );
        assert_eq!(
            ChatUserDelivery::from_operation_with_error(
                OperationState::Failed,
                false,
                Some("SERVICE_UNAVAILABLE"),
            ),
            ChatUserDelivery::Failed
        );
    }

    #[test]
    fn bounded_chat_text_keeps_cjk_tail_and_hides_truncated_secret() {
        let cjk = "思考摘要测试".repeat(5);
        let (bounded, truncated) = bounded_chat_text(&cjk, 18);
        assert!(truncated);
        assert_eq!(bounded, "思考摘要测试");

        let with_secret = "prefix sk-1234567890abcdef";
        let (redacted, truncated) = bounded_chat_text(with_secret, 14);
        assert!(truncated);
        assert_eq!(redacted, "prefix");
        assert!(!redacted.contains("sk-"));
    }

    #[tokio::test]
    async fn copy_seat_chat_history_preserves_turn_error_and_fork_prefixes() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let now = Utc::now();
        let mut tx = store.pool().begin().await.unwrap();
        for (id, text) in [
            ("turn-error-abc", "CLI failed: model unsupported"),
            ("fork-handoff-abc", "Started a fresh session."),
            ("seat-fork-abc", "Moved from another project."),
            ("normal-reply-abc", "Hello world"),
        ] {
            write_chat_entry(
                &mut tx,
                id,
                store.daemon_epoch(),
                &ChatEntry {
                    id: id.into(),
                    seq: 0,
                    seat_id: "seat-claude-lead".into(),
                    project_id: "proj-starter-guild".into(),
                    thread_key: "seat-claude-lead".into(),
                    turn_id: "turn-1".into(),
                    created_at: now,
                    updated_at: now,
                    rewound_at: None,
                    turn_status: ChatTurnStatus::Failed,
                    truncated: false,
                    attachments: Vec::new(),
                    content: ChatContent::Assistant {
                        text: text.into(),
                        author_label: "Claude".into(),
                    },
                },
            )
            .await
            .unwrap();
        }
        let copied = SqliteStore::copy_seat_chat_history_tx(
            &mut tx,
            store.daemon_epoch(),
            "seat-claude-lead",
            "seat-gpt-lead",
            "proj-starter-guild",
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(copied, 4);

        let page = store
            .chat_history(
                &Principal::Desktop,
                ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some("seat-gpt-lead".into()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let entries = &page.threads[0].entries;
        assert!(entries[0].id.starts_with("turn-error-"));
        assert!(entries[1].id.starts_with("fork-handoff-"));
        assert!(entries[2].id.starts_with("seat-fork-"));
        assert!(!entries[3].id.starts_with("turn-error-"));
    }

    #[tokio::test]
    async fn the_page_of_every_thread_matches_each_threads_own_page() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let request = |thread_key: Option<&str>| ChatHistoryRequest {
            expected_daemon_epoch: store.daemon_epoch(),
            thread_key: thread_key.map(Into::into),
            before_seq: None,
            limit: Some(3),
        };
        let empty = store.chat_history(&Principal::Desktop, request(None)).await;
        assert!(empty.unwrap().threads.is_empty());

        let now = Utc::now();
        // Interleaved, so no thread's rows sit together in the table. "b" is longer than one page.
        for (index, thread_key) in ["b", "a", "b", "c", "b", "b", "a", "b"].iter().enumerate() {
            store
                .write_chat_batch(
                    &format!("op-{index}"),
                    &mut [ChatEntry {
                        id: format!("entry-{index}"),
                        seq: 0,
                        seat_id: "seat-claude-lead".into(),
                        project_id: "proj-starter-guild".into(),
                        thread_key: (*thread_key).into(),
                        turn_id: format!("turn-{index}"),
                        created_at: now,
                        updated_at: now,
                        rewound_at: None,
                        turn_status: ChatTurnStatus::Completed,
                        truncated: false,
                        attachments: Vec::new(),
                        content: ChatContent::Assistant {
                            text: "hi".into(),
                            author_label: "Claude".into(),
                        },
                    }],
                )
                .await
                .unwrap();
        }
        let page = store.chat_history(&Principal::Desktop, request(None)).await;
        let threads = page.unwrap().threads;
        assert_eq!(threads.len(), 3);
        for thread in &threads {
            let own = store
                .chat_history(&Principal::Desktop, request(Some(&thread.thread_key)))
                .await
                .unwrap();
            assert_eq!(own.threads.len(), 1);
            assert_eq!(
                serde_json::to_value(thread).unwrap(),
                serde_json::to_value(&own.threads[0]).unwrap()
            );
            assert_eq!(thread.next_cursor.is_some(), thread.thread_key == "b");
        }
    }

    #[tokio::test]
    async fn tool_call_parsed_command_and_output_round_trip_through_metadata_json() {
        use crate::tool_command::{FileReadAction, ParsedToolCommand, ParsedToolOutput, ToolField};
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let now = Utc::now();

        let parsed_cmd = ParsedToolCommand::FileRead {
            action: FileReadAction::Read,
            path: "src/main.rs".into(),
            start_line: Some(10),
            end_line: Some(40),
            offset: None,
            limit: None,
        };
        let parsed_out = ParsedToolOutput::Structured {
            summary: Some("ok".into()),
            fields: vec![ToolField {
                key: "lines".into(),
                value: "31".into(),
            }],
            unwrapped_from_string: true,
        };

        let mut started = ChatEntry {
            id: "tool-meta-1".into(),
            seq: 0,
            seat_id: "seat-claude-lead".into(),
            project_id: "proj-starter-guild".into(),
            thread_key: "seat-claude-lead".into(),
            turn_id: "turn-meta-1".into(),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Streaming,
            truncated: false,
            attachments: Vec::new(),
            content: ChatContent::ToolCall {
                tool_name: "Read".into(),
                input: "{\"file_path\":\"src/main.rs\"}".into(),
                output: None,
                succeeded: None,
                category: Some("read".into()),
                parsed_command: Some(parsed_cmd.clone()),
                parsed_output: None,
            },
        };
        store
            .write_chat_batch("op-meta-1", std::slice::from_mut(&mut started))
            .await
            .unwrap();

        if let ChatContent::ToolCall {
            output,
            succeeded,
            parsed_output,
            ..
        } = &mut started.content
        {
            *output = Some("{\"lines\":31}".into());
            *succeeded = Some(true);
            *parsed_output = Some(parsed_out.clone());
        }
        started.turn_status = ChatTurnStatus::Completed;
        store
            .write_chat_batch("op-meta-1", std::slice::from_mut(&mut started))
            .await
            .unwrap();

        let page = store
            .chat_history(
                &Principal::Desktop,
                ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some("seat-claude-lead".into()),
                    before_seq: None,
                    limit: Some(10),
                },
            )
            .await
            .unwrap();
        let entry = page.threads[0]
            .entries
            .iter()
            .find(|e| e.id == "tool-meta-1")
            .expect("tool entry stored");
        match &entry.content {
            ChatContent::ToolCall {
                parsed_command,
                parsed_output,
                ..
            } => {
                assert_eq!(parsed_command.as_ref(), Some(&parsed_cmd));
                assert_eq!(parsed_output.as_ref(), Some(&parsed_out));
            }
            other => panic!("expected ToolCall, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn conversation_rewind_hides_chat_history_and_search_while_files_only_preserves_it() {
        use crate::history::{ChatHistoryAroundQuery, SearchKind, SearchQuery};

        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let epoch = store.daemon_epoch();
        let now = Utc::now();

        sqlx::raw_sql(
            "INSERT INTO causal_roots (root_id, created_at, created_at_ms)
             VALUES ('rewind-chat-root', '2026-12-14T00:00:00Z', 1000);
             INSERT INTO operations (op_id, seat_id, project_id, principal_id, client_request_id, request_digest,
                root_causal_id, kind, state, harness_session_id, harness_turn_id, target_thread_key,
                daemon_epoch, created_at, created_at_ms, started_at_ms)
             VALUES
                ('op-rw-1', 'seat-claude-lead', 'proj-starter-guild', 'desktop', 'crq-rw-1', 'd1',
                 'rewind-chat-root', 'user_prompt', 'completed', 'sess-rw', 'turn-rw-1', 'lead',
                 1, '2026-12-14T00:00:01Z', 1000, 1000),
                ('op-rw-2', 'seat-claude-lead', 'proj-starter-guild', 'desktop', 'crq-rw-2', 'd2',
                 'rewind-chat-root', 'user_prompt', 'completed', 'sess-rw', 'turn-rw-2', 'lead',
                 1, '2026-12-14T00:00:02Z', 2000, 2000),
                ('op-rw-3', 'seat-claude-lead', 'proj-starter-guild', 'desktop', 'crq-rw-3', 'd3',
                 'rewind-chat-root', 'user_prompt', 'failed', NULL, NULL, 'lead',
                 1, '2026-12-14T00:00:03Z', 3000, NULL);",
        )
        .execute(store.pool())
        .await
        .unwrap();

        let make_user = |id: &str, turn: &str, text: &str| ChatEntry {
            id: id.into(),
            seq: 0,
            seat_id: "seat-claude-lead".into(),
            project_id: "proj-starter-guild".into(),
            thread_key: "seat-claude-lead".into(),
            turn_id: turn.into(),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            attachments: Vec::new(),
            content: ChatContent::User {
                text: text.into(),
                client_request_id: None,
                delivery: Some(ChatUserDelivery::Delivered),
                refs: ChatMessageRefs::default(),
            },
        };
        let make_assistant = |id: &str, thread: &str, turn: &str, text: &str| ChatEntry {
            id: id.into(),
            seq: 0,
            seat_id: "seat-claude-lead".into(),
            project_id: "proj-starter-guild".into(),
            thread_key: thread.into(),
            turn_id: turn.into(),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            attachments: Vec::new(),
            content: ChatContent::Assistant {
                text: text.into(),
                author_label: "Claude".into(),
            },
        };

        let mut orphan_batch = vec![make_assistant(
            "seat-fork-intro",
            "seat-claude-lead",
            "turn-fork",
            "orphan-keep-marker",
        )];
        store
            .write_chat_batch("seat-fork-intro", &mut orphan_batch)
            .await
            .unwrap();

        let mut turn1_batch = vec![
            make_user("op-rw-1", "turn-rw-1", "keep-turn-one-prompt"),
            make_assistant(
                "asst-rw-1",
                "seat-claude-lead",
                "turn-rw-1",
                "keep-turn-one-reply",
            ),
        ];
        store
            .write_chat_batch("op-rw-1", &mut turn1_batch)
            .await
            .unwrap();

        let mut turn2_batch = vec![
            make_user("op-rw-2", "turn-rw-2", "hide-turn-two-prompt"),
            make_assistant(
                "asst-rw-2",
                "seat-claude-lead",
                "turn-rw-2",
                "hide-turn-two-reply",
            ),
            make_assistant(
                "child-asst-rw-2",
                "child:seat-claude-lead:sub-1",
                "child-turn-9",
                "hide-child-reply",
            ),
        ];
        store
            .write_chat_batch("op-rw-2", &mut turn2_batch)
            .await
            .unwrap();

        let mut turn3_batch = vec![
            make_user("op-rw-3", "op-rw-3", "hide-trailing-failed-prompt"),
            make_assistant(
                "turn-error-op-rw-3",
                "seat-claude-lead",
                "op-rw-3",
                "hide-trailing-failed-error",
            ),
        ];
        store
            .write_chat_batch("op-rw-3", &mut turn3_batch)
            .await
            .unwrap();

        let target = store
            .rewind_target("seat-claude-lead", "sess-rw", "turn-rw-2")
            .await
            .unwrap()
            .expect("target rewind point exists");

        // 1. Files-only rewind (conversation = false) keeps all chat messages visible.
        store
            .record_rewind("seat-claude-lead", &target, false, None)
            .await
            .unwrap();
        let files_only_page = store
            .chat_history(
                &Principal::Desktop,
                ChatHistoryRequest {
                    expected_daemon_epoch: epoch,
                    thread_key: Some("seat-claude-lead".into()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let files_only_ids: Vec<&str> = files_only_page.threads[0]
            .entries
            .iter()
            .map(|e| e.id.as_str())
            .collect();
        assert!(files_only_ids.contains(&"op-rw-1"));
        assert!(files_only_ids.contains(&"op-rw-2"));
        assert!(files_only_ids.contains(&"asst-rw-2"));
        assert!(files_only_ids.contains(&"op-rw-3"));
        assert!(files_only_ids.contains(&"seat-fork-intro"));

        // 2. Conversation rewind (conversation = true) hides Turn 2, its subagent entries, and trailing failed Turn 3.
        store
            .record_rewind("seat-claude-lead", &target, true, None)
            .await
            .unwrap();

        let single_thread = store
            .chat_history(
                &Principal::Desktop,
                ChatHistoryRequest {
                    expected_daemon_epoch: epoch,
                    thread_key: Some("seat-claude-lead".into()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let single_ids: Vec<&str> = single_thread.threads[0]
            .entries
            .iter()
            .map(|e| e.id.as_str())
            .collect();
        assert_eq!(single_ids, vec!["seat-fork-intro", "op-rw-1", "asst-rw-1"]);

        let all_threads = store
            .chat_history(
                &Principal::Desktop,
                ChatHistoryRequest {
                    expected_daemon_epoch: epoch,
                    thread_key: None,
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        assert!(
            !all_threads
                .threads
                .iter()
                .any(|t| t.thread_key == "child:seat-claude-lead:sub-1"),
            "rewound subagent child entries should be excluded from all-thread chat history"
        );
        let lead_all_ids: Vec<&str> = all_threads
            .threads
            .iter()
            .find(|t| t.thread_key == "seat-claude-lead")
            .unwrap()
            .entries
            .iter()
            .map(|e| e.id.as_str())
            .collect();
        assert_eq!(
            lead_all_ids,
            vec!["seat-fork-intro", "op-rw-1", "asst-rw-1"]
        );

        let around_rewound = store
            .chat_history_around(
                &Principal::Desktop,
                epoch,
                &ChatHistoryAroundQuery {
                    thread_key: "seat-claude-lead".into(),
                    entry_id: "asst-rw-2".into(),
                    before: 5,
                    after: 5,
                },
            )
            .await
            .unwrap();
        assert!(around_rewound.entries.is_empty());

        let around_kept = store
            .chat_history_around(
                &Principal::Desktop,
                epoch,
                &ChatHistoryAroundQuery {
                    thread_key: "seat-claude-lead".into(),
                    entry_id: "op-rw-1".into(),
                    before: 5,
                    after: 5,
                },
            )
            .await
            .unwrap();
        let around_kept_ids: Vec<&str> =
            around_kept.entries.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(
            around_kept_ids,
            vec!["seat-fork-intro", "op-rw-1", "asst-rw-1"]
        );

        let search_rewound = store
            .search_history(
                &Principal::Desktop,
                &SearchQuery {
                    query: "hide-turn-two".into(),
                    project_id: None,
                    seat_id: Some("seat-claude-lead".into()),
                    kinds: Some(vec![SearchKind::Chat]),
                    limit: Some(10),
                    cursor: None,
                },
            )
            .await
            .unwrap();
        assert!(search_rewound.items.is_empty());

        let search_trailing = store
            .search_history(
                &Principal::Desktop,
                &SearchQuery {
                    query: "hide-trailing-failed".into(),
                    project_id: None,
                    seat_id: Some("seat-claude-lead".into()),
                    kinds: Some(vec![SearchKind::Chat]),
                    limit: Some(10),
                    cursor: None,
                },
            )
            .await
            .unwrap();
        assert!(search_trailing.items.is_empty());

        let search_kept = store
            .search_history(
                &Principal::Desktop,
                &SearchQuery {
                    query: "keep-turn-one".into(),
                    project_id: None,
                    seat_id: Some("seat-claude-lead".into()),
                    kinds: Some(vec![SearchKind::Chat]),
                    limit: Some(10),
                    cursor: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(search_kept.items.len(), 2);
    }

    #[tokio::test]
    async fn rewind_boundary_excludes_inflight_prompts_follows_steer_and_hides_synthetic_entries() {
        use crate::history::{ChatHistoryAroundQuery, SearchKind, SearchQuery};

        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let epoch = store.daemon_epoch();
        let now = Utc::now();

        sqlx::raw_sql(
            "INSERT INTO causal_roots (root_id, created_at, created_at_ms)
             VALUES ('rewind-edge-root', '2026-12-14T00:00:00Z', 1000);
             INSERT INTO operations (op_id, seat_id, project_id, principal_id, client_request_id, request_digest,
                root_causal_id, kind, state, harness_session_id, harness_turn_id, target_thread_key,
                steered_into_operation_id, daemon_epoch, created_at, created_at_ms, started_at_ms)
             VALUES
                ('op-e1', 'seat-claude-lead', 'proj-starter-guild', 'desktop', 'crq-e1', 'd1',
                 'rewind-edge-root', 'user_prompt', 'completed', 'sess-edge', 'turn-e1', 'lead',
                 NULL, 1, '2026-12-14T00:00:01Z', 1000, 1000),
                ('op-steer-kept', 'seat-claude-lead', 'proj-starter-guild', 'desktop', 'crq-sk', 'd2',
                 'rewind-edge-root', 'user_prompt', 'completed', NULL, NULL, 'lead',
                 'op-e1', 1, '2026-12-14T00:00:01Z', 1100, NULL),
                ('op-steer-early', 'seat-claude-lead', 'proj-starter-guild', 'desktop', 'crq-se', 'd3',
                 'rewind-edge-root', 'user_prompt', 'completed', NULL, NULL, 'lead',
                 'op-e2', 1, '2026-12-14T00:00:01Z', 1500, NULL),
                ('op-e2', 'seat-claude-lead', 'proj-starter-guild', 'desktop', 'crq-e2', 'd4',
                 'rewind-edge-root', 'user_prompt', 'completed', 'sess-edge', 'turn-e2', 'lead',
                 NULL, 1, '2026-12-14T00:00:02Z', 2000, 2000);",
        )
        .execute(store.pool())
        .await
        .unwrap();

        let make_user = |id: &str, turn: &str, text: &str| ChatEntry {
            id: id.into(),
            seq: 0,
            seat_id: "seat-claude-lead".into(),
            project_id: "proj-starter-guild".into(),
            thread_key: "seat-claude-lead".into(),
            turn_id: turn.into(),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            attachments: Vec::new(),
            content: ChatContent::User {
                text: text.into(),
                client_request_id: None,
                delivery: Some(ChatUserDelivery::Delivered),
                refs: ChatMessageRefs::default(),
            },
        };
        let make_assistant = |id: &str, thread: &str, turn: &str, text: &str| ChatEntry {
            id: id.into(),
            seq: 0,
            seat_id: "seat-claude-lead".into(),
            project_id: "proj-starter-guild".into(),
            thread_key: thread.into(),
            turn_id: turn.into(),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            attachments: Vec::new(),
            content: ChatContent::Assistant {
                text: text.into(),
                author_label: "Claude".into(),
            },
        };

        let mut t1 = vec![
            make_user("op-e1", "turn-e1", "edge-keep-turn-1"),
            make_assistant(
                "asst-e1",
                "seat-claude-lead",
                "turn-e1",
                "edge-keep-reply-1",
            ),
        ];
        store
            .write_chat_batch_for_session("op-e1", Some("sess-edge"), &mut t1)
            .await
            .unwrap();

        let mut steer_kept = vec![make_user(
            "op-steer-kept",
            "op-steer-kept",
            "edge-keep-steered-into-1",
        )];
        store
            .write_chat_batch("op-steer-kept", &mut steer_kept)
            .await
            .unwrap();

        let mut wake_before = vec![make_assistant(
            "wake-msg-before",
            "seat-claude-lead",
            "wake-turn-before",
            "edge-keep-wake-before-turn-2",
        )];
        store
            .write_chat_batch_for_session("wake-before-1", Some("sess-edge"), &mut wake_before)
            .await
            .unwrap();

        // Steered prompt originally queued before Turn 2 started (earlier rowid and created_at_ms).
        let mut steer_early = vec![make_user(
            "op-steer-early",
            "op-steer-early",
            "edge-hide-early-steered-into-2",
        )];
        store
            .write_chat_batch("op-steer-early", &mut steer_early)
            .await
            .unwrap();

        let mut t2 = vec![
            make_user("op-e2", "turn-e2", "edge-hide-turn-2"),
            make_assistant(
                "asst-e2",
                "seat-claude-lead",
                "turn-e2",
                "edge-hide-reply-2",
            ),
        ];
        store
            .write_chat_batch_for_session("op-e2", Some("sess-edge"), &mut t2)
            .await
            .unwrap();

        // Autonomous wake and background subagent entries emitted after Turn 2 with synthetic op IDs.
        let mut wake_after = vec![make_assistant(
            "wake-msg-after",
            "seat-claude-lead",
            "wake-turn-after",
            "edge-hide-wake-after-turn-2",
        )];
        store
            .write_chat_batch_for_session("wake-after-1", Some("sess-edge"), &mut wake_after)
            .await
            .unwrap();

        let mut pinned_child = vec![make_assistant(
            "pinned-child-msg",
            "child:seat-claude-lead:bg-1",
            "child-turn-bg",
            "edge-hide-pinned-child-bg",
        )];
        store
            .write_chat_batch_for_session(
                "pinned-child-after-1",
                Some("sess-edge"),
                &mut pinned_child,
            )
            .await
            .unwrap();

        // Legacy synthetic wake row without harnessSessionId metadata.
        let mut wake_legacy = vec![make_assistant(
            "wake-msg-legacy",
            "seat-claude-lead",
            "wake-turn-legacy",
            "edge-hide-legacy-wake",
        )];
        store
            .write_chat_batch("wake-legacy-1", &mut wake_legacy)
            .await
            .unwrap();

        // Capture rewind target boundary BEFORE starting native rewind.
        let target = store
            .rewind_target("seat-claude-lead", "sess-edge", "turn-e2")
            .await
            .unwrap()
            .expect("rewind target resolved");

        // Simulate a brand-new prompt admitted while native rewind is still running (P1).
        sqlx::raw_sql(
            "INSERT INTO operations (op_id, seat_id, project_id, principal_id, client_request_id, request_digest,
                root_causal_id, kind, state, harness_session_id, harness_turn_id, target_thread_key,
                daemon_epoch, created_at, created_at_ms, started_at_ms)
             VALUES
                ('op-during-rewind', 'seat-claude-lead', 'proj-starter-guild', 'desktop', 'crq-during', 'd5',
                 'rewind-edge-root', 'user_prompt', 'queued', NULL, NULL, 'lead',
                 1, '2026-12-14T00:00:05Z', 5000, NULL);",
        )
        .execute(store.pool())
        .await
        .unwrap();
        let mut during_prompt = vec![make_user(
            "op-during-rewind",
            "op-during-rewind",
            "edge-keep-submitted-during-rewind",
        )];
        store
            .write_chat_batch("op-during-rewind", &mut during_prompt)
            .await
            .unwrap();

        let mut wake_during = vec![make_assistant(
            "wake-msg-during",
            "seat-claude-lead",
            "wake-turn-during",
            "edge-keep-post-boundary-wake",
        )];
        store
            .write_chat_batch_for_session("wake-during-1", Some("sess-edge"), &mut wake_during)
            .await
            .unwrap();

        store
            .record_rewind("seat-claude-lead", &target, true, None)
            .await
            .unwrap();

        let (during_rewound, steer_early_rewound, steer_kept_rewound): (i64, i64, i64) = (
            sqlx::query_scalar(
                "SELECT rewound_conversation FROM operations WHERE op_id = 'op-during-rewind'",
            )
            .fetch_one(store.pool())
            .await
            .unwrap(),
            sqlx::query_scalar(
                "SELECT rewound_conversation FROM operations WHERE op_id = 'op-steer-early'",
            )
            .fetch_one(store.pool())
            .await
            .unwrap(),
            sqlx::query_scalar(
                "SELECT rewound_conversation FROM operations WHERE op_id = 'op-steer-kept'",
            )
            .fetch_one(store.pool())
            .await
            .unwrap(),
        );
        assert_eq!(
            during_rewound, 0,
            "prompt admitted during rewind must not be marked rewound"
        );
        assert_eq!(
            steer_early_rewound, 1,
            "early queued prompt steered into rewound turn must be marked rewound"
        );
        assert_eq!(
            steer_kept_rewound, 0,
            "prompt steered into kept turn must stay visible"
        );

        let lead_page = store
            .chat_history(
                &Principal::Desktop,
                ChatHistoryRequest {
                    expected_daemon_epoch: epoch,
                    thread_key: Some("seat-claude-lead".into()),
                    before_seq: None,
                    limit: Some(50),
                },
            )
            .await
            .unwrap();
        let lead_ids: Vec<&str> = lead_page.threads[0]
            .entries
            .iter()
            .map(|e| e.id.as_str())
            .collect();
        assert_eq!(
            lead_ids,
            vec![
                "op-e1",
                "asst-e1",
                "op-steer-kept",
                "wake-msg-before",
                "op-during-rewind",
                "wake-msg-during",
            ]
        );

        let all_pages = store
            .chat_history(
                &Principal::Desktop,
                ChatHistoryRequest {
                    expected_daemon_epoch: epoch,
                    thread_key: None,
                    before_seq: None,
                    limit: Some(50),
                },
            )
            .await
            .unwrap();
        assert!(
            !all_pages
                .threads
                .iter()
                .any(|t| t.thread_key == "child:seat-claude-lead:bg-1"),
            "rewound pinned background subagent thread must be excluded"
        );

        let around_wake = store
            .chat_history_around(
                &Principal::Desktop,
                epoch,
                &ChatHistoryAroundQuery {
                    thread_key: "seat-claude-lead".into(),
                    entry_id: "wake-msg-after".into(),
                    before: 5,
                    after: 5,
                },
            )
            .await
            .unwrap();
        assert!(around_wake.entries.is_empty());

        for hidden_query in [
            "edge-hide-early-steered-into-2",
            "edge-hide-wake-after-turn-2",
            "edge-hide-pinned-child-bg",
            "edge-hide-legacy-wake",
        ] {
            let hits = store
                .search_history(
                    &Principal::Desktop,
                    &SearchQuery {
                        query: hidden_query.into(),
                        project_id: None,
                        seat_id: Some("seat-claude-lead".into()),
                        kinds: Some(vec![SearchKind::Chat]),
                        limit: Some(10),
                        cursor: None,
                    },
                )
                .await
                .unwrap();
            assert!(
                hits.items.is_empty(),
                "rewound entry matching `{hidden_query}` must not appear in search"
            );
        }

        let surviving_hits = store
            .search_history(
                &Principal::Desktop,
                &SearchQuery {
                    query: "edge-keep-submitted-during-rewind".into(),
                    project_id: None,
                    seat_id: Some("seat-claude-lead".into()),
                    kinds: Some(vec![SearchKind::Chat]),
                    limit: Some(10),
                    cursor: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(surviving_hits.items.len(), 1);
    }
}
