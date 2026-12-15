//! The persona each seat wears, and which revision each conversation already knows.

use chrono::Utc;
use sqlx::{Row, SqliteConnection};

use super::SqliteStore;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::persona::{
    is_valid_custom_persona_id, CustomPersona, SeatPersona, SeatPersonaMap, SeatPersonaRecord,
    MAX_CUSTOM_PERSONAS,
};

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

pub(crate) async fn list_custom_personas_tx(
    conn: &mut SqliteConnection,
) -> CoreResult<Vec<CustomPersona>> {
    let rows = sqlx::query(
        "SELECT persona_json, revision
         FROM custom_personas
         WHERE deleted_at IS NULL
         ORDER BY created_at ASC, persona_id ASC",
    )
    .fetch_all(conn)
    .await
    .map_err(storage)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let json: String = row.get("persona_json");
        let mut parsed: CustomPersona = serde_json::from_str(&json)?;
        parsed.revision = Some(row.get("revision"));
        out.push(parsed);
    }
    Ok(out)
}

const CUSTOM_PERSONA_TOMBSTONE_JSON: &str = "{\"tombstone\":true}";
const CUSTOM_PERSONA_TOMBSTONE_FAMILY: &str = "_tombstone";
const MAX_CUSTOM_PERSONA_TOMBSTONES: i64 = 4096;

impl SqliteStore {
    pub async fn list_custom_personas(&self) -> CoreResult<Vec<CustomPersona>> {
        let mut conn = self.pool.acquire().await.map_err(storage)?;
        list_custom_personas_tx(&mut conn).await
    }

    pub async fn save_custom_persona(&self, persona: &CustomPersona) -> CoreResult<CustomPersona> {
        self.save_custom_persona_checked(persona, None).await
    }

