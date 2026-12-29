use chrono::Utc;
use sqlx::{Row, SqliteConnection};
use uuid::Uuid;

use crate::domain::{
    ApprovalMode, HarnessKind, ProjectPod, SeatInstance, SeatLifecycleState, TrustProfile,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{generate_short_seat_id, SeatId};
use crate::management::{
    CreateSeatRequest, RestoreSeatRequest, SeatPreset, SeatPresetDraft, SeatRelocationRequest,
    SeatRelocationStrategy, SeatSettings, SeatSource, UpdateSeatRequest,
};

use super::chat::{write_chat_entry, ChatContent, ChatEntry, ChatTurnStatus};
use super::seats::{get_seat_tx, insert_seat_tx, promote_worker_after_departure, role_for_project};
use super::{enum_str, parse_enum, SqliteStore};

const PRESET_COLUMNS: &str = "id, name, harness, canonical_model_family, model_slug, effort, default_approval_mode, default_autonomy_mode";
const MAX_CUSTOM_PRESETS: i64 = 64;

fn storage(error: sqlx::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

// Call under the same immediate transaction as the insert so no other writer can claim the ID.
async fn next_seat_id(conn: &mut SqliteConnection) -> CoreResult<SeatId> {
    const SHORT_ATTEMPTS: usize = 16;
    for attempt in 0..=SHORT_ATTEMPTS {
        let mut id = generate_short_seat_id();
        if attempt == SHORT_ATTEMPTS {
            id.push_str(&generate_short_seat_id()[2..]);
        }
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM seat_instances WHERE seat_id = ?)")
                .bind(&id)
                .fetch_one(&mut *conn)
                .await
                .map_err(storage)?;
        if !exists {
            return Ok(id);
        }
    }
    Err(conflict("could not allocate a unique seat ID"))
}

fn invalid(message: &str) -> CoreError {
    CoreError::rejected(RejectionCode::InvalidInput, message)
}

fn conflict(message: &str) -> CoreError {
    CoreError::rejected(RejectionCode::Conflict, message)
}

fn built_in(harness: HarnessKind) -> CoreResult<&'static str> {
    match harness {
        HarnessKind::Codex => Ok("preset-gpt"),
        HarnessKind::ClaudeCode => Ok("preset-claude"),
        HarnessKind::Acp => Ok("preset-gemini"),
        HarnessKind::Grok => Ok("preset-grok"),
        HarnessKind::Byok => Err(invalid(
            "seat management requires Codex, Claude Code, ACP, or Grok",
        )),
    }
}

fn default_driver_id_for_harness(harness: HarnessKind) -> Option<String> {
    match harness {
        HarnessKind::Codex => Some("codex".to_owned()),
        HarnessKind::ClaudeCode => Some("claude-code".to_owned()),
        HarnessKind::Acp => Some("acp-antigravity".to_owned()),
        HarnessKind::Grok => Some("acp-grok".to_owned()),
        HarnessKind::Byok => Some("byok".to_owned()),
    }
}

fn validate_name(value: &str) -> CoreResult<&str> {
    let name = value.trim();
    if name.is_empty() || name.len() > 128 || name.chars().any(char::is_control) {
        return Err(invalid(
            "name must contain 1 to 128 single-line UTF-8 bytes",
        ));
    }
    Ok(name)
}

fn validate_identifier(value: &str, max: usize, label: &str) -> CoreResult<()> {
    if value.is_empty()
        || value.len() > max
        || !value.as_bytes()[0].is_ascii_alphanumeric()
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./:@+".contains(&b))
    {
        return Err(invalid(&format!(
            "{label} has an invalid length or character"
        )));
    }
    Ok(())
}

fn validate_settings(settings: &SeatSettings) -> CoreResult<()> {
    built_in(settings.harness)?;
    validate_identifier(&settings.family, 80, "family")?;
    if !settings.model_id.is_empty() {
        validate_identifier(&settings.model_id, 160, "modelId")?;
    }
    if let Some(effort) = &settings.effort {
        validate_identifier(effort, 80, "effort")?;
    }
    Ok(())
}

/// Starting models are named for a managed CLI with a well-formed model and level.
pub(crate) fn validate_model_defaults(defaults: &crate::domain::ModelDefaults) -> CoreResult<()> {
    for (harness, choice) in defaults {
        built_in(*harness)?;
        if !choice.model_id.is_empty() {
            validate_identifier(&choice.model_id, 160, "modelId")?;
        }
        if let Some(effort) = &choice.effort {
            validate_identifier(effort, 80, "effort")?;
        }
    }
    Ok(())
}

fn row_to_preset(row: sqlx::sqlite::SqliteRow) -> CoreResult<SeatPreset> {
    let id: String = row.get("id");
    Ok(SeatPreset {
        built_in: matches!(
            id.as_str(),
            "preset-gpt" | "preset-claude" | "preset-gemini" | "preset-grok"
        ),
        id,
        name: row.get("name"),
        settings: SeatSettings {
            harness: parse_enum(row.get("harness"))?,
            family: row.get("canonical_model_family"),
            model_id: row.get("model_slug"),
            effort: row.get("effort"),
            approval_mode: parse_enum(row.get("default_approval_mode"))?,
            autonomy_mode: parse_enum(row.get("default_autonomy_mode"))?,
        },
    })
}

async fn active_preset(conn: &mut SqliteConnection, id: &str) -> CoreResult<SeatPreset> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {PRESET_COLUMNS} FROM agent_presets WHERE id = ? AND deleted_at IS NULL"
    )))
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(storage)?
    .ok_or_else(|| CoreError::NotFound(format!("preset {id}")))?;
    row_to_preset(row)
}

