//! Single-writer SQLite WAL authoritative store (§5.3, G9, P0-02).

pub mod activity;
pub mod approvals;
pub mod causal;
pub mod chat;
pub mod devices;
pub mod diagnostics;
mod history;
pub mod inbox;
pub mod ledgers;
mod management;
pub mod operations;
pub mod personas;
pub mod project_actions;
pub mod prompt_attachments;
pub mod prompt_queue;
pub mod retention;
pub mod review;
mod search;
pub mod seats;
mod setup;
pub mod transcript;
pub mod whiteboard;
pub mod workspaces;
pub mod world;

pub use personas::PersonaDelivery;
pub use seats::{OsReapMechanism, SeatWorkspaceLookup, VerifiedProcessTreeDeath};
pub use workspaces::{ManagedWorktree, SeatWorkspaceRow};

use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{Connection, Executor, Row, SqliteConnection, SqlitePool};

use crate::artifact_fs::{
    file_identity_no_follow, is_symlink_or_reparse, reject_symlink_or_reparse_ancestors,
    FileIdentity,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{DaemonEpoch, MAX_SAFE_JS_INT};
use crate::settings::StarterCampusSeed;
use crate::store::{INITIAL_SCHEMA_SQL, SCHEMA_VERSION};

pub(super) fn append_db_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut raw = std::ffi::OsString::from(path.as_os_str());
    raw.push(suffix);
    PathBuf::from(raw)
}

/// Returns the canonical path of an existing database file for IPC database identity matching.
pub fn resolve_existing_canonical_db_path(database_path: &Path) -> CoreResult<PathBuf> {
    let meta = std::fs::symlink_metadata(database_path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            CoreError::NotFound(format!("database `{}`", database_path.display()))
        } else {
            CoreError::Storage(format!(
                "failed inspecting database `{}`: {err}",
                database_path.display()
            ))
        }
    })?;
    if is_symlink_or_reparse(&meta) || !meta.is_file() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "database `{}` must be a regular non-symlink file",
                database_path.display()
            ),
        ));
    }
    std::fs::canonicalize(database_path).map_err(|err| {
        CoreError::Storage(format!(
            "failed canonicalizing database `{}`: {err}",
            database_path.display()
        ))
    })
}

pub(super) struct DiskWriterLease {
    _lock_file: std::fs::File,
}

impl DiskWriterLease {
    pub(super) fn acquire(db_path: &Path) -> CoreResult<Self> {
        let lock_path = db_path.with_extension("lock");
        if lock_path == db_path
            || db_path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("lock"))
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "SQLite database and writer lock must have distinct names",
            ));
        }
        let lock_file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(&lock_path)
            .map_err(|err| {
                CoreError::Storage(format!(
                    "failed opening exclusive writer lease `{}`: {err}",
                    lock_path.display()
                ))
            })?;
        lock_file.try_lock().map_err(|err| {
            let held = matches!(err, std::fs::TryLockError::WouldBlock);
            let message = format!(
                "failed acquiring exclusive writer lease on `{}`: {err}",
                lock_path.display()
            );
            if held {
                CoreError::rejected(RejectionCode::WriterLeaseHeld, message)
            } else {
                CoreError::Storage(message)
            }
        })?;
        Ok(Self {
            _lock_file: lock_file,
        })
    }

    pub(super) fn try_acquire(db_path: &Path) -> CoreResult<Option<Self>> {
        match Self::acquire(db_path) {
            Ok(lease) => Ok(Some(lease)),
            Err(CoreError::Rejected {
                code: RejectionCode::WriterLeaseHeld,
                ..
            }) => Ok(None),
            Err(other) => Err(other),
        }
    }
}

pub(super) async fn open_sqlite_connection(
    path: &Path,
    read_only: bool,
    immutable: bool,
) -> CoreResult<SqliteConnection> {
    SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(path)
            .read_only(read_only)
            .immutable(immutable)
            .foreign_keys(false)
            .busy_timeout(std::time::Duration::from_millis(500)),
    )
    .await
    .map_err(|err| CoreError::Storage(format!("failed opening SQLite database: {err}")))
}

type DiskLeaseSlot = Arc<Mutex<Option<DiskWriterLease>>>;

