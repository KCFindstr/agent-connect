//! The persona each seat wears, and which revision each conversation already knows.

use chrono::Utc;
use sqlx::{Row, SqliteConnection};

use super::SqliteStore;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::persona::{SeatPersona, SeatPersonaMap, SeatPersonaRecord};

fn storage(err: sqlx::Error) -> CoreError {
    CoreError::Storage(err.to_string())
}

/// What a conversation was last told about its persona.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PersonaDelivery {
    pub revision: i64,
    /// Whether it was told to wear one.
    pub active: bool,
}

pub(crate) async fn list_personas_tx(conn: &mut SqliteConnection) -> CoreResult<SeatPersonaMap> {
    let rows = sqlx::query(
        "SELECT p.seat_id, p.persona_json, p.revision FROM seat_personas p
         JOIN seat_instances s ON s.seat_id = p.seat_id
         WHERE s.lifecycle_state = 'active'",
    )
    .fetch_all(conn)
    .await
    .map_err(storage)?;
    rows.into_iter()
        .map(|row| {
            let json: Option<String> = row.get("persona_json");
            let persona = json.map(|json| serde_json::from_str(&json)).transpose()?;
            Ok((
                row.get("seat_id"),
                SeatPersonaRecord {
                    persona,
                    revision: row.get("revision"),
                },
            ))
        })
        .collect()
}

/// Gives a new seat the persona of the one it continues.
pub(crate) async fn copy_persona_tx(
    conn: &mut SqliteConnection,
    persona_json: Option<String>,
    seat_id: &str,
) -> CoreResult<()> {
    if let Some(json) = persona_json {
        sqlx::query(
            "INSERT INTO seat_personas (seat_id, persona_json, revision, updated_at) VALUES (?, ?, 1, ?)",
        )
        .bind(seat_id)
        .bind(json)
        .bind(Utc::now().to_rfc3339())
        .execute(conn)
        .await
        .map_err(storage)?;
    }
    Ok(())
}

pub(crate) async fn persona_json_tx(
    conn: &mut SqliteConnection,
    seat_id: &str,
) -> CoreResult<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT persona_json FROM seat_personas WHERE seat_id = ?")
            .bind(seat_id)
            .fetch_optional(conn)
            .await
            .map_err(storage)?
            .flatten(),
    )
}

impl SqliteStore {
    pub async fn list_seat_personas(&self) -> CoreResult<SeatPersonaMap> {
        let mut conn = self.pool.acquire().await.map_err(storage)?;
        list_personas_tx(&mut conn).await
    }

    pub async fn seat_persona(&self, seat_id: &str) -> CoreResult<Option<SeatPersonaRecord>> {
        Ok(self.list_seat_personas().await?.remove(seat_id))
    }

