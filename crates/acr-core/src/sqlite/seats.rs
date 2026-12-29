//! Presets, Seats, Harness Sessions & Worktree Bindings persistence (§5.3, §7.2).

use chrono::Utc;
use sqlx::Row;

use crate::approval_modes::SmartApproval;
use crate::domain::{
    AgentPreset, ApprovalMode, AutonomyMode, HarnessKind, ProjectPod, SeatInstance,
    SeatLifecycleState, SeatRole, TrustProfile,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ConnGen, ConnectionId, SeatId};
use crate::policy::{Principal, ProjectApprovalModeSkip, RemoteApprovalPolicy};

use super::{enum_str, parse_enum, SqliteStore};

/// OS-level mechanism that confirmed process-tree termination before releasing a writer lease (P0-03).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OsReapMechanism {
    /// Windows Job Object confirmed `ActiveProcesses == 0`.
    WindowsJobObject,
    /// POSIX cgroup / process-group confirmed zero active members.
    PosixProcessGroup,
    /// Driver session's `kill_process_tree()` returned OS-verified dead proof with non-empty tree ID.
    DriverSessionReap,
    /// Launch aborted BEFORE `spawn_session` started any child process (pre-spawn lease reservation only).
    PreSpawnNoProcess,
}

/// Sealed OS-level process-tree termination evidence required to release a writer lease (P0-03).
/// Fields are private and cannot be constructed from an arbitrary boolean flag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedProcessTreeDeath {
    holder_connection_id: ConnectionId,
    conn_gen: ConnGen,
    process_tree_id: String,
    mechanism: OsReapMechanism,
}

impl VerifiedProcessTreeDeath {
    /// Constructs a release proof strictly from an OS-verified process-tree reap or a
    /// pre-spawn abort where no process ever started (P0-03).
    pub fn from_verified_reap(
        holder_connection_id: ConnectionId,
        conn_gen: ConnGen,
        process_tree_id: impl Into<String>,
        mechanism: OsReapMechanism,
    ) -> CoreResult<Self> {
        let tree_id = process_tree_id.into();
        if holder_connection_id.trim().is_empty() || conn_gen < 1 || tree_id.trim().is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::WriterLeaseHeld,
                "OS process-tree termination proof requires non-empty holder, conn_gen >= 1, and non-empty tree ID",
            ));
        }
        Ok(Self {
            holder_connection_id,
            conn_gen,
            process_tree_id: tree_id,
            mechanism,
        })
    }

    pub fn holder_connection_id(&self) -> &str {
        &self.holder_connection_id
    }

    pub fn conn_gen(&self) -> ConnGen {
        self.conn_gen
    }

    pub fn process_tree_id(&self) -> &str {
        &self.process_tree_id
    }

    pub fn mechanism(&self) -> OsReapMechanism {
        self.mechanism
    }
}

/// Distinguishes an active bound worktree from an inactive/quarantined binding or absent binding (P0-09).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeatWorkspaceLookup {
    ActiveWorktree(String),
    InactiveWorktree { state: String },
    NoBinding,
}

/// A confirmed native child, or a Claude CLI branch anchored at a specific message.
/// Superseded once the first live harness connection records its own resume tuple.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeatForkOrigin {
    pub resume_at: Option<String>,
    pub source_session: String,
    pub canonical_cwd: String,
    pub trust_profile: TrustProfile,
    pub fork_id: String,
}

pub(crate) async fn list_seats_tx(
    conn: &mut sqlx::SqliteConnection,
) -> CoreResult<Vec<SeatInstance>> {
    let rows = sqlx::query(
        "SELECT seat_id, project_id, preset_id, display_name, harness, driver_id, canonical_model_family, avatar_family, model_slug, effort, seat_role, lifecycle_state, role_monogram, seat_object_id, approval_mode, autonomy_mode, trust_profile, user_paused, user_asleep, auto_wake_config_json
         FROM seat_instances ORDER BY rowid",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(row_to_seat(&row)?);
    }
    Ok(out)
}

pub(super) async fn get_seat_tx(
    conn: &mut sqlx::SqliteConnection,
    seat_id: &str,
) -> CoreResult<SeatInstance> {
    let r = sqlx::query(
            "SELECT seat_id, project_id, preset_id, display_name, harness, driver_id, canonical_model_family, avatar_family, model_slug, effort, seat_role, lifecycle_state, role_monogram, seat_object_id, approval_mode, autonomy_mode, trust_profile, user_paused, user_asleep, auto_wake_config_json
             FROM seat_instances WHERE seat_id = ?",
        )
        .bind(seat_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("seat `{seat_id}`")))?;

    row_to_seat(&r)
}