/// Single-writer SQLite WAL repository owning all durable Guild state.
/// Holds an exclusive OS writer lease on the sibling `.lock` file so two daemon
/// processes can never concurrently open the same DB or advance `daemon_epoch` (B1).
#[derive(Clone)]
pub struct SqliteStore {
    pool: SqlitePool,
    disk_lease: Option<DiskLeaseSlot>,
    daemon_epoch: DaemonEpoch,
    canonical_database_path: Option<PathBuf>,
    database_file_identity: Option<FileIdentity>,
    /// Single-permit store-wide gate bounding detached deadline-aware startup writes to <= 1
    /// queued transaction across concurrent seat drains (R16 P2 #2).
    startup_write_gate: Arc<tokio::sync::Semaphore>,
}

impl SqliteStore {
    /// Opens SQLite in WAL + `synchronous = FULL` + `foreign_keys = ON` + `recursive_triggers = ON`
    /// mode (enforced on EVERY connection via `after_connect`), acquires an exclusive singleton
    /// file lock for on-disk DBs, enforces `SCHEMA_VERSION` rollback guard BEFORE DDL, initializes
    /// fresh databases with `INITIAL_SCHEMA_SQL`, advances `daemon_epoch` with checked safe-integer
    /// bounds, and recovers prior-epoch state (G1/G9/P0-02).
    pub async fn open(database_path: &Path, in_memory: bool) -> CoreResult<Self> {
        Self::open_internal(database_path, in_memory, true).await
    }

    /// Opens an existing on-disk SQLite database for offline CLI maintenance (e.g. `acr layout import`)
    /// under the exclusive singleton writer lock WITHOUT advancing `daemon_epoch` or running daemon
    /// crash recovery (preserving pending approvals and in-flight operations untouched).
    pub async fn open_for_maintenance(database_path: &Path) -> CoreResult<Self> {
        Self::open_internal(database_path, false, false).await
    }

