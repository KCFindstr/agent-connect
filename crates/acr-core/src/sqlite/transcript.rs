use chrono::{DateTime, Utc};
use sqlx::Row;

use crate::domain::HarnessKind;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::transcript::{is_native_session_uuid, TurnTranscriptQuery};

use super::{history::storage, parse_enum, parse_rfc3339, SqliteStore};

pub struct RecordedTurn {
    pub op_id: Option<String>,
    pub seat_id: String,
    pub harness: Option<HarnessKind>,
    pub connection_id: Option<String>,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub lead: bool,
}

pub(super) fn unknown_session() -> CoreError {
    CoreError::rejected(
        RejectionCode::SeatNotFound,
        "turn session is not recorded for this seat",
    )
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 512 && !value.chars().any(char::is_control)
}

impl SqliteStore {
    pub async fn recorded_turn_for_transcript(
        &self,
        query: &TurnTranscriptQuery,
    ) -> CoreResult<RecordedTurn> {
        let row = match (
            query.op_id.as_deref(), query.seat_id.as_deref(), query.harness_session_id.as_deref(), query.turn_id.as_deref(),
        ) {
            (Some(op), None, None, None) if valid_id(op) => sqlx::query(
                "SELECT o.op_id, o.target_thread_key, o.harness_turn_id AS turn_id, h.connection_id,
                        o.seat_id, h.harness, h.harness_session_id
                 FROM operations o LEFT JOIN harness_sessions h ON h.connection_id = o.connection_id
                   AND h.seat_id = o.seat_id AND h.daemon_epoch = o.daemon_epoch AND h.conn_gen = o.conn_gen
                   AND (o.harness_session_id IS NULL OR o.harness_session_id = h.harness_session_id)
                 WHERE o.op_id = ?",
            ).bind(op).fetch_optional(&self.pool).await.map_err(storage)?,
            (None, Some(seat), Some(session), Some(turn)) => {
                if !valid_id(seat) || !is_native_session_uuid(session) || !valid_id(turn) {
                    return Err(unknown_session());
                }
                sqlx::query(
                    "SELECT o.op_id, COALESCE(o.target_thread_key, 'lead') AS target_thread_key, ?1 AS turn_id,
                            h.connection_id, h.seat_id, h.harness, h.harness_session_id
                     FROM harness_sessions h LEFT JOIN operations o ON o.connection_id = h.connection_id
                       AND o.harness_turn_id = ?1 AND h.daemon_epoch = o.daemon_epoch AND h.conn_gen = o.conn_gen
                       AND h.seat_id = o.seat_id AND (o.harness_session_id IS NULL OR o.harness_session_id = h.harness_session_id)
                     WHERE h.seat_id = ?2 AND h.harness_session_id = ?3
                     ORDER BY o.op_id IS NULL, h.created_at_ms DESC, h.connection_id DESC LIMIT 1",
                ).bind(turn).bind(seat).bind(session).fetch_optional(&self.pool).await.map_err(storage)?
            }
            _ => return Err(CoreError::rejected(RejectionCode::InvalidInput,
                "provide opId or seatId, harnessSessionId and turnId")),
        }.ok_or_else(unknown_session)?;
        let session_id = row
            .get::<Option<String>, _>("harness_session_id")
            .filter(|id| valid_id(id));
        let turn_id = row
            .get::<Option<String>, _>("turn_id")
            .filter(|id| valid_id(id));
        if query.op_id.is_none() && (session_id.is_none() || turn_id.is_none()) {
            return Err(unknown_session());
        }
        Ok(RecordedTurn {
            op_id: row.get("op_id"),
            seat_id: row.get("seat_id"),
            harness: row
                .get::<Option<&str>, _>("harness")
                .map(parse_enum)
                .transpose()?,
            connection_id: row.get("connection_id"),
            session_id,
            turn_id,
            lead: row.get::<&str, _>("target_thread_key") == "lead",
        })
    }

    pub(super) async fn turn_transcript_approvals(
        &self,
        session: &RecordedTurn,
    ) -> CoreResult<Vec<(DateTime<Utc>, crate::transcript::TranscriptItem)>> {
        let (Some(connection_id), Some(turn_id)) = (&session.connection_id, &session.turn_id)
        else {
            return Ok(Vec::new());
        };
        let rows = sqlx::query(
            "SELECT title, risk_class, chosen, created_at FROM approvals
             WHERE connection_id = ? AND seat_id = ? AND turn_id = ?
             ORDER BY created_at_ms, approval_id LIMIT ?",
        )
        .bind(connection_id)
        .bind(&session.seat_id)
        .bind(turn_id)
        .bind((crate::transcript::TRANSCRIPT_ITEMS + 1) as u32)
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        rows.iter()
            .map(|row| {
                Ok((
                    parse_rfc3339(row.get("created_at"))?,
                    crate::transcript::TranscriptItem::Approval {
                        title: row.get("title"),
                        risk: Some(parse_enum(row.get("risk_class"))?),
                        chosen: row
                            .get::<Option<&str>, _>("chosen")
                            .map(parse_enum)
                            .transpose()?,
                    },
                ))
            })
            .collect()
    }
}
