//! Remote Companion Device Grants, Offline Command Catalog Cache & Guild Settings persistence.

use chrono::Utc;
use sqlx::Row;

use crate::commands::{CommandCatalog, CommandCatalogScope, CommandEntry};
use crate::domain::HarnessKind;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{CatalogRevision, DeviceId, PolicyRevision, SeatId};
use crate::policy::{DeviceGrant, Principal};
use crate::settings::GuildSettings;

use super::{enum_str, parse_rfc3339, SqliteStore};

/// Atomically verifies inside an active SQLite write transaction that a `Principal::RemoteDevice`
/// is NOT revoked AND its live `scopes_json` authorizes `required_action` plus the resolved
/// `(project_id, seat_id)` resource scope (P0-07).
pub(crate) async fn verify_remote_grant_and_scope_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    principal: &Principal,
    required_action: &str,
    project_id: Option<&str>,
    seat_id: Option<&str>,
) -> CoreResult<()> {
    verified_remote_scopes_tx(tx, principal, required_action, project_id, seat_id)
        .await
        .map(|_| ())
}

pub(super) async fn verified_remote_scopes_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    principal: &Principal,
    required_action: &str,
    project_id: Option<&str>,
    seat_id: Option<&str>,
) -> CoreResult<Vec<String>> {
    let Principal::RemoteDevice { device_id, .. } = principal else {
        return Ok(Vec::new());
    };
    let row = sqlx::query(
        "SELECT scopes_json FROM device_grants WHERE device_id = ? AND revoked_at IS NULL",
    )
    .bind(device_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?
    .ok_or_else(|| {
        CoreError::rejected(
            RejectionCode::Unauthorized,
            "Companion device grant revoked",
        )
    })?;
    let scopes_raw: String = row
        .try_get("scopes_json")
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    let scopes: Vec<String> = serde_json::from_str(&scopes_raw)?;

    if !scopes
        .iter()
        .any(|s| s == required_action || s == "companion:*")
    {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!("Companion device grant missing required scope `{required_action}`"),
        ));
    }

    let proj_allow: Vec<&str> = scopes
        .iter()
        .filter_map(|s| s.strip_prefix("project:"))
        .collect();
    let seat_allow: Vec<&str> = scopes
        .iter()
        .filter_map(|s| s.strip_prefix("seat:"))
        .collect();

    if let Some(pid) = project_id {
        if !proj_allow.is_empty() && !proj_allow.iter().any(|p| *p == pid) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("Companion device grant does not include project `{pid}`"),
            ));
        }
        if seat_id.is_none() && !seat_allow.is_empty() {
            // Seat-only grant touching a project-level resource must own at least one seat in that project!
            let matching_seat_count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM seat_instances WHERE project_id = ? AND seat_id IN (SELECT value FROM json_each(?))",
            )
            .bind(pid)
            .bind(serde_json::to_string(&seat_allow)?)
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            if matching_seat_count == 0 {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("seat-scoped Companion device grant does not cover project `{pid}`"),
                ));
            }
        }
    }

    if let Some(sid) = seat_id {
        if !seat_allow.is_empty() && !seat_allow.iter().any(|s| *s == sid) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("Companion device grant does not include seat `{sid}`"),
            ));
        }
        if project_id.is_none() && !proj_allow.is_empty() {
            let seat_proj: Option<String> =
                sqlx::query_scalar("SELECT project_id FROM seat_instances WHERE seat_id = ?")
                    .bind(sid)
                    .fetch_optional(&mut **tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
            if !seat_proj
                .as_deref()
                .is_some_and(|p| proj_allow.iter().any(|a| *a == p))
            {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("Companion device grant does not cover project for seat `{sid}`"),
                ));
            }
        }
    }

    Ok(scopes)
}