    async fn open_internal(
        database_path: &Path,
        in_memory: bool,
        run_daemon_startup: bool,
    ) -> CoreResult<Self> {
        let (resolved_db_path, lease) = if in_memory {
            (None, None)
        } else {
            let file_name = database_path.file_name().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "database path must name a file",
                )
            })?;
            let parent = database_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            if run_daemon_startup {
                reject_symlink_or_reparse_ancestors(parent)?;
                std::fs::create_dir_all(parent).map_err(|err| {
                    CoreError::Storage(format!("failed creating database directory: {err}"))
                })?;
                if let Ok(meta) = std::fs::symlink_metadata(database_path) {
                    if is_symlink_or_reparse(&meta) || !meta.is_file() {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!(
                                "database `{}` must be a regular non-symlink file",
                                database_path.display()
                            ),
                        ));
                    }
                }
            } else {
                let meta = std::fs::symlink_metadata(database_path).map_err(|err| {
                    if err.kind() == std::io::ErrorKind::NotFound {
                        CoreError::NotFound(format!("database `{}`", database_path.display()))
                    } else {
                        CoreError::Storage(format!(
                            "failed inspecting database `{}`: {err}",
                            database_path.display()
                        ))
                    }
                })?;
                if is_symlink_or_reparse(&meta) || !meta.is_file() {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!(
                            "database `{}` must be a regular non-symlink file",
                            database_path.display()
                        ),
                    ));
                }
            }
            let canon_parent = std::fs::canonicalize(parent).map_err(|err| {
                CoreError::Storage(format!("failed resolving database directory: {err}"))
            })?;
            let resolved = canon_parent.join(file_name);
            let lease = DiskWriterLease::acquire(&resolved)?;
            (Some(resolved), Some(lease))
        };

        let (pool, disk_lease) = if in_memory {
            let connect_options = SqliteConnectOptions::from_str("sqlite::memory:")
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .foreign_keys(true);
            // Disable `test_before_acquire` on single-connection in-memory pools so SQLx's 30s
            // acquire timeout can never discard the sole in-memory database mid-ping (R16 P2 #3).
            let pool = SqlitePoolOptions::new()
                .max_connections(1)
                .test_before_acquire(false)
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
            (pool, None)
        } else {
            let lease = lease.expect("on-disk store has an acquired writer lease");
            let (pool, lease_slot) = open_disk_pool(
                resolved_db_path.as_deref().expect("DB path"),
                run_daemon_startup,
                lease,
            )
            .await?;
            (pool, Some(lease_slot))
        };

        let canonical_db = resolved_db_path
            .as_deref()
            .map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()));
        let database_file_identity = canonical_db
            .as_deref()
            .and_then(|p| file_identity_no_follow(p).ok());

        // Check existing schema version BEFORE applying any DDL (B1, P0-02).
        match read_existing_schema_version(&pool).await? {
            Some(ver) if ver > SCHEMA_VERSION => {
                return Err(CoreError::Storage(format!(
                    "refusing incompatible rollback: database schema v{ver} > binary v{SCHEMA_VERSION}"
                )));
            }
            Some(ver) if ver == SCHEMA_VERSION => {
                if run_daemon_startup {
                    ensure_whiteboard_artifacts_generated_producer_column(&pool).await?;
                    ensure_project_policy_columns(&pool).await?;
                }
            }
            Some(ver) => {
                return Err(CoreError::Storage(format!(
                    "unsupported legacy database schema v{ver}; expected v{SCHEMA_VERSION}"
                )));
            }
            None => {
                let mut tx = pool.begin().await.map_err(|e| {
                    CoreError::Storage(format!("failed starting schema init tx: {e}"))
                })?;
                sqlx::raw_sql(INITIAL_SCHEMA_SQL)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| {
                        CoreError::Storage(format!(
                            "failed to apply initial SQLite schema v{SCHEMA_VERSION}: {e}"
                        ))
                    })?;
                persist_schema_version_tx(&mut tx, SCHEMA_VERSION).await?;
                tx.commit().await.map_err(|e| {
                    CoreError::Storage(format!(
                        "failed committing initial SQLite schema v{SCHEMA_VERSION}: {e}"
                    ))
                })?;
            }
        }

        let daemon_epoch = if run_daemon_startup {
            verify_schema_and_advance_epoch(&pool).await?
        } else {
            read_existing_daemon_epoch(&pool).await?
        };

        let store = Self {
            pool,
            disk_lease,
            daemon_epoch,
            canonical_database_path: canonical_db,
            database_file_identity,
            startup_write_gate: Arc::new(tokio::sync::Semaphore::new(1)),
        };
        if run_daemon_startup {
            // Crash recovery: expire stale prior-epoch approvals and move in-flight ops to Indeterminate.
            store.expire_approvals_before_epoch(daemon_epoch).await?;
            store
                .mark_prior_epoch_ops_indeterminate(daemon_epoch)
                .await?;
            Self::recover_chat(&store.pool, daemon_epoch).await?;
            store.interrupt_prior_project_action_runs().await?;
        }

        Ok(store)
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    pub fn daemon_epoch(&self) -> DaemonEpoch {
        self.daemon_epoch
    }

    pub fn canonical_database_path(&self) -> Option<&Path> {
        self.canonical_database_path.as_deref()
    }

    pub fn database_file_identity(&self) -> Option<FileIdentity> {
        self.database_file_identity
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
                "INSERT INTO projects (id, name, repo_path, repo_trust_hash, accent_color, shape_glyph, collaboration_mode, policy_revision, created_at, created_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&proj.id)
            .bind(&proj.name)
            .bind(&proj.repo_path)
            .bind(&proj.repo_trust_hash)
            .bind(&proj.accent_color)
            .bind(&proj.shape_glyph)
            .bind(enum_str(&proj.collaboration_mode)?)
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
                "INSERT OR IGNORE INTO agent_presets (id, name, harness, canonical_model_family, model_slug, default_approval_mode, default_autonomy_mode, character_skin_id, system_prompt_override)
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
                "INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug, seat_role, lifecycle_state, role_monogram, seat_object_id, approval_mode, autonomy_mode, trust_profile, user_paused)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        if let Some(lease) = &self.disk_lease {
            lease.lock().unwrap_or_else(|err| err.into_inner()).take();
        }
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

async fn read_existing_daemon_epoch(pool: &SqlitePool) -> CoreResult<DaemonEpoch> {
    let row = sqlx::query("SELECT value FROM daemon_meta WHERE key = 'daemon_epoch'")
        .fetch_optional(pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    let Some(row) = row else {
        return Ok(0);
    };
    let raw: String = row
        .try_get("value")
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    let epoch: i64 = raw
        .parse()
        .map_err(|_| CoreError::Storage(format!("corrupt daemon_epoch `{raw}` in daemon_meta")))?;
    if !(0..=MAX_SAFE_JS_INT).contains(&epoch) {
        return Err(CoreError::Storage(
            "daemon_epoch outside safe JS integer bound".into(),
        ));
    }
    Ok(epoch)
}

async fn ensure_project_policy_columns(pool: &SqlitePool) -> CoreResult<()> {
    let mut tx = pool
        .begin()
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    let columns: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_info('projects')")
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    for (column, definition) in [
        ("custom_instructions_md", "TEXT"),
        ("worktree_base_branch", "TEXT"),
        ("worktree_branch_prefix", "TEXT"),
        (
            "auto_cleanup_worktrees_on_retire",
            "INTEGER NOT NULL DEFAULT 0",
        ),
        ("default_autonomy_mode", "TEXT"),
        ("wake_debounce_seconds", "INTEGER"),
        ("max_concurrent_turns", "INTEGER"),
    ] {
        if !columns.iter().any(|name| name == column) {
            sqlx::query(&format!(
                "ALTER TABLE projects ADD COLUMN {column} {definition}"
            ))
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }
    }
    tx.commit()
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))
}