async fn require_project(conn: &mut SqliteConnection, project_id: &str) -> CoreResult<()> {
    sqlx::query("SELECT id FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(conn)
        .await
        .map_err(storage)?
        .map(|_| ())
        .ok_or_else(|| CoreError::NotFound(format!("project {project_id}")))
}

pub(super) async fn project_trust_profile(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> CoreResult<TrustProfile> {
    Ok(project_approval_defaults(conn, project_id).await?.0)
}

pub(super) fn trust_from_review_hash(hash: Option<&str>) -> TrustProfile {
    if hash.is_some_and(crate::management::is_workspace_review_hash) {
        TrustProfile::UserTrusted
    } else {
        TrustProfile::Untrusted
    }
}

async fn project_approval_defaults(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> CoreResult<(TrustProfile, Option<ApprovalMode>)> {
    let (hash, mode): (Option<String>, Option<String>) =
        sqlx::query_as("SELECT repo_trust_hash, default_approval_mode FROM projects WHERE id = ?")
            .bind(project_id)
            .fetch_one(conn)
            .await
            .map_err(storage)?;
    Ok((
        trust_from_review_hash(hash.as_deref()),
        mode.as_deref().map(parse_enum).transpose()?,
    ))
}

async fn use_project_approval_default(
    conn: &mut SqliteConnection,
    seat: &mut SeatInstance,
    omitted: bool,
    smart: impl Fn(&SeatInstance) -> crate::approval_modes::SmartApproval,
) -> CoreResult<()> {
    let (trust, saved) = project_approval_defaults(conn, &seat.project_id).await?;
    seat.trust_profile = trust;
    if let Some(mode) =
        saved.filter(|mode| omitted && super::seats::require_mode_trust(trust, *mode).is_ok())
    {
        seat.approval_mode = smart(seat).resolve_mode(mode);
    }
    Ok(())
}

async fn require_station(
    conn: &mut SqliteConnection,
    project_id: &str,
    station: Option<&str>,
    moving_seat: Option<&str>,
) -> CoreResult<()> {
    let Some(station) = station else {
        return Ok(());
    };
    let (kind, owner): (String, Option<String>) =
        sqlx::query_as("SELECT kind, project_id FROM town_objects WHERE id = ?")
            .bind(station)
            .fetch_optional(&mut *conn)
            .await
            .map_err(storage)?
            .ok_or_else(|| CoreError::NotFound(format!("station {station}")))?;
    if !matches!(
        kind.as_str(),
        "coding_desk" | "browser_bay" | "drawing_corner" | "research_nook" | "guild_whiteboard"
    ) {
        return Err(invalid("station kind does not support seats"));
    }
    if owner.as_deref().is_some_and(|owner| owner != project_id) {
        return Err(CoreError::rejected(
            RejectionCode::CrossProjectDenied,
            "station belongs to another project",
        ));
    }
    let occupied: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM seat_instances WHERE seat_object_id = ?
         AND seat_id IS NOT ? AND lifecycle_state = 'active')",
    )
    .bind(station)
    .bind(moving_seat)
    .fetch_one(conn)
    .await
    .map_err(storage)?;
    if occupied {
        return Err(conflict("station is already occupied"));
    }
    Ok(())
}

async fn require_idle(
    conn: &mut SqliteConnection,
    seat_id: &str,
    allow_queued: bool,
) -> CoreResult<()> {
    let busy: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM operations WHERE seat_id = ?
            AND (state IN ('dispatching', 'accepted', 'cancelling')
                 OR (state = 'indeterminate' AND process_ended = 0)
                 OR (state = 'queued' AND ? = 0)))
         OR EXISTS(SELECT 1 FROM approvals WHERE seat_id = ? AND decision_state = 'pending')
         OR EXISTS(SELECT 1 FROM harness_sessions WHERE seat_id = ? AND closed_at IS NULL)
         OR EXISTS(SELECT 1 FROM worktree_bindings WHERE seat_id = ? AND (lease_holder_connection_id IS NOT NULL OR process_tree_verified_dead = 0))",
    )
    .bind(seat_id)
    .bind(allow_queued)
    .bind(seat_id)
    .bind(seat_id)
    .bind(seat_id)
    .fetch_one(conn)
    .await
    .map_err(storage)?;
    if busy {
        return Err(conflict(
            "seat has outstanding work or an unreleased process lease",
        ));
    }
    Ok(())
}

async fn require_active(conn: &mut SqliteConnection, seat_id: &str) -> CoreResult<SeatInstance> {
    let seat = get_seat_tx(conn, seat_id).await?;
    if seat.lifecycle_state != SeatLifecycleState::Active {
        return Err(conflict("seat is retired"));
    }
    Ok(seat)
}