    /// Saves a custom persona with optional optimistic concurrency checking (`expected_revision`).
    ///
    /// - `expected_revision == Some(0)` asserts the persona does not exist yet.
    /// - `expected_revision == Some(n)` (n >= 1) asserts the live row is currently at revision `n`.
    /// - Tombstoned (soft-deleted) rows reject ALL writes with `RevisionConflict` so late or stale
    ///   saves from another tab/device can never resurrect a deleted persona ID.
    pub async fn save_custom_persona_checked(
        &self,
        persona: &CustomPersona,
        expected_revision: Option<i64>,
    ) -> CoreResult<CustomPersona> {
        if expected_revision.is_some_and(|rev| rev < 0) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "expected revision must be non-negative",
            ));
        }
        let mut cleaned = persona.cleaned()?;
        cleaned.revision = None;
        let json = serde_json::to_string(&cleaned)?;
        let now = Utc::now().to_rfc3339();
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let existing: Option<(i64, Option<String>)> = sqlx::query_as(
            "SELECT revision, deleted_at FROM custom_personas WHERE persona_id = ?",
        )
        .bind(&cleaned.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?;

        let new_revision = match existing {
            Some((_cur_rev, Some(_deleted_at))) => {
                return Err(CoreError::rejected(
                    RejectionCode::RevisionConflict,
                    "this custom persona was already deleted",
                ));
            }
            Some((cur_rev, None)) => {
                if expected_revision.is_some_and(|exp| exp != cur_rev) {
                    return Err(CoreError::rejected(
                        RejectionCode::RevisionConflict,
                        "the custom persona was changed meanwhile",
                    ));
                }
                let next_rev = cur_rev + 1;
                sqlx::query(
                    "UPDATE custom_personas
                     SET family = ?, persona_json = ?, revision = ?, updated_at = ?
                     WHERE persona_id = ? AND deleted_at IS NULL",
                )
                .bind(&cleaned.family)
                .bind(&json)
                .bind(next_rev)
                .bind(&now)
                .bind(&cleaned.id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
                next_rev
            }
            None => {
                if expected_revision.is_some_and(|exp| exp != 0) {
                    return Err(CoreError::rejected(
                        RejectionCode::RevisionConflict,
                        "the custom persona no longer exists at the expected revision",
                    ));
                }
                let count: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM custom_personas WHERE deleted_at IS NULL",
                )
                .fetch_one(&mut *tx)
                .await
                .map_err(storage)?;
                if count as usize >= MAX_CUSTOM_PERSONAS {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidPersona,
                        format!("custom persona limit ({MAX_CUSTOM_PERSONAS}) reached"),
                    ));
                }
                sqlx::query(
                    "INSERT INTO custom_personas (persona_id, family, persona_json, revision, created_at, updated_at, deleted_at)
                     VALUES (?, ?, ?, 1, ?, ?, NULL)",
                )
                .bind(&cleaned.id)
                .bind(&cleaned.family)
                .bind(&json)
                .bind(&now)
                .bind(&now)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
                1
            }
        };
        tx.commit().await.map_err(storage)?;
        cleaned.revision = Some(new_revision);
        Ok(cleaned)
    }

    pub async fn delete_custom_persona(&self, persona_id: &str) -> CoreResult<bool> {
        self.delete_custom_persona_checked(persona_id, None).await
    }

    /// Soft-deletes a custom persona, leaving a monotonic revision tombstone so late stale writes
    /// cannot re-insert the same ID.
    ///
    /// - Missing rows with a valid `custom.<slug>` ID ALSO record a tombstone (returning `Ok(false)`
    ///   idempotently) so a concurrent delete that races ahead of an in-flight create (`expected_revision = 0`)
    ///   permanently blocks the late create from resurrecting the cancelled persona.
    /// - Already tombstoned rows return `Ok(false)` idempotently.
    /// - Live rows with a mismatched `expected_revision` return `RevisionConflict`.
    pub async fn delete_custom_persona_checked(
        &self,
        persona_id: &str,
        expected_revision: Option<i64>,
    ) -> CoreResult<bool> {
        let trimmed = persona_id.trim();
        if trimmed.is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidPersona,
                "persona id must not be empty",
            ));
        }
        if expected_revision.is_some_and(|rev| rev < 0) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "expected revision must be non-negative",
            ));
        }
        let now = Utc::now().to_rfc3339();
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let existing: Option<(i64, Option<String>)> = sqlx::query_as(
            "SELECT revision, deleted_at FROM custom_personas WHERE persona_id = ?",
        )
        .bind(trimmed)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?;

        match existing {
            Some((_, Some(_))) => {
                tx.commit().await.map_err(storage)?;
                Ok(false)
            }
            None => {
                if is_valid_custom_persona_id(trimmed) {
                    sqlx::query(
                        "INSERT INTO custom_personas (persona_id, family, persona_json, revision, created_at, updated_at, deleted_at)
                         VALUES (?, ?, ?, 1, ?, ?, ?)",
                    )
                    .bind(trimmed)
                    .bind(CUSTOM_PERSONA_TOMBSTONE_FAMILY)
                    .bind(CUSTOM_PERSONA_TOMBSTONE_JSON)
                    .bind(&now)
                    .bind(&now)
                    .bind(&now)
                    .execute(&mut *tx)
                    .await
                    .map_err(storage)?;
                    // Bound tombstone growth so repeated deletes of nonexistent IDs cannot grow unbounded.
                    sqlx::query(
                        "DELETE FROM custom_personas
                         WHERE deleted_at IS NOT NULL
                           AND persona_id NOT IN (
                               SELECT persona_id FROM custom_personas
                               WHERE deleted_at IS NOT NULL
                               ORDER BY deleted_at DESC, persona_id DESC
                               LIMIT ?
                           )",
                    )
                    .bind(MAX_CUSTOM_PERSONA_TOMBSTONES)
                    .execute(&mut *tx)
                    .await
                    .map_err(storage)?;
                }
                tx.commit().await.map_err(storage)?;
                Ok(false)
            }
            Some((cur_rev, None)) => {
                if expected_revision.is_some_and(|exp| exp != cur_rev) {
                    return Err(CoreError::rejected(
                        RejectionCode::RevisionConflict,
                        "the custom persona was changed before deletion",
                    ));
                }
                let res = sqlx::query(
                    "UPDATE custom_personas
                     SET persona_json = ?, revision = ?, updated_at = ?, deleted_at = ?
                     WHERE persona_id = ? AND deleted_at IS NULL",
                )
                .bind(CUSTOM_PERSONA_TOMBSTONE_JSON)
                .bind(cur_rev + 1)
                .bind(&now)
                .bind(&now)
                .bind(trimmed)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
                tx.commit().await.map_err(storage)?;
                Ok(res.rows_affected() > 0)
            }
        }
    }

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persona::{CustomPersona, CustomPersonaLines, LocalizedText};

    fn sample_custom_persona(id: &str) -> CustomPersona {
        CustomPersona {
            schema_version: 1,
            id: id.to_string(),
            family: "gemini".to_string(),
            built_in: false,
            name: LocalizedText {
                en: "Starry Scout".to_string(),
                zh: "星芒斥候".to_string(),
            },
            archetype: LocalizedText {
                en: "Night Owl".to_string(),
                zh: "夜行猫头鹰".to_string(),
            },
            self_name: LocalizedText {
                en: "I".to_string(),
                zh: "本喵".to_string(),
            },
            user_title: LocalizedText {
                en: "Captain".to_string(),
                zh: "队长".to_string(),
            },
            voice: LocalizedText {
                en: "Stay concise and upbeat.".to_string(),
                zh: "简洁又有活力。".to_string(),
            },
            accent: "#8b5cf6".to_string(),
            lines: CustomPersonaLines {
                start: LocalizedText {
                    en: "Zooming in!".to_string(),
                    zh: "冲呀！".to_string(),
                },
                ..CustomPersonaLines::default()
            },
            revision: None,
        }
    }

    #[tokio::test]
    async fn custom_personas_crud_and_snapshot_round_trip() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        assert!(store.list_custom_personas().await.unwrap().is_empty());

        let saved = store
            .save_custom_persona(&sample_custom_persona("custom.starry-scout"))
            .await
            .unwrap();
        assert_eq!(saved.id, "custom.starry-scout");
        assert_eq!(saved.revision, Some(1));

        let listed = store.list_custom_personas().await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name.en, "Starry Scout");
        assert_eq!(listed[0].revision, Some(1));

        let snap = store.load_campus_snapshot(Vec::new()).await.unwrap();
        assert_eq!(snap.custom_personas.len(), 1);
        assert_eq!(snap.custom_personas[0].id, "custom.starry-scout");
        assert_eq!(snap.custom_personas[0].revision, Some(1));
        assert_eq!(snap.store_id.as_deref(), Some(store.store_id()));
        assert!(!store.store_id().is_empty());

        let comp = store.load_companion_snapshot().await.unwrap();
        assert_eq!(comp.store_id.as_deref(), Some(store.store_id()));

        assert!(store
            .delete_custom_persona("custom.starry-scout")
            .await
            .unwrap());
        assert!(!store
            .delete_custom_persona("custom.starry-scout")
            .await
            .unwrap());
        assert!(store.list_custom_personas().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn custom_persona_cas_rejects_stale_updates_and_tombstones_block_resurrection() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();

        let mut p1 = sample_custom_persona("custom.cas-target");
        // Creating a missing row with expected_revision = Some(1) must conflict.
        let wrong_create = store
            .save_custom_persona_checked(&p1, Some(1))
            .await
            .unwrap_err();
        assert_eq!(
            wrong_create.to_wire_rejection().code,
            RejectionCode::RevisionConflict
        );

        // Creating with expected_revision = Some(0) succeeds at revision 1.
        let created = store
            .save_custom_persona_checked(&p1, Some(0))
            .await
            .unwrap();
        assert_eq!(created.revision, Some(1));

        // Update from revision 1 -> 2 succeeds.
        p1.name.en = "Starry Scout v2".to_string();
        let v2 = store
            .save_custom_persona_checked(&p1, Some(1))
            .await
            .unwrap();
        assert_eq!(v2.revision, Some(2));

        // Stale update claiming base revision 1 (or 0) must be rejected without mutating v2.
        let mut stale = sample_custom_persona("custom.cas-target");
        stale.name.en = "Stale v1 overwrite".to_string();
        for stale_rev in [Some(0), Some(1)] {
            let err = store
                .save_custom_persona_checked(&stale, stale_rev)
                .await
                .unwrap_err();
            assert_eq!(
                err.to_wire_rejection().code,
                RejectionCode::RevisionConflict
            );
        }
        let after_stale = store.list_custom_personas().await.unwrap();
        assert_eq!(after_stale.len(), 1);
        assert_eq!(after_stale[0].name.en, "Starry Scout v2");
        assert_eq!(after_stale[0].revision, Some(2));

        // Deleting with a stale expected revision (1 vs live 2) must conflict.
        let stale_del = store
            .delete_custom_persona_checked("custom.cas-target", Some(1))
            .await
            .unwrap_err();
        assert_eq!(
            stale_del.to_wire_rejection().code,
            RejectionCode::RevisionConflict
        );
        assert_eq!(store.list_custom_personas().await.unwrap().len(), 1);

        // Deleting at current revision 2 tombstones the row.
        assert!(store
            .delete_custom_persona_checked("custom.cas-target", Some(2))
            .await
            .unwrap());
        assert!(store.list_custom_personas().await.unwrap().is_empty());

        // Repeat delete (even with older expected_revision) is idempotent false.
        assert!(!store
            .delete_custom_persona_checked("custom.cas-target", Some(2))
            .await
            .unwrap());

        // Late save after delete MUST NOT resurrect the tombstoned ID (whether checked or unchecked).
        for exp in [None, Some(0), Some(1), Some(2), Some(3)] {
            let err = store
                .save_custom_persona_checked(&stale, exp)
                .await
                .unwrap_err();
            assert_eq!(
                err.to_wire_rejection().code,
                RejectionCode::RevisionConflict,
                "tombstone must reject late save for expected_revision={exp:?}"
            );
        }
        assert!(store.list_custom_personas().await.unwrap().is_empty());

        // Verify the tombstone cleared the persona body on disk while keeping a monotonic revision.
        let (tomb_rev, tomb_json, tomb_deleted_at): (i64, String, Option<String>) = sqlx::query_as(
            "SELECT revision, persona_json, deleted_at FROM custom_personas WHERE persona_id = ?",
        )
        .bind("custom.cas-target")
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(tomb_rev, 3);
        assert_eq!(tomb_json, CUSTOM_PERSONA_TOMBSTONE_JSON);
        assert!(tomb_deleted_at.is_some());
    }

    #[tokio::test]
    async fn tombstoned_custom_personas_do_not_consume_live_limit() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        // Create and delete one persona, then fill up to MAX_CUSTOM_PERSONAS live rows.
        store
            .save_custom_persona_checked(&sample_custom_persona("custom.tomb-0001"), Some(0))
            .await
            .unwrap();
        assert!(store
            .delete_custom_persona_checked("custom.tomb-0001", Some(1))
            .await
            .unwrap());
        for idx in 0..MAX_CUSTOM_PERSONAS {
            let id = format!("custom.live-{idx:04}");
            store
                .save_custom_persona_checked(&sample_custom_persona(&id), Some(0))
                .await
                .unwrap();
        }
        assert_eq!(
            store.list_custom_personas().await.unwrap().len(),
            MAX_CUSTOM_PERSONAS
        );
        // One more live persona hits the limit.
        let over = store
            .save_custom_persona_checked(&sample_custom_persona("custom.live-over"), Some(0))
            .await
            .unwrap_err();
        assert_eq!(over.to_wire_rejection().code, RejectionCode::InvalidPersona);
    }

    #[tokio::test]
    async fn empty_db_delete_records_tombstone_and_blocks_late_inflight_create() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        assert!(store.list_custom_personas().await.unwrap().is_empty());

        // Delete arrives ahead of an in-flight create on an empty DB.
        assert!(!store
            .delete_custom_persona_checked("custom.inflight-new", Some(0))
            .await
            .unwrap());
        assert!(store.list_custom_personas().await.unwrap().is_empty());

        // Late create PUT(expected_revision=0) or unchecked save MUST be rejected by the tombstone.
        for exp in [Some(0), None, Some(1)] {
            let err = store
                .save_custom_persona_checked(&sample_custom_persona("custom.inflight-new"), exp)
                .await
                .unwrap_err();
            assert_eq!(
                err.to_wire_rejection().code,
                RejectionCode::RevisionConflict,
                "empty-db delete tombstone must block late create for expected_revision={exp:?}"
            );
        }
        assert!(store.list_custom_personas().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn sqlite_store_id_persists_across_reopen_and_differs_between_databases() {
        let root = std::env::temp_dir().join(format!(
            "acr-store-id-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let db_a_path = root.join("db-a.sqlite");
        let db_b_path = root.join("db-b.sqlite");

        let id_a_first = {
            let store_a = SqliteStore::open(&db_a_path, false).await.unwrap();
            let id = store_a.store_id().to_owned();
            assert!(!id.is_empty());
            store_a.close().await;
            id
        };
        let id_a_second = {
            let store_a = SqliteStore::open(&db_a_path, false).await.unwrap();
            let snap = store_a.load_campus_snapshot(Vec::new()).await.unwrap();
            assert_eq!(snap.store_id.as_deref(), Some(id_a_first.as_str()));
            let id = store_a.store_id().to_owned();
            store_a.close().await;
            id
        };
        assert_eq!(id_a_first, id_a_second, "store_id must remain stable across restarts");

        let store_b = SqliteStore::open(&db_b_path, false).await.unwrap();
        assert_ne!(
            store_b.store_id(),
            id_a_first,
            "separate SQLite databases must have distinct store_ids"
        );
        store_b.close().await;
        let _ = std::fs::remove_dir_all(&root);
    }
}
