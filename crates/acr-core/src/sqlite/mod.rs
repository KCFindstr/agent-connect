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
#[cfg(unix)]
pub(crate) mod unix_files;
mod vfs;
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
    checked_db_file, checked_db_handle, DirectSqliteFile, FileIdentity, PinnedDbSource,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{DaemonEpoch, MAX_SAFE_JS_INT};
use crate::settings::StarterCampusSeed;
use crate::store::{MIGRATIONS, SCHEMA_VERSION};

fn append_db_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut raw = std::ffi::OsString::from(path.as_os_str());
    raw.push(suffix);
    PathBuf::from(raw)
}

#[derive(Clone, Copy)]
struct SqliteFileHandle(isize);

impl SqliteFileHandle {
    fn metadata(self, name: &std::ffi::OsStr) -> CoreResult<(FileIdentity, u64)> {
        checked_db_handle(self.0, name)
    }
}

const SQLITE_SIDECAR_SUFFIXES: [&str; 3] = ["-wal", "-shm", "-journal"];

fn sidecar_name(pinned: &PinnedDbSource, suffix: &str) -> std::ffi::OsString {
    let mut name = pinned.file_name.clone();
    name.push(suffix);
    name
}

fn sqlite_sidecar_identities(pinned: &PinnedDbSource) -> CoreResult<[Option<FileIdentity>; 3]> {
    let mut identities = [None; 3];
    for (identity, suffix) in identities.iter_mut().zip(SQLITE_SIDECAR_SUFFIXES) {
        *identity = pinned.child_file_identity_no_follow(&sidecar_name(pinned, suffix))?;
    }
    Ok(identities)
}

fn verify_sqlite_sidecars(pinned: &PinnedDbSource) -> CoreResult<()> {
    sqlite_sidecar_identities(pinned).map(|_| ())
}

pub(crate) fn refresh_protected_sidecar_identities(
    pinned: &PinnedDbSource,
    protected: &mut Vec<crate::artifact_fs::ProtectedExportTarget>,
) -> CoreResult<()> {
    for suffix in SQLITE_SIDECAR_SUFFIXES {
        let name = sidecar_name(pinned, suffix);
        if let Some(id) = pinned.child_file_identity_no_follow(&name)? {
            protected.push(crate::artifact_fs::ProtectedExportTarget {
                parent_id: Some(pinned.parent_id),
                file_name: name,
                file_id: Some(id),
            });
        }
    }
    Ok(())
}

pub(crate) async fn connect_read_only_pinned(
    path: &Path,
    canonical: &Path,
) -> CoreResult<(
    sqlx::SqliteConnection,
    PinnedDbSource,
    Vec<crate::artifact_fs::ProtectedExportTarget>,
)> {
    let pinned = PinnedDbSource::pin(canonical)?;
    verify_sqlite_sidecars(&pinned)?;
    let mut protected_paths = vec![
        canonical.to_path_buf(),
        append_db_suffix(canonical, "-wal"),
        append_db_suffix(canonical, "-shm"),
        append_db_suffix(canonical, "-journal"),
        canonical.with_extension("lock"),
    ];
    if path != canonical {
        protected_paths.push(path.to_path_buf());
        protected_paths.push(append_db_suffix(path, "-wal"));
        protected_paths.push(append_db_suffix(path, "-shm"));
        protected_paths.push(append_db_suffix(path, "-journal"));
        protected_paths.push(path.with_extension("lock"));
    }
    let mut protected = crate::artifact_fs::capture_protected_export_targets(&protected_paths)?;
    // Always bind the pinned DB file & parent identities explicitly from the pinned handles.
    if let Some(canon_name) = canonical.file_name() {
        protected.push(crate::artifact_fs::ProtectedExportTarget {
            parent_id: Some(pinned.parent_id),
            file_name: canon_name.to_os_string(),
            file_id: Some(pinned.file_id),
        });
        for suffix in SQLITE_SIDECAR_SUFFIXES {
            let mut s = std::ffi::OsString::from(canon_name);
            s.push(suffix);
            protected.push(crate::artifact_fs::ProtectedExportTarget {
                parent_id: Some(pinned.parent_id),
                file_name: s,
                file_id: None,
            });
        }
        if let Some(lock_name) = canonical.with_extension("lock").file_name() {
            protected.push(crate::artifact_fs::ProtectedExportTarget {
                parent_id: Some(pinned.parent_id),
                file_name: lock_name.to_os_string(),
                file_id: None,
            });
        }
    }

    let guard = vfs::GuardedVfs::register(&pinned, vfs::VfsMode::Reader, None)?;
    let conn = open_guarded_connection(&guard, true, false).await?;
    refresh_protected_sidecar_identities(&pinned, &mut protected)?;
    Ok((conn, pinned, protected))
}