/// Pure scope predicate shared by both Companion HTTP routes and the SQLite write transaction (#5):
/// - Requires `companion:write` or `companion:*`.
/// - Rejects any `seat:*` scope (active or retired).
/// - Requires an explicit `project:<project_id>` or `project:*` scope (bare `companion:write` is rejected).
pub fn verify_project_admin_scopes(scopes: &[String], project_id: &str) -> CoreResult<()> {
    if !scopes
        .iter()
        .any(|s| s == "companion:write" || s == "companion:*")
    {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "Companion device grant missing required scope `companion:write`",
        ));
    }

    if scopes.iter().any(|s| s.starts_with("seat:")) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "seat-scoped Companion device grant cannot modify project-wide configuration",
        ));
    }

    let authorized_project = scopes
        .iter()
        .filter_map(|s| s.strip_prefix("project:"))
        .any(|p| p == project_id || p == "*");
    if !authorized_project {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!(
                "Companion device grant requires explicit `project:{project_id}` or `project:*` scope"
            ),
        ));
    }

    Ok(())
}

/// Atomically verifies inside an active SQLite write transaction that a `Principal::RemoteDevice`
/// holds project-management authority for `project_id` using `verify_project_admin_scopes` (#5).
pub(crate) async fn verify_remote_project_admin_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    principal: &Principal,
    project_id: &str,
) -> CoreResult<()> {
    let Principal::RemoteDevice { device_id, .. } = principal else {
        return Ok(());
    };
    let row = sqlx::query(
        "SELECT scopes_json FROM device_grants WHERE device_id = ? AND revoked_at IS NULL",
    )
    .bind(device_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?
    .ok_or_else(|| {
        CoreError::rejected(
            RejectionCode::Unauthorized,
            "Companion device grant revoked",
        )
    })?;
    let scopes_raw: String = row
        .try_get("scopes_json")
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    let scopes: Vec<String> = serde_json::from_str(&scopes_raw)?;

    verify_project_admin_scopes(&scopes, project_id)
}

impl SqliteStore {
    pub async fn enroll_device(
        &self,
        device_id: &DeviceId,
        label: &str,
        scopes: &[String],
        webauthn_cred: Option<&str>,
    ) -> CoreResult<DeviceGrant> {
        let now = Utc::now();
        let scopes_json = serde_json::to_string(scopes)?;
        sqlx::query(
            "INSERT INTO device_grants (device_id, label, scopes_json, pub_key_or_webauthn_cred, created_at, created_at_ms, last_seen_at, last_seen_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(device_id)
        .bind(label)
        .bind(&scopes_json)
        .bind(webauthn_cred)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok(DeviceGrant {
            device_id: device_id.clone(),
            label: label.to_string(),
            scopes: scopes.to_vec(),
            has_webauthn_credential: webauthn_cred.is_some(),
            created_at: now,
            last_seen_at: Some(now),
            revoked_at: None,
        })
    }

    pub async fn get_active_device(&self, device_id: &str) -> CoreResult<Option<DeviceGrant>> {
        let row = sqlx::query(
            "SELECT device_id, label, scopes_json, pub_key_or_webauthn_cred, created_at, last_seen_at, revoked_at
             FROM device_grants WHERE device_id = ? AND revoked_at IS NULL",
        )
        .bind(device_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        row.map(row_to_device).transpose()
    }

    pub async fn list_devices(&self) -> CoreResult<Vec<DeviceGrant>> {
        let rows = sqlx::query(
            "SELECT device_id, label, scopes_json, pub_key_or_webauthn_cred, created_at, last_seen_at, revoked_at
             FROM device_grants ORDER BY created_at_ms DESC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        rows.into_iter().map(row_to_device).collect()
    }

    pub async fn revoke_device(&self, device_id: &str) -> CoreResult<()> {
        let now = Utc::now();
        let res = sqlx::query(
            "UPDATE device_grants SET revoked_at = ?, revoked_at_ms = ? WHERE device_id = ? AND revoked_at IS NULL",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(device_id)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("active device `{device_id}`")));
        }
        Ok(())
    }

    /// Saves offline sleeping-agent command catalog cache (§4.4).
    #[allow(clippy::too_many_arguments)]
    pub async fn save_command_catalog_cache(
        &self,
        harness: HarnessKind,
        cli_version: &str,
        canonical_cwd: &str,
        settings_hash: &str,
        policy_revision: PolicyRevision,
        catalog_revision: CatalogRevision,
        entries: &[CommandEntry],
    ) -> CoreResult<()> {
        let now = Utc::now();
        let entries_json = serde_json::to_string(entries)?;
        sqlx::query(
            "INSERT INTO command_catalog_cache (harness, cli_version, canonical_cwd, settings_hash, policy_revision, catalog_revision, entries_json, updated_at, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(harness, cli_version, canonical_cwd, settings_hash) DO UPDATE SET
               policy_revision = excluded.policy_revision,
               catalog_revision = excluded.catalog_revision,
               entries_json = excluded.entries_json,
               updated_at = excluded.updated_at,
               updated_at_ms = excluded.updated_at_ms",
        )
        .bind(enum_str(&harness)?)
        .bind(cli_version)
        .bind(canonical_cwd)
        .bind(settings_hash)
        .bind(policy_revision)
        .bind(catalog_revision)
        .bind(&entries_json)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    pub async fn load_command_catalog_cache(
        &self,
        seat_id: &SeatId,
        harness: HarnessKind,
        cli_version: &str,
        canonical_cwd: &str,
        settings_hash: &str,
    ) -> CoreResult<Option<CommandCatalog>> {
        let row = sqlx::query(
            "SELECT policy_revision, catalog_revision, entries_json, updated_at
             FROM command_catalog_cache
             WHERE harness = ? AND cli_version = ? AND canonical_cwd = ? AND settings_hash = ?",
        )
        .bind(enum_str(&harness)?)
        .bind(cli_version)
        .bind(canonical_cwd)
        .bind(settings_hash)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        match row {
            Some(r) => {
                let entries_raw: String = r.get("entries_json");
                let upd_raw: String = r.get("updated_at");
                let policy_revision: PolicyRevision = r.get("policy_revision");
                Ok(Some(CommandCatalog {
                    seat_id: seat_id.clone(),
                    catalog_revision: r.get("catalog_revision"),
                    scope: Some(CommandCatalogScope {
                        harness,
                        cli_version: cli_version.to_string(),
                        session_gen: 0,
                        canonical_cwd: canonical_cwd.to_string(),
                        policy_revision,
                        settings_hash: settings_hash.to_string(),
                    }),
                    stale: false,
                    cached: true,
                    entries: serde_json::from_str(&entries_raw)?,
                    updated_at: parse_rfc3339(&upd_raw)?,
                }))
            }
            None => Ok(None),
        }
    }

    pub async fn load_guild_settings(&self) -> CoreResult<GuildSettings> {
        let mut conn = self
            .pool
            .acquire()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        load_guild_settings_from(&mut conn).await
    }

    pub async fn save_guild_settings(&self, settings: &GuildSettings) -> CoreResult<()> {
        if settings.wake_debounce_seconds > 120 {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "wakeDebounceSeconds must be from 0 to 120",
            ));
        }
        if settings.activity_retention == 0 {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "activityRetention must be at least one entry",
            ));
        }
        let now = Utc::now();
        let raw = serde_json::to_string(settings)?;
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('guild_settings', ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_at_ms = excluded.updated_at_ms",
        )
        .bind(&raw)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }
}

