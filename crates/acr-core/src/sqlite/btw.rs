//! Durable storage for multi-session `/btw` side chats (`btw_chats`, `btw_entries`,
//! `btw_attachments`). Writes occur only at question start and turn completion (never during
//! streaming).

use chrono::{DateTime, Utc};
use sqlx::{Row, SqliteConnection};

use crate::btw::{BtwChat, BtwPhase, BtwSummary};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ProjectId, SeatId};
use crate::policy::BtwMention;
use crate::sqlite::chat::{ChatBtwMention, ChatEntry};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

fn storage(err: sqlx::Error) -> CoreError {
    CoreError::Storage(err.to_string())
}

/// Lightweight metadata row from `btw_chats` (without deserializing every entry).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersistedBtwMeta {
    pub project_id: ProjectId,
    pub next_seq: i64,
    pub summary: BtwSummary,
    pub error: Option<String>,
}

/// Parameters for persisting the start of a new `/btw` side chat (turn 1).
pub struct NewBtwChatRecord<'a> {
    pub btw_id: &'a str,
    pub seat_id: &'a str,
    pub project_id: &'a str,
    pub title: &'a str,
    pub forked_from_session: bool,
    pub next_seq: i64,
    pub user_entry: &'a ChatEntry,
    pub attachment_ids: &'a [String],
    pub now: DateTime<Utc>,
}

/// Parameters for persisting the start of a follow-up turn on an existing `/btw` side chat.
pub struct FollowupBtwTurnRecord<'a> {
    pub btw_id: &'a str,
    pub turn: u32,
    pub replace_turn: Option<u32>,
    pub replacement_title_if_first: Option<&'a str>,
    pub forked_from_session: bool,
    pub next_seq: i64,
    pub user_entry: &'a ChatEntry,
    pub attachment_ids: &'a [String],
    pub now: DateTime<Utc>,
}

/// Parameters for settling a completed, cancelled, or failed `/btw` turn.
pub struct FinishBtwTurnRecord<'a> {
    pub btw_id: &'a str,
    pub turn: u32,
    pub phase: BtwPhase,
    pub forked_from_session: bool,
    pub error: Option<&'a str>,
    pub next_seq: i64,
    pub entries: &'a [ChatEntry],
    pub now: DateTime<Utc>,
}

fn decode_meta(row: &sqlx::sqlite::SqliteRow) -> CoreResult<PersistedBtwMeta> {
    let phase: BtwPhase = parse_enum(row.get("phase"))?;
    let turn_i64: i64 = row.get("turn");
    let turn = u32::try_from(turn_i64).unwrap_or(1).max(1);
    Ok(PersistedBtwMeta {
        project_id: row.get("project_id"),
        next_seq: row.get("next_seq"),
        summary: BtwSummary {
            btw_id: row.get("btw_id"),
            seat_id: row.get("seat_id"),
            title: row.get("title"),
            phase,
            turn,
            forked_from_session: row.get::<i64, _>("forked_from_session") != 0,
            created_at: parse_rfc3339(row.get("created_at"))?,
            updated_at: parse_rfc3339(row.get("updated_at"))?,
        },
        error: row.get("error"),
    })
}

fn phase_sql_str(phase: BtwPhase) -> CoreResult<String> {
    if phase == BtwPhase::Ended {
        return Err(CoreError::Storage(
            "BtwPhase::Ended cannot be persisted in btw_chats".into(),
        ));
    }
    enum_str(&phase)
}