impl SqliteStore {
    pub async fn list_seat_presets(&self) -> CoreResult<Vec<SeatPreset>> {
        let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT {PRESET_COLUMNS} FROM agent_presets WHERE deleted_at IS NULL ORDER BY id"
        )))
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        rows.into_iter().map(row_to_preset).collect()
    }

    pub async fn save_seat_preset(
        &self,
        id: Option<&str>,
        draft: &SeatPresetDraft,
    ) -> CoreResult<SeatPreset> {
        let name = validate_name(&draft.name)?;
        let settings = &draft.settings;
        validate_settings(settings)?;
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let id = match id {
            Some(id) => {
                if active_preset(&mut tx, id).await?.built_in {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        "built-in presets are read-only",
                    ));
                }
                id.to_owned()
            }
            None => {
                let count: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM agent_presets WHERE deleted_at IS NULL AND id NOT IN ('preset-gpt', 'preset-claude', 'preset-gemini', 'preset-grok')",
                ).fetch_one(&mut *tx).await.map_err(storage)?;
                if count >= MAX_CUSTOM_PRESETS {
                    return Err(conflict("custom preset limit reached"));
                }
                format!("preset-{}", Uuid::new_v4().simple())
            }
        };
        sqlx::query(
            "INSERT INTO agent_presets (id, name, harness, canonical_model_family, model_slug, effort,
                default_approval_mode, default_autonomy_mode, character_skin_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT character_skin_id FROM agent_presets WHERE id = ?))
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, harness = excluded.harness,
                canonical_model_family = excluded.canonical_model_family, model_slug = excluded.model_slug,
                effort = excluded.effort, default_approval_mode = excluded.default_approval_mode,
                default_autonomy_mode = excluded.default_autonomy_mode, character_skin_id = excluded.character_skin_id",
        )
        .bind(&id).bind(name).bind(enum_str(&settings.harness)?)
        .bind(&settings.family).bind(&settings.model_id).bind(&settings.effort)
        .bind(enum_str(&settings.approval_mode)?).bind(enum_str(&settings.autonomy_mode)?)
        .bind(built_in(settings.harness)?)
        .execute(&mut *tx).await.map_err(storage)?;
        let preset = active_preset(&mut tx, &id).await?;
        tx.commit().await.map_err(storage)?;
        Ok(preset)
    }

    pub async fn delete_seat_preset(&self, id: &str) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        if active_preset(&mut tx, id).await?.built_in {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "built-in presets are read-only",
            ));
        }
        sqlx::query("UPDATE agent_presets SET deleted_at = ? WHERE id = ?")
            .bind(Utc::now().to_rfc3339())
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(())
    }

    pub async fn create_managed_seat(
        &self,
        request: &CreateSeatRequest,
    ) -> CoreResult<SeatInstance> {
        self.create_managed_seat_with_smart(request, None, None, |_| Default::default())
            .await
    }

    /// Check before contacting a provider so a retried IPC request cannot fork twice.
    pub async fn existing_fork(
        &self,
        request: &CreateSeatRequest,
        source_id: &str,
    ) -> CoreResult<Option<SeatInstance>> {
        let mut conn = self.pool.acquire().await.map_err(storage)?;
        let draft = serde_json::to_string(&(&request.draft, Some(source_id)))?;
        Self::prior_seat_request(&mut conn, request, &draft).await
    }

    async fn prior_seat_request(
        conn: &mut SqliteConnection,
        request: &CreateSeatRequest,
        draft_json: &str,
    ) -> CoreResult<Option<SeatInstance>> {
        let existing: Option<(String, String)> = sqlx::query_as(
            "SELECT draft_json, seat_id FROM seat_creation_requests WHERE client_request_id = ?",
        )
        .bind(&request.client_request_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(storage)?;
        if let Some((saved, id)) = existing {
            if saved != draft_json {
                return Err(CoreError::rejected(
                    RejectionCode::IdempotencyConflict,
                    "clientRequestId was used for a different seat draft",
                ));
            }
            return get_seat_tx(conn, &id).await.map(Some);
        }
        Ok(None)
    }

    pub async fn create_managed_seat_with_smart(
        &self,
        request: &CreateSeatRequest,
        fork_from: Option<&str>,
        origin: Option<&super::seats::SeatForkOrigin>,
        smart: impl Fn(&SeatInstance) -> crate::approval_modes::SmartApproval,
    ) -> CoreResult<SeatInstance> {
        validate_identifier(&request.client_request_id, 128, "clientRequestId")?;
        let draft = &request.draft;
        let name = validate_name(&draft.display_name)?;
        let draft_json = serde_json::to_string(&(draft, fork_from))?;
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        if let Some(seat) = Self::prior_seat_request(&mut tx, request, &draft_json).await? {
            return Ok(seat);
        }
        require_project(&mut tx, &draft.project_id).await?;
        require_station(
            &mut tx,
            &draft.project_id,
            draft.seat_object_id.as_deref(),
            None,
        )
        .await?;
        let (preset_id, mut settings) = match &draft.source {
            SeatSource::Preset { preset_id } => {
                let mut preset = active_preset(&mut tx, preset_id).await?;
                if preset.built_in {
                    let defaults = super::devices::load_guild_settings_from(&mut tx).await?;
                    if defaults
                        .cli_options
                        .get(&preset.settings.harness)
                        .and_then(|m| m.get("seat.approvalMode"))
                        .is_some()
                    {
                        preset.settings.approval_mode =
                            defaults.effective_approval_mode_for(preset.settings.harness);
                    }
                }
                (preset.id, preset.settings)
            }
            SeatSource::Custom { settings } => {
                let defaults = super::devices::load_guild_settings_from(&mut tx).await?;
                (
                    built_in(settings.harness)?.to_owned(),
                    settings.resolve(&defaults),
                )
            }
        };
        if !matches!(&draft.source, SeatSource::Custom { settings } if settings.autonomy_mode.is_some())
        {
            let project = super::world::get_project_tx(&mut tx, &draft.project_id).await?;
            if let Some(mode) = project.default_autonomy_mode {
                settings.autonomy_mode = mode;
            }
        }
        validate_settings(&settings)?;
        let omitted = match &draft.source {
            SeatSource::Preset { .. } => true,
            SeatSource::Custom { settings } => settings.approval_mode.is_none(),
        };
        let mut seat = SeatInstance {
            smart_approval: Default::default(),
            seat_id: next_seat_id(&mut tx).await?,
            project_id: draft.project_id.clone(),
            preset_id,
            display_name: name.to_owned(),
            harness: settings.harness,
            driver_id: default_driver_id_for_harness(settings.harness),
            canonical_model_family: settings.family.to_ascii_lowercase(),
            avatar_family: None,
            model_slug: settings.model_id,
            effort: settings.effort,
            seat_role: draft.seat_role,
            lifecycle_state: SeatLifecycleState::Active,
            role_monogram: None,
            seat_object_id: draft.seat_object_id.clone(),
            approval_mode: settings.approval_mode,
            autonomy_mode: settings.autonomy_mode,
            trust_profile: TrustProfile::Untrusted,
            user_paused: false,
            user_asleep: false,
            auto_wake: None,
        };
        use_project_approval_default(&mut tx, &mut seat, omitted, smart).await?;
        if seat.trust_profile == TrustProfile::Untrusted
            && matches!(draft.source, SeatSource::Preset { .. })
        {
            seat.approval_mode = ApprovalMode::Manual;
        }
        super::seats::require_mode_trust(seat.trust_profile, seat.approval_mode)?;
        let fork_source = if let Some(source_id) = fork_from {
            let source = get_seat_tx(&mut tx, source_id).await?;
            if source.project_id != seat.project_id
                || source.harness != seat.harness
                || source.lifecycle_state == SeatLifecycleState::Retired
            {
                return Err(conflict("Fork source changed. Refresh and retry."));
            }
            seat.avatar_family = source.avatar_family.clone();
            Some(source_id)
        } else {
            None
        };
        insert_seat_tx(&mut tx, &mut seat).await?;
        if let Some(source_id) = fork_source {
            let persona = super::personas::persona_json_tx(&mut tx, source_id).await?;
            super::personas::copy_persona_tx(&mut tx, persona, &seat.seat_id).await?;
            fork_history(&mut tx, &seat, source_id, self.daemon_epoch(), origin).await?;
        }
        sqlx::query("INSERT INTO seat_creation_requests (client_request_id, draft_json, seat_id) VALUES (?, ?, ?)")
            .bind(&request.client_request_id).bind(draft_json).bind(&seat.seat_id)
            .execute(&mut *tx).await.map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(seat)
    }

    pub async fn set_scoped_seat_model(
        &self,
        principal: &crate::policy::Principal,
        seat_id: &str,
        request: crate::policy::SetSeatModelRequest,
    ) -> CoreResult<()> {
        if matches!(principal, crate::policy::Principal::SeatMcp { .. }) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "Only a user may set a seat model",
            ));
        }
        if !request.model_id.is_empty() {
            validate_identifier(&request.model_id, 160, "modelId")?;
        }
        if let Some(effort) = &request.effort {
            validate_identifier(effort, 80, "effort")?;
        }
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let seat = require_active(&mut tx, seat_id).await?;
        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            Some(&seat.project_id),
            Some(seat_id),
        )
        .await?;
        sqlx::query("UPDATE seat_instances SET model_slug = ?, effort = ? WHERE seat_id = ?")
            .bind(request.model_id)
            .bind(request.effort)
            .bind(seat_id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        tx.commit().await.map_err(storage)
    }

    pub async fn update_managed_seat(
        &self,
        request: &UpdateSeatRequest,
    ) -> CoreResult<SeatInstance> {
        let name = request
            .display_name
            .as_deref()
            .map(validate_name)
            .transpose()?;
        if let Some(model) = &request.model_id {
            if !model.is_empty() {
                validate_identifier(model, 160, "modelId")?;
            }
        }
        if let Some(Some(effort)) = &request.effort {
            validate_identifier(effort, 80, "effort")?;
        }
        let normalized_auto_wake = match &request.auto_wake {
            Some(Some(config)) => Some(Some(crate::auto_wake::normalize_seat_auto_wake(
                config.clone(),
            )?)),
            Some(None) => Some(None),
            None => None,
        };
        let normalized_avatar_family = match &request.avatar_family {
            Some(Some(raw)) => Some(Some(crate::domain::normalize_avatar_family(raw)?)),
            Some(None) => Some(None),
            None => None,
        };
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let mut seat = require_active(&mut tx, &request.seat_id).await?;
        seat.display_name = name.map(str::to_owned).unwrap_or(seat.display_name);
        seat.model_slug = request.model_id.clone().unwrap_or(seat.model_slug);
        seat.effort = request.effort.clone().unwrap_or(seat.effort);
        seat.approval_mode = request.approval_mode.unwrap_or(seat.approval_mode);
        super::seats::require_mode_trust(seat.trust_profile, seat.approval_mode)?;
        let trust_profile = project_trust_profile(&mut tx, &seat.project_id).await?;
        super::seats::require_mode_trust(trust_profile, seat.approval_mode)?;
        seat.autonomy_mode = request.autonomy_mode.unwrap_or(seat.autonomy_mode);
        if let Some(auto_wake) = normalized_auto_wake.clone() {
            seat.auto_wake = auto_wake;
        }
        if let Some(avatar_family) = normalized_avatar_family {
            seat.avatar_family = avatar_family;
        }
        sqlx::query("UPDATE seat_instances SET display_name = ?, model_slug = ?, effort = ?, approval_mode = ?, autonomy_mode = ?, avatar_family = ? WHERE seat_id = ?")
            .bind(&seat.display_name).bind(&seat.model_slug).bind(&seat.effort)
            .bind(enum_str(&seat.approval_mode)?).bind(enum_str(&seat.autonomy_mode)?)
            .bind(&seat.avatar_family)
            .bind(&seat.seat_id)
            .execute(&mut *tx).await.map_err(storage)?;
        // Only an explicit `autoWake` writes the column, so a config this version cannot read
        // (for example from a newer app) survives unrelated edits.
        if normalized_auto_wake.is_some() {
            let encoded = crate::auto_wake::encode_seat_auto_wake(seat.auto_wake.as_ref())?;
            let previous_json: Option<String> = sqlx::query_scalar(
                "SELECT auto_wake_config_json FROM seat_instances WHERE seat_id = ?",
            )
            .bind(&seat.seat_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(storage)?;
            if previous_json != encoded {
                sqlx::query(
                    "UPDATE seat_instances SET auto_wake_config_json = ? WHERE seat_id = ?",
                )
                .bind(&encoded)
                .bind(&seat.seat_id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
                // Any queued wake was rendered from the old config text; it must not run.
                let now = Utc::now();
                sqlx::query(
                    "UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ?
                     WHERE state = 'queued' AND kind = 'scheduled_wake' AND seat_id = ?",
                )
                .bind(now.to_rfc3339())
                .bind(now.timestamp_millis())
                .bind(&seat.seat_id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
                // Any change to the config (schedule, active hours, prompt, on/off) starts from a
                // clean slate: no due time, skip reason or cron anchor carries over, so a pending
                // time chosen under the old config never fires under the new one.
                sqlx::query(
                    "UPDATE agent_delivery_seats SET next_scheduled_wake_ms = NULL,
                         last_skip_reason = NULL, last_cron_occurrence_ms = NULL
                     WHERE seat_id = ?",
                )
                .bind(&seat.seat_id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
            }
        }
        tx.commit().await.map_err(storage)?;
        Ok(seat)
    }
}

async fn retire_tx(
    conn: &mut SqliteConnection,
    seat: &SeatInstance,
) -> CoreResult<Option<SeatInstance>> {
    let seat_id = &seat.seat_id;
    sqlx::query("UPDATE projects SET coordinator_seat_id = NULL WHERE coordinator_seat_id = ?")
        .bind(seat_id)
        .execute(&mut *conn)
        .await
        .map_err(storage)?;
    let now = Utc::now();
    sqlx::query("UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ? WHERE seat_id = ? AND state = 'queued'")
        .bind(now.to_rfc3339()).bind(now.timestamp_millis()).bind(seat_id).execute(&mut *conn).await.map_err(storage)?;
    sqlx::query("UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ? WHERE seat_id = ? AND state = 'indeterminate' AND process_ended = 1")
        .bind(now.to_rfc3339()).bind(now.timestamp_millis()).bind(seat_id).execute(&mut *conn).await.map_err(storage)?;
    sqlx::query("UPDATE seat_instances SET lifecycle_state = 'retired', seat_object_id = NULL, user_paused = 1 WHERE seat_id = ?")
        .bind(seat_id).execute(&mut *conn).await.map_err(storage)?;
    super::quota_resume::drop_quota_resume_tx(conn, seat_id, None).await?;
    promote_worker_after_departure(conn, seat).await
}

// Native preparation must finish before we create a character or retire its source.
async fn fork_history(
    conn: &mut SqliteConnection,
    seat: &SeatInstance,
    source_id: &str,
    epoch: i64,
    origin: Option<&super::seats::SeatForkOrigin>,
) -> CoreResult<()> {
    if let Some(fork) = origin {
        if fork.trust_profile != seat.trust_profile {
            return Err(conflict(
                "Project trust differs. Use Copy as new to start fresh.",
            ));
        }
        sqlx::query(
            "INSERT INTO seat_fork_origins
             (seat_id, source_session, canonical_cwd, trust_profile, fork_id, resume_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&seat.seat_id)
        .bind(&fork.source_session)
        .bind(&fork.canonical_cwd)
        .bind(enum_str(&fork.trust_profile)?)
        .bind(&fork.fork_id)
        .bind(&fork.resume_at)
        .bind(Utc::now().to_rfc3339())
        .execute(&mut *conn)
        .await
        .map_err(storage)?;
    } else {
        let has_chat: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                 SELECT 1
                 FROM chat_entries c
                 LEFT JOIN operations o ON o.op_id = c.operation_id
                 WHERE c.seat_id = ?
                   AND c.thread_key = ?
                   AND c.id NOT LIKE 'seat-fork-%'
                   AND o.rewound_at IS NULL
                   AND COALESCE(json_extract(c.metadata_json, '$.rewoundConversation'), 0) = 0
             )",
        )
        .bind(source_id)
        .bind(source_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(storage)?;
        if has_chat {
            return Err(conflict(
                "No native session to fork. Use Copy as new to start fresh.",
            ));
        }
    }
    SqliteStore::copy_seat_chat_history_tx(conn, epoch, source_id, &seat.seat_id, &seat.project_id)
        .await?;
    Ok(())
}

async fn move_history(
    conn: &mut SqliteConnection,
    seat: &SeatInstance,
    source_id: &str,
    epoch: i64,
    origin: Option<&super::seats::SeatForkOrigin>,
) -> CoreResult<ChatEntry> {
    fork_history(conn, seat, source_id, epoch, origin).await?;
    let locale = super::devices::load_guild_settings_from(conn).await?.locale;
    let now = Utc::now();
    let id = format!("seat-fork-{}", Uuid::new_v4().simple());
    let mut entry = ChatEntry {
        rewound_at: None,
        attachments: Vec::new(),
        id: id.clone(),
        seq: 0,
        seat_id: seat.seat_id.clone(),
        project_id: seat.project_id.clone(),
        thread_key: seat.seat_id.clone(),
        turn_id: id.clone(),
        created_at: now,
        updated_at: now,
        turn_status: ChatTurnStatus::Completed,
        truncated: false,
        content: ChatContent::Assistant {
            text: if locale.starts_with("zh") {
                "已从其他项目移入。文件保留在原文件夹。"
            } else {
                "Moved from another project. Files stay in the original folder."
            }
            .into(),
            author_label: "Guildhouse".into(),
        },
    };
    entry.seq = write_chat_entry(conn, &id, epoch, &entry).await?;
    Ok(entry)
}

impl SqliteStore {
    pub async fn set_managed_seat_availability(
        &self,
        seat_id: &str,
        paused: Option<bool>,
        asleep: Option<bool>,
    ) -> CoreResult<SeatInstance> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let mut seat = require_active(&mut tx, seat_id).await?;
        seat.user_paused = paused.unwrap_or(seat.user_paused);
        seat.user_asleep = asleep.unwrap_or(seat.user_asleep);
        sqlx::query("UPDATE seat_instances SET user_paused = ?, user_asleep = COALESCE(?, user_asleep) WHERE seat_id = ?")
            .bind(seat.user_paused).bind(asleep).bind(seat_id)
            .execute(&mut *tx).await.map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(seat)
    }

    pub async fn finish_managed_seat_retirement(
        &self,
        seat_id: &str,
    ) -> CoreResult<(SeatInstance, Option<SeatInstance>)> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        require_idle(&mut tx, seat_id, true).await?;
        let seat = get_seat_tx(&mut tx, seat_id).await?;
        let promoted = retire_tx(&mut tx, &seat).await?;
        let seat = get_seat_tx(&mut tx, seat_id).await?;
        tx.commit().await.map_err(storage)?;
        Ok((seat, promoted))
    }

    pub async fn list_retired_seats(&self, project_id: &str) -> CoreResult<Vec<SeatInstance>> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        require_project(&mut tx, project_id).await?;
        Ok(super::seats::list_seats_tx(&mut tx)
            .await?
            .into_iter()
            .filter(|seat| {
                seat.project_id == project_id && seat.lifecycle_state == SeatLifecycleState::Retired
            })
            .collect())
    }

    pub async fn restore_managed_seat(
        &self,
        request: RestoreSeatRequest,
    ) -> CoreResult<SeatInstance> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let current = get_seat_tx(&mut tx, &request.seat_id).await?;
        if current.lifecycle_state != SeatLifecycleState::Retired {
            return Err(conflict("Only a retired agent can be restored"));
        }
        require_idle(&mut tx, &request.seat_id, false).await?;
        require_station(
            &mut tx,
            &current.project_id,
            request.seat_object_id.as_deref(),
            None,
        )
        .await?;
        let trust = project_trust_profile(&mut tx, &current.project_id).await?;
        // Restoring a roster entry cannot carry elevated approvals across a trust change.
        let approval = if trust == TrustProfile::Untrusted || current.trust_profile != trust {
            ApprovalMode::Manual
        } else {
            current.approval_mode
        };
        let role = role_for_project(
            &mut tx,
            &current.project_id,
            &current.canonical_model_family,
            current.seat_role,
        )
        .await?;
        sqlx::query(
            "UPDATE seat_instances SET lifecycle_state = 'active', seat_role = ?, seat_object_id = ?,
                     trust_profile = ?, approval_mode = ?, user_paused = 0, user_asleep = 0
                     WHERE seat_id = ?",
        )
        .bind(enum_str(&role)?)
        .bind(request.seat_object_id)
        .bind(enum_str(&trust)?)
        .bind(enum_str(&approval)?)
        .bind(&request.seat_id)
        .execute(&mut *tx)
        .await
        .map_err(super::seats::seat_limit_error)?;
        let seat = get_seat_tx(&mut tx, &request.seat_id).await?;
        tx.commit().await.map_err(storage)?;
        Ok(seat)
    }

    pub async fn validate_seat_relocation(
        &self,
        request: &SeatRelocationRequest,
    ) -> CoreResult<SeatInstance> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let (seat, _) = validate_relocation_tx(&mut tx, request).await?;
        Ok(seat)
    }

    pub async fn relocate_managed_seat(
        &self,
        request: &SeatRelocationRequest,
    ) -> CoreResult<(SeatInstance, Option<ChatEntry>, Option<SeatInstance>)> {
        self.relocate_managed_seat_with_smart(request, None, |_| Default::default())
            .await
    }

    pub async fn relocate_managed_seat_with_smart(
        &self,
        request: &SeatRelocationRequest,
        origin: Option<&super::seats::SeatForkOrigin>,
        smart: impl Fn(&SeatInstance) -> crate::approval_modes::SmartApproval,
    ) -> CoreResult<(SeatInstance, Option<ChatEntry>, Option<SeatInstance>)> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let (mut seat, crossing) = validate_relocation_tx(&mut tx, request).await?;
        let summon = request.strategy == SeatRelocationStrategy::SummonNew;
        let mut summary = None;
        let mut promoted = None;
        seat.seat_object_id = request.target_object_id.clone();
        if crossing || summon {
            let source_id = seat.seat_id.clone();
            let persona = super::personas::persona_json_tx(&mut tx, &source_id).await?;
            if !summon {
                promoted = retire_tx(&mut tx, &seat).await?;
            }
            seat.seat_id = next_seat_id(&mut tx).await?;
            seat.project_id = request.target_project_id.clone();
            seat.approval_mode = ApprovalMode::Manual;
            use_project_approval_default(&mut tx, &mut seat, true, smart).await?;
            seat.user_paused = false;
            seat.user_asleep = false;
            insert_seat_tx(&mut tx, &mut seat).await?;
            super::personas::copy_persona_tx(&mut tx, persona, &seat.seat_id).await?;
            if !summon {
                summary = Some(
                    move_history(&mut tx, &seat, &source_id, self.daemon_epoch(), origin).await?,
                );
            }
        } else {
            sqlx::query("UPDATE seat_instances SET seat_object_id = ? WHERE seat_id = ?")
                .bind(&seat.seat_object_id)
                .bind(&seat.seat_id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
        }
        tx.commit().await.map_err(storage)?;
        Ok((seat, summary, promoted))
    }

    pub async fn save_project_trust(
        &self,
        project: &ProjectPod,
        approved_hash: Option<&str>,
        directory_identity: Option<&str>,
        files: &std::collections::BTreeMap<String, crate::briefing::ReviewedFile>,
    ) -> CoreResult<()> {
        self.save_project_trust_with_project_settings(
            project,
            approved_hash,
            directory_identity,
            files,
            None,
        )
        .await
    }

    pub async fn save_project_trust_with_project_settings(
        &self,
        project: &ProjectPod,
        approved_hash: Option<&str>,
        directory_identity: Option<&str>,
        files: &std::collections::BTreeMap<String, crate::briefing::ReviewedFile>,
        project_settings: Option<&str>,
    ) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        if approved_hash.is_some() {
            let seat_ids: Vec<String> = sqlx::query_scalar("SELECT seat_id FROM seat_instances WHERE project_id = ? AND lifecycle_state = 'active'")
                .bind(&project.id).fetch_all(&mut *tx).await.map_err(storage)?;
            for seat_id in seat_ids {
                require_idle(&mut tx, &seat_id, true).await?;
            }
        } else {
            Self::deny_project_approvals(&mut tx, &project.id).await?;
        }
        let updated = sqlx::query(
            "UPDATE projects SET repo_trust_hash = ?, repo_trust_identity = ?, project_settings_accepted = ?,
             default_approval_mode = CASE WHEN ? THEN default_approval_mode ELSE NULL END,
             policy_revision = policy_revision + 1
             WHERE id = ? AND policy_revision = ? AND repo_path IS ?",
        )
        .bind(approved_hash)
        .bind(directory_identity)
        .bind(project_settings)
        .bind(approved_hash.is_some())
        .bind(&project.id)
        .bind(project.policy_revision)
        .bind(&project.repo_path)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        if updated.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::StaleTrustHash,
                "project changed during workspace trust review",
            ));
        }
        clear_project_settings_notices(&mut tx, &project.id).await?;
        sqlx::query("DELETE FROM workspace_trust_files WHERE project_id = ?")
            .bind(&project.id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        if let Some(hash) = approved_hash {
            sqlx::query("INSERT INTO workspace_trust_files (project_id, approved_hash, relative_path, sha256, bytes) VALUES (?, ?, '', '', 0)")
                .bind(&project.id).bind(hash).execute(&mut *tx).await.map_err(storage)?;
            for (relative, file) in files {
                sqlx::query("INSERT INTO workspace_trust_files (project_id, approved_hash, relative_path, sha256, bytes) VALUES (?, ?, ?, ?, ?)")
                    .bind(&project.id).bind(hash).bind(relative).bind(&file.sha256).bind(file.bytes as i64)
                    .execute(&mut *tx).await.map_err(storage)?;
            }
        }
        sqlx::query(
            "UPDATE seat_instances SET trust_profile = ?,
                approval_mode = CASE WHEN ? THEN approval_mode ELSE 'manual' END
             WHERE project_id = ? AND lifecycle_state = 'active'",
        )
        .bind(if approved_hash.is_some() {
            "user_trusted"
        } else {
            "untrusted"
        })
        .bind(approved_hash.is_some())
        .bind(&project.id)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(())
    }

    pub async fn accepted_project_settings(&self, project: &str) -> CoreResult<Option<String>> {
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT project_settings_accepted FROM projects WHERE id = ?",
        )
        .bind(project)
        .fetch_optional(&self.pool)
        .await
        .map(|row| row.flatten())
        .map_err(storage)
    }

    pub async fn accept_project_settings(
        &self,
        project: &ProjectPod,
        identity: &str,
        old: Option<&str>,
        new: &str,
    ) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let result = sqlx::query("UPDATE projects SET project_settings_accepted = ? WHERE id = ? AND policy_revision = ?
            AND repo_trust_hash IS ? AND repo_trust_identity IS ? AND repo_path IS ? AND project_settings_accepted IS ?")
            .bind(new).bind(&project.id).bind(project.policy_revision).bind(&project.repo_trust_hash).bind(identity)
            .bind(&project.repo_path).bind(old).execute(&mut *tx).await.map_err(storage)?;
        if result.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::StaleTrustHash,
                "project settings changed during review",
            ));
        }
        clear_project_settings_notices(&mut tx, &project.id).await?;
        tx.commit().await.map_err(storage)?;
        Ok(())
    }

    pub async fn verify_file_search_identity(
        &self,
        project: &ProjectPod,
        identity: &str,
    ) -> CoreResult<()> {
        let updated = sqlx::query(
            "UPDATE projects SET file_search_path = repo_path, file_search_identity = ?
            WHERE id = ? AND repo_path = ? AND orphaned_at IS NULL
              AND (repo_trust_identity IS NULL OR repo_trust_identity = ?)
              AND (file_search_path IS NOT repo_path OR file_search_identity = ?)",
        )
        .bind(identity)
        .bind(&project.id)
        .bind(&project.repo_path)
        .bind(identity)
        .bind(identity)
        .execute(&self.pool)
        .await
        .map_err(storage)?
        .rows_affected();
        if updated != 1 {
            return Err(CoreError::rejected(
                RejectionCode::UntrustedWorkspace,
                "Project folder identity changed",
            ));
        }
        Ok(())
    }

    pub async fn verify_project_trust_identity(
        &self,
        project: &ProjectPod,
        identity: &str,
    ) -> CoreResult<bool> {
        let result = sqlx::query("UPDATE projects SET repo_trust_identity = COALESCE(repo_trust_identity, ?) WHERE id = ? AND policy_revision = ? AND repo_trust_hash IS NOT NULL AND (repo_trust_identity IS NULL OR repo_trust_identity = ?)")
            .bind(identity).bind(&project.id).bind(project.policy_revision).bind(identity)
            .execute(&self.pool).await.map_err(storage)?;
        Ok(result.rows_affected() == 1)
    }

    pub(super) async fn deny_project_approvals(
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> CoreResult<()> {
        sqlx::query("UPDATE harness_sessions SET approval_cutoff = 1 WHERE closed_at IS NULL AND seat_id IN (SELECT seat_id FROM seat_instances WHERE project_id = ?)")
            .bind(project_id).execute(&mut *conn).await.map_err(storage)?;
        sqlx::query("UPDATE approvals SET decision_state = 'decided', chosen = 'reject_once', decided_by = 'workspace_untrusted', delivery_state = 'delivery_failed', vendor_resolution = 'cancelled' WHERE decision_state = 'pending' AND vendor_resolution = 'open' AND seat_id IN (SELECT seat_id FROM seat_instances WHERE project_id = ?)")
            .bind(project_id).execute(conn).await.map_err(storage)?;
        Ok(())
    }

    pub async fn workspace_trust_files(
        &self,
        project_id: &str,
        approved_hash: &str,
    ) -> CoreResult<Option<std::collections::BTreeMap<String, crate::briefing::ReviewedFile>>> {
        let rows = sqlx::query(
            "SELECT relative_path, sha256, bytes FROM workspace_trust_files
            WHERE project_id = ? AND approved_hash = ? ORDER BY relative_path",
        )
        .bind(project_id)
        .bind(approved_hash)
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?;
        if rows.is_empty() {
            return Ok(None);
        }
        Ok(Some(
            rows.into_iter()
                .filter(|row| !row.get::<&str, _>("relative_path").is_empty())
                .map(|row| {
                    (
                        row.get("relative_path"),
                        crate::briefing::ReviewedFile {
                            sha256: row.get("sha256"),
                            bytes: row.get::<i64, _>("bytes") as u64,
                        },
                    )
                })
                .collect(),
        ))
    }
}