fn row_to_device(r: sqlx::sqlite::SqliteRow) -> CoreResult<DeviceGrant> {
    let scopes_raw: String = r.get("scopes_json");
    let cred: Option<String> = r.get("pub_key_or_webauthn_cred");
    let created_raw: String = r.get("created_at");
    let last_raw: Option<String> = r.get("last_seen_at");
    let revoked_raw: Option<String> = r.get("revoked_at");
    Ok(DeviceGrant {
        device_id: r.get("device_id"),
        label: r.get("label"),
        scopes: serde_json::from_str(&scopes_raw)?,
        has_webauthn_credential: cred.is_some(),
        created_at: parse_rfc3339(&created_raw)?,
        last_seen_at: last_raw.as_deref().map(parse_rfc3339).transpose()?,
        revoked_at: revoked_raw.as_deref().map(parse_rfc3339).transpose()?,
    })
}

pub(super) async fn load_guild_settings_from(
    conn: &mut sqlx::SqliteConnection,
) -> CoreResult<GuildSettings> {
    let row = sqlx::query("SELECT value FROM daemon_meta WHERE key = 'guild_settings'")
        .fetch_optional(conn)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    match row {
        Some(r) => {
            let raw: String = r.get("value");
            serde_json::from_str(&raw).map_err(CoreError::Serialization)
        }
        None => Ok(GuildSettings::default()),
    }
}
