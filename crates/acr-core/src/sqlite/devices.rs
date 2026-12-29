//! Remote Companion Device Grants & Guild Settings persistence.

use chrono::{DateTime, Utc};
use sqlx::Row;

use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::DeviceId;
use crate::policy::{
    scopes_grant_desktop_authority, scopes_permit_action, DeviceGrant, Principal,
    COMPANION_DESKTOP_SCOPE,
};
use crate::settings::GuildSettings;

use super::{parse_rfc3339, SqliteStore};

/// Persisted Companion session hydrated across host daemon restarts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersistedCompanionSession {
    pub device_id: DeviceId,
    pub csrf_token: String,
    pub expires_at: DateTime<Utc>,
}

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

/// Spending coins, checked inside the write transaction: a remote device needs a live grant
/// holding every scope in `actions` and no `project:` or `seat:` limits. Desktop always passes.
pub(crate) async fn verify_coin_spender_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    principal: &Principal,
    actions: &[&str],
) -> CoreResult<()> {
    let Some((first, rest)) = actions.split_first() else {
        return Ok(());
    };
    if !matches!(principal, Principal::RemoteDevice { .. }) {
        return Ok(());
    }
    let scopes = verified_remote_scopes_tx(tx, principal, first, None, None).await?;
    if let Some(missing) = rest
        .iter()
        .find(|action| !scopes_permit_action(&scopes, action))
    {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!("Companion device grant missing required scope `{missing}`"),
        ));
    }
    if scopes
        .iter()
        .any(|scope| scope.starts_with("project:") || scope.starts_with("seat:"))
    {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "spending coins needs a device without project or agent limits",
        ));
    }
    Ok(())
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

    if !scopes_permit_action(&scopes, required_action) {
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
    if scopes_grant_desktop_authority(scopes) {
        return Ok(());
    }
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

/// Atomically verifies inside an active SQLite write transaction that a `Principal::RemoteDevice`
/// is active (not revoked) and holds unrestricted `companion:desktop` authority.
pub(crate) async fn verify_remote_desktop_grant_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    principal: &Principal,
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
    if !scopes_grant_desktop_authority(&scopes) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!(
                "Companion device grant missing unrestricted `{COMPANION_DESKTOP_SCOPE}` scope"
            ),
        ));
    }
    Ok(())
}