async fn ensure_whiteboard_artifacts_generated_producer_column(
    pool: &SqlitePool,
) -> CoreResult<()> {
    let rows = sqlx::query("PRAGMA table_info(whiteboard_artifacts)")
        .fetch_all(pool)
        .await
        .map_err(|e| CoreError::Storage(format!("failed inspecting whiteboard_artifacts: {e}")))?;
    let has_col = rows
        .iter()
        .any(|row| row.try_get::<String, _>("name").ok().as_deref() == Some("generated_producer"));
    if !has_col {
        sqlx::query("ALTER TABLE whiteboard_artifacts ADD COLUMN generated_producer TEXT")
            .execute(pool)
            .await
            .map_err(|e| {
                CoreError::Storage(format!(
                    "failed adding generated_producer column to whiteboard_artifacts: {e}"
                ))
            })?;
    }
    Ok(())
}

async fn open_disk_pool(
    db_path: &Path,
    create_if_missing: bool,
    lease: DiskWriterLease,
) -> CoreResult<(SqlitePool, DiskLeaseSlot)> {
    let connect_options = SqliteConnectOptions::new()
        .filename(db_path)
        .create_if_missing(create_if_missing)
        .foreign_keys(false);
    let lease_slot = Arc::new(Mutex::new(Some(lease)));
    let pool_lease = Arc::clone(&lease_slot);

    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .test_before_acquire(true)
        .after_connect(move |conn, _meta| {
            let pool_lease = Arc::clone(&pool_lease);
            Box::pin(async move {
                let _pool_lease = pool_lease;
                let mode: String = sqlx::query_scalar("PRAGMA journal_mode = WAL;")
                    .fetch_one(&mut *conn)
                    .await?;
                if !mode.eq_ignore_ascii_case("wal") {
                    return Err(sqlx::Error::Protocol(format!(
                        "failed enabling SQLite WAL journal mode (got `{mode}`)"
                    )));
                }
                conn.execute(
                    "PRAGMA synchronous = FULL; \
                     PRAGMA foreign_keys = ON; \
                     PRAGMA recursive_triggers = ON;",
                )
                .await?;
                Ok(())
            })
        })
        .connect_with(connect_options)
        .await
        .map_err(|err| CoreError::Storage(format!("failed to open SQLite database: {err}")))?;
    Ok((pool, lease_slot))
}

#[cfg(test)]
mod history_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn project_policy_columns_can_be_added_to_an_existing_database_twice() {
        let pool = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
        sqlx::query("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT)")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO projects (id, name) VALUES ('old', 'Existing project')")
            .execute(&pool).await.unwrap();

        ensure_project_policy_columns(&pool).await.unwrap();
        ensure_project_policy_columns(&pool).await.unwrap();
        let row = sqlx::query("SELECT * FROM projects WHERE id = 'old'").fetch_one(&pool).await.unwrap();
        assert_eq!(row.get::<String, _>("name"), "Existing project");
        assert!(!row.get::<bool, _>("auto_cleanup_worktrees_on_retire"));
        assert_eq!(row.get::<Option<String>, _>("custom_instructions_md"), None);
        assert_eq!(row.get::<Option<i64>, _>("max_concurrent_turns"), None);
    }

    #[test]
    fn sibling_lock_file_lease_blocks_concurrent_writer() {
        let dir = std::env::temp_dir().join(format!("acr-db-lease-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        let first = DiskWriterLease::acquire(&db).unwrap();
        let err = DiskWriterLease::acquire(&db)
            .err()
            .expect("concurrent writer lease must be rejected");
        assert_eq!(err.to_wire_rejection().code, RejectionCode::WriterLeaseHeld);
        drop(first);
        let reacquired = DiskWriterLease::acquire(&db).unwrap();
        drop(reacquired);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