fn row_to_seat(r: &sqlx::sqlite::SqliteRow) -> CoreResult<SeatInstance> {
    let harness_raw: String = r.get("harness");
    let role_raw: String = r.get("seat_role");
    let life_raw: String = r.get("lifecycle_state");
    let app_raw: String = r.get("approval_mode");
    let auto_raw: String = r.get("autonomy_mode");
    let trust_raw: String = r.get("trust_profile");
    let user_paused: i64 = r.get("user_paused");
    Ok(SeatInstance {
        smart_approval: Default::default(),
        seat_id: r.get("seat_id"),
        project_id: r.get("project_id"),
        preset_id: r.get("preset_id"),
        display_name: r.get("display_name"),
        harness: parse_enum(&harness_raw)?,
        driver_id: r.get("driver_id"),
        canonical_model_family: r.get("canonical_model_family"),
        avatar_family: r.get("avatar_family"),
        model_slug: r.get("model_slug"),
        effort: r.get("effort"),
        seat_role: parse_enum(&role_raw)?,
        lifecycle_state: parse_enum(&life_raw)?,
        role_monogram: r.get("role_monogram"),
        seat_object_id: r.get("seat_object_id"),
        approval_mode: parse_enum(&app_raw)?,
        autonomy_mode: parse_enum(&auto_raw)?,
        trust_profile: parse_enum(&trust_raw)?,
        user_paused: user_paused != 0,
        user_asleep: r.get::<i64, _>("user_asleep") != 0,
        auto_wake: crate::auto_wake::decode_seat_auto_wake(
            r.get::<Option<&str>, _>("auto_wake_config_json"),
        ),
    })
}

fn seat_storage_error(e: sqlx::Error) -> CoreError {
    CoreError::Storage(e.to_string())
}

pub(super) fn require_mode_trust(profile: TrustProfile, mode: ApprovalMode) -> CoreResult<()> {
    if profile == TrustProfile::Untrusted && mode != ApprovalMode::Manual {
        return Err(CoreError::rejected(
            RejectionCode::UntrustedWorkspace,
            "untrusted workspace requires manual approval mode",
        ));
    }
    Ok(())
}

pub struct ProjectSeatApprovalChange {
    pub seat_id: SeatId,
    pub previous_mode: ApprovalMode,
    pub approval_mode: ApprovalMode,
    pub skipped: Option<ProjectApprovalModeSkip>,
}

async fn require_remote_project_mode(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    trust: TrustProfile,
    current: Option<ApprovalMode>,
    requested: Option<ApprovalMode>,
) -> CoreResult<()> {
    let raises = match (current, requested) {
        (current, Some(mode)) => mode.rank() > current.unwrap_or_default().rank(),
        (Some(current), None) if trust == TrustProfile::UserTrusted => {
            // Clearing can restore a higher creation default even though existing seats stay unchanged.
            let defaults = super::devices::load_guild_settings_from(tx).await?;
            let preset_modes: Vec<String> = sqlx::query_scalar(
                "SELECT DISTINCT default_approval_mode FROM agent_presets WHERE deleted_at IS NULL",
            )
            .fetch_all(&mut **tx)
            .await
            .map_err(seat_storage_error)?;
            let mut max = defaults.default_approval_mode.rank();
            for preset_mode in preset_modes {
                max = max.max(parse_enum::<ApprovalMode>(&preset_mode)?.rank());
            }
            max > current.rank()
        }
        (_, None) => false,
    };
    if raises {
        return Err(CoreError::rejected(
            RejectionCode::PolicyDenied,
            "Companion cannot raise a project approval mode",
        ));
    }
    Ok(())
}

async fn set_seat_approval_mode_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    principal: &Principal,
    seat: &SeatInstance,
    project_trust: TrustProfile,
    mode: ApprovalMode,
    project_wide_enforce_remote: Option<bool>,
) -> CoreResult<Option<ProjectApprovalModeSkip>> {
    let project_wide = project_wide_enforce_remote.is_some();
    let enforce_remote_policy = match project_wide_enforce_remote {
        Some(enforce) => enforce,
        None => {
            let live_scopes = super::devices::verified_remote_scopes_tx(
                tx,
                principal,
                "companion:write",
                Some(&seat.project_id),
                Some(&seat.seat_id),
            )
            .await?;
            principal.is_remote() && !crate::policy::scopes_grant_desktop_authority(&live_scopes)
        }
    };
    if enforce_remote_policy && mode == seat.approval_mode {
        return Ok(None);
    }
    require_mode_trust(project_trust, mode)?;
    if let Err(error) = require_mode_trust(seat.trust_profile, mode) {
        return if project_wide {
            Ok(Some(ProjectApprovalModeSkip::Untrusted))
        } else {
            Err(error)
        };
    }
    if enforce_remote_policy {
        if mode.rank() > seat.approval_mode.rank() {
            return if project_wide {
                Ok(Some(ProjectApprovalModeSkip::RemoteRaise))
            } else {
                Err(CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    "Companion cannot raise a seat approval mode",
                ))
            };
        }
        // Read the live policy in the mutation transaction (FE-P0-08, P1-11).
        let settings_raw: Option<String> =
            sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = 'guild_settings'")
                .fetch_optional(&mut **tx)
                .await
                .map_err(seat_storage_error)?;
        let remote_policy = settings_raw
            .as_deref()
            .and_then(|value| serde_json::from_str::<crate::settings::GuildSettings>(value).ok())
            .map(|settings| settings.remote_approval_policy)
            .unwrap_or(RemoteApprovalPolicy::LowAndMediumOnly);
        if remote_policy != RemoteApprovalPolicy::AllowAll && mode == ApprovalMode::FullControl {
            return Err(CoreError::rejected(
                RejectionCode::PolicyDenied,
                "switching a seat to full_control remotely requires RemoteApprovalPolicy::AllowAll",
            ));
        }
    }

    sqlx::query("UPDATE seat_instances SET approval_mode = ? WHERE seat_id = ?")
        .bind(enum_str(&mode)?)
        .bind(&seat.seat_id)
        .execute(&mut **tx)
        .await
        .map_err(seat_storage_error)?;
    Ok(None)
}