/// Returns the verified path for IPC database identity matching.
pub fn resolve_existing_canonical_db_path(database_path: &Path) -> CoreResult<PathBuf> {
    PinnedDbSource::pin(database_path).map(|pinned| pinned.path)
}

// SQLite's own locks use the pending byte at 0x40000000 and its neighbors on Windows.
// The writer lease uses a byte beyond SQLite's maximum possible database size.
#[cfg(windows)]
fn set_writer_lock(handle: SqliteFileHandle, lock: bool) -> std::io::Result<()> {
    #[link(name = "kernel32")]
    extern "system" {
        fn LockFileEx(
            handle: isize,
            flags: u32,
            reserved: u32,
            low: u32,
            high: u32,
            range: *mut Overlapped,
        ) -> i32;
        fn UnlockFileEx(
            handle: isize,
            reserved: u32,
            low: u32,
            high: u32,
            range: *mut Overlapped,
        ) -> i32;
    }
    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        event: isize,
    }
    let mut range = Overlapped {
        internal: 0,
        internal_high: 0,
        offset: u32::MAX,
        offset_high: 0x3fff_ffff,
        event: 0,
    };
    let result = unsafe {
        if lock {
            LockFileEx(handle.0, 0x3, 0, 1, 0, &mut range)
        } else {
            UnlockFileEx(handle.0, 0, 1, 0, &mut range)
        }
    };
    if result == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(unix)]
fn set_writer_lock(handle: SqliteFileHandle, lock: bool) -> std::io::Result<()> {
    let op = if lock {
        libc::LOCK_EX | libc::LOCK_NB
    } else {
        libc::LOCK_UN
    };
    if unsafe { libc::flock(handle.0 as libc::c_int, op) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

fn writer_lock_conflict(err: &std::io::Error) -> bool {
    #[cfg(windows)]
    return err.raw_os_error() == Some(33); // ERROR_LOCK_VIOLATION
    #[cfg(unix)]
    return err.kind() == std::io::ErrorKind::WouldBlock;
}

struct DiskWriterLease {
    db: DirectSqliteFile,
    _legacy: DirectSqliteFile,
}

impl DiskWriterLease {
    fn acquire(source: &PinnedDbSource) -> CoreResult<Self> {
        let legacy_path = source.path.with_extension("lock");
        let legacy_name = legacy_path.file_name().expect("legacy lock has a filename");
        if crate::artifact_fs::os_filenames_equivalent(legacy_name, &source.file_name) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "SQLite database and legacy lock must have distinct names",
            ));
        }

        let lease_error = |path: &Path, err: std::io::Error, held| {
            let message = format!(
                "failed acquiring exclusive writer lease on `{}`: {err}",
                path.display()
            );
            if held {
                CoreError::rejected(RejectionCode::WriterLeaseHeld, message)
            } else {
                CoreError::Storage(message)
            }
        };
        // Use the same whole-file lock API as legacy versions. Take it first so
        // an old writer holding it prevents even opening a competing DB descriptor.
        let legacy = source.open_lease_file(legacy_name, true)?;
        legacy.try_lock().map_err(|err| {
            let held = matches!(err, std::fs::TryLockError::WouldBlock);
            lease_error(&legacy_path, err.into(), held)
        })?;
        let db = source.open_lease_file(&source.file_name, false)?;
        let handle = SqliteFileHandle::from_file(&db);
        set_writer_lock(handle, true).map_err(|err| {
            let held = writer_lock_conflict(&err);
            lease_error(&source.path, err, held)
        })?;
        let legacy_id = checked_db_file(&legacy, legacy_name)?.0;
        if source.child_file_identity_no_follow(legacy_name)? != Some(legacy_id) {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "legacy writer lease changed after lock",
            ));
        }
        source.verify_path()?;
        Ok(Self {
            db,
            _legacy: legacy,
        })
    }
}

