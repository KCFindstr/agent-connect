//! Durable room presence history (`world_speak`, `world_emote`, `world_move_to`) backed by SQLite
//! so room speeches survive daemon restarts and remain queryable by peers via `world_recent_events`.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqliteRow, QueryBuilder, Row, Sqlite};

use crate::error::{CoreError, CoreResult};
use crate::ids::{ProjectId, SeatId};

use super::retention::RETENTION_BATCH;
use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

/// Maximum number of room events retained in SQLite across restarts.
pub const ROOM_EVENTS_MAX_ENTRIES: i64 = 5_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomEventKind {
    Speak,
    Emote,
    Move,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomEventRecord {
    pub seq: u64,
    pub at: DateTime<Utc>,
    pub kind: RoomEventKind,
    pub seat_id: SeatId,
    pub display_name: String,
    pub project_id: ProjectId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emotion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emote: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NewRoomEvent {
    Speak {
        text: String,
        emotion: Option<String>,
    },
    Emote(String),
    Move(String),
}

#[derive(Debug, Default, Clone)]
pub struct RoomEventsQuery {
    pub project_id: Option<ProjectId>,
    pub seat_id: Option<SeatId>,
    pub kind: Option<RoomEventKind>,
    pub after_seq: Option<u64>,
    pub before_seq: Option<u64>,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomEventsPage {
    pub events: Vec<RoomEventRecord>,
    pub latest_seq: u64,
    pub oldest_seq: Option<u64>,
    pub has_more: bool,
}

fn storage_error(err: sqlx::Error) -> CoreError {
    CoreError::Storage(err.to_string())
}

fn decode_room_event(row: &SqliteRow) -> CoreResult<RoomEventRecord> {
    let seq_i64: i64 = row.get("seq");
    Ok(RoomEventRecord {
        seq: u64::try_from(seq_i64).unwrap_or(0),
        at: parse_rfc3339(row.get("created_at"))?,
        kind: parse_enum(row.get("kind"))?,
        seat_id: row.get("seat_id"),
        display_name: row.get("display_name"),
        project_id: row.get("project_id"),
        text: row.get("text"),
        emotion: row.get("emotion"),
        emote: row.get("emote"),
        target: row.get("target"),
    })
}

impl SqliteStore {
    /// Persists one room presence event (speech, emote, or walk) and enforces bounded retention.
    pub async fn record_room_event(
        &self,
        seat_id: &str,
        display_name: &str,
        project_id: &str,
        deed: NewRoomEvent,
    ) -> CoreResult<RoomEventRecord> {
        self.record_room_event_reporting_prune_error(seat_id, display_name, project_id, deed)
            .await
            .map(|(record, _)| record)
    }

    /// Persists one room presence event and runs retention pruning when guild settings can be read.
    /// If reading guild settings fails, the event still commits and pruning is skipped so room
    /// history is never deleted under an assumed shorter default; the settings error is returned
    /// so callers with logging can warn.
    pub async fn record_room_event_reporting_prune_error(
        &self,
        seat_id: &str,
        display_name: &str,
        project_id: &str,
        deed: NewRoomEvent,
    ) -> CoreResult<(RoomEventRecord, Option<CoreError>)> {
        let now = Utc::now();
        let display_name = crate::redaction::redact_sensitive_text(display_name);
        let (kind, text, emotion, emote, target) = match deed {
            NewRoomEvent::Speak { text, emotion } => (
                RoomEventKind::Speak,
                Some(crate::redaction::redact_sensitive_text(&text)),
                emotion,
                None,
                None,
            ),
            NewRoomEvent::Emote(emote) => (RoomEventKind::Emote, None, None, Some(emote), None),
            NewRoomEvent::Move(target) => (
                RoomEventKind::Move,
                None,
                None,
                None,
                Some(crate::redaction::redact_sensitive_text(&target)),
            ),
        };

        let mut tx = self.pool.begin().await.map_err(storage_error)?;
        let seq_i64: i64 = sqlx::query_scalar(
            "INSERT INTO room_events (created_at, created_at_ms, kind, seat_id, display_name, project_id, text, emotion, emote, target)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             RETURNING seq",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(enum_str(&kind)?)
        .bind(seat_id)
        .bind(&display_name)
        .bind(project_id)
        .bind(&text)
        .bind(&emotion)
        .bind(&emote)
        .bind(&target)
        .fetch_one(&mut *tx)
        .await
        .map_err(storage_error)?;

        let prune_error = match super::devices::load_guild_settings_from(&mut tx).await {
            Ok(settings) => {
                let max_entries = i64::from(
                    settings
                        .effective_u32("retention.worldEvents", None)
                        .clamp(500, 100_000),
                );
                sqlx::query(
                    "DELETE FROM room_events WHERE seq IN (
                        SELECT seq FROM room_events WHERE seq <= (
                            SELECT seq FROM room_events ORDER BY seq DESC LIMIT 1 OFFSET ?
                        ) ORDER BY seq LIMIT ?
                     )",
                )
                .bind(max_entries)
                .bind(RETENTION_BATCH)
                .execute(&mut *tx)
                .await
                .map_err(storage_error)?;
                None
            }
            Err(err) => Some(err),
        };

        tx.commit().await.map_err(storage_error)?;

        Ok((
            RoomEventRecord {
                seq: u64::try_from(seq_i64).unwrap_or(0),
                at: now,
                kind,
                seat_id: seat_id.to_owned(),
                display_name,
                project_id: project_id.to_owned(),
                text,
                emotion,
                emote,
                target,
            },
            prune_error,
        ))
    }

    /// Reads matching room events, returning the newest `limit` matching rows in oldest-first order
    /// alongside the newest sequence number in the log and backward pagination metadata.
    pub async fn list_room_events(&self, query: &RoomEventsQuery) -> CoreResult<RoomEventsPage> {
        let limit = query.limit.clamp(1, 50);
        let mut tx = self.pool.begin().await.map_err(storage_error)?;
        let latest_seq_i64: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(seq), 0) FROM room_events")
                .fetch_one(&mut *tx)
                .await
                .map_err(storage_error)?;

        let mut qb = QueryBuilder::<Sqlite>::new(
            "SELECT seq, created_at, kind, seat_id, display_name, project_id, text, emotion, emote, target
             FROM room_events WHERE 1 = 1",
        );
        if let Some(project_id) = &query.project_id {
            qb.push(" AND project_id = ").push_bind(project_id);
        }
        if let Some(seat_id) = &query.seat_id {
            qb.push(" AND seat_id = ").push_bind(seat_id);
        }
        if let Some(kind) = query.kind {
            qb.push(" AND kind = ").push_bind(enum_str(&kind)?);
        }
        if let Some(after_seq) = query.after_seq.filter(|&seq| seq > 0) {
            let after_i64 = i64::try_from(after_seq).unwrap_or(i64::MAX);
            qb.push(" AND seq > ").push_bind(after_i64);
        }
        if let Some(before_seq) = query.before_seq {
            let before_i64 = i64::try_from(before_seq).unwrap_or(i64::MAX);
            qb.push(" AND seq < ").push_bind(before_i64);
        }
        qb.push(" ORDER BY seq DESC LIMIT ")
            .push_bind((limit + 1) as i64);

        let mut rows = qb
            .build()
            .fetch_all(&mut *tx)
            .await
            .map_err(storage_error)?;
        tx.commit().await.map_err(storage_error)?;

        let has_more = rows.len() > limit;
        if has_more {
            rows.truncate(limit);
        }
        rows.reverse();
        let events: Vec<RoomEventRecord> = rows
            .iter()
            .map(decode_room_event)
            .collect::<CoreResult<_>>()?;
        let oldest_seq = events.first().map(|event| event.seq);

        Ok(RoomEventsPage {
            events,
            latest_seq: u64::try_from(latest_seq_i64).unwrap_or(0),
            oldest_seq,
            has_more,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use uuid::Uuid;

    #[tokio::test]
    async fn room_events_persist_across_restarts_and_page_backwards() {
        let dir = std::env::temp_dir().join(format!("acr-room-events-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("guild.sqlite");

        let store = SqliteStore::open(&db, false).await.unwrap();
        let e1 = store
            .record_room_event(
                "seat-a",
                "Claude",
                "proj-1",
                NewRoomEvent::Speak {
                    text: "Morning everyone!".into(),
                    emotion: Some("happy".into()),
                },
            )
            .await
            .unwrap();
        let e2 = store
            .record_room_event("seat-a", "Claude", "proj-1", NewRoomEvent::Emote("wave".into()))
            .await
            .unwrap();
        let e3 = store
            .record_room_event(
                "seat-b",
                "GPT",
                "proj-1",
                NewRoomEvent::Speak {
                    text: "Tests are green.".into(),
                    emotion: None,
                },
            )
            .await
            .unwrap();
        let _other = store
            .record_room_event(
                "seat-other",
                "Other",
                "proj-2",
                NewRoomEvent::Speak {
                    text: "Secret".into(),
                    emotion: None,
                },
            )
            .await
            .unwrap();
        store.close().await;

        let reopened = SqliteStore::open(&db, false).await.unwrap();
        let speech_page = reopened
            .list_room_events(&RoomEventsQuery {
                project_id: Some("proj-1".into()),
                kind: Some(RoomEventKind::Speak),
                limit: 1,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(speech_page.events.len(), 1);
        assert_eq!(speech_page.events[0].seq, e3.seq);
        assert_eq!(speech_page.oldest_seq, Some(e3.seq));
        assert!(speech_page.has_more);

        let older = reopened
            .list_room_events(&RoomEventsQuery {
                project_id: Some("proj-1".into()),
                kind: Some(RoomEventKind::Speak),
                before_seq: speech_page.oldest_seq,
                limit: 10,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(older.events.len(), 1);
        assert_eq!(older.events[0].seq, e1.seq);
        assert_eq!(older.events[0].text.as_deref(), Some("Morning everyone!"));
        assert!(!older.has_more);

        let after_e1 = reopened
            .list_room_events(&RoomEventsQuery {
                project_id: Some("proj-1".into()),
                after_seq: Some(e1.seq),
                limit: 10,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(
            after_e1
                .events
                .iter()
                .map(|event| event.seq)
                .collect::<Vec<_>>(),
            vec![e2.seq, e3.seq]
        );
        reopened.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn room_events_filter_by_seat_in_memory() {
        let store = SqliteStore::open(Path::new(":memory:"), true)
            .await
            .unwrap();
        store
            .record_room_event(
                "seat-a",
                "Claude",
                "proj-1",
                NewRoomEvent::Speak {
                    text: "One".into(),
                    emotion: None,
                },
            )
            .await
            .unwrap();
        store
            .record_room_event(
                "seat-b",
                "GPT",
                "proj-1",
                NewRoomEvent::Speak {
                    text: "Two".into(),
                    emotion: None,
                },
            )
            .await
            .unwrap();
        let page = store
            .list_room_events(&RoomEventsQuery {
                project_id: Some("proj-1".into()),
                seat_id: Some("seat-a".into()),
                limit: 10,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(page.events.len(), 1);
        assert_eq!(page.events[0].text.as_deref(), Some("One"));
    }

    #[tokio::test]
    async fn corrupt_settings_skips_room_event_pruning_and_missing_row_uses_default() {
        let store = SqliteStore::open(Path::new(":memory:"), true)
            .await
            .unwrap();
        // Pre-populate 5,005 room events (exceeding default 5,000 cap).
        let mut tx = store.pool().begin().await.unwrap();
        for i in 1..=5_005_i64 {
            sqlx::query(
                "INSERT INTO room_events (created_at, created_at_ms, kind, seat_id, display_name, project_id, text)
                 VALUES ('2026-01-01T00:00:00Z', ?, 'speak', 'seat-a', 'Claude', 'proj-1', ?)",
            )
            .bind(i)
            .bind(format!("msg-{i}"))
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms)
             VALUES ('guild_settings', '{corrupt', '2026-01-01T00:00:00Z', 0)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();

        let (rec, warn) = store
            .record_room_event_reporting_prune_error(
                "seat-a",
                "Claude",
                "proj-1",
                NewRoomEvent::Speak {
                    text: "fresh-while-corrupt".into(),
                    emotion: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(rec.text.as_deref(), Some("fresh-while-corrupt"));
        assert!(warn.is_some(), "corrupt settings must report a prune warning");
        let count_corrupt: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM room_events")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(
            count_corrupt, 5_006,
            "corrupt settings must commit new event and skip pruning"
        );

        // Missing settings row falls back to the default (5,000 entries).
        sqlx::query("DELETE FROM daemon_meta WHERE key = 'guild_settings'")
            .execute(store.pool())
            .await
            .unwrap();
        let (_rec2, warn2) = store
            .record_room_event_reporting_prune_error(
                "seat-a",
                "Claude",
                "proj-1",
                NewRoomEvent::Speak {
                    text: "fresh-default".into(),
                    emotion: None,
                },
            )
            .await
            .unwrap();
        assert!(warn2.is_none());
        let count_after: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM room_events")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(count_after, ROOM_EVENTS_MAX_ENTRIES);
    }
}