/// The mentioned side chats with their titles, once each. A message keeps this copy, so it can name
/// a side chat that is closed later.
pub(super) async fn name_btw_mentions(
    conn: &mut SqliteConnection,
    mentions: &[BtwMention],
) -> CoreResult<Vec<ChatBtwMention>> {
    let mut named: Vec<ChatBtwMention> = Vec::with_capacity(mentions.len());
    for BtwMention { btw_id } in mentions {
        if named.iter().any(|mention| mention.btw_id == *btw_id) {
            continue;
        }
        let title: Option<String> =
            sqlx::query_scalar("SELECT title FROM btw_chats WHERE btw_id = ?")
                .bind(btw_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(storage)?;
        named.extend(title.map(|title| ChatBtwMention {
            btw_id: btw_id.clone(),
            title,
        }));
    }
    Ok(named)
}

impl SqliteStore {
    /// Creates a new `/btw` chat row, inserts its first question entry, and pins any attachments
    /// in a single transaction. Returns `Conflict` if `btw_id` already exists.
    pub async fn create_btw_chat(&self, record: &NewBtwChatRecord<'_>) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM btw_chats WHERE btw_id = ?)")
                .bind(record.btw_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(storage)?;
        if exists {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!("side chat `{}` already exists", record.btw_id),
            ));
        }
        let now_str = record.now.to_rfc3339();
        let now_ms = record.now.timestamp_millis().max(0);
        sqlx::query(
            "INSERT INTO btw_chats
                (btw_id, seat_id, project_id, title, phase, turn, forked_from_session, error, next_seq,
                 created_at, created_at_ms, updated_at, updated_at_ms)
             VALUES (?, ?, ?, ?, 'starting', 1, ?, NULL, ?, ?, ?, ?, ?)",
        )
        .bind(record.btw_id)
        .bind(record.seat_id)
        .bind(record.project_id)
        .bind(record.title)
        .bind(i64::from(record.forked_from_session))
        .bind(record.next_seq)
        .bind(&now_str)
        .bind(now_ms)
        .bind(&now_str)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;

        sqlx::query(
            "INSERT INTO btw_entries (btw_id, entry_id, turn, seq, entry_json)
             VALUES (?, ?, 1, ?, ?)",
        )
        .bind(record.btw_id)
        .bind(&record.user_entry.id)
        .bind(record.user_entry.seq)
        .bind(serde_json::to_string(record.user_entry)?)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;

        for (pos, att_id) in record.attachment_ids.iter().enumerate() {
            sqlx::query(
                "INSERT INTO btw_attachments (btw_id, turn, attachment_id, position)
                 VALUES (?, 1, ?, ?)",
            )
            .bind(record.btw_id)
            .bind(att_id)
            .bind(pos as i64)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
            sqlx::query("UPDATE prompt_attachments SET used = 1 WHERE attachment_id = ?")
                .bind(att_id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
        }

        tx.commit().await.map_err(storage)
    }

    /// Starts a follow-up turn on an existing `/btw` chat in one transaction. When `replace_turn`
    /// is `Some(t)`, removes that turn's entries and attachment links first and returns the
    /// deleted `entry_id`s (ordered by `seq ASC`).
    pub async fn start_btw_followup_turn(
        &self,
        record: &FollowupBtwTurnRecord<'_>,
    ) -> CoreResult<Vec<String>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM btw_chats WHERE btw_id = ?)")
                .bind(record.btw_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(storage)?;
        if !exists {
            return Err(CoreError::rejected(
                RejectionCode::NotFound,
                "Side chat has ended; start a new /btw",
            ));
        }

        let mut removed_entry_ids = Vec::new();
        if let Some(replace_turn) = record.replace_turn {
            removed_entry_ids = sqlx::query_scalar(
                "SELECT entry_id FROM btw_entries
                 WHERE btw_id = ? AND turn = ?
                 ORDER BY seq ASC, entry_id ASC",
            )
            .bind(record.btw_id)
            .bind(i64::from(replace_turn))
            .fetch_all(&mut *tx)
            .await
            .map_err(storage)?;

            sqlx::query("DELETE FROM btw_entries WHERE btw_id = ? AND turn = ?")
                .bind(record.btw_id)
                .bind(i64::from(replace_turn))
                .execute(&mut *tx)
                .await
                .map_err(storage)?;

            sqlx::query("DELETE FROM btw_attachments WHERE btw_id = ? AND turn = ?")
                .bind(record.btw_id)
                .bind(i64::from(replace_turn))
                .execute(&mut *tx)
                .await
                .map_err(storage)?;

            // If replacing removed the very first question (no entries remain), refresh `title`.
            if let Some(new_title) = record.replacement_title_if_first {
                let remaining: i64 =
                    sqlx::query_scalar("SELECT COUNT(*) FROM btw_entries WHERE btw_id = ?")
                        .bind(record.btw_id)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(storage)?;
                if remaining == 0 {
                    sqlx::query("UPDATE btw_chats SET title = ? WHERE btw_id = ?")
                        .bind(new_title)
                        .bind(record.btw_id)
                        .execute(&mut *tx)
                        .await
                        .map_err(storage)?;
                }
            }
        }

        let now_str = record.now.to_rfc3339();
        let now_ms = record.now.timestamp_millis().max(0);
        sqlx::query(
            "UPDATE btw_chats
             SET phase = 'starting', turn = ?, forked_from_session = ?, error = NULL,
                 next_seq = ?, updated_at = ?, updated_at_ms = ?
             WHERE btw_id = ?",
        )
        .bind(i64::from(record.turn))
        .bind(i64::from(record.forked_from_session))
        .bind(record.next_seq)
        .bind(&now_str)
        .bind(now_ms)
        .bind(record.btw_id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;

        sqlx::query(
            "INSERT INTO btw_entries (btw_id, entry_id, turn, seq, entry_json)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(btw_id, entry_id) DO UPDATE SET
                 turn = excluded.turn, seq = excluded.seq, entry_json = excluded.entry_json",
        )
        .bind(record.btw_id)
        .bind(&record.user_entry.id)
        .bind(i64::from(record.turn))
        .bind(record.user_entry.seq)
        .bind(serde_json::to_string(record.user_entry)?)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;

        for (pos, att_id) in record.attachment_ids.iter().enumerate() {
            sqlx::query(
                "INSERT INTO btw_attachments (btw_id, turn, attachment_id, position)
                 VALUES (?, ?, ?, ?)",
            )
            .bind(record.btw_id)
            .bind(i64::from(record.turn))
            .bind(att_id)
            .bind(pos as i64)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
            sqlx::query("UPDATE prompt_attachments SET used = 1 WHERE attachment_id = ?")
                .bind(att_id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
        }

        tx.commit().await.map_err(storage)?;
        Ok(removed_entry_ids)
    }

    /// Persists the settled entries and terminal phase of a `/btw` turn in one transaction.
    /// Returns `Ok(false)` without creating any rows if the side chat was closed/deleted while the
    /// turn was running.
    pub async fn finish_btw_turn(&self, record: &FinishBtwTurnRecord<'_>) -> CoreResult<bool> {
        let phase_str = phase_sql_str(record.phase)?;
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let current_turn: Option<i64> =
            sqlx::query_scalar("SELECT turn FROM btw_chats WHERE btw_id = ?")
                .bind(record.btw_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(storage)?;
        let Some(current_turn) = current_turn else {
            return Ok(false);
        };
        if current_turn != i64::from(record.turn) {
            // A newer turn (or replacement) superseded this turn; do not overwrite newer state.
            return Ok(false);
        }

        for entry in record.entries {
            sqlx::query(
                "INSERT INTO btw_entries (btw_id, entry_id, turn, seq, entry_json)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(btw_id, entry_id) DO UPDATE SET
                     seq = excluded.seq, entry_json = excluded.entry_json",
            )
            .bind(record.btw_id)
            .bind(&entry.id)
            .bind(i64::from(record.turn))
            .bind(entry.seq)
            .bind(serde_json::to_string(entry)?)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        }

        let now_str = record.now.to_rfc3339();
        let now_ms = record.now.timestamp_millis().max(0);
        sqlx::query(
            "UPDATE btw_chats
             SET phase = ?, forked_from_session = ?, error = ?, next_seq = MAX(next_seq, ?),
                 updated_at = ?, updated_at_ms = ?
             WHERE btw_id = ?",
        )
        .bind(phase_str)
        .bind(i64::from(record.forked_from_session))
        .bind(record.error)
        .bind(record.next_seq)
        .bind(&now_str)
        .bind(now_ms)
        .bind(record.btw_id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;

        tx.commit().await.map_err(storage)?;
        Ok(true)
    }

    /// Reads lightweight metadata for one open `/btw` side chat.
    pub async fn get_btw_meta(&self, btw_id: &str) -> CoreResult<Option<PersistedBtwMeta>> {
        let row = sqlx::query(
            "SELECT btw_id, seat_id, project_id, title, phase, turn, forked_from_session,
                    error, next_seq, created_at, updated_at
             FROM btw_chats
             WHERE btw_id = ?",
        )
        .bind(btw_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage)?;
        row.as_ref().map(decode_meta).transpose()
    }

    /// Lists all open `/btw` side chats visible within optional project/seat resource scopes,
    /// ordered oldest first (`created_at_ms ASC, btw_id ASC`).
    pub async fn list_btw_metas_scoped(
        &self,
        projects: Option<&[String]>,
        seats: Option<&[String]>,
    ) -> CoreResult<Vec<PersistedBtwMeta>> {
        let rows = sqlx::query(
            "SELECT btw_id, seat_id, project_id, title, phase, turn, forked_from_session,
                    error, next_seq, created_at, updated_at
             FROM btw_chats
             ORDER BY created_at_ms ASC, btw_id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let meta = decode_meta(&row)?;
            if let Some(allowed_projects) = projects {
                if !allowed_projects.iter().any(|p| p == &meta.project_id) {
                    continue;
                }
            }
            if let Some(allowed_seats) = seats {
                if !allowed_seats.iter().any(|s| s == &meta.summary.seat_id) {
                    continue;
                }
            }
            out.push(meta);
        }
        Ok(out)
    }

    /// Loads one open `/btw` side chat with all persisted entries ordered oldest first (`seq ASC`),
    /// along with `(project_id, next_seq, entries_with_turns)`.
    pub async fn load_btw_chat_with_turns(
        &self,
        btw_id: &str,
    ) -> CoreResult<Option<(PersistedBtwMeta, Vec<(u32, ChatEntry)>)>> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let meta_row = sqlx::query(
            "SELECT btw_id, seat_id, project_id, title, phase, turn, forked_from_session,
                    error, next_seq, created_at, updated_at
             FROM btw_chats
             WHERE btw_id = ?",
        )
        .bind(btw_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?;
        let Some(meta_row) = meta_row else {
            return Ok(None);
        };
        let meta = decode_meta(&meta_row)?;
        let entry_rows = sqlx::query(
            "SELECT turn, entry_json FROM btw_entries
             WHERE btw_id = ?
             ORDER BY seq ASC, entry_id ASC",
        )
        .bind(btw_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;

        let mut entries = Vec::with_capacity(entry_rows.len());
        for row in entry_rows {
            let turn = u32::try_from(row.get::<i64, _>("turn")).unwrap_or(1).max(1);
            let entry: ChatEntry = serde_json::from_str(row.get("entry_json"))?;
            entries.push((turn, entry));
        }
        Ok(Some((meta, entries)))
    }

    /// Convenience loader returning `(project_id, next_seq, BtwChat)`.
    pub async fn load_btw_chat(
        &self,
        btw_id: &str,
    ) -> CoreResult<Option<(ProjectId, i64, BtwChat)>> {
        let Some((meta, entries_with_turns)) = self.load_btw_chat_with_turns(btw_id).await? else {
            return Ok(None);
        };
        let entries = entries_with_turns.into_iter().map(|(_, e)| e).collect();
        Ok(Some((
            meta.project_id,
            meta.next_seq,
            BtwChat {
                summary: meta.summary,
                entries,
                error: meta.error,
            },
        )))
    }

    /// Deletes a single `/btw` side chat (cascading `btw_entries` and `btw_attachments`).
    /// Returns `(seat_id, project_id, forked_from_session)` if a row was deleted.
    pub async fn delete_btw_chat(
        &self,
        btw_id: &str,
    ) -> CoreResult<Option<(SeatId, ProjectId, bool)>> {
        let row = sqlx::query(
            "DELETE FROM btw_chats WHERE btw_id = ?
             RETURNING seat_id, project_id, forked_from_session",
        )
        .bind(btw_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage)?;
        Ok(row.map(|r| {
            (
                r.get("seat_id"),
                r.get("project_id"),
                r.get::<i64, _>("forked_from_session") != 0,
            )
        }))
    }

    /// Deletes every persisted `/btw` side chat belonging to `seat_id` (used when retiring a seat).
    /// Returns `(btw_id, forked_from_session)` for each deleted row so the daemon can emit `Ended`.
    pub async fn delete_btws_for_seat(&self, seat_id: &str) -> CoreResult<Vec<(String, bool)>> {
        let rows = sqlx::query(
            "DELETE FROM btw_chats WHERE seat_id = ?
             RETURNING btw_id, forked_from_session",
        )
        .bind(seat_id)
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        Ok(rows
            .into_iter()
            .map(|r| (r.get("btw_id"), r.get::<i64, _>("forked_from_session") != 0))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::PromptInputEnvelope;
    use crate::domain::DispatchTarget;
    use crate::policy::{OperationAdmissionRequest, Principal};
    use crate::sqlite::chat::{ChatContent, ChatMessageRefs, ChatTurnStatus, ChatUserDelivery};
    use std::path::Path;

    fn sample_user_entry(btw_id: &str, turn: u32, seq: i64, text: &str) -> ChatEntry {
        let now = Utc::now();
        let turn_id = if turn == 1 {
            btw_id.to_owned()
        } else {
            format!("{btw_id}-t{turn}")
        };
        ChatEntry {
            id: format!("{btw_id}-t{turn}-user"),
            seq,
            seat_id: "seat-gpt-lead".into(),
            project_id: "proj-starter-guild".into(),
            thread_key: turn_id.clone(),
            turn_id,
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Streaming,
            truncated: false,
            attachments: Vec::new(),
            content: ChatContent::User {
                text: text.into(),
                client_request_id: None,
                delivery: Some(ChatUserDelivery::Delivered),
                refs: ChatMessageRefs::default(),
            },
        }
    }

    #[tokio::test]
    async fn btw_tables_persist_replace_cascade_and_reject_duplicate_id() {
        let store = SqliteStore::open(Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let now = Utc::now();
        let btw_id = "btw-550e8400-e29b-41d4-a716-446655440000";
        let u1 = sample_user_entry(btw_id, 1, 1, "First Q");

        store
            .create_btw_chat(&NewBtwChatRecord {
                btw_id,
                seat_id: "seat-gpt-lead",
                project_id: "proj-starter-guild",
                title: "First Q",
                forked_from_session: true,
                next_seq: 1,
                user_entry: &u1,
                attachment_ids: &[],
                now,
            })
            .await
            .unwrap();

        // Duplicate create must fail with Conflict.
        let dup = store
            .create_btw_chat(&NewBtwChatRecord {
                btw_id,
                seat_id: "seat-gpt-lead",
                project_id: "proj-starter-guild",
                title: "Dup",
                forked_from_session: false,
                next_seq: 1,
                user_entry: &u1,
                attachment_ids: &[],
                now,
            })
            .await
            .unwrap_err();
        assert_eq!(dup.to_wire_rejection().code, RejectionCode::Conflict);

        // Settle turn 1 as failed, then replace turn 1 with turn 2.
        let mut u1_failed = u1.clone();
        u1_failed.turn_status = ChatTurnStatus::Failed;
        assert!(store
            .finish_btw_turn(&FinishBtwTurnRecord {
                btw_id,
                turn: 1,
                phase: BtwPhase::Failed,
                forked_from_session: true,
                error: Some("boom"),
                next_seq: 1,
                entries: &[u1_failed],
                now,
            })
            .await
            .unwrap());

        let u2 = sample_user_entry(btw_id, 2, 2, "Second Q");
        let removed = store
            .start_btw_followup_turn(&FollowupBtwTurnRecord {
                btw_id,
                turn: 2,
                replace_turn: Some(1),
                replacement_title_if_first: Some("Second Q"),
                forked_from_session: false,
                next_seq: 2,
                user_entry: &u2,
                attachment_ids: &[],
                now,
            })
            .await
            .unwrap();
        assert_eq!(removed, vec![format!("{btw_id}-t1-user")]);

        let (_, _, loaded) = store.load_btw_chat(btw_id).await.unwrap().unwrap();
        assert_eq!(loaded.summary.title, "Second Q");
        assert_eq!(loaded.summary.turn, 2);
        assert_eq!(loaded.entries.len(), 1);
        assert_eq!(loaded.entries[0].id, u2.id);

        // A message that mentions it names it for good, also after it is closed.
        let mention = |id: &str| BtwMention { btw_id: id.into() };
        let op_id = store
            .admit_operation(
                &Principal::Desktop,
                &OperationAdmissionRequest {
                    client_request_id: "req-mention".into(),
                    target: DispatchTarget::Seat {
                        seat_id: "seat-claude-lead".into(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "Use the side chat".into(),
                        attributed_context: Vec::new(),
                    },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                    artifact_mentions: Vec::new(),
                    btw_mentions: vec![mention(btw_id), mention(btw_id), mention("btw-gone")],
                    attachment_ids: Vec::new(),
                },
            )
            .await
            .unwrap()
            .ack
            .operation_id;
        store.delete_btw_chat(btw_id).await.unwrap().unwrap();
        let sent = store.chat_user_entry(&op_id).await.unwrap().unwrap();
        let ChatContent::User { refs, .. } = &sent.content else {
            panic!("expected the user message");
        };
        assert_eq!(
            refs.btw_mentions,
            [ChatBtwMention {
                btw_id: btw_id.into(),
                title: "Second Q".into(),
            }]
        );
        store
            .create_btw_chat(&NewBtwChatRecord {
                btw_id,
                seat_id: "seat-gpt-lead",
                project_id: "proj-starter-guild",
                title: "First Q",
                forked_from_session: true,
                next_seq: 1,
                user_entry: &u1,
                attachment_ids: &[],
                now,
            })
            .await
            .unwrap();

        // Cascade delete when seat is deleted.
        sqlx::query("DELETE FROM seat_instances WHERE seat_id = 'seat-gpt-lead'")
            .execute(store.pool())
            .await
            .unwrap();
        assert!(store.load_btw_chat(btw_id).await.unwrap().is_none());
        let remaining_entries: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM btw_entries WHERE btw_id = ?")
                .bind(btw_id)
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(remaining_entries, 0);
    }
}