impl Drop for DiskWriterLease {
    fn drop(&mut self) {
        let _ = set_writer_lock(SqliteFileHandle::from_file(&self.db), false);
    }
}

struct PinnedWriter {
    source: PinnedDbSource,
    lease: Arc<DiskWriterLease>,
}

impl PinnedWriter {
    fn acquire(source: PinnedDbSource) -> CoreResult<Self> {
        let lease = DiskWriterLease::acquire(&source)?;
        Ok(Self {
            source,
            lease: Arc::new(lease),
        })
    }
}

async fn open_guarded_connection(
    guard: &vfs::GuardedVfs,
    read_only: bool,
    immutable: bool,
) -> CoreResult<SqliteConnection> {
    SqliteConnection::connect_with(
        &guard
            .options()
            .read_only(read_only)
            .immutable(immutable)
            .foreign_keys(false)
            .busy_timeout(std::time::Duration::from_millis(500)),
    )
    .await
    .map_err(|err| CoreError::Storage(format!("failed opening pinned SQLite database: {err}")))
}

type DiskPoolPin = Arc<Mutex<Option<Arc<vfs::GuardedVfs>>>>;

/// Single-writer SQLite WAL repository owning all durable Guild state.
/// Holds an exclusive OS writer lease on the verified database file so two daemon
/// processes can never concurrently open the same DB or advance `daemon_epoch` (B1).
#[derive(Clone)]
pub struct SqliteStore {
    pool: SqlitePool,
    disk_pin: Option<DiskPoolPin>,
    daemon_epoch: DaemonEpoch,
    canonical_database_path: Option<PathBuf>,
    database_file_identity: Option<crate::artifact_fs::FileIdentity>,
    /// Single-permit store-wide gate bounding detached deadline-aware startup writes to <= 1
    /// queued transaction across concurrent seat drains (R16 P2 #2).
    startup_write_gate: Arc<tokio::sync::Semaphore>,
}

impl SqliteStore {
    /// Opens SQLite in WAL + `synchronous = FULL` + `foreign_keys = ON` + `recursive_triggers = ON`
    /// mode (enforced on EVERY connection via `after_connect`), acquires an exclusive singleton
    /// file lock for on-disk DBs, enforces `SCHEMA_VERSION` rollback guard BEFORE DDL, performs a
    /// WAL-aware online backup (`VACUUM INTO ?`) before sequential migrations, advances
    /// `daemon_epoch` with checked safe-integer bounds, and recovers prior-epoch state (G1/G9/P0-02).
    pub async fn open(database_path: &Path, in_memory: bool) -> CoreResult<Self> {
        Self::open_internal(database_path, in_memory, true).await
    }

    /// Opens an existing on-disk SQLite database for offline CLI maintenance (e.g. `acr layout import`)
    /// under the exclusive singleton writer lock and runs schema migrations if needed, WITHOUT
    /// advancing `daemon_epoch` or running daemon crash recovery (preserving pending approvals and
    /// in-flight operations untouched).
    pub async fn open_for_maintenance(database_path: &Path) -> CoreResult<Self> {
        Self::open_internal(database_path, false, false).await
    }

    async fn open_internal(
        database_path: &Path,
        in_memory: bool,
        run_daemon_startup: bool,
    ) -> CoreResult<Self> {
        let lease = if in_memory {
            None
        } else {
            let pinned = if run_daemon_startup {
                match PinnedDbSource::pin_or_create(database_path) {
                    Err(CoreError::Rejected {
                        code: RejectionCode::NotFound,
                        ..
                    }) => {
                        let parent = database_path.parent().unwrap_or_else(|| Path::new("."));
                        crate::artifact_fs::reject_symlink_or_reparse_ancestors(parent)?;
                        std::fs::create_dir_all(parent).map_err(|err| {
                            CoreError::Storage(format!("failed creating database directory: {err}"))
                        })?;
                        PinnedDbSource::pin_or_create(database_path)?
                    }
                    result => result?,
                }
            } else {
                PinnedDbSource::pin(database_path)?
            };
            Some(Arc::new(PinnedWriter::acquire(pinned)?))
        };
        let canonical_db = lease.as_ref().map(|lease| lease.source.path.clone());
        let database_file_identity = lease.as_ref().map(|lease| lease.source.file_id);

        let (pool, disk_pin) = if in_memory {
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
            let (pool, pin) =
                open_verified_disk_pool(canonical_db.as_deref().expect("pinned DB path"), lease)
                    .await?;
            (pool, Some(pin))
        };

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
            let backup_base = canonical_db.as_deref().unwrap_or(database_path);
            let backup_path = backup_base.with_extension(format!(
                "v{current_ver}.pre-migration-{}.bak.sqlite",
                Utc::now().timestamp_millis()
            ));
            vacuum_into(&pool, &backup_path, true).await?;
        }