pub(super) fn seat_limit_error(error: sqlx::Error) -> CoreError {
    if error
        .as_database_error()
        .is_some_and(|error| error.message() == "project_active_agent_cap")
    {
        let cap = crate::management::MAX_ACTIVE_AGENTS_PER_PROJECT;
        CoreError::rejected(
            RejectionCode::PolicyDenied,
            format!("This project already has {cap} agents."),
        )
    } else {
        CoreError::Storage(error.to_string())
    }
}

pub(super) async fn role_for_project(
    conn: &mut sqlx::SqliteConnection,
    project_id: &str,
    family: &str,
    requested: SeatRole,
) -> CoreResult<SeatRole> {
    if requested == SeatRole::Worker {
        return Ok(requested);
    }
    let has_lead: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM seat_instances WHERE project_id = ?
         AND canonical_model_family = ? AND seat_role = 'lead' AND lifecycle_state = 'active')",
    )
    .bind(project_id)
    .bind(family)
    .fetch_one(conn)
    .await
    .map_err(seat_storage_error)?;
    Ok(if has_lead {
        SeatRole::Worker
    } else {
        requested
    })
}

pub(super) async fn promote_worker_after_departure(
    conn: &mut sqlx::SqliteConnection,
    departed: &SeatInstance,
) -> CoreResult<Option<SeatInstance>> {
    if departed.lifecycle_state != SeatLifecycleState::Active
        || departed.seat_role != SeatRole::Lead
    {
        return Ok(None);
    }
    let promoted: Option<String> = sqlx::query_scalar(
        "UPDATE seat_instances SET seat_role = 'lead'
         WHERE rowid = (SELECT rowid FROM seat_instances
             WHERE project_id = ? AND canonical_model_family = ?
               AND lifecycle_state = 'active' AND seat_role = 'worker'
             ORDER BY rowid LIMIT 1)
         RETURNING seat_id",
    )
    .bind(&departed.project_id)
    .bind(&departed.canonical_model_family)
    .fetch_optional(&mut *conn)
    .await
    .map_err(seat_storage_error)?;
    match promoted {
        Some(id) => Ok(Some(get_seat_tx(conn, &id).await?)),
        None => Ok(None),
    }
}

