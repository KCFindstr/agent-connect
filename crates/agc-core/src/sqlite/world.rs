//! World topology, Project Pods, safe Project Storage orphaning & Build Mode edits (§7.1).

use chrono::Utc;
use serde_json::{Map, Value};
use sqlx::Row;

use crate::domain::{
    CollaborationMode, ProjectPod, SeatInstance, StationKind, TownObject, TownTile,
};
use crate::error::{CoreError, CoreResult};
use crate::ids::ProjectId;
use crate::runtime::{ApprovalDecisionState, ApprovalRiskClass, SeatRuntimeSnapshot};
use crate::settings::{BuildEditRequest, BuildUndoEntry};
use crate::store::{
    CampusSnapshot, CompanionCampusSnapshot, CompanionPendingApprovalSummary,
    CompanionProjectSummary, SCHEMA_VERSION,
};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

impl SqliteStore {
    pub async fn create_project(&self, project: &ProjectPod) -> CoreResult<()> {
        let created_at = project.created_at.to_rfc3339();
        let created_at_ms = project.created_at.timestamp_millis();
        sqlx::query(
            "INSERT INTO projects (id, name, repo_path, repo_trust_hash, accent_color, shape_glyph, collaboration_mode, allow_multiple_seats_per_family, policy_revision, created_at, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&project.id)
        .bind(&project.name)
        .bind(&project.repo_path)
        .bind(&project.repo_trust_hash)
        .bind(&project.accent_color)
        .bind(&project.shape_glyph)
        .bind(enum_str(&project.collaboration_mode)?)
        .bind(i64::from(project.allow_multiple_seats_per_family))
        .bind(project.policy_revision)
        .bind(&created_at)
        .bind(created_at_ms)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    pub async fn list_projects(&self) -> CoreResult<Vec<ProjectPod>> {
        let rows = sqlx::query(
            "SELECT id, name, repo_path, repo_trust_hash, accent_color, shape_glyph, collaboration_mode, allow_multiple_seats_per_family, coordinator_seat_id, whiteboard_object_id, policy_revision, orphaned_at, created_at
             FROM projects ORDER BY created_at_ms ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let mode_str: String = row.get("collaboration_mode");
            let allow_multi: i64 = row.get("allow_multiple_seats_per_family");
            let orphaned_raw: Option<String> = row.get("orphaned_at");
            let created_raw: String = row.get("created_at");
            out.push(ProjectPod {
                id: row.get("id"),
                name: row.get("name"),
                repo_path: row.get("repo_path"),
                repo_trust_hash: row.get("repo_trust_hash"),
                accent_color: row.get("accent_color"),
                shape_glyph: row.get("shape_glyph"),
                collaboration_mode: parse_enum(&mode_str)?,
                allow_multiple_seats_per_family: allow_multi != 0,
                coordinator_seat_id: row.get("coordinator_seat_id"),
                whiteboard_object_id: row.get("whiteboard_object_id"),
                policy_revision: row.get("policy_revision"),
                orphaned_at: orphaned_raw.as_deref().map(parse_rfc3339).transpose()?,
                created_at: parse_rfc3339(&created_raw)?,
            });
        }
        Ok(out)
    }

    pub async fn get_project(&self, project_id: &ProjectId) -> CoreResult<ProjectPod> {
        let row = sqlx::query(
            "SELECT id, name, repo_path, repo_trust_hash, accent_color, shape_glyph, collaboration_mode, allow_multiple_seats_per_family, coordinator_seat_id, whiteboard_object_id, policy_revision, orphaned_at, created_at
             FROM projects WHERE id = ?",
        )
        .bind(project_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("project `{project_id}`")))?;

        let mode_str: String = row.get("collaboration_mode");
        let allow_multi: i64 = row.get("allow_multiple_seats_per_family");
        let orphaned_raw: Option<String> = row.get("orphaned_at");
        let created_raw: String = row.get("created_at");
        Ok(ProjectPod {
            id: row.get("id"),
            name: row.get("name"),
            repo_path: row.get("repo_path"),
            repo_trust_hash: row.get("repo_trust_hash"),
            accent_color: row.get("accent_color"),
            shape_glyph: row.get("shape_glyph"),
            collaboration_mode: parse_enum(&mode_str)?,
            allow_multiple_seats_per_family: allow_multi != 0,
            coordinator_seat_id: row.get("coordinator_seat_id"),
            whiteboard_object_id: row.get("whiteboard_object_id"),
            policy_revision: row.get("policy_revision"),
            orphaned_at: orphaned_raw.as_deref().map(parse_rfc3339).transpose()?,
            created_at: parse_rfc3339(&created_raw)?,
        })
    }

    pub async fn set_pod_collaboration_mode(
        &self,
        project_id: &ProjectId,
        mode: CollaborationMode,
    ) -> CoreResult<()> {
        let mode_str = enum_str(&mode)?;
        let res = sqlx::query(
            "UPDATE projects SET collaboration_mode = ?, policy_revision = policy_revision + 1 WHERE id = ?",
        )
        .bind(&mode_str)
        .bind(project_id)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("project `{project_id}`")));
        }
        Ok(())
    }

    pub async fn set_allow_multiple_seats_per_family(
        &self,
        project_id: &ProjectId,
        allow: bool,
    ) -> CoreResult<()> {
        let res = sqlx::query(
            "UPDATE projects SET allow_multiple_seats_per_family = ?, policy_revision = policy_revision + 1 WHERE id = ?",
        )
        .bind(i64::from(allow))
        .bind(project_id)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("project `{project_id}`")));
        }
        Ok(())
    }

    pub async fn list_tiles(&self) -> CoreResult<Vec<TownTile>> {
        let rows = sqlx::query("SELECT gx, gz, tile_kind, variant FROM town_tiles ORDER BY gx, gz")
            .fetch_all(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(rows
            .into_iter()
            .map(|r| TownTile {
                gx: r.get("gx"),
                gz: r.get("gz"),
                tile_kind: r.get("tile_kind"),
                variant: r.get("variant"),
            })
            .collect())
    }

    pub async fn list_objects(&self) -> CoreResult<Vec<TownObject>> {
        let rows = sqlx::query(
            "SELECT id, kind, asset_id, gx, gz, rot, project_id, metadata_json FROM town_objects ORDER BY id",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let kind_str: String = row.get("kind");
            let rot_i64: i64 = row.get("rot");
            let meta_raw: String = row.get("metadata_json");
            let metadata: Map<String, Value> = serde_json::from_str(&meta_raw)?;
            out.push(TownObject {
                id: row.get("id"),
                kind: parse_enum(&kind_str)?,
                asset_id: row.get("asset_id"),
                gx: row.get("gx"),
                gz: row.get("gz"),
                rot: u8::try_from(rot_i64).unwrap_or(0),
                project_id: row.get("project_id"),
                metadata,
            });
        }
        Ok(out)
    }

    /// Applies a Build-Mode edit and durably persists its undo entry in ONE atomic SQLite
    /// transaction (§7.1, P1-18). Removing a Coding Desk NEVER deletes its Project — if no coding
    /// desks remain for that project, the project is safely orphaned onto Project Storage.
    pub async fn apply_build_edit(&self, edit: BuildEditRequest) -> CoreResult<BuildUndoEntry> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let now = Utc::now();
        let (description, inverse) = Self::apply_build_edit_tx(&mut *tx, edit, now).await?;
        let inverse_json = serde_json::to_string(&inverse)?;
        let res = sqlx::query(
            "INSERT INTO build_undo_log (description, inverse_request_json, created_at, created_at_ms)
             VALUES (?, ?, ?, ?)",
        )
        .bind(&description)
        .bind(&inverse_json)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(format!("failed persisting build_undo_log entry: {e}")))?;
        let row_id = res.last_insert_rowid();
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok(BuildUndoEntry {
            undo_id: format!("undo-{row_id}"),
            description,
            inverse,
            created_at: now,
        })
    }

    /// Atomically applies the latest durable `build_undo_log` inverse edit and removes its log row
    /// inside ONE SQLite transaction so undo survives restarts and cannot drift (P1-18).
    pub async fn undo_last_build_edit(&self) -> CoreResult<Option<BuildUndoEntry>> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let row = sqlx::query(
            "SELECT id, description, inverse_request_json, created_at
             FROM build_undo_log ORDER BY id DESC LIMIT 1",
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let id: i64 = row
            .try_get("id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let description: String = row
            .try_get("description")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let inv_raw: String = row
            .try_get("inverse_request_json")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let created_raw: String = row
            .try_get("created_at")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let inverse: BuildEditRequest = serde_json::from_str(&inv_raw)?;
        let created_at = chrono::DateTime::parse_from_rfc3339(&created_raw)
            .map(|dt| dt.to_utc())
            .unwrap_or_else(|_| Utc::now());

        let _ = Self::apply_build_edit_tx(&mut *tx, inverse.clone(), Utc::now()).await?;
        sqlx::query("DELETE FROM build_undo_log WHERE id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(|e| {
                CoreError::Storage(format!("failed consuming build_undo_log entry: {e}"))
            })?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok(Some(BuildUndoEntry {
            undo_id: format!("undo-{id}"),
            description,
            inverse,
            created_at,
        }))
    }

    async fn apply_build_edit_tx(
        tx: &mut sqlx::SqliteConnection,
        edit: BuildEditRequest,
        now: chrono::DateTime<Utc>,
    ) -> CoreResult<(String, BuildEditRequest)> {
        let (description, inverse) = match edit {
            BuildEditRequest::PlaceObject { object } => {
                let meta_json = serde_json::to_string(&object.metadata)?;
                let kind_str = enum_str(&object.kind)?;
                sqlx::query(
                    "INSERT INTO town_objects (id, kind, asset_id, gx, gz, rot, project_id, metadata_json)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(&object.id)
                .bind(&kind_str)
                .bind(&object.asset_id)
                .bind(object.gx)
                .bind(object.gz)
                .bind(i64::from(object.rot))
                .bind(&object.project_id)
                .bind(&meta_json)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;

                if object.kind == StationKind::GuildWhiteboard {
                    if let Some(pid) = &object.project_id {
                        sqlx::query(
                            "UPDATE projects SET whiteboard_object_id = ?, policy_revision = policy_revision + 1 WHERE id = ?",
                        )
                        .bind(&object.id)
                        .bind(pid)
                        .execute(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                    }
                }
                if object.kind == StationKind::CodingDesk {
                    if let Some(pid) = &object.project_id {
                        sqlx::query("UPDATE projects SET orphaned_at = NULL WHERE id = ?")
                            .bind(pid)
                            .execute(&mut *tx)
                            .await
                            .map_err(|e| CoreError::Storage(e.to_string()))?;
                    }
                }

                (
                    format!("Place {} ({})", object.asset_id, object.id),
                    BuildEditRequest::RemoveObject {
                        object_id: object.id,
                    },
                )
            }
            BuildEditRequest::MoveObject {
                object_id,
                gx,
                gz,
                rot,
            } => {
                let prev = sqlx::query("SELECT gx, gz, rot FROM town_objects WHERE id = ?")
                    .bind(&object_id)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?
                    .ok_or_else(|| CoreError::NotFound(format!("town_object `{object_id}`")))?;
                let prev_gx: i32 = prev.get("gx");
                let prev_gz: i32 = prev.get("gz");
                let prev_rot: i64 = prev.get("rot");

                sqlx::query("UPDATE town_objects SET gx = ?, gz = ?, rot = ? WHERE id = ?")
                    .bind(gx)
                    .bind(gz)
                    .bind(i64::from(rot))
                    .bind(&object_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;

                (
                    format!("Move {object_id} to ({gx}, {gz})"),
                    BuildEditRequest::MoveObject {
                        object_id,
                        gx: prev_gx,
                        gz: prev_gz,
                        rot: u8::try_from(prev_rot).unwrap_or(0),
                    },
                )
            }
            BuildEditRequest::RemoveObject { object_id } => {
                let row = sqlx::query(
                    "SELECT id, kind, asset_id, gx, gz, rot, project_id, metadata_json FROM town_objects WHERE id = ?",
                )
                .bind(&object_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .ok_or_else(|| CoreError::NotFound(format!("town_object `{object_id}`")))?;

                let kind_str: String = row.get("kind");
                let kind: StationKind = parse_enum(&kind_str)?;
                let project_id: Option<String> = row.get("project_id");
                let rot_i64: i64 = row.get("rot");
                let meta_raw: String = row.get("metadata_json");
                let removed = TownObject {
                    id: row.get("id"),
                    kind,
                    asset_id: row.get("asset_id"),
                    gx: row.get("gx"),
                    gz: row.get("gz"),
                    rot: u8::try_from(rot_i64).unwrap_or(0),
                    project_id: project_id.clone(),
                    metadata: serde_json::from_str(&meta_raw)?,
                };

                if kind == StationKind::GuildWhiteboard {
                    if let Some(pid) = &project_id {
                        sqlx::query(
                            "UPDATE projects SET whiteboard_object_id = NULL, policy_revision = policy_revision + 1 WHERE id = ? AND whiteboard_object_id = ?",
                        )
                        .bind(pid)
                        .bind(&object_id)
                        .execute(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                    }
                }

                sqlx::query("DELETE FROM town_objects WHERE id = ?")
                    .bind(&object_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;

                // Safe Project Storage orphaning: NEVER cascade-delete project when desks are removed (§7.1).
                if kind == StationKind::CodingDesk {
                    if let Some(pid) = &project_id {
                        let remaining_desks: i64 = sqlx::query_scalar(
                            "SELECT COUNT(*) FROM town_objects WHERE project_id = ? AND kind = 'coding_desk'",
                        )
                        .bind(pid)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                        if remaining_desks == 0 {
                            sqlx::query("UPDATE projects SET orphaned_at = ? WHERE id = ?")
                                .bind(now.to_rfc3339())
                                .bind(pid)
                                .execute(&mut *tx)
                                .await
                                .map_err(|e| CoreError::Storage(e.to_string()))?;
                        }
                    }
                }

                (
                    format!("Remove {} ({})", removed.asset_id, removed.id),
                    BuildEditRequest::PlaceObject { object: removed },
                )
            }
            BuildEditRequest::SetTile { tile } => {
                let prev = sqlx::query(
                    "SELECT tile_kind, variant FROM town_tiles WHERE gx = ? AND gz = ?",
                )
                .bind(tile.gx)
                .bind(tile.gz)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;

                let inverse = match prev {
                    Some(r) => BuildEditRequest::SetTile {
                        tile: TownTile {
                            gx: tile.gx,
                            gz: tile.gz,
                            tile_kind: r.get("tile_kind"),
                            variant: r.get("variant"),
                        },
                    },
                    None => BuildEditRequest::RemoveTile {
                        gx: tile.gx,
                        gz: tile.gz,
                    },
                };

                sqlx::query(
                    "INSERT INTO town_tiles (gx, gz, tile_kind, variant) VALUES (?, ?, ?, ?)
                     ON CONFLICT(gx, gz) DO UPDATE SET tile_kind = excluded.tile_kind, variant = excluded.variant",
                )
                .bind(tile.gx)
                .bind(tile.gz)
                .bind(&tile.tile_kind)
                .bind(&tile.variant)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;

                (
                    format!(
                        "Paint tile ({}, {}) -> {}",
                        tile.gx, tile.gz, tile.tile_kind
                    ),
                    inverse,
                )
            }
            BuildEditRequest::RemoveTile { gx, gz } => {
                let prev = sqlx::query(
                    "SELECT tile_kind, variant FROM town_tiles WHERE gx = ? AND gz = ?",
                )
                .bind(gx)
                .bind(gz)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .ok_or_else(|| CoreError::NotFound(format!("tile ({gx}, {gz})")))?;
                let prev_tile = TownTile {
                    gx,
                    gz,
                    tile_kind: prev.get("tile_kind"),
                    variant: prev.get("variant"),
                };
                sqlx::query("DELETE FROM town_tiles WHERE gx = ? AND gz = ?")
                    .bind(gx)
                    .bind(gz)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                (
                    format!("Remove tile ({gx}, {gz})"),
                    BuildEditRequest::SetTile { tile: prev_tile },
                )
            }
            BuildEditRequest::RestoreOrphanedProject {
                project_id,
                desk_object_id,
            } => {
                let desk = sqlx::query("SELECT kind, project_id FROM town_objects WHERE id = ?")
                    .bind(&desk_object_id)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?
                    .ok_or_else(|| CoreError::NotFound(format!("desk `{desk_object_id}`")))?;
                let kind_str: String = desk.get("kind");
                if kind_str != "coding_desk" {
                    return Err(CoreError::rejected(
                        crate::error::RejectionCode::InvalidInput,
                        format!("object `{desk_object_id}` is `{kind_str}`, not `coding_desk`"),
                    ));
                }
                let prev_proj: Option<String> = desk.get("project_id");
                let was_orphaned: Option<String> =
                    sqlx::query_scalar("SELECT orphaned_at FROM projects WHERE id = ?")
                        .bind(&project_id)
                        .fetch_optional(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?
                        .flatten();

                sqlx::query("UPDATE projects SET orphaned_at = NULL WHERE id = ?")
                    .bind(&project_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                sqlx::query("UPDATE town_objects SET project_id = ? WHERE id = ?")
                    .bind(&project_id)
                    .bind(&desk_object_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;

                let inverse = BuildEditRequest::UnassignDeskProject {
                    desk_object_id,
                    previous_project_id: prev_proj,
                    reorphan_project_id: was_orphaned.map(|_| project_id.clone()),
                };
                (format!("Restore project {project_id}"), inverse)
            }
            BuildEditRequest::UnassignDeskProject {
                desk_object_id,
                previous_project_id,
                reorphan_project_id,
            } => {
                let current_proj: Option<String> =
                    sqlx::query_scalar("SELECT project_id FROM town_objects WHERE id = ?")
                        .bind(&desk_object_id)
                        .fetch_optional(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?
                        .flatten();
                sqlx::query("UPDATE town_objects SET project_id = ? WHERE id = ?")
                    .bind(&previous_project_id)
                    .bind(&desk_object_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                if let Some(ref reorphan_pid) = reorphan_project_id {
                    sqlx::query("UPDATE projects SET orphaned_at = ? WHERE id = ?")
                        .bind(now.to_rfc3339())
                        .bind(reorphan_pid)
                        .execute(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                }
                let inverse = match current_proj {
                    Some(pid) => BuildEditRequest::RestoreOrphanedProject {
                        project_id: pid,
                        desk_object_id,
                    },
                    None => BuildEditRequest::UnassignDeskProject {
                        desk_object_id,
                        previous_project_id: None,
                        reorphan_project_id: None,
                    },
                };
                ("Undo restore orphaned project".to_string(), inverse)
            }
        };

        Ok((description, inverse))
    }

    pub async fn load_campus_snapshot(
        &self,
        runtimes: Vec<SeatRuntimeSnapshot>,
    ) -> CoreResult<CampusSnapshot> {
        let tiles = self.list_tiles().await?;
        let objects = self.list_objects().await?;
        let projects = self.list_projects().await?;
        let seats = self.list_seats().await?;
        Ok(CampusSnapshot {
            daemon_epoch: self.daemon_epoch,
            schema_version: SCHEMA_VERSION,
            tiles,
            objects,
            projects,
            seats,
            runtimes,
            generated_at: Utc::now(),
        })
    }

    /// Scope-filtered Companion snapshot omitting host filesystem paths & raw payloads (P0-07, P1-13).
    pub async fn load_companion_snapshot(&self) -> CoreResult<CompanionCampusSnapshot> {
        self.load_companion_snapshot_scoped(None, None).await
    }

    /// Resource-scoped Companion snapshot filtering seats FIRST, then projects (so seat-only
    /// grants NEVER see unrelated projects), and pending approvals (P0-07).
    pub async fn load_companion_snapshot_scoped(
        &self,
        allowed_projects: Option<&[String]>,
        allowed_seats: Option<&[String]>,
    ) -> CoreResult<CompanionCampusSnapshot> {
        let seats: Vec<SeatInstance> = self
            .list_seats()
            .await?
            .into_iter()
            .filter(|s| {
                let proj_ok = allowed_projects
                    .map(|list| list.iter().any(|id| id == &s.project_id))
                    .unwrap_or(true);
                let seat_ok = allowed_seats
                    .map(|list| list.iter().any(|id| id == &s.seat_id))
                    .unwrap_or(true);
                proj_ok && seat_ok
            })
            .collect();
        let allowed_seat_ids: std::collections::HashSet<&str> =
            seats.iter().map(|s| s.seat_id.as_str()).collect();
        let seat_owned_projects: std::collections::HashSet<&str> =
            seats.iter().map(|s| s.project_id.as_str()).collect();

        let projects: Vec<CompanionProjectSummary> = self
            .list_projects()
            .await?
            .into_iter()
            .filter(|p| {
                let explicit_proj_ok = allowed_projects
                    .map(|list| list.iter().any(|id| id == &p.id))
                    .unwrap_or(true);
                let seat_proj_ok = if allowed_seats.is_some() {
                    seat_owned_projects.contains(p.id.as_str())
                } else {
                    true
                };
                explicit_proj_ok && seat_proj_ok
            })
            .map(|p| CompanionProjectSummary {
                id: p.id,
                name: p.name,
                accent_color: p.accent_color,
                shape_glyph: p.shape_glyph,
                collaboration_mode: p.collaboration_mode,
                coordinator_seat_id: p.coordinator_seat_id,
                policy_revision: p.policy_revision,
            })
            .collect();

        let rows = sqlx::query(
            "SELECT approval_id, seat_id, connection_id, daemon_epoch, conn_gen, title, allowed_choices_json, request_payload_json, payload_byte_len, canonical_action_digest, risk_class, decision_state, expires_at
             FROM approvals
             WHERE decision_state = 'pending' AND vendor_resolution = 'open'
             ORDER BY created_at_ms ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut pending_approvals = Vec::with_capacity(rows.len());
        for r in rows {
            let seat_id: String = r
                .try_get("seat_id")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            if !allowed_seat_ids.contains(seat_id.as_str()) {
                continue;
            }
            let risk_raw: String = r
                .try_get("risk_class")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let dec_raw: String = r
                .try_get("decision_state")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let exp_raw: String = r
                .try_get("expires_at")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let len_i64: i64 = r
                .try_get("payload_byte_len")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let allowed_raw: String = r
                .try_get("allowed_choices_json")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let allowed_choices: Vec<crate::runtime::ApprovalChoice> =
                serde_json::from_str(&allowed_raw).unwrap_or_default();
            let req_payload_raw: String = r
                .try_get("request_payload_json")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            // Preserve tagged request variant (offered choiceIds & UserInputQuestions) while
            // stripping raw canonicalPayload & host cwd from ToolApproval summaries (FE-P0-06, P1-13).
            let summary_payload =
                serde_json::from_str::<crate::runtime::PendingRequestPayload>(&req_payload_raw)
                    .ok()
                    .map(|p| match p {
                        crate::runtime::PendingRequestPayload::ToolApproval {
                            payload_byte_len,
                            canonical_action_digest,
                            risk_class,
                            offered_choices,
                            ..
                        } => crate::runtime::PendingRequestPayload::ToolApproval {
                            canonical_payload: String::new(),
                            payload_byte_len,
                            canonical_action_digest,
                            cwd: None,
                            risk_class,
                            offered_choices,
                        },
                        q @ crate::runtime::PendingRequestPayload::UserInputQuestions { .. } => q,
                    });
            pending_approvals.push(CompanionPendingApprovalSummary {
                approval_id: r
                    .try_get("approval_id")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                seat_id,
                connection_id: r
                    .try_get("connection_id")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                daemon_epoch: r
                    .try_get("daemon_epoch")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                conn_gen: r
                    .try_get("conn_gen")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                title: r
                    .try_get("title")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                payload_byte_len: u32::try_from(len_i64).unwrap_or(u32::MAX),
                canonical_action_digest: r
                    .try_get("canonical_action_digest")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                risk_class: parse_enum::<ApprovalRiskClass>(&risk_raw)?,
                decision_state: parse_enum::<ApprovalDecisionState>(&dec_raw)?,
                expires_at: parse_rfc3339(&exp_raw)?,
                allowed_choices,
                payload: summary_payload,
            });
        }

        let companion_seats: Vec<crate::store::CompanionSeatSummary> = seats
            .into_iter()
            .map(|seat| crate::store::CompanionSeatSummary {
                seat,
                active_turn_id: None,
            })
            .collect();

        Ok(CompanionCampusSnapshot {
            daemon_epoch: self.daemon_epoch,
            projects,
            seats: companion_seats,
            pending_approvals,
            generated_at: Utc::now(),
        })
    }
}
