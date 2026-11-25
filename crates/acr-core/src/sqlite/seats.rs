//! Presets, Seats, Harness Sessions & Worktree Bindings persistence (§5.3, §7.2).

use chrono::Utc;
use sqlx::Row;

use crate::domain::{
    AgentPreset, ApprovalMode, AutonomyMode, HarnessKind, SeatInstance, TrustProfile,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ConnGen, ConnectionId, SeatId};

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

pub(crate) async fn list_seats_tx(
    conn: &mut sqlx::SqliteConnection,
) -> CoreResult<Vec<SeatInstance>> {
    let rows = sqlx::query(
        "SELECT seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug, seat_role, lifecycle_state, role_monogram, seat_object_id, approval_mode, autonomy_mode, trust_profile, keep_warm, user_paused
         FROM seat_instances ORDER BY seat_id",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let harness_raw: String = r.get("harness");
        let role_raw: String = r.get("seat_role");
        let life_raw: String = r.get("lifecycle_state");
        let app_raw: String = r.get("approval_mode");
        let auto_raw: String = r.get("autonomy_mode");
        let trust_raw: String = r.get("trust_profile");
        let keep_warm: i64 = r.get("keep_warm");
        let user_paused: i64 = r.get("user_paused");
        out.push(SeatInstance {
            seat_id: r.get("seat_id"),
            project_id: r.get("project_id"),
            preset_id: r.get("preset_id"),
            display_name: r.get("display_name"),
            harness: parse_enum(&harness_raw)?,
            canonical_model_family: r.get("canonical_model_family"),
            model_slug: r.get("model_slug"),
            seat_role: parse_enum(&role_raw)?,
            lifecycle_state: parse_enum(&life_raw)?,
            role_monogram: r.get("role_monogram"),
            seat_object_id: r.get("seat_object_id"),
            approval_mode: parse_enum(&app_raw)?,
            autonomy_mode: parse_enum(&auto_raw)?,
            trust_profile: parse_enum(&trust_raw)?,
            keep_warm: keep_warm != 0,
            user_paused: user_paused != 0,
        });
    }
    Ok(out)
}