        // Apply only migrations newer than `current_ver`. Each migration's DDL AND its
        // `schema_version` update execute inside ONE explicit SQLite transaction so a crash
        // or statement failure can NEVER leave half-applied DDL (P0-02).
        for migration in MIGRATIONS {
            if migration.version > current_ver {
                if matches!(migration.version, 5 | 20) {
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

        let daemon_epoch = if run_daemon_startup {
            verify_schema_and_advance_epoch(&pool).await?
        } else {
            read_existing_daemon_epoch(&pool).await?
        };

        let store = Self {
            pool,
            disk_pin,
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

    pub fn database_file_identity(&self) -> Option<crate::artifact_fs::FileIdentity> {
        self.database_file_identity
    }

    /// Performs a WAL-aware online atomic backup using bound `VACUUM INTO ?` (G9).
    pub async fn backup_online_to(&self, destination: &Path) -> CoreResult<()> {
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                CoreError::Storage(format!("failed to create backup directory: {e}"))
            })?;
        }
        vacuum_into(&self.pool, destination, self.disk_pin.is_some()).await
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
                 VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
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
        if let Some(pin) = &self.disk_pin {
            pin.lock().unwrap_or_else(|err| err.into_inner()).take();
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
        .map_err(|e| {
            CoreError::Storage(format!(
                "failed disabling foreign_keys for table rebuild: {e}"
            ))
        })?;

    let result: CoreResult<()> = async {
        let mut tx = conn.begin().await.map_err(|e| {
            CoreError::Storage(format!("failed starting table rebuild migration tx: {e}"))
        })?;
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

async fn vacuum_into(pool: &SqlitePool, dest: &Path, guarded: bool) -> CoreResult<()> {
    let backup = if guarded {
        let pinned = PinnedDbSource::pin_or_create(dest)?;
        Some(vfs::GuardedVfs::register(
            &pinned,
            vfs::VfsMode::Writer,
            None,
        )?)
    } else {
        None
    };
    let dest = backup.as_ref().map_or(dest, |guard| guard.path());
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

async fn open_verified_disk_pool(
    open_path: &Path,
    writer: Arc<PinnedWriter>,
) -> CoreResult<(SqlitePool, DiskPoolPin)> {
    if open_path != writer.source.path {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "SQLite open path does not match the pinned database",
        ));
    }
    let guard = vfs::GuardedVfs::register(
        &writer.source,
        vfs::VfsMode::Writer,
        Some(Arc::clone(&writer.lease)),
    )?;
    let connect_options = guard.options().foreign_keys(false);
    let pin = Arc::new(Mutex::new(Some(guard)));
    let pool_pin = Arc::clone(&pin);

    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .test_before_acquire(true)
        .after_connect(move |conn, _meta| {
            let pool_pin = Arc::clone(&pool_pin);
            Box::pin(async move {
                // Keep the path registered even when callers retain only the pool.
                // Each native pager also holds its own pin until xClose.
                let _pool_pin = pool_pin;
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
    Ok((pool, pin))
}

#[cfg(test)]
mod history_tests;
#[cfg(test)]
mod usage_accounting_tests;

#[cfg(test)]
mod vfs_guard_tests {
    use super::*;
    use sqlx::Connection;

    #[tokio::test]
    async fn migration_29_repairs_duplicate_leads_and_backs_up_old_roster() {
        let dir = std::env::temp_dir().join(format!("acr-be15-migrate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        let store = SqliteStore::open(&db, false).await.unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let mut tx = store.pool().begin().await.unwrap();
        sqlx::raw_sql(
            "DROP INDEX idx_causal_roots_origin;
             ALTER TABLE causal_roots DROP COLUMN origin_root_id;
             ALTER TABLE projects DROP COLUMN no_worktrees;
             ALTER TABLE projects DROP COLUMN default_approval_mode;
             DROP TRIGGER trg_project_active_agent_cap_insert;
             DROP TRIGGER trg_project_active_agent_cap_update;
             DROP INDEX idx_active_seats_by_project;
             DROP INDEX idx_unique_active_lead_per_family_project;
             UPDATE projects SET allow_multiple_seats_per_family = 0;
             INSERT INTO seat_instances
                (seat_id, project_id, preset_id, display_name, harness, canonical_model_family,
                 model_slug, seat_role, lifecycle_state, approval_mode, autonomy_mode)
             SELECT 'duplicate-claude', project_id, preset_id, display_name, harness,
                canonical_model_family, model_slug, seat_role, lifecycle_state, approval_mode,
                autonomy_mode FROM seat_instances WHERE seat_id = 'seat-claude-lead';",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        persist_schema_version_tx(&mut tx, 28).await.unwrap();
        tx.commit().await.unwrap();
        store.close().await;
        drop(store);

        let store = SqliteStore::open_for_maintenance(&db).await.unwrap();
        let roles: Vec<(String, String)> = sqlx::query_as(
            "SELECT seat_id, seat_role FROM seat_instances
             WHERE canonical_model_family = 'claude' ORDER BY rowid",
        )
        .fetch_all(store.pool())
        .await
        .unwrap();
        assert_eq!(
            roles,
            vec![
                ("seat-claude-lead".into(), "lead".into()),
                ("duplicate-claude".into(), "worker".into()),
            ]
        );
        let flag: bool = sqlx::query_scalar("SELECT allow_multiple_seats_per_family FROM projects")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert!(flag);
        let project = store
            .get_project(&"proj-starter-guild".into())
            .await
            .unwrap();
        assert_eq!(project.default_approval_mode, None);
        let invalid_mode = sqlx::query("UPDATE projects SET default_approval_mode = 'unsupported'")
            .execute(store.pool())
            .await;
        assert!(invalid_mode.is_err());
        assert!(std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry
                .file_name()
                .to_string_lossy()
                .contains("v28.pre-migration")));
        store.close().await;
    }

    #[tokio::test]
    async fn migrations_22_and_23_preserve_current_data_and_update_settings_storage() {
        let dir = std::env::temp_dir().join(format!("acr-be8-migrate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        let store = SqliteStore::open(&db, false).await.unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let mut tx = store.pool().begin().await.unwrap();
        let table_name = "CREATE TABLE IF NOT EXISTS standing_grants";
        let (_, definition) = crate::store::MIGRATION_0001_INIT_SQL
            .split_once(table_name)
            .unwrap();
        sqlx::raw_sql(&format!("{table_name}{definition}"))
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO standing_grants (grant_id, project_id, canonical_workspace_path,
                command_pattern, created_at, created_at_ms, expires_at, expires_at_ms)
             VALUES ('old', 'proj-starter-guild', 'work', 'git status', '2026-01-01', 0, '2099-01-01', 4102444800000)",
        ).execute(&mut *tx).await.unwrap();
        for (provider, bucket) in [
            ("openai-codex", "by_id:codex:primary"),
            ("openai-codex", "five_hour"),
            ("other", "by_id:mine"),
        ] {
            sqlx::query(
                "INSERT INTO account_quotas (provider, account_id, limit_bucket, source, observed_at, observed_at_ms, confidence)
                 VALUES (?, 'local', ?, 'fixture', '2026-01-01', 0, 'authoritative')",
            ).bind(provider).bind(bucket).execute(&mut *tx).await.unwrap();
        }
        sqlx::query("ALTER TABLE projects RENAME COLUMN project_settings_accepted TO codex_settings_accepted")
            .execute(&mut *tx).await.unwrap();
        let fingerprint = serde_json::json!({".codex/config.toml": "fixture-hash"}).to_string();
        sqlx::query(
            "UPDATE projects SET codex_settings_accepted = ? WHERE id = 'proj-starter-guild'",
        )
        .bind(&fingerprint)
        .execute(&mut *tx)
        .await
        .unwrap();
        let old_receipt = serde_json::json!([
            "codex_project_settings_changed",
            "proj-starter-guild",
            "",
            "fixture"
        ])
        .to_string();
        sqlx::query("INSERT INTO seat_notice_receipts VALUES (?, 123)")
            .bind(old_receipt)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::raw_sql(
            "DROP INDEX idx_causal_roots_origin;
             ALTER TABLE causal_roots DROP COLUMN origin_root_id;
             ALTER TABLE projects DROP COLUMN no_worktrees;
             ALTER TABLE projects DROP COLUMN default_approval_mode;
             DROP TRIGGER trg_project_active_agent_cap_insert;
             DROP TRIGGER trg_project_active_agent_cap_update;
             DROP INDEX idx_active_seats_by_project;
             DROP INDEX idx_unique_active_lead_per_family_project;
             DROP TABLE turn_file_changes;
             DROP TABLE seat_cli_catalogs;
             DROP TABLE claude_rewind_resume;
             DROP INDEX operations_review_order;
             ALTER TABLE operations DROP COLUMN rewound_at;
             ALTER TABLE operations DROP COLUMN rewound_conversation;
             ALTER TABLE operations DROP COLUMN checkpoint_uuid;
             DROP TABLE project_action_runs;
             DROP TABLE project_actions;
             ALTER TABLE operations DROP COLUMN steered_into_operation_id;
             DROP TABLE operation_attachments;
             DROP TABLE prompt_attachments;
             DROP TABLE prompt_attachment_blobs;
             ALTER TABLE operations DROP COLUMN admission_attachments;
             DROP INDEX messages_search_order;
             DROP INDEX activity_turn_search_order;
             DROP INDEX whiteboard_search_order;
             DROP INDEX quests_search_order;
             DROP INDEX inbox_search_order;
             DROP INDEX operations_prompt_queue;
             ALTER TABLE operations DROP COLUMN queue_revision;
             ALTER TABLE operations DROP COLUMN queue_priority;
             ALTER TABLE operations DROP COLUMN queue_claimed_epoch;
             ALTER TABLE operations DROP COLUMN admission_queue_position;
             ALTER TABLE operations DROP COLUMN stop_request_id;
             ALTER TABLE projects DROP COLUMN file_search_path;
             ALTER TABLE projects DROP COLUMN file_search_identity;",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        persist_schema_version_tx(&mut tx, 21).await.unwrap();
        tx.commit().await.unwrap();
        store.close().await;
        drop(store);

        let store = SqliteStore::open_for_maintenance(&db).await.unwrap();
        assert_eq!(
            read_existing_schema_version(store.pool()).await.unwrap(),
            Some(SCHEMA_VERSION)
        );
        let accepted: String = sqlx::query_scalar(
            "SELECT project_settings_accepted FROM projects WHERE id = 'proj-starter-guild'",
        )
        .fetch_one(store.pool())
        .await
        .unwrap();
        assert_eq!(accepted, fingerprint);
        let receipt: (String, i64) =
            sqlx::query_as("SELECT receipt_key, recorded_at_ms FROM seat_notice_receipts")
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(
            receipt,
            (
                serde_json::json!([
                    "project_settings_changed",
                    "proj-starter-guild",
                    "",
                    "fixture"
                ])
                .to_string(),
                123
            )
        );
        let buckets: Vec<(String, String)> = sqlx::query_as(
            "SELECT provider, limit_bucket FROM account_quotas ORDER BY provider, limit_bucket",
        )
        .fetch_all(store.pool())
        .await
        .unwrap();
        assert_eq!(
            buckets,
            [
                ("openai-codex".into(), "five_hour".into()),
                ("other".into(), "by_id:mine".into())
            ]
        );
        let table: Option<String> =
            sqlx::query_scalar("SELECT name FROM sqlite_master WHERE name = 'standing_grants'")
                .fetch_optional(store.pool())
                .await
                .unwrap();
        assert!(table.is_none());
        store.close().await;
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn rejects_links_installed_after_vfs_registration() {
        let dir = std::env::temp_dir().join(format!("acr-vfs-late-link-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        let options = SqliteConnectOptions::new()
            .filename(&db)
            .create_if_missing(true);
        let mut fixture = SqliteConnection::connect_with(&options).await.unwrap();
        sqlx::raw_sql("PRAGMA journal_mode = WAL; CREATE TABLE probe (value INTEGER);")
            .execute(&mut fixture)
            .await
            .unwrap();
        fixture.close().await.unwrap();

        let target = dir.join("untouched");
        std::fs::write(&target, b"unrelated bytes").unwrap();
        let pinned = PinnedDbSource::pin(&db).unwrap();
        let guard = vfs::GuardedVfs::register(&pinned, vfs::VfsMode::Reader, None).unwrap();
        for suffix in ["-wal", "-shm"] {
            let path = append_db_suffix(&db, suffix);
            std::fs::hard_link(&target, &path).unwrap();
            // Foreign-key setup performs no pager access. A schema read reaches
            // the guarded WAL xOpen or xShmMap after registration has finished.
            let result = SqliteConnection::connect_with(&guard.options().foreign_keys(false)).await;
            if let Ok(mut conn) = result {
                let schema = sqlx::query("PRAGMA schema_version")
                    .fetch_one(&mut conn)
                    .await;
                conn.close().await.unwrap();
                assert!(schema.is_err(), "VFS accepted a late link at {suffix}");
            }
            assert_eq!(std::fs::read(&target).unwrap(), b"unrelated bytes");
            std::fs::remove_file(path).unwrap();
        }
        drop(guard);
        drop(pinned);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_independent_db_file_lease_blocks_the_dual_lease() {
        let dir = std::env::temp_dir().join(format!("acr-db-lease-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        let held = std::fs::File::create_new(&db).unwrap();
        set_writer_lock(SqliteFileHandle::from_file(&held), true).unwrap();
        let pinned = PinnedDbSource::pin(&db).unwrap();
        let err = DiskWriterLease::acquire(&pinned)
            .err()
            .expect("DB lease held");
        assert_eq!(err.to_wire_rejection().code, RejectionCode::WriterLeaseHeld);
        // A failed second lock must release the first one.
        let legacy = pinned
            .open_lease_file("guild.lock".as_ref(), false)
            .unwrap();
        legacy.try_lock().unwrap();
        drop(legacy);
        drop(pinned);
        drop(held);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn substituted_delete_mode_db_rejected_by_after_connect_stays_strictly_delete_mode() {
        let dir = std::env::temp_dir().join(format!("acr-r7-vfs-guard-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let original_path = dir.join("original.sqlite");
        let substituted_path = dir.join("substituted.sqlite");

        // Create two distinct DELETE-mode SQLite databases.
        for p in [&original_path, &substituted_path] {
            let mut conn = sqlx::SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(p)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            let mode: String = sqlx::query_scalar("PRAGMA journal_mode = DELETE;")
                .fetch_one(&mut conn)
                .await
                .unwrap();
            assert_eq!(mode.to_ascii_lowercase(), "delete");
            sqlx::query("CREATE TABLE probe (id INTEGER PRIMARY KEY);")
                .execute(&mut conn)
                .await
                .unwrap();
            drop(conn);
        }

        let pinned = PinnedDbSource::pin(&original_path).unwrap();
        let lease = Arc::new(PinnedWriter::acquire(pinned).unwrap());

        // Attempting to open `substituted_path` when expecting `original_id` MUST fail with
        // Conflict BEFORE any `PRAGMA journal_mode = WAL` runs!
        let err = open_verified_disk_pool(&substituted_path, lease)
            .await
            .err()
            .expect("substituted database rejected");
        assert_eq!(err.to_wire_rejection().code, RejectionCode::Conflict);

        // Confirm `substituted_path` is STILL strictly in DELETE mode and no `-wal`/`-shm` appeared!
        assert!(
            !append_db_suffix(&substituted_path, "-wal").exists(),
            "rejected substituted DB must not acquire a -wal sidecar"
        );
        assert!(
            !append_db_suffix(&substituted_path, "-shm").exists(),
            "rejected substituted DB must not acquire a -shm sidecar"
        );
        let mut inspect = sqlx::SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(&substituted_path)
                .read_only(true),
        )
        .await
        .unwrap();
        let mode_after: String = sqlx::query_scalar("PRAGMA journal_mode;")
            .fetch_one(&mut inspect)
            .await
            .unwrap();
        assert_eq!(
            mode_after.to_ascii_lowercase(),
            "delete",
            "substituted DELETE-mode DB must remain unmodified in DELETE journal mode"
        );
        drop(inspect);
        let _ = std::fs::remove_dir_all(dir);
    }
}
