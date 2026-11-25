//! Single-writer SQLite WAL authoritative store (§5.3, G9, P0-02).

pub mod approvals;
pub mod causal;
pub mod devices;
pub mod ledgers;
pub mod operations;
pub mod seats;
pub mod whiteboard;
pub mod world;

pub use seats::{OsReapMechanism, SeatWorkspaceLookup, VerifiedProcessTreeDeath};

use std::fs::{File, OpenOptions};
use std::path::Path;
use std::str::FromStr;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{Executor, Row, SqlitePool};

use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{DaemonEpoch, MAX_SAFE_JS_INT};
use crate::settings::StarterCampusSeed;
use crate::store::{MIGRATIONS, SCHEMA_VERSION};

/// Single-writer SQLite WAL repository owning all durable Guild state.
/// Holds an exclusive OS file lock (`<db>.lock`) for on-disk databases so two daemon
/// processes can never concurrently open the same DB or advance `daemon_epoch` (B1).
#[derive(Clone)]
pub struct SqliteStore {
    pool: SqlitePool,
    daemon_epoch: DaemonEpoch,
    /// Single-permit store-wide gate bounding detached deadline-aware startup writes to <= 1
    /// queued transaction across concurrent seat drains (R16 P2 #2).
    startup_write_gate: Arc<tokio::sync::Semaphore>,
    _singleton_lock: Arc<Option<File>>,
}