pub(super) async fn insert_seat_tx(
    conn: &mut sqlx::SqliteConnection,
    seat: &mut SeatInstance,
) -> CoreResult<()> {
    if seat.lifecycle_state == SeatLifecycleState::Active {
        seat.seat_role = role_for_project(
            conn,
            &seat.project_id,
            &seat.canonical_model_family,
            seat.seat_role,
        )
        .await?;
    }
    if let Some(raw) = &seat.avatar_family {
        seat.avatar_family = Some(crate::domain::normalize_avatar_family(raw)?);
    }
    sqlx::query(
            "INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, driver_id, canonical_model_family, avatar_family, model_slug, effort, seat_role, lifecycle_state, role_monogram, seat_object_id, approval_mode, autonomy_mode, trust_profile, user_paused, user_asleep, auto_wake_config_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&seat.seat_id)
        .bind(&seat.project_id)
        .bind(&seat.preset_id)
        .bind(&seat.display_name)
        .bind(enum_str(&seat.harness)?)
        .bind(&seat.driver_id)
        .bind(&seat.canonical_model_family)
        .bind(&seat.avatar_family)
        .bind(&seat.model_slug)
        .bind(&seat.effort)
        .bind(enum_str(&seat.seat_role)?)
        .bind(enum_str(&seat.lifecycle_state)?)
        .bind(&seat.role_monogram)
        .bind(&seat.seat_object_id)
        .bind(enum_str(&seat.approval_mode)?)
        .bind(enum_str(&seat.autonomy_mode)?)
        .bind(enum_str(&seat.trust_profile)?)
        .bind(i64::from(seat.user_paused))
        .bind(i64::from(seat.user_asleep))
        .bind(crate::auto_wake::encode_seat_auto_wake(seat.auto_wake.as_ref())?)
        .execute(conn)
        .await
        .map_err(seat_limit_error)?;
    Ok(())
}

impl SqliteStore {
    pub async fn list_presets(&self) -> CoreResult<Vec<AgentPreset>> {
        let rows = sqlx::query(
            "SELECT id, name, harness, canonical_model_family, model_slug, default_approval_mode, default_autonomy_mode, character_skin_id, system_prompt_override
             FROM agent_presets WHERE deleted_at IS NULL ORDER BY id",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let harness_raw: String = r.get("harness");
            let app_raw: String = r.get("default_approval_mode");
            let auto_raw: String = r.get("default_autonomy_mode");
            out.push(AgentPreset {
                id: r.get("id"),
                name: r.get("name"),
                harness: parse_enum(&harness_raw)?,
                canonical_model_family: r.get("canonical_model_family"),
                model_slug: r.get("model_slug"),
                default_approval_mode: parse_enum(&app_raw)?,
                default_autonomy_mode: parse_enum(&auto_raw)?,
                character_skin_id: r.get("character_skin_id"),
                system_prompt_override: r.get("system_prompt_override"),
            });
        }
        Ok(out)
    }

    pub async fn list_seats(&self) -> CoreResult<Vec<SeatInstance>> {
        let mut conn = self
            .pool
            .acquire()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        list_seats_tx(&mut conn).await
    }

    /// Only load seats with work in the queue, even if many CLIs are parked.
    pub async fn queued_cli_seats(
        &self,
    ) -> CoreResult<Vec<(SeatInstance, crate::ids::PolicyRevision)>> {
        let rows = sqlx::query(
            "SELECT s.*, p.cli_policy_revision FROM seat_instances s
             JOIN projects p ON p.id = s.project_id
             WHERE s.seat_id IN (SELECT seat_id FROM operations WHERE state = 'queued')",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(seat_storage_error)?;
        rows.iter()
            .map(|row| Ok((row_to_seat(row)?, row.get("cli_policy_revision"))))
            .collect()
    }

    pub async fn get_seat(&self, seat_id: &str) -> CoreResult<SeatInstance> {
        let mut conn = self.pool.acquire().await.map_err(seat_storage_error)?;
        get_seat_tx(&mut conn, seat_id).await
    }

    /// Distinguishes an active worktree from an inactive/quarantined worktree or no binding (P0-09).
    pub async fn lookup_seat_workspace(&self, seat_id: &str) -> CoreResult<SeatWorkspaceLookup> {
        let row =
            sqlx::query("SELECT worktree_path, state FROM worktree_bindings WHERE seat_id = ?")
                .bind(seat_id)
                .fetch_optional(&self.pool)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        match row {
            None => Ok(SeatWorkspaceLookup::NoBinding),
            Some(r) => {
                let state: String = r
                    .try_get("state")
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                if state == "active" {
                    let path: String = r
                        .try_get("worktree_path")
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                    Ok(SeatWorkspaceLookup::ActiveWorktree(path))
                } else {
                    Ok(SeatWorkspaceLookup::InactiveWorktree { state })
                }
            }
        }
    }

    /// Returns the seat's bound out-of-repo worktree path if active (P0-09).
    pub async fn get_seat_worktree_path(&self, seat_id: &str) -> CoreResult<Option<String>> {
        match self.lookup_seat_workspace(seat_id).await? {
            SeatWorkspaceLookup::ActiveWorktree(p) => Ok(Some(p)),
            SeatWorkspaceLookup::InactiveWorktree { .. } | SeatWorkspaceLookup::NoBinding => {
                Ok(None)
            }
        }
    }

    pub async fn create_seat(&self, seat: &SeatInstance) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(seat_storage_error)?;
        require_mode_trust(seat.trust_profile, seat.approval_mode)?;
        let trust = super::management::project_trust_profile(&mut tx, &seat.project_id).await?;
        require_mode_trust(trust, seat.approval_mode)?;
        let mut seat = seat.clone();
        insert_seat_tx(&mut tx, &mut seat).await?;
        tx.commit().await.map_err(seat_storage_error)
    }

    pub async fn retire_seat(&self, seat_id: &SeatId) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        sqlx::query("UPDATE projects SET coordinator_seat_id = NULL WHERE coordinator_seat_id = ?")
            .bind(seat_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let seat = get_seat_tx(&mut tx, seat_id).await?;
        let res =
            sqlx::query("UPDATE seat_instances SET lifecycle_state = 'retired' WHERE seat_id = ?")
                .bind(seat_id)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("seat `{seat_id}`")));
        }
        promote_worker_after_departure(&mut tx, &seat).await?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    pub async fn set_seat_approval_mode(
        &self,
        seat_id: &SeatId,
        mode: ApprovalMode,
    ) -> CoreResult<()> {
        self.set_seat_approval_mode_authorized(&crate::policy::Principal::Desktop, seat_id, mode)
            .await
            .map(|_| ())
    }

    /// Transactionally verifies remote grant/scope + live `RemoteApprovalPolicy` no-escalation
    /// matrix (`FE-P0-08`, `P0-07`, `P1-11`) BEFORE mutating `seat_instances.approval_mode`.
    pub async fn set_seat_approval_mode_authorized(
        &self,
        principal: &crate::policy::Principal,
        seat_id: &SeatId,
        mode: ApprovalMode,
    ) -> CoreResult<ApprovalMode> {
        if !matches!(
            principal,
            Principal::Desktop | Principal::RemoteDevice { .. }
        ) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "seat approval mode requires desktop or Companion authority",
            ));
        }
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let seat = get_seat_tx(&mut tx, seat_id).await?;
        if seat.lifecycle_state != SeatLifecycleState::Active {
            return Err(CoreError::NotFound(format!("seat `{seat_id}`")));
        }
        let project_trust =
            super::management::project_trust_profile(&mut tx, &seat.project_id).await?;
        set_seat_approval_mode_tx(&mut tx, principal, &seat, project_trust, mode, None).await?;
        tx.commit().await.map_err(seat_storage_error)?;
        Ok(seat.approval_mode)
    }

    pub async fn set_project_approval_mode(
        &self,
        principal: &Principal,
        project_id: &str,
        mode: Option<ApprovalMode>,
        smart: impl Fn(&SeatInstance) -> SmartApproval,
    ) -> CoreResult<(ProjectPod, Vec<ProjectSeatApprovalChange>)> {
        if !matches!(
            principal,
            Principal::Desktop | Principal::RemoteDevice { .. }
        ) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "project approval mode requires desktop or Companion authority",
            ));
        }
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(seat_storage_error)?;
        let scopes = super::devices::verified_remote_scopes_tx(
            &mut tx,
            principal,
            "companion:write",
            None,
            None,
        )
        .await?;
        if scopes
            .iter()
            .any(|scope| scope.starts_with("project:") || scope.starts_with("seat:"))
        {
            super::devices::verify_project_admin_scopes(&scopes, project_id)?;
        }
        let mut project = super::world::get_project_tx(&mut tx, project_id).await?;
        let trust = super::management::trust_from_review_hash(project.repo_trust_hash.as_deref());
        if let Some(mode) = mode {
            require_mode_trust(trust, mode)?;
        }
        let enforce_remote_policy =
            principal.is_remote() && !crate::policy::scopes_grant_desktop_authority(&scopes);
        if enforce_remote_policy {
            require_remote_project_mode(&mut tx, trust, project.default_approval_mode, mode)
                .await?;
        }

        // Approval changes are applied per seat, just like set_seat_approval_mode.
        // They do not change the MCP catalog for unaffected or hot-switched seats.
        sqlx::query(
            "UPDATE projects SET default_approval_mode = ?, policy_revision = policy_revision + 1,
                 session_neutral_updates = session_neutral_updates + 1 WHERE id = ?",
        )
        .bind(mode.as_ref().map(enum_str).transpose()?)
        .bind(project_id)
        .execute(&mut *tx)
        .await
        .map_err(seat_storage_error)?;
        let mut seats = Vec::new();
        if let Some(mode) = mode {
            let rows = sqlx::query(
                "SELECT seat_id, project_id, preset_id, display_name, harness, driver_id, canonical_model_family, avatar_family, model_slug, effort, seat_role, lifecycle_state, role_monogram, seat_object_id, approval_mode, autonomy_mode, trust_profile, user_paused, user_asleep, auto_wake_config_json
                 FROM seat_instances WHERE project_id = ? AND lifecycle_state = 'active' ORDER BY seat_id",
            )
            .bind(project_id)
            .fetch_all(&mut *tx)
            .await
            .map_err(seat_storage_error)?;
            for row in rows {
                let seat = row_to_seat(&row)?;
                let mode = if mode == ApprovalMode::Smart {
                    smart(&seat).resolve_mode(mode)
                } else {
                    mode
                };
                let skipped = set_seat_approval_mode_tx(
                    &mut tx,
                    principal,
                    &seat,
                    trust,
                    mode,
                    Some(enforce_remote_policy),
                )
                .await?;
                seats.push(ProjectSeatApprovalChange {
                    seat_id: seat.seat_id,
                    previous_mode: seat.approval_mode,
                    approval_mode: if skipped.is_some() {
                        seat.approval_mode
                    } else {
                        mode
                    },
                    skipped,
                });
            }
        }
        project.default_approval_mode = mode;
        project.policy_revision += 1;
        tx.commit().await.map_err(seat_storage_error)?;
        Ok((project, seats))
    }

    pub async fn set_seat_autonomy_mode(
        &self,
        seat_id: &SeatId,
        mode: AutonomyMode,
    ) -> CoreResult<()> {
        let res = sqlx::query("UPDATE seat_instances SET autonomy_mode = ? WHERE seat_id = ?")
            .bind(enum_str(&mode)?)
            .bind(seat_id)
            .execute(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("seat `{seat_id}`")));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn record_harness_session(
        &self,
        connection_id: &ConnectionId,
        seat_id: &SeatId,
        harness: HarnessKind,
        cli_version: &str,
        schema_hash: &str,
        harness_session_id: Option<&str>,
        canonical_cwd: &str,
        trust_profile: TrustProfile,
        trust_settings_hash: Option<&str>,
        conn_gen: ConnGen,
    ) -> CoreResult<()> {
        let now = Utc::now();
        sqlx::query(
            "INSERT INTO harness_sessions (connection_id, seat_id, harness, cli_version, schema_hash, harness_session_id, canonical_cwd, trust_profile, trust_settings_hash, daemon_epoch, conn_gen, created_at, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(connection_id)
        .bind(seat_id)
        .bind(enum_str(&harness)?)
        .bind(cli_version)
        .bind(schema_hash)
        .bind(harness_session_id)
        .bind(canonical_cwd)
        .bind(enum_str(&trust_profile)?)
        .bind(trust_settings_hash)
        .bind(self.daemon_epoch)
        .bind(conn_gen)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Acquires or updates a seat's workspace writer lease (process_tree_verified_dead = 0 while active).
    /// Requires a live open `harness_sessions` row belonging to `seat_id` in the current epoch AND a
    /// non-empty OS `process_tree_id` (P0-03).
    #[allow(clippy::too_many_arguments)]
    pub async fn acquire_worktree_lease(
        &self,
        seat_id: &SeatId,
        repo_common_dir: &str,
        worktree_path: &str,
        branch_ref: &str,
        base_oid: &str,
        connection_id: &ConnectionId,
        process_tree_id: Option<&str>,
    ) -> CoreResult<()> {
        let tree_id = process_tree_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "acquire_worktree_lease requires a non-empty OS process_tree_id",
                )
            })?;

        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let sess = sqlx::query(
            "SELECT seat_id, daemon_epoch, conn_gen, closed_at FROM harness_sessions WHERE connection_id = ?",
        )
        .bind(connection_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::StaleConnGen,
                format!("connection `{connection_id}` is not a registered harness session"),
            )
        })?;
        let sess_seat: String = sess
            .try_get("seat_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let sess_epoch: i64 = sess
            .try_get("daemon_epoch")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let _sess_gen: i64 = sess
            .try_get("conn_gen")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let closed_at: Option<String> = sess
            .try_get("closed_at")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        if sess_seat != *seat_id || sess_epoch != self.daemon_epoch || closed_at.is_some() {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "worktree lease acquisition requires a live open harness session for this seat and epoch",
            ));
        }

        let own_unverified_lease: bool = sqlx::query_scalar(
            "SELECT EXISTS (
                SELECT 1 FROM worktree_bindings
                WHERE seat_id = ? AND lease_holder_connection_id IS NOT NULL
                  AND process_tree_verified_dead = 0
                  AND (lease_holder_connection_id != ? OR COALESCE(process_tree_id, '') != ?)
            )",
        )
        .bind(seat_id)
        .bind(connection_id)
        .bind(tree_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if own_unverified_lease {
            return Err(CoreError::rejected(
                RejectionCode::OwnWriterLeaseHeld,
                "This agent's last process may still be running in this folder. Nothing was sent.",
            ));
        }

        sqlx::query(
            "INSERT INTO worktree_bindings (seat_id, repo_common_dir, worktree_path, branch_ref, base_oid, state, lease_holder_connection_id, writer_lease_epoch, process_tree_id, process_tree_verified_dead, released_at)
             VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, 0, NULL)
             ON CONFLICT(seat_id) DO UPDATE SET
               repo_common_dir = excluded.repo_common_dir,
               worktree_path = excluded.worktree_path,
               branch_ref = excluded.branch_ref,
               base_oid = excluded.base_oid,
               state = 'active',
               lease_holder_connection_id = excluded.lease_holder_connection_id,
               writer_lease_epoch = excluded.writer_lease_epoch,
               process_tree_id = excluded.process_tree_id,
               process_tree_verified_dead = 0,
               released_at = NULL",
        )
        .bind(seat_id)
        .bind(repo_common_dir)
        .bind(worktree_path)
        .bind(branch_ref)
        .bind(base_oid)
        .bind(connection_id)
        .bind(self.daemon_epoch)
        .bind(tree_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Releases a workspace writer lease ONLY with sealed OS process-tree death proof matching
    /// the exact lease holder connection, epoch, generation, and process tree semantics (G1, P0-03).
    pub async fn release_worktree_lease(
        &self,
        seat_id: &SeatId,
        proof: &VerifiedProcessTreeDeath,
    ) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let binding = sqlx::query(
            "SELECT lease_holder_connection_id, writer_lease_epoch, process_tree_id
             FROM worktree_bindings WHERE seat_id = ?",
        )
        .bind(seat_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("worktree binding for `{seat_id}` not found"),
            )
        })?;
        let held_conn: Option<String> = binding
            .try_get("lease_holder_connection_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let held_epoch: i64 = binding
            .try_get("writer_lease_epoch")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let held_tree: Option<String> = binding
            .try_get("process_tree_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        if held_conn.as_deref() != Some(proof.holder_connection_id.as_str())
            || held_epoch < 1
            || held_epoch > self.daemon_epoch
        {
            return Err(CoreError::rejected(
                RejectionCode::WriterLeaseHeld,
                format!(
                    "worktree lease for `{seat_id}` is not held by connection `{}`",
                    proof.holder_connection_id
                ),
            ));
        }

        // Verify the holder connection belongs to this seat, lease epoch, and conn_gen (P0-03).
        let sess_ok: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM harness_sessions
             WHERE connection_id = ? AND seat_id = ? AND daemon_epoch = ? AND conn_gen = ?",
        )
        .bind(&proof.holder_connection_id)
        .bind(seat_id)
        .bind(held_epoch)
        .bind(proof.conn_gen)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if sess_ok != 1 {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "release_worktree_lease proof fence does not match harness session",
            ));
        }

        let pre_spawn_marker = format!("pre-spawn:{}", proof.holder_connection_id);
        let tree_matches = match proof.mechanism {
            OsReapMechanism::PreSpawnNoProcess => {
                held_tree.as_deref() == Some(pre_spawn_marker.as_str())
                    && proof.process_tree_id == pre_spawn_marker
            }
            OsReapMechanism::WindowsJobObject
            | OsReapMechanism::PosixProcessGroup
            | OsReapMechanism::DriverSessionReap => match held_tree.as_deref() {
                Some(t) if t == pre_spawn_marker => true,
                Some(t) => t == proof.process_tree_id,
                None => false,
            },
        };
        if !tree_matches {
            return Err(CoreError::rejected(
                RejectionCode::WriterLeaseHeld,
                format!(
                    "worktree lease for `{seat_id}` process_tree_id does not match termination proof"
                ),
            ));
        }

        sqlx::query(
            "UPDATE worktree_bindings
             SET process_tree_verified_dead = 1
             WHERE seat_id = ? AND lease_holder_connection_id = ?",
        )
        .bind(seat_id)
        .bind(&proof.holder_connection_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let released_at = Utc::now().to_rfc3339();
        sqlx::query(
            "UPDATE worktree_bindings
             SET lease_holder_connection_id = NULL, released_at = ?
             WHERE seat_id = ? AND process_tree_verified_dead = 1",
        )
        .bind(&released_at)
        .bind(seat_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Updates a live open harness session's native `harness_session_id` once bound (P0-01).
    pub async fn bind_harness_session_id(
        &self,
        connection_id: &ConnectionId,
        harness_session_id: &str,
    ) -> CoreResult<()> {
        self.bind_harness_session_id_before_deadline(connection_id, harness_session_id, None)
            .await
    }

    /// Deadline-aware variant of `bind_harness_session_id` (`R14/R15 P1/P2`):
    /// Runs inside a cancellation-independent store-owned task + explicit transaction so caller
    /// timer cancellation never discards the pooled SQLite connection or bypasses rollback.
    pub async fn bind_harness_session_id_before_deadline(
        &self,
        connection_id: &ConnectionId,
        harness_session_id: &str,
        deadline: Option<tokio::time::Instant>,
    ) -> CoreResult<()> {
        let pool = self.pool.clone();
        let connection_id = connection_id.clone();
        let harness_session_id = harness_session_id.to_string();
        let daemon_epoch = self.daemon_epoch;
        super::ledgers::run_bounded_store_write(
            &self.startup_write_gate,
            deadline,
            None,
            move || async move {
                let mut tx = super::ledgers::begin_tx_owned(&pool, deadline).await?;
                let q = sqlx::query(
                    "UPDATE harness_sessions
                 SET harness_session_id = ?
                 WHERE connection_id = ? AND daemon_epoch = ? AND closed_at IS NULL",
                )
                .bind(&harness_session_id)
                .bind(&connection_id)
                .bind(daemon_epoch);
                if let Err(err) = super::ledgers::check_deadline(deadline) {
                    let _ = tx.rollback().await;
                    return Err(err);
                }
                if let Err(e) = q.execute(&mut *tx).await {
                    let _ = tx.rollback().await;
                    return Err(CoreError::Storage(e.to_string()));
                }
                if let Err(err) = super::ledgers::check_deadline(deadline) {
                    let _ = tx.rollback().await;
                    return Err(err);
                }
                tx.commit()
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                Ok(())
            },
        )
        .await
    }

    /// Loads the most recent durable `(connection_id, harness_session_id, canonical_cwd, trust_profile)`
    /// for a seat so callers can also check in-memory connection invalidation before reusing it.
    pub async fn load_latest_resume_tuple_with_connection(
        &self,
        seat_id: &SeatId,
    ) -> CoreResult<Option<(String, String, String, TrustProfile)>> {
        let row = sqlx::query(
            "SELECT connection_id, harness_session_id, canonical_cwd, trust_profile
             FROM harness_sessions
             WHERE seat_id = ? AND harness_session_id IS NOT NULL AND length(trim(harness_session_id)) > 0
             ORDER BY created_at_ms DESC, conn_gen DESC
             LIMIT 1",
        )
        .bind(seat_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let Some(r) = row else {
            return Ok(None);
        };
        let conn_id: String = r
            .try_get("connection_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let sid: String = r
            .try_get("harness_session_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let cwd: String = r
            .try_get("canonical_cwd")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let profile: String = r
            .try_get("trust_profile")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(Some((conn_id, sid, cwd, parse_enum(&profile)?)))
    }

    /// Loads the most recent durable `(harness_session_id, canonical_cwd, trust_profile)`
    /// for a seat so verified resume bindings survive daemon restarts (P0-01).
    pub async fn load_latest_resume_tuple(
        &self,
        seat_id: &SeatId,
    ) -> CoreResult<Option<(String, String, TrustProfile)>> {
        Ok(self
            .load_latest_resume_tuple_with_connection(seat_id)
            .await?
            .map(|(_conn_id, sid, cwd, profile)| (sid, cwd, profile)))
    }

    pub async fn close_harness_session(&self, connection_id: &ConnectionId) -> CoreResult<()> {
        let now = Utc::now().to_rfc3339();
        sqlx::query("UPDATE harness_sessions SET closed_at = ? WHERE connection_id = ? AND closed_at IS NULL")
            .bind(&now)
            .bind(connection_id)
            .execute(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Strict call-time live fence verification for an authenticated `SeatMcp` connection (P0-08).
    /// Requires a live, open `harness_sessions` row matching `(connection_id, seat_id, daemon_epoch, conn_gen)`
    /// AND an active seat - fails closed if the session row is missing or closed!
    pub async fn verify_seat_mcp_fence(
        &self,
        seat_id: &SeatId,
        connection_id: &ConnectionId,
        daemon_epoch: crate::ids::DaemonEpoch,
        conn_gen: ConnGen,
    ) -> CoreResult<()> {
        self.verify_seat_mcp_fence_with_policy(seat_id, connection_id, daemon_epoch, conn_gen, None)
            .await
    }

    /// Strict call-time live fence + project CLI policy verification for `SeatMcp` (P0-08).
    pub async fn verify_seat_mcp_fence_with_policy(
        &self,
        seat_id: &SeatId,
        connection_id: &ConnectionId,
        daemon_epoch: crate::ids::DaemonEpoch,
        conn_gen: ConnGen,
        expected_policy_revision: Option<crate::ids::PolicyRevision>,
    ) -> CoreResult<()> {
        if daemon_epoch != self.daemon_epoch {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "stale daemon epoch on SeatMcp connection",
            ));
        }
        let seat_row = sqlx::query(
            "SELECT s.lifecycle_state, p.cli_policy_revision
             FROM seat_instances s
             JOIN projects p ON p.id = s.project_id
             WHERE s.seat_id = ?",
        )
        .bind(seat_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::rejected(RejectionCode::Forbidden, "seat not found"))?;

        let seat_state: String = seat_row
            .try_get("lifecycle_state")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        if seat_state != "active" {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "seat is not active",
            ));
        }
        if let Some(expected_rev) = expected_policy_revision {
            let live_rev: i64 = seat_row
                .try_get("cli_policy_revision")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            // Require an exact CLI policy match so any policy/topology mutation immediately
            // invalidates stale MCP sessions (P0-08).
            if live_rev != expected_rev {
                return Err(CoreError::rejected(
                    RejectionCode::StaleCatalog,
                    "project policy_revision changed relative to session fence",
                ));
            }
        }
        let row = sqlx::query(
            "SELECT seat_id, daemon_epoch, conn_gen, closed_at FROM harness_sessions WHERE connection_id = ?",
        )
        .bind(connection_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::StaleConnGen,
                "SeatMcp connection has no registered live harness_sessions row",
            )
        })?;
        let db_seat: String = row
            .try_get("seat_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let db_epoch: i64 = row
            .try_get("daemon_epoch")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let db_gen: i64 = row
            .try_get("conn_gen")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let closed_at: Option<String> = row
            .try_get("closed_at")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        if db_seat != *seat_id
            || db_epoch != daemon_epoch
            || db_gen != conn_gen
            || closed_at.is_some()
        {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "harness session closed or replaced",
            ));
        }
        Ok(())
    }

    pub async fn load_seat_fork_origin(&self, seat_id: &str) -> CoreResult<Option<SeatForkOrigin>> {
        let row = sqlx::query(
            "SELECT source_session, canonical_cwd, trust_profile, fork_id, resume_at
             FROM seat_fork_origins
             WHERE seat_id = ?",
        )
        .bind(seat_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(seat_storage_error)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let profile_raw: String = row.try_get("trust_profile").map_err(seat_storage_error)?;
        Ok(Some(SeatForkOrigin {
            resume_at: row.try_get("resume_at").map_err(seat_storage_error)?,
            source_session: row.try_get("source_session").map_err(seat_storage_error)?,
            canonical_cwd: row.try_get("canonical_cwd").map_err(seat_storage_error)?,
            trust_profile: parse_enum(&profile_raw)?,
            fork_id: row.try_get("fork_id").map_err(seat_storage_error)?,
        }))
    }

    pub async fn clear_seat_fork_origin(&self, seat_id: &str) -> CoreResult<()> {
        sqlx::query("DELETE FROM seat_fork_origins WHERE seat_id = ?")
            .bind(seat_id)
            .execute(&self.pool)
            .await
            .map_err(seat_storage_error)?;
        Ok(())
    }
}