impl SqliteStore {
    pub async fn list_presets(&self) -> CoreResult<Vec<AgentPreset>> {
        let rows = sqlx::query(
            "SELECT id, name, harness, canonical_model_family, model_slug, default_approval_mode, default_autonomy_mode, character_skin_id, system_prompt_override
             FROM agent_presets ORDER BY id",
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

    pub async fn get_seat(&self, seat_id: &str) -> CoreResult<SeatInstance> {
        let r = sqlx::query(
            "SELECT seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug, seat_role, lifecycle_state, role_monogram, seat_object_id, approval_mode, autonomy_mode, trust_profile, keep_warm, user_paused
             FROM seat_instances WHERE seat_id = ?",
        )
        .bind(seat_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("seat `{seat_id}`")))?;

        let harness_raw: String = r.get("harness");
        let role_raw: String = r.get("seat_role");
        let life_raw: String = r.get("lifecycle_state");
        let app_raw: String = r.get("approval_mode");
        let auto_raw: String = r.get("autonomy_mode");
        let trust_raw: String = r.get("trust_profile");
        let keep_warm: i64 = r.get("keep_warm");
        let user_paused: i64 = r.get("user_paused");
        Ok(SeatInstance {
            seat_id: r.get("seat_id"),
            project_id: r.get("project_id"),
            preset_id: r.get("preset_id"),
            display_name: r.get("display_name"),
            harness: parse_enum(&harness_raw)?,
            canonical_model_family: r.get("canonical_model_family"),
            model_slug: r.get("model_slug"),
            seat_role: parse_enum(&role_raw)?,
            lifecycle_state: parse_enum(&life_raw)?,
            role_monogram: r.get("role_monogram"),
            seat_object_id: r.get("seat_object_id"),
            approval_mode: parse_enum(&app_raw)?,
            autonomy_mode: parse_enum(&auto_raw)?,
            trust_profile: parse_enum(&trust_raw)?,
            keep_warm: keep_warm != 0,
            user_paused: user_paused != 0,
        })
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
        sqlx::query(
            "INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug, seat_role, lifecycle_state, role_monogram, seat_object_id, approval_mode, autonomy_mode, trust_profile, keep_warm, user_paused)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&seat.seat_id)
        .bind(&seat.project_id)
        .bind(&seat.preset_id)
        .bind(&seat.display_name)
        .bind(enum_str(&seat.harness)?)
        .bind(&seat.canonical_model_family)
        .bind(&seat.model_slug)
        .bind(enum_str(&seat.seat_role)?)
        .bind(enum_str(&seat.lifecycle_state)?)
        .bind(&seat.role_monogram)
        .bind(&seat.seat_object_id)
        .bind(enum_str(&seat.approval_mode)?)
        .bind(enum_str(&seat.autonomy_mode)?)
        .bind(enum_str(&seat.trust_profile)?)
        .bind(i64::from(seat.keep_warm))
        .bind(i64::from(seat.user_paused))
        .execute(&self.pool)
        .await
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("worker seats require")
                || msg.contains("maximum 3 active seats")
                || msg.contains("idx_unique_active_lead_per_family_project")
            {
                CoreError::rejected(RejectionCode::PolicyDenied, msg)
            } else {
                CoreError::Storage(msg)
            }
        })?;
        Ok(())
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
        let res =
            sqlx::query("UPDATE seat_instances SET lifecycle_state = 'retired' WHERE seat_id = ?")
                .bind(seat_id)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("seat `{seat_id}`")));
        }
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
    }

    /// Transactionally verifies remote grant/scope + live `RemoteApprovalPolicy` no-escalation
    /// matrix (`FE-P0-08`, `P0-07`, `P1-11`) BEFORE mutating `seat_instances.approval_mode`.
    pub async fn set_seat_approval_mode_authorized(
        &self,
        principal: &crate::policy::Principal,
        seat_id: &SeatId,
        mode: ApprovalMode,
    ) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let seat_row =
            sqlx::query("SELECT project_id, approval_mode FROM seat_instances WHERE seat_id = ?")
                .bind(seat_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .ok_or_else(|| CoreError::NotFound(format!("seat `{seat_id}`")))?;

        let project_id: String = seat_row
            .try_get("project_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let current_mode_raw: String = seat_row
            .try_get("approval_mode")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let current_mode: ApprovalMode = parse_enum(&current_mode_raw)?;

        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            Some(&project_id),
            Some(seat_id),
        )
        .await?;

        if principal.is_remote() {
            // Read live persisted RemoteApprovalPolicy INSIDE the mutation transaction (FE-P0-08, P1-11).
            let settings_raw: Option<String> =
                sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = 'guild_settings'")
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
            let remote_policy = settings_raw
                .as_deref()
                .and_then(|s| serde_json::from_str::<crate::settings::GuildSettings>(s).ok())
                .map(|g| g.remote_approval_policy)
                .unwrap_or(crate::policy::RemoteApprovalPolicy::LowAndMediumOnly);

            let rank = |m: ApprovalMode| -> u8 {
                match m {
                    ApprovalMode::Manual => 0,
                    ApprovalMode::AutoWorkspace => 1,
                    ApprovalMode::FullControl => 2,
                }
            };
            let is_escalation = rank(mode) > rank(current_mode);
            match remote_policy {
                crate::policy::RemoteApprovalPolicy::ReadAndStopOnly if is_escalation => {
                    return Err(CoreError::rejected(
                        RejectionCode::PolicyDenied,
                        "remote approval policy `read_and_stop_only` prohibits escalating seat approval mode",
                    ));
                }
                crate::policy::RemoteApprovalPolicy::LowAndMediumOnly
                    if mode == ApprovalMode::FullControl =>
                {
                    return Err(CoreError::rejected(
                        RejectionCode::PolicyDenied,
                        "switching a seat to full_control remotely requires RemoteApprovalPolicy::AllowAll",
                    ));
                }
                _ => {}
            }
        }

        sqlx::query("UPDATE seat_instances SET approval_mode = ? WHERE seat_id = ?")
            .bind(enum_str(&mode)?)
            .bind(seat_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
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

    pub async fn set_seat_paused(&self, seat_id: &SeatId, paused: bool) -> CoreResult<()> {
        let res = sqlx::query("UPDATE seat_instances SET user_paused = ? WHERE seat_id = ?")
            .bind(i64::from(paused))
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
            .begin()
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

        // Cleanly reclaim any prior unheld, verified-dead direct-checkout binding for the same
        // path owned by another seat so a 2nd seat can lease the checkout after clean release,
        // while STILL blocking any live holder or unverified-dead holder via UNIQUE(worktree_path) (P0-03).
        sqlx::query(
            "DELETE FROM worktree_bindings
             WHERE worktree_path = ?
               AND seat_id != ?
               AND lease_holder_connection_id IS NULL
               AND process_tree_verified_dead = 1",
        )
        .bind(worktree_path)
        .bind(seat_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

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
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("worktree_bindings.worktree_path") || msg.contains("writer lease") {
                CoreError::rejected(RejectionCode::WriterLeaseHeld, msg)
            } else {
                CoreError::Storage(msg)
            }
        })?;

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

    /// Loads the most recent durable `(harness_session_id, canonical_cwd, trust_settings_hash)`
    /// for a seat so verified resume bindings survive daemon restarts (P0-01).
    pub async fn load_latest_resume_tuple(
        &self,
        seat_id: &SeatId,
    ) -> CoreResult<Option<(String, String, Option<String>)>> {
        let row = sqlx::query(
            "SELECT harness_session_id, canonical_cwd, trust_settings_hash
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
        let sid: String = r
            .try_get("harness_session_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let cwd: String = r
            .try_get("canonical_cwd")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let hash: Option<String> = r
            .try_get("trust_settings_hash")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(Some((sid, cwd, hash)))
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
    /// AND an active seat — fails closed if the session row is missing or closed!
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

    /// Strict call-time live fence + project policy_revision verification for `SeatMcp` (P0-08).
    pub async fn verify_seat_mcp_fence_with_policy(
        &self,
        seat_id: &SeatId,
        connection_id: &ConnectionId,
        daemon_epoch: crate::ids::DaemonEpoch,
        conn_gen: ConnGen,
        expected_min_policy_revision: Option<crate::ids::PolicyRevision>,
    ) -> CoreResult<()> {
        if daemon_epoch != self.daemon_epoch {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "stale daemon epoch on SeatMcp connection",
            ));
        }
        let seat_row = sqlx::query(
            "SELECT s.lifecycle_state, p.policy_revision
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
        if let Some(expected_rev) = expected_min_policy_revision {
            let live_rev: i64 = seat_row
                .try_get("policy_revision")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            // Require exact matching policy_revision so any policy/topology mutation immediately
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
}