impl SqliteStore {
    /// Opens SQLite in WAL + `synchronous = FULL` + `foreign_keys = ON` + `recursive_triggers = ON`
    /// mode (enforced on EVERY connection via `after_connect`), acquires an exclusive singleton
    /// file lock for on-disk DBs, enforces `SCHEMA_VERSION` rollback guard BEFORE DDL, performs a
    /// WAL-aware online backup (`VACUUM INTO ?`) before sequential migrations, advances
    /// `daemon_epoch` with checked safe-integer bounds, and recovers prior-epoch state (G1/G9/P0-02).
    pub async fn open(database_path: &Path, in_memory: bool) -> CoreResult<Self> {
        let singleton_lock = if !in_memory {
            if let Some(parent) = database_path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    CoreError::Storage(format!("failed to create database directory: {e}"))
                })?;
            }
            let lock_path = database_path.with_extension("lock");
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&lock_path)
                .map_err(|e| CoreError::Storage(format!("failed opening singleton lock: {e}")))?;
            file.try_lock().map_err(|e| {
                CoreError::rejected(
                    RejectionCode::Conflict,
                    format!(
                        "another acr-daemon instance already holds exclusive lock `{}`: {e}",
                        lock_path.display()
                    ),
                )
            })?;
            Some(file)
        } else {
            None
        };

        let connect_options = if in_memory {
            SqliteConnectOptions::from_str("sqlite::memory:")
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .foreign_keys(true)
        } else {
            SqliteConnectOptions::new()
                .filename(database_path)
                .create_if_missing(true)
                .journal_mode(SqliteJournalMode::Wal)
                .synchronous(SqliteSynchronous::Full)
                .foreign_keys(true)
        };

        // Single serialized writer connection with per-connection pragma enforcement (P1-10).
        // Disable `test_before_acquire` on single-connection in-memory pools so SQLx's 30s
        // acquire timeout can never discard the sole in-memory database mid-ping (R16 P2 #3).
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .test_before_acquire(!in_memory)
            .after_connect(|conn, _meta| {
                Box::pin(async move {
                    conn.execute("PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;")
                        .await?;
                    Ok(())
                })
            })
            .connect_with(connect_options)
            .await
            .map_err(|e| CoreError::Storage(format!("failed to open SQLite database: {e}")))?;

        // Check existing schema version BEFORE applying any DDL (B1, P0-02).
        let existing_version = read_existing_schema_version(&pool).await?;
        let current_ver = match existing_version {
            Some(ver) if ver > SCHEMA_VERSION => {
                return Err(CoreError::Storage(format!(
                    "refusing incompatible rollback: database schema v{ver} > binary v{SCHEMA_VERSION}"
                )));
            }
            Some(ver) => ver,
            None => 0,
        };

        // Pre-migration WAL-aware online backup before upgrading an existing on-disk database (G9).
        if !in_memory && current_ver > 0 && current_ver < SCHEMA_VERSION {
            let backup_path = database_path.with_extension(format!(
                "v{current_ver}.pre-migration-{}.bak.sqlite",
                Utc::now().timestamp_millis()
            ));
            vacuum_into(&pool, &backup_path).await?;
        }

        // Apply only migrations newer than `current_ver`. Each migration's DDL AND its
        // `schema_version` update execute inside ONE explicit SQLite transaction so a crash
        // or statement failure can NEVER leave half-applied DDL (P0-02).
        for migration in MIGRATIONS {
            if migration.version > current_ver {
                if migration.version == 5 {
                    apply_table_rebuild_migration(&pool, migration).await?;
                    continue;
                }
                let mut tx = pool.begin().await.map_err(|e| {
                    CoreError::Storage(format!("failed starting migration tx: {e}"))
                })?;
                sqlx::raw_sql(migration.sql)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| {
                        CoreError::Storage(format!(
                            "failed to apply SQLite migration v{} ({}): {e}",
                            migration.version, migration.name
                        ))
                    })?;
                if migration.version == 3 {
                    verify_topology_integrity_tx(&mut tx).await?;
                }
                persist_schema_version_tx(&mut tx, migration.version).await?;
                tx.commit().await.map_err(|e| {
                    CoreError::Storage(format!(
                        "failed committing SQLite migration v{} ({}): {e}",
                        migration.version, migration.name
                    ))
                })?;
            }
        }

        let daemon_epoch = verify_schema_and_advance_epoch(&pool).await?;

        let store = Self {
            pool,
            daemon_epoch,
            startup_write_gate: Arc::new(tokio::sync::Semaphore::new(1)),
            _singleton_lock: Arc::new(singleton_lock),
        };
        // Crash recovery: expire stale prior-epoch approvals and move in-flight ops to Indeterminate.
        store.expire_approvals_before_epoch(daemon_epoch).await?;
        store
            .mark_prior_epoch_ops_indeterminate(daemon_epoch)
            .await?;

        Ok(store)
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    pub fn daemon_epoch(&self) -> DaemonEpoch {
        self.daemon_epoch
    }

    /// Performs a WAL-aware online atomic backup using bound `VACUUM INTO ?` (G9).
    pub async fn backup_online_to(&self, destination: &Path) -> CoreResult<()> {
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                CoreError::Storage(format!("failed to create backup directory: {e}"))
            })?;
        }
        vacuum_into(&self.pool, destination).await
    }

    /// Seeds the welcoming sunlit starter Guildhouse campus on a brand-new empty DB.
    pub async fn seed_starter_campus_if_empty(&self) -> CoreResult<bool> {
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM projects")
            .fetch_one(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        if count > 0 {
            return Ok(false);
        }

        let seed = StarterCampusSeed::build();
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        for tile in &seed.tiles {
            sqlx::query(
                "INSERT OR IGNORE INTO town_tiles (gx, gz, tile_kind, variant) VALUES (?, ?, ?, ?)",
            )
            .bind(tile.gx)
            .bind(tile.gz)
            .bind(&tile.tile_kind)
            .bind(&tile.variant)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        for proj in &seed.projects {
            let created_at = proj.created_at.to_rfc3339();
            let created_at_ms = proj.created_at.timestamp_millis();
            sqlx::query(
                "INSERT INTO projects (id, name, repo_path, repo_trust_hash, accent_color, shape_glyph, collaboration_mode, allow_multiple_seats_per_family, policy_revision, created_at, created_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&proj.id)
            .bind(&proj.name)
            .bind(&proj.repo_path)
            .bind(&proj.repo_trust_hash)
            .bind(&proj.accent_color)
            .bind(&proj.shape_glyph)
            .bind(enum_str(&proj.collaboration_mode)?)
            .bind(i64::from(proj.allow_multiple_seats_per_family))
            .bind(proj.policy_revision)
            .bind(&created_at)
            .bind(created_at_ms)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        for obj in &seed.objects {
            let meta_json = serde_json::to_string(&obj.metadata)?;
            sqlx::query(
                "INSERT INTO town_objects (id, kind, asset_id, gx, gz, rot, project_id, metadata_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&obj.id)
            .bind(enum_str(&obj.kind)?)
            .bind(&obj.asset_id)
            .bind(obj.gx)
            .bind(obj.gz)
            .bind(i64::from(obj.rot))
            .bind(&obj.project_id)
            .bind(&meta_json)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        for preset in &seed.presets {
            sqlx::query(
                "INSERT INTO agent_presets (id, name, harness, canonical_model_family, model_slug, default_approval_mode, default_autonomy_mode, character_skin_id, system_prompt_override)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&preset.id)
            .bind(&preset.name)
            .bind(enum_str(&preset.harness)?)
            .bind(&preset.canonical_model_family)
            .bind(&preset.model_slug)
            .bind(enum_str(&preset.default_approval_mode)?)
            .bind(enum_str(&preset.default_autonomy_mode)?)
            .bind(&preset.character_skin_id)
            .bind(&preset.system_prompt_override)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        for seat in &seed.seats {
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
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        for proj in &seed.projects {
            sqlx::query(
                "UPDATE projects SET coordinator_seat_id = ?, whiteboard_object_id = ? WHERE id = ?",
            )
            .bind(&proj.coordinator_seat_id)
            .bind(&proj.whiteboard_object_id)
            .bind(&proj.id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(true)
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }
}

pub(crate) fn enum_str<T: serde::Serialize>(val: &T) -> CoreResult<String> {
    let raw = serde_json::to_string(val)?;
    Ok(raw.trim_matches('"').to_string())
}

pub(crate) fn parse_enum<T: serde::de::DeserializeOwned>(raw: &str) -> CoreResult<T> {
    let quoted = serde_json::to_string(raw)?;
    serde_json::from_str(&quoted).map_err(CoreError::Serialization)
}

pub(crate) fn parse_rfc3339(raw: &str) -> CoreResult<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.to_utc())
        .map_err(|e| CoreError::Storage(format!("invalid RFC 3339 timestamp `{raw}`: {e}")))
}

async fn read_existing_schema_version(pool: &SqlitePool) -> CoreResult<Option<u32>> {
    let table_exists: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'daemon_meta'",
    )
    .fetch_one(pool)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    if table_exists == 0 {
        return Ok(None);
    }

    let row = sqlx::query("SELECT value FROM daemon_meta WHERE key = 'schema_version'")
        .fetch_optional(pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    match row {
        Some(r) => {
            let raw: String = r
                .try_get("value")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let v: u32 = raw.parse().map_err(|_| {
                CoreError::Storage(format!("corrupt schema_version `{raw}` in daemon_meta"))
            })?;
            Ok(Some(v))
        }
        None => Ok(None),
    }
}

/// Runs a SQLite 12-step table-rebuild migration safely with `PRAGMA foreign_keys = OFF`
/// bracketed outside the atomic transaction and `PRAGMA foreign_key_check` verified inside
/// before commit, ALWAYS restoring and reading back `PRAGMA foreign_keys = 1` afterwards.
async fn apply_table_rebuild_migration(
    pool: &SqlitePool,
    migration: &crate::store::SchemaMigration,
) -> CoreResult<()> {
    use sqlx::Connection;

    let mut conn = pool.acquire().await.map_err(|e| {
        CoreError::Storage(format!("failed acquiring connection for migration: {e}"))
    })?;

    // Preflight: report offending row IDs and raw values for unrepairable legacy `rot` rows before v5.
    if migration.version == 5 {
        let bad_rows = sqlx::query(
            "SELECT id, CAST(rot AS TEXT) AS rot_text, typeof(rot) AS rot_type
             FROM town_objects
             WHERE NOT (typeof(rot) IN ('integer', 'real') AND rot >= 0 AND rot <= 3)",
        )
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| CoreError::Storage(format!("v5 preflight rot check failed: {e}")))?;
        if !bad_rows.is_empty() {
            let details: Vec<String> = bad_rows
                .iter()
                .map(|r| {
                    let id: String = r.get("id");
                    let raw: Option<String> = r.get("rot_text");
                    let ty: String = r.get("rot_type");
                    format!("{id}={} ({ty})", raw.as_deref().unwrap_or("NULL"))
                })
                .collect();
            return Err(CoreError::Storage(format!(
                "v5 migration aborted: unrepairable town_objects.rot row(s): {}",
                details.join(", ")
            )));
        }
    }

    conn.execute("PRAGMA foreign_keys = OFF;")
        .await
        .map_err(|e| CoreError::Storage(format!("failed disabling foreign_keys for v5: {e}")))?;

    let result: CoreResult<()> = async {
        let mut tx = conn
            .begin()
            .await
            .map_err(|e| CoreError::Storage(format!("failed starting v5 migration tx: {e}")))?;
        if let Err(e) = sqlx::raw_sql(migration.sql).execute(&mut *tx).await {
            let _ = tx.rollback().await;
            return Err(CoreError::Storage(format!(
                "failed to apply SQLite migration v{} ({}): {e}",
                migration.version, migration.name
            )));
        }
        let fk_violations = match sqlx::query("PRAGMA foreign_key_check;")
            .fetch_all(&mut *tx)
            .await
        {
            Ok(rows) => rows,
            Err(e) => {
                let _ = tx.rollback().await;
                return Err(CoreError::Storage(format!("foreign_key_check failed: {e}")));
            }
        };
        if !fk_violations.is_empty() {
            let _ = tx.rollback().await;
            return Err(CoreError::Storage(format!(
                "migration v{} ({}) failed foreign_key_check with {} violation(s)",
                migration.version,
                migration.name,
                fk_violations.len()
            )));
        }
        if let Err(e) = persist_schema_version_tx(&mut tx, migration.version).await {
            let _ = tx.rollback().await;
            return Err(e);
        }
        tx.commit().await.map_err(|e| {
            CoreError::Storage(format!(
                "failed committing SQLite migration v{} ({}): {e}",
                migration.version, migration.name
            ))
        })?;
        Ok(())
    }
    .await;

    // Always restore and verify `PRAGMA foreign_keys = 1`, surfacing any restoration failure.
    let fk_restore: CoreResult<()> = async {
        conn.execute("PRAGMA foreign_keys = ON;")
            .await
            .map_err(|e| CoreError::Storage(format!("failed re-enabling foreign_keys: {e}")))?;
        let fk_val: i64 = sqlx::query_scalar("PRAGMA foreign_keys;")
            .fetch_one(&mut *conn)
            .await
            .map_err(|e| {
                CoreError::Storage(format!("failed verifying foreign_keys pragma: {e}"))
            })?;
        if fk_val != 1 {
            return Err(CoreError::Storage(format!(
                "PRAGMA foreign_keys readback expected 1, got {fk_val}"
            )));
        }
        Ok(())
    }
    .await;

    match (result, fk_restore) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(mig_err), Ok(())) => Err(mig_err),
        (Ok(()), Err(fk_err)) => Err(fk_err),
        (Err(mig_err), Err(fk_err)) => Err(CoreError::Storage(format!(
            "{mig_err}; additionally failed restoring foreign_keys: {fk_err}"
        ))),
    }
}

async fn persist_schema_version_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    version: u32,
) -> CoreResult<()> {
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('schema_version', ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_at_ms = excluded.updated_at_ms",
    )
    .bind(version.to_string())
    .bind(now.to_rfc3339())
    .bind(now.timestamp_millis())
    .execute(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok(())
}

/// Validates existing rows on v3 upgrade so pre-existing cross-project or dangling topology
/// references cannot slip past the newly installed reverse triggers (P1-09).
async fn verify_topology_integrity_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
) -> CoreResult<()> {
    let invalid_coords: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM projects p
         WHERE p.coordinator_seat_id IS NOT NULL
           AND NOT EXISTS (
               SELECT 1 FROM seat_instances s
               WHERE s.seat_id = p.coordinator_seat_id
                 AND s.project_id = p.id
                 AND s.lifecycle_state = 'active'
           )",
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    if invalid_coords > 0 {
        return Err(CoreError::Storage(format!(
            "topology integrity violation during v3 migration: {invalid_coords} project(s) have invalid coordinator_seat_id"
        )));
    }

    let invalid_whiteboards: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM projects p
         WHERE p.whiteboard_object_id IS NOT NULL
           AND NOT EXISTS (
               SELECT 1 FROM town_objects o
               WHERE o.id = p.whiteboard_object_id
                 AND o.project_id = p.id
                 AND o.kind = 'guild_whiteboard'
           )",
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    if invalid_whiteboards > 0 {
        return Err(CoreError::Storage(format!(
            "topology integrity violation during v3 migration: {invalid_whiteboards} project(s) have invalid whiteboard_object_id"
        )));
    }

    let invalid_seat_desks: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM seat_instances s
         WHERE s.seat_object_id IS NOT NULL
           AND NOT EXISTS (
               SELECT 1 FROM town_objects o
               WHERE o.id = s.seat_object_id
                 AND o.project_id = s.project_id
           )",
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    if invalid_seat_desks > 0 {
        return Err(CoreError::Storage(format!(
            "topology integrity violation during v3 migration: {invalid_seat_desks} seat(s) reference a desk outside their project"
        )));
    }

    Ok(())
}

async fn vacuum_into(pool: &SqlitePool, dest: &Path) -> CoreResult<()> {
    let dest_str = dest.to_str().ok_or_else(|| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "backup destination path must be valid UTF-8",
        )
    })?;
    sqlx::query("VACUUM INTO ?")
        .bind(dest_str)
        .execute(pool)
        .await
        .map_err(|e| CoreError::Storage(format!("WAL online backup (VACUUM INTO) failed: {e}")))?;
    Ok(())
}

async fn verify_schema_and_advance_epoch(pool: &SqlitePool) -> CoreResult<DaemonEpoch> {
    let mut tx = pool
        .begin()
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

    let now = Utc::now();
    let now_rfc = now.to_rfc3339();
    let now_ms = now.timestamp_millis();

    let next_epoch = if let Some(row) =
        sqlx::query("SELECT value FROM daemon_meta WHERE key = 'daemon_epoch'")
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
    {
        let raw: String = row
            .try_get("value")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let prev: i64 = raw.parse().map_err(|_| {
            CoreError::Storage(format!("corrupt daemon_epoch `{raw}` in daemon_meta"))
        })?;
        let next = prev
            .checked_add(1)
            .ok_or_else(|| CoreError::Storage("daemon_epoch overflow".into()))?;
        if !(1..=MAX_SAFE_JS_INT).contains(&next) {
            return Err(CoreError::Storage(
                "daemon_epoch exceeded safe JS integer bound".into(),
            ));
        }
        sqlx::query(
            "UPDATE daemon_meta SET value = ?, updated_at = ?, updated_at_ms = ? WHERE key = 'daemon_epoch'",
        )
        .bind(next.to_string())
        .bind(&now_rfc)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        next
    } else {
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('daemon_epoch', '1', ?, ?)",
        )
        .bind(&now_rfc)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        1
    };

    tx.commit()
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok(next_epoch)
}