impl SqliteStore {
    /// Verifies that a `Principal::RemoteDevice` is active and authorized to write to `project_id`.
    pub async fn verify_remote_project_write(
        &self,
        principal: &Principal,
        project_id: &str,
    ) -> CoreResult<()> {
        if !principal.is_remote() {
            return Ok(());
        }
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            Some(project_id),
            None,
        )
        .await
    }

    pub async fn enroll_device(
        &self,
        device_id: &DeviceId,
        label: &str,
        scopes: &[String],
    ) -> CoreResult<DeviceGrant> {
        let now = Utc::now();
        let scopes_json = serde_json::to_string(scopes)?;
        sqlx::query(
            "INSERT INTO device_grants (device_id, label, scopes_json, created_at, created_at_ms, last_seen_at, last_seen_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(device_id)
        .bind(label)
        .bind(&scopes_json)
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
            created_at: now,
            last_seen_at: Some(now),
            revoked_at: None,
        })
    }

    pub async fn get_active_device(&self, device_id: &str) -> CoreResult<Option<DeviceGrant>> {
        let row = sqlx::query(
            "SELECT device_id, label, scopes_json, created_at, last_seen_at, revoked_at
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
            "SELECT device_id, label, scopes_json, created_at, last_seen_at, revoked_at
             FROM device_grants ORDER BY created_at_ms DESC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        rows.into_iter().map(row_to_device).collect()
    }

    pub async fn revoke_device(&self, device_id: &str) -> CoreResult<()> {
        let now = Utc::now();
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let res = sqlx::query(
            "UPDATE device_grants SET revoked_at = ?, revoked_at_ms = ? WHERE device_id = ? AND revoked_at IS NULL",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(device_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("active device `{device_id}`")));
        }
        sqlx::query("DELETE FROM companion_sessions WHERE device_id = ?")
            .bind(device_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    pub async fn save_companion_session(
        &self,
        session_id_hash: &str,
        device_id: &str,
        csrf_token: &str,
        expires_at: DateTime<Utc>,
    ) -> CoreResult<()> {
        let now = Utc::now();
        sqlx::query(
            "INSERT INTO companion_sessions (session_id_hash, device_id, csrf_token, expires_at, expires_at_ms, created_at, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(session_id_hash) DO UPDATE SET
               csrf_token = excluded.csrf_token,
               expires_at = excluded.expires_at,
               expires_at_ms = excluded.expires_at_ms",
        )
        .bind(session_id_hash)
        .bind(device_id)
        .bind(csrf_token)
        .bind(expires_at.to_rfc3339())
        .bind(expires_at.timestamp_millis())
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    pub async fn load_companion_session(
        &self,
        session_id_hash: &str,
    ) -> CoreResult<Option<PersistedCompanionSession>> {
        let now_ms = Utc::now().timestamp_millis();
        let row = sqlx::query(
            "SELECT s.device_id, s.csrf_token, s.expires_at
             FROM companion_sessions s
             JOIN device_grants d ON d.device_id = s.device_id
             WHERE s.session_id_hash = ?
               AND d.revoked_at IS NULL
               AND s.expires_at_ms > ?",
        )
        .bind(session_id_hash)
        .bind(now_ms)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        match row {
            Some(r) => {
                let expires_raw: String = r.get("expires_at");
                Ok(Some(PersistedCompanionSession {
                    device_id: r.get("device_id"),
                    csrf_token: r.get("csrf_token"),
                    expires_at: parse_rfc3339(&expires_raw)?,
                }))
            }
            None => Ok(None),
        }
    }

    pub async fn delete_companion_sessions_for_device(&self, device_id: &str) -> CoreResult<()> {
        sqlx::query("DELETE FROM companion_sessions WHERE device_id = ?")
            .bind(device_id)
            .execute(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    pub async fn prune_expired_companion_sessions(&self) -> CoreResult<u64> {
        let now_ms = Utc::now().timestamp_millis();
        let res = sqlx::query("DELETE FROM companion_sessions WHERE expires_at_ms <= ?")
            .bind(now_ms)
            .execute(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(res.rows_affected())
    }

    /// What agents call the user: the nickname from Settings, or the default title without one.
    pub async fn user_label(&self) -> CoreResult<String> {
        let mut conn = self
            .pool
            .acquire()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        user_label_from(&mut conn).await
    }

    pub async fn load_guild_settings(&self) -> CoreResult<GuildSettings> {
        let mut conn = self
            .pool
            .acquire()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        load_guild_settings_from(&mut conn).await
    }

    pub async fn save_guild_settings(&self, settings: &GuildSettings) -> CoreResult<GuildSettings> {
        self.save_guild_settings_checked(settings, None, false)
            .await
    }

    pub async fn save_guild_settings_checked(
        &self,
        settings: &GuildSettings,
        expected_revision: Option<u64>,
        forbid_remote_policy_change: bool,
    ) -> CoreResult<GuildSettings> {
        if settings.wake_debounce_seconds > 120 {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "wakeDebounceSeconds must be from 0 to 120",
            ));
        }
        if settings
            .stay_awake_minutes
            .is_some_and(|minutes| minutes > crate::settings::MAX_STAY_AWAKE_MINUTES)
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "stayAwakeMinutes must be from 0 to 1440",
            ));
        }
        if settings.activity_retention == 0 {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "activityRetention must be at least one entry",
            ));
        }
        super::management::validate_model_defaults(&settings.default_models)?;
        let cleaned_name: String =
            crate::redaction::strip_bidi_overrides(&settings.preferred_user_name)
                .chars()
                .filter(|ch| !ch.is_control())
                .collect::<String>()
                .trim()
                .to_owned();
        if cleaned_name.chars().count() > 24 {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "preferredUserName must be at most 24 characters",
            ));
        }
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let existing = load_guild_settings_from(&mut tx).await?;
        if forbid_remote_policy_change
            && settings.remote_approval_policy != existing.remote_approval_policy
        {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "Remote approval policy can only be changed on the local host",
            ));
        }
        if let Some(expected) = expected_revision {
            if expected != existing.revision {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    format!(
                        "Settings were updated elsewhere (expected revision {expected}, current is {}). Reload and retry.",
                        existing.revision
                    ),
                ));
            }
        }
        let mut normalized = settings.clone();
        normalized.preferred_user_name = cleaned_name;
        // Legacy `update_settings` ignores `options` and `cli_options` and preserves stored values;
        // clients mutate those strictly via `patch_settings`.
        normalized.options = existing.options;
        normalized.cli_options = existing.cli_options;
        normalized.revision = existing.revision.saturating_add(1);
        let now = Utc::now();
        let raw = serde_json::to_string(&normalized)?;
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('guild_settings', ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_at_ms = excluded.updated_at_ms",
        )
        .bind(&raw)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(normalized)
    }

    /// Patches `GuildSettings.options` or `GuildSettings.cli_options` atomically, validating every
    /// key against `active_specs`, enforcing `local_only` for remote callers, and storing only
    /// non-default values.
    pub async fn patch_guild_settings_checked(
        &self,
        request: &crate::setting_specs::PatchSettingsRequest,
        active_specs: &[crate::setting_specs::SettingSpec],
        is_local_host: bool,
    ) -> CoreResult<GuildSettings> {
        let find_spec = |key: &str| {
            active_specs
                .iter()
                .find(|spec| spec.key == key && spec.harness == request.harness)
                .ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("unknown or inactive setting key `{key}`"),
                    )
                })
        };

        let mut reset_specs = Vec::with_capacity(request.reset.len());
        for key in &request.reset {
            let spec = find_spec(key)?;
            if spec.local_only && !is_local_host {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("setting `{key}` can only be changed on the local host"),
                ));
            }
            reset_specs.push(spec);
        }

        let mut validated_sets = Vec::with_capacity(request.set.len());
        for (key, raw_value) in &request.set {
            let spec = find_spec(key)?;
            if spec.local_only && !is_local_host {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("setting `{key}` can only be changed on the local host"),
                ));
            }
            let normalized = crate::setting_specs::validate_setting_value(spec, raw_value)?;
            validated_sets.push((spec, normalized));
        }

        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let mut settings = load_guild_settings_from(&mut tx).await?;

        match request.harness {
            None => {
                for spec in reset_specs {
                    settings.options.remove(&spec.key);
                }
                for (spec, value) in validated_sets {
                    if value.semantically_eq(&spec.default) {
                        settings.options.remove(&spec.key);
                    } else {
                        settings.options.insert(spec.key.clone(), value);
                    }
                }
            }
            Some(harness) => {
                for spec in reset_specs {
                    if let Some(map) = settings.cli_options.get_mut(&harness) {
                        map.remove(&spec.key);
                    }
                }
                for (spec, value) in validated_sets {
                    // Preserve explicit per-CLI override equal to default when the spec inherits a
                    // global key, so a CLI can override a modified global value back to default.
                    if spec.inherits.is_none() && value.semantically_eq(&spec.default) {
                        if let Some(map) = settings.cli_options.get_mut(&harness) {
                            map.remove(&spec.key);
                        }
                    } else {
                        settings
                            .cli_options
                            .entry(harness)
                            .or_default()
                            .insert(spec.key.clone(), value);
                    }
                }
                if settings
                    .cli_options
                    .get(&harness)
                    .is_some_and(|m| m.is_empty())
                {
                    settings.cli_options.remove(&harness);
                }
            }
        }

        settings.revision = settings.revision.saturating_add(1);
        let now = Utc::now();
        let raw = serde_json::to_string(&settings)?;
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('guild_settings', ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_at_ms = excluded.updated_at_ms",
        )
        .bind(&raw)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(settings)
    }
}