async fn validate_relocation_tx(
    tx: &mut SqliteConnection,
    request: &SeatRelocationRequest,
) -> CoreResult<(SeatInstance, bool)> {
    let seat = require_active(&mut *tx, &request.seat_id).await?;
    let crossing = seat.project_id != request.target_project_id;
    match (request.strategy, crossing) {
        (SeatRelocationStrategy::SamePod, true) => {
            return Err(CoreError::rejected(
                RejectionCode::CrossProjectDenied,
                "cross-project relocation requires an explicit fork or summon",
            ));
        }
        (SeatRelocationStrategy::SummaryFork, false) => {
            return Err(invalid("summary_fork requires a different target project"));
        }
        _ => {}
    }
    let summon = request.strategy == SeatRelocationStrategy::SummonNew;
    require_project(&mut *tx, &request.target_project_id).await?;
    require_station(
        &mut *tx,
        &request.target_project_id,
        request.target_object_id.as_deref(),
        (!summon).then_some(seat.seat_id.as_str()),
    )
    .await?;
    if crossing && !summon {
        require_idle(&mut *tx, &seat.seat_id, false).await?;
    }
    Ok((seat, crossing))
}

async fn clear_project_settings_notices(
    tx: &mut SqliteConnection,
    project: &str,
) -> CoreResult<()> {
    sqlx::query("DELETE FROM seat_notice_receipts WHERE json_extract(receipt_key, '$[0]') = 'project_settings_changed' AND json_extract(receipt_key, '$[1]') = ?")
        .bind(project).execute(tx).await.map_err(storage)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fork_history_ignores_rewound_turns_and_copied_move_notices() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let now = Utc::now();
        for id in ["proj-b", "proj-c"] {
            sqlx::query(
                "INSERT INTO projects (id, name, accent_color, shape_glyph, collaboration_mode, policy_revision, created_at, created_at_ms)
                 VALUES (?, ?, '#4477aa', 'circle', 'guild_swarm', 1, ?, ?)",
            )
            .bind(id)
            .bind(id)
            .bind(now.to_rfc3339())
            .bind(now.timestamp_millis())
            .execute(store.pool())
            .await
            .unwrap();
        }
        sqlx::raw_sql(
            "INSERT INTO causal_roots (root_id, created_at, created_at_ms) VALUES ('root-1', '', 0);
             INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest,
                root_causal_id, kind, state, daemon_epoch, created_at, created_at_ms, rewound_at)
             VALUES ('op-rewound', 'seat-claude-lead', 'desktop', 'req-1', 'digest', 'root-1',
                'user_prompt', 'completed', 1, '', 0, '2026-01-01T00:00:00Z');",
        )
        .execute(store.pool())
        .await
        .unwrap();
        let mut tx = store.pool().begin().await.unwrap();
        write_chat_entry(
            &mut tx,
            "op-rewound",
            store.daemon_epoch(),
            &ChatEntry {
                id: "entry-rewound".into(),
                seq: 0,
                seat_id: "seat-claude-lead".into(),
                project_id: "proj-starter-guild".into(),
                thread_key: "seat-claude-lead".into(),
                turn_id: "turn-1".into(),
                created_at: now,
                updated_at: now,
                turn_status: ChatTurnStatus::Completed,
                truncated: false,
                rewound_at: None,
                attachments: Vec::new(),
                content: ChatContent::Assistant {
                    text: "rewound reply".into(),
                    author_label: "Claude".into(),
                },
            },
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();

        let (moved_once, _, _) = store
            .relocate_managed_seat(&SeatRelocationRequest {
                expected_daemon_epoch: store.daemon_epoch(),
                seat_id: "seat-claude-lead".into(),
                target_project_id: "proj-b".into(),
                target_object_id: None,
                strategy: SeatRelocationStrategy::SummaryFork,
            })
            .await
            .expect("rewound-only history should not require a native session");

        let (moved_twice, _, _) = store
            .relocate_managed_seat(&SeatRelocationRequest {
                expected_daemon_epoch: store.daemon_epoch(),
                seat_id: moved_once.seat_id.clone(),
                target_project_id: "proj-c".into(),
                target_object_id: None,
                strategy: SeatRelocationStrategy::SummaryFork,
            })
            .await
            .expect("a second move with only a moved-from notice should succeed");

        let (moved_thrice, _, _) = store
            .relocate_managed_seat(&SeatRelocationRequest {
                expected_daemon_epoch: store.daemon_epoch(),
                seat_id: moved_twice.seat_id.clone(),
                target_project_id: "proj-b".into(),
                target_object_id: None,
                strategy: SeatRelocationStrategy::SummaryFork,
            })
            .await
            .expect("copied move notices keep their seat-fork prefix across multiple moves");

        let mut tx = store.pool().begin().await.unwrap();
        write_chat_entry(
            &mut tx,
            "op-live",
            store.daemon_epoch(),
            &ChatEntry {
                id: "entry-live".into(),
                seq: 0,
                seat_id: moved_thrice.seat_id.clone(),
                project_id: "proj-b".into(),
                thread_key: moved_thrice.seat_id.clone(),
                turn_id: "turn-live".into(),
                created_at: now,
                updated_at: now,
                turn_status: ChatTurnStatus::Completed,
                truncated: false,
                rewound_at: None,
                attachments: Vec::new(),
                content: ChatContent::Assistant {
                    text: "real reply".into(),
                    author_label: "Claude".into(),
                },
            },
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();

        let err = store
            .relocate_managed_seat(&SeatRelocationRequest {
                expected_daemon_epoch: store.daemon_epoch(),
                seat_id: moved_thrice.seat_id,
                target_project_id: "proj-c".into(),
                target_object_id: None,
                strategy: SeatRelocationStrategy::SummaryFork,
            })
            .await
            .unwrap_err();
        assert_eq!(err.to_wire_rejection().code, RejectionCode::Conflict);
    }

    #[tokio::test]
    async fn update_managed_seat_avatar_family_set_keep_reset_validate_and_fork_inherit() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let epoch = store.daemon_epoch();

        // 1. Set explicit override (case + whitespace normalized).
        let set_req: UpdateSeatRequest = serde_json::from_value(serde_json::json!({
            "expectedDaemonEpoch": epoch,
            "seatId": "seat-claude-lead",
            "avatarFamily": "  Gemini "
        }))
        .unwrap();
        let updated = store.update_managed_seat(&set_req).await.unwrap();
        assert_eq!(updated.avatar_family.as_deref(), Some("gemini"));

        // 2. Omitted avatarFamily leaves existing override untouched.
        let keep_req: UpdateSeatRequest = serde_json::from_value(serde_json::json!({
            "expectedDaemonEpoch": epoch,
            "seatId": "seat-claude-lead",
            "displayName": "Renamed Claude"
        }))
        .unwrap();
        let kept = store.update_managed_seat(&keep_req).await.unwrap();
        assert_eq!(kept.display_name, "Renamed Claude");
        assert_eq!(kept.avatar_family.as_deref(), Some("gemini"));

        // 3. Forking inherits source.avatar_family.
        let fork_req = CreateSeatRequest {
            expected_daemon_epoch: epoch,
            client_request_id: "fork-avatar-1".into(),
            draft: crate::management::SeatDraft {
                project_id: kept.project_id.clone(),
                display_name: "Forked Claude".into(),
                seat_object_id: None,
                seat_role: crate::domain::SeatRole::Worker,
                source: SeatSource::Custom {
                    settings: crate::management::SeatSettingsDraft {
                        harness: kept.harness,
                        family: kept.canonical_model_family.clone(),
                        model_id: kept.model_slug.clone(),
                        effort: kept.effort.clone(),
                        approval_mode: Some(kept.approval_mode),
                        autonomy_mode: Some(kept.autonomy_mode),
                    },
                },
            },
        };
        let forked = store
            .create_managed_seat_with_smart(
                &fork_req,
                Some(&kept.seat_id),
                None,
                |_| Default::default(),
            )
            .await
            .unwrap();
        assert_eq!(forked.avatar_family.as_deref(), Some("gemini"));

        // 4. Explicit null resets avatar_family back to None (harness default).
        let reset_req: UpdateSeatRequest = serde_json::from_value(serde_json::json!({
            "expectedDaemonEpoch": epoch,
            "seatId": "seat-claude-lead",
            "avatarFamily": null
        }))
        .unwrap();
        let reset = store.update_managed_seat(&reset_req).await.unwrap();
        assert_eq!(reset.avatar_family, None);
        assert_eq!(store.get_seat("seat-claude-lead").await.unwrap().avatar_family, None);

        // 5. Invalid values are rejected with InvalidInput.
        for bad in ["../evil", "", "   ", "unknown"] {
            let bad_req: UpdateSeatRequest = serde_json::from_value(serde_json::json!({
                "expectedDaemonEpoch": epoch,
                "seatId": "seat-claude-lead",
                "avatarFamily": bad
            }))
            .unwrap();
            let err = store.update_managed_seat(&bad_req).await.unwrap_err();
            assert_eq!(
                err.to_wire_rejection().code,
                RejectionCode::InvalidInput,
                "expected InvalidInput for `{bad}`"
            );
        }
    }

    #[tokio::test]
    async fn update_managed_seat_avatar_family_deepseek_is_appearance_only() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let epoch = store.daemon_epoch();
        let before = store.get_seat("seat-claude-lead").await.unwrap();

        let req: UpdateSeatRequest = serde_json::from_value(serde_json::json!({
            "expectedDaemonEpoch": epoch,
            "seatId": "seat-claude-lead",
            "avatarFamily": " DeepSeek "
        }))
        .unwrap();
        let updated = store.update_managed_seat(&req).await.unwrap();
        assert_eq!(updated.avatar_family.as_deref(), Some("deepseek"));
        // The look changes; the runtime identity does not.
        assert_eq!(updated.harness, before.harness);
        assert_eq!(updated.driver_id, before.driver_id);
        assert_eq!(updated.canonical_model_family, before.canonical_model_family);
        assert_eq!(updated.model_slug, before.model_slug);
        assert_eq!(
            store.get_seat("seat-claude-lead").await.unwrap().avatar_family.as_deref(),
            Some("deepseek")
        );

        // There is no DeepSeek harness: harness-like spellings stay invalid appearances.
        for bad in ["dsh", "deepseek-chat", "deep seek"] {
            let bad_req: UpdateSeatRequest = serde_json::from_value(serde_json::json!({
                "expectedDaemonEpoch": epoch,
                "seatId": "seat-claude-lead",
                "avatarFamily": bad
            }))
            .unwrap();
            let err = store.update_managed_seat(&bad_req).await.unwrap_err();
            assert_eq!(err.to_wire_rejection().code, RejectionCode::InvalidInput, "expected InvalidInput for `{bad}`");
        }
    }
}