    /// Stores a persona, or takes it off with `None`. `expected_revision` is 0 before the first one.
    pub async fn set_seat_persona(
        &self,
        seat_id: &str,
        expected_revision: i64,
        persona: Option<&SeatPersona>,
    ) -> CoreResult<SeatPersonaRecord> {
        let persona = persona.map(SeatPersona::cleaned).transpose()?;
        let json = persona.as_ref().map(serde_json::to_string).transpose()?;
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let active: Option<String> =
            sqlx::query_scalar("SELECT lifecycle_state FROM seat_instances WHERE seat_id = ?")
                .bind(seat_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(storage)?;
        if active.as_deref() != Some("active") {
            return Err(CoreError::rejected(
                RejectionCode::SeatNotFound,
                "this seat does not exist any more",
            ));
        }
        let current: Option<(i64, Option<String>)> =
            sqlx::query_as("SELECT revision, persona_json FROM seat_personas WHERE seat_id = ?")
                .bind(seat_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(storage)?;
        if current.as_ref().map_or(0, |(revision, _)| *revision) != expected_revision {
            return Err(CoreError::rejected(
                RejectionCode::RevisionConflict,
                "the persona was changed meanwhile",
            ));
        }
        if current.is_some_and(|(_, stored)| stored == json) {
            return Ok(SeatPersonaRecord {
                persona,
                revision: expected_revision,
            });
        }
        let revision = expected_revision + 1;
        sqlx::query(
            "INSERT INTO seat_personas (seat_id, persona_json, revision, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (seat_id) DO UPDATE SET persona_json = excluded.persona_json,
                 revision = excluded.revision, updated_at = excluded.updated_at",
        )
        .bind(seat_id)
        .bind(json)
        .bind(revision)
        .bind(Utc::now().to_rfc3339())
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(SeatPersonaRecord { persona, revision })
    }

    pub async fn persona_delivery(
        &self,
        seat_id: &str,
        harness_session_id: &str,
    ) -> CoreResult<Option<PersonaDelivery>> {
        let row = sqlx::query(
            "SELECT revision, active FROM persona_deliveries WHERE seat_id = ? AND harness_session_id = ?",
        )
        .bind(seat_id)
        .bind(harness_session_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage)?;
        Ok(row.map(|row| PersonaDelivery {
            revision: row.get("revision"),
            active: row.get("active"),
        }))
    }

    pub async fn record_persona_delivery(
        &self,
        seat_id: &str,
        harness_session_id: &str,
        delivery: PersonaDelivery,
    ) -> CoreResult<()> {
        sqlx::query(
            "INSERT INTO persona_deliveries (seat_id, harness_session_id, revision, active) VALUES (?, ?, ?, ?)
             ON CONFLICT (seat_id, harness_session_id) DO UPDATE SET
                 revision = excluded.revision, active = excluded.active",
        )
        .bind(seat_id)
        .bind(harness_session_id)
        .bind(delivery.revision)
        .bind(delivery.active)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(())
    }

    pub async fn session_locale(
        &self,
        seat_id: &str,
        harness_session_id: &str,
    ) -> CoreResult<Option<String>> {
        let raw: Option<String> =
            sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = 'session_locales'")
                .fetch_optional(&self.pool)
                .await
                .map_err(storage)?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        let entries: Vec<SessionLocaleEntry> = serde_json::from_str(&raw).unwrap_or_default();
        Ok(entries
            .into_iter()
            .find(|entry| {
                entry.seat_id == seat_id && entry.harness_session_id == harness_session_id
            })
            .map(|entry| entry.locale))
    }

    pub async fn record_session_locale(
        &self,
        seat_id: &str,
        harness_session_id: &str,
        locale: &str,
    ) -> CoreResult<()> {
        const MAX_SESSION_LOCALE_ENTRIES: usize = 256;
        let canonical = crate::prompt_templates::normalize_locale(locale).to_owned();
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let raw: Option<String> =
            sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = 'session_locales'")
                .fetch_optional(&mut *tx)
                .await
                .map_err(storage)?;
        let mut entries: Vec<SessionLocaleEntry> = raw
            .as_deref()
            .and_then(|json| serde_json::from_str(json).ok())
            .unwrap_or_default();
        entries.retain(|entry| {
            !(entry.seat_id == seat_id && entry.harness_session_id == harness_session_id)
        });
        entries.push(SessionLocaleEntry {
            seat_id: seat_id.to_owned(),
            harness_session_id: harness_session_id.to_owned(),
            locale: canonical,
        });
        if entries.len() > MAX_SESSION_LOCALE_ENTRIES {
            let drop_count = entries.len() - MAX_SESSION_LOCALE_ENTRIES;
            entries.drain(0..drop_count);
        }
        let encoded = serde_json::to_string(&entries)?;
        let now = Utc::now();
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('session_locales', ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_at_ms = excluded.updated_at_ms",
        )
        .bind(encoded)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(())
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct SessionLocaleEntry {
    seat_id: String,
    harness_session_id: String,
    locale: String,
}