fn row_to_device(r: sqlx::sqlite::SqliteRow) -> CoreResult<DeviceGrant> {
    let scopes_raw: String = r.get("scopes_json");
    let created_raw: String = r.get("created_at");
    let last_raw: Option<String> = r.get("last_seen_at");
    let revoked_raw: Option<String> = r.get("revoked_at");
    Ok(DeviceGrant {
        device_id: r.get("device_id"),
        label: r.get("label"),
        scopes: serde_json::from_str(&scopes_raw)?,
        created_at: parse_rfc3339(&created_raw)?,
        last_seen_at: last_raw.as_deref().map(parse_rfc3339).transpose()?,
        revoked_at: revoked_raw.as_deref().map(parse_rfc3339).transpose()?,
    })
}

/// What agents call the user: the nickname from Settings, or the default title without one.
pub(super) async fn user_label_from(conn: &mut sqlx::SqliteConnection) -> CoreResult<String> {
    let nickname = load_guild_settings_from(conn).await?.preferred_user_name;
    Ok(match nickname.trim() {
        "" => "Guild Master".to_owned(),
        name => name.to_owned(),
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

#[cfg(test)]
mod setting_patch_tests {
    use super::*;
    use crate::domain::HarnessKind;
    use crate::setting_specs::{ActiveSettingSpecs, PatchSettingsRequest, SettingValue};

    #[tokio::test]
    async fn patch_settings_validates_enforces_local_only_and_survives_legacy_update() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        let mut active = ActiveSettingSpecs::new();
        active.enable_global("quota.recheckMinutes");
        active.enable_global("quota.autoContinue");
        active.enable_global("remote.port");
        active.enable_cli(HarnessKind::Codex, "quota.recheckMinutes");
        active.enable_cli(HarnessKind::Codex, "btw.timeoutSeconds");
        active.enable_cli(HarnessKind::Codex, "btw.model");
        active.enable_cli(HarnessKind::Codex, "cli.extraArgs");
        let specs = active.list();

        // Unknown / inactive key is rejected.
        let err = store
            .patch_guild_settings_checked(
                &PatchSettingsRequest {
                    harness: None,
                    set: [("dev.enabled".into(), SettingValue::Bool(true))].into(),
                    reset: vec![],
                },
                &specs,
                true,
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            CoreError::Rejected {
                code: RejectionCode::InvalidInput,
                ..
            }
        ));

        // Out-of-range choice is rejected.
        let err = store
            .patch_guild_settings_checked(
                &PatchSettingsRequest {
                    harness: None,
                    set: [("quota.recheckMinutes".into(), SettingValue::text("45"))].into(),
                    reset: vec![],
                },
                &specs,
                true,
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            CoreError::Rejected {
                code: RejectionCode::InvalidInput,
                ..
            }
        ));

        // localOnly key is rejected from remote caller, allowed locally.
        let err = store
            .patch_guild_settings_checked(
                &PatchSettingsRequest {
                    harness: None,
                    set: [("remote.port".into(), SettingValue::int(42_000))].into(),
                    reset: vec![],
                },
                &specs,
                false,
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            CoreError::Rejected {
                code: RejectionCode::Forbidden,
                ..
            }
        ));
        let saved = store
            .patch_guild_settings_checked(
                &PatchSettingsRequest {
                    harness: None,
                    set: [
                        ("remote.port".into(), SettingValue::int(42_000)),
                        ("quota.recheckMinutes".into(), SettingValue::text("120")),
                    ]
                    .into(),
                    reset: vec![],
                },
                &specs,
                true,
            )
            .await
            .unwrap();
        assert_eq!(saved.effective_u32("remote.port", None), 42_000);
        assert_eq!(saved.effective_quota_recheck_minutes(None), 120);
        assert_eq!(
            saved.effective_quota_recheck_minutes(Some(HarnessKind::Codex)),
            120
        );

        // Per-CLI override pinning back to default "60" is preserved because it inherits global.
        let saved = store
            .patch_guild_settings_checked(
                &PatchSettingsRequest {
                    harness: Some(HarnessKind::Codex),
                    set: [
                        ("quota.recheckMinutes".into(), SettingValue::text("60")),
                        ("btw.timeoutSeconds".into(), SettingValue::int(180)),
                        ("btw.model".into(), SettingValue::text("gpt-5-mini")),
                    ]
                    .into(),
                    reset: vec![],
                },
                &specs,
                false,
            )
            .await
            .unwrap();
        assert_eq!(
            saved.effective_quota_recheck_minutes(Some(HarnessKind::Codex)),
            60
        );
        assert_eq!(saved.effective_btw_timeout_secs(HarnessKind::Codex), 180);
        assert_eq!(
            saved.effective_btw_model(HarnessKind::Codex).as_deref(),
            Some("gpt-5-mini")
        );

        // Legacy `save_guild_settings_checked` ignores incoming `options`/`cli_options` and keeps stored ones.
        let mut legacy = saved.clone();
        legacy.locale = "zh-CN".into();
        legacy.options.clear();
        legacy.cli_options.clear();
        let after_legacy = store
            .save_guild_settings_checked(&legacy, Some(saved.revision), false)
            .await
            .unwrap();
        assert_eq!(after_legacy.locale, "zh-CN");
        assert_eq!(after_legacy.effective_u32("remote.port", None), 42_000);
        assert_eq!(
            after_legacy.effective_quota_recheck_minutes(Some(HarnessKind::Codex)),
            60
        );
        assert_eq!(
            after_legacy.effective_btw_timeout_secs(HarnessKind::Codex),
            180
        );

        // Reset removes per-CLI override so it inherits global again; setting global back to default prunes storage.
        let after_reset = store
            .patch_guild_settings_checked(
                &PatchSettingsRequest {
                    harness: Some(HarnessKind::Codex),
                    set: Default::default(),
                    reset: vec!["quota.recheckMinutes".into(), "btw.model".into()],
                },
                &specs,
                false,
            )
            .await
            .unwrap();
        assert_eq!(
            after_reset.effective_quota_recheck_minutes(Some(HarnessKind::Codex)),
            120
        );
        assert_eq!(after_reset.effective_btw_model(HarnessKind::Codex), None);

        let pruned = store
            .patch_guild_settings_checked(
                &PatchSettingsRequest {
                    harness: None,
                    set: [("quota.recheckMinutes".into(), SettingValue::text("60"))].into(),
                    reset: vec![],
                },
                &specs,
                false,
            )
            .await
            .unwrap();
        assert!(!pruned.options.contains_key("quota.recheckMinutes"));
    }
}
