//! Single-writer SQLite WAL authoritative store (§5.3, G9, P0-02).

pub mod activity;
pub mod approvals;
pub mod causal;
pub mod devices;
pub mod diagnostics;
pub mod ledgers;
pub mod operations;
pub mod seats;
pub mod whiteboard;
pub mod world;

pub use seats::{OsReapMechanism, SeatWorkspaceLookup, VerifiedProcessTreeDeath};

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{Executor, Row, SqlitePool};

use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{DaemonEpoch, MAX_SAFE_JS_INT};
use crate::settings::StarterCampusSeed;
use crate::store::{MIGRATIONS, SCHEMA_VERSION};

fn append_db_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut raw = std::ffi::OsString::from(path.as_os_str());
    raw.push(suffix);
    PathBuf::from(raw)
}

pub(crate) async fn read_sqlite_main_file_path(
    conn: &mut sqlx::SqliteConnection,
) -> CoreResult<PathBuf> {
    let rows = sqlx::query("PRAGMA database_list")
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| CoreError::Storage(format!("PRAGMA database_list failed: {err}")))?;
    for row in rows {
        let name: String = row
            .try_get("name")
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        if name == "main" {
            let file: String = row
                .try_get("file")
                .map_err(|err| CoreError::Storage(err.to_string()))?;
            if file.is_empty() {
                return Err(CoreError::Storage(
                    "SQLite main database has empty backing path".into(),
                ));
            }
            return Ok(PathBuf::from(file));
        }
    }
    Err(CoreError::Storage(
        "SQLite PRAGMA database_list missing main database".into(),
    ))
}

async fn try_sqlite_main_vfs_file_identity(
    conn: &mut sqlx::SqliteConnection,
) -> CoreResult<Option<crate::artifact_fs::FileIdentity>> {
    let mut locked = conn
        .lock_handle()
        .await
        .map_err(|err| CoreError::Storage(format!("failed locking SQLite raw handle: {err}")))?;
    let db_ptr = locked.as_raw_handle().as_ptr().cast::<std::ffi::c_void>();

    extern "C" {
        fn sqlite3_file_control(
            db: *mut std::ffi::c_void,
            z_db_name: *const std::ffi::c_char,
            op: std::ffi::c_int,
            p_arg: *mut std::ffi::c_void,
        ) -> std::ffi::c_int;
        #[cfg(unix)]
        fn sqlite3_free(ptr: *mut std::ffi::c_void);
    }
    const SQLITE_OK: std::ffi::c_int = 0;
    const SQLITE_NOTFOUND: std::ffi::c_int = 12;

    #[cfg(windows)]
    {
        const SQLITE_FCNTL_WIN32_GET_HANDLE: std::ffi::c_int = 29;
        let mut raw_handle: *mut std::ffi::c_void = std::ptr::null_mut();
        let rc = unsafe {
            sqlite3_file_control(
                db_ptr,
                c"main".as_ptr(),
                SQLITE_FCNTL_WIN32_GET_HANDLE,
                (&mut raw_handle as *mut *mut std::ffi::c_void).cast(),
            )
        };
        if rc == SQLITE_NOTFOUND || (rc == SQLITE_OK && raw_handle.is_null()) {
            return Ok(None);
        }
        if rc != SQLITE_OK {
            return Err(CoreError::Storage(format!(
                "sqlite3_file_control(WIN32_GET_HANDLE) failed (rc={rc})"
            )));
        }
        crate::artifact_fs::file_identity_from_raw_handle(raw_handle)
            .map(Some)
            .map_err(|err| {
                CoreError::Storage(format!(
                    "failed reading SQLite main VFS handle identity: {err}"
                ))
            })
    }

    #[cfg(unix)]
    {
        const SQLITE_FCNTL_FILE_POINTER: std::ffi::c_int = 7;
        const SQLITE_FCNTL_VFSNAME: std::ffi::c_int = 12;

        let mut vfs_name_ptr: *mut std::ffi::c_char = std::ptr::null_mut();
        let rc_vfs = unsafe {
            sqlite3_file_control(
                db_ptr,
                c"main".as_ptr(),
                SQLITE_FCNTL_VFSNAME,
                (&mut vfs_name_ptr as *mut *mut std::ffi::c_char).cast(),
            )
        };
        if rc_vfs == SQLITE_NOTFOUND {
            return Ok(None);
        }
        if rc_vfs != SQLITE_OK || vfs_name_ptr.is_null() {
            return Err(CoreError::Storage(format!(
                "sqlite3_file_control(VFSNAME) failed (rc={rc_vfs})"
            )));
        }
        let vfs_name = unsafe {
            let s = std::ffi::CStr::from_ptr(vfs_name_ptr)
                .to_string_lossy()
                .into_owned();
            sqlite3_free(vfs_name_ptr.cast());
            s
        };
        let is_builtin_unix_vfs = matches!(
            vfs_name.as_str(),
            "unix" | "unix-dotfile" | "unix-excl" | "unix-none" | "unix-namedsem"
        );
        if !is_builtin_unix_vfs {
            return Err(CoreError::Storage(format!(
                "refusing unrecognized SQLite VFS `{vfs_name}` during main handle identity check"
            )));
        }

        // Exact prefix layout of SQLite's built-in `struct unixFile` (`sqlite3.c`):
        //   const sqlite3_io_methods *pMethod;
        //   sqlite3_vfs *pVfs;
        //   unixInodeInfo *pInode;
        //   int h;
        #[repr(C)]
        struct SqliteUnixFilePrefix {
            p_method: *const std::ffi::c_void,
            p_vfs: *const std::ffi::c_void,
            p_inode: *const std::ffi::c_void,
            h: libc::c_int,
        }
        let mut file_ptr: *mut SqliteUnixFilePrefix = std::ptr::null_mut();
        let rc_fp = unsafe {
            sqlite3_file_control(
                db_ptr,
                c"main".as_ptr(),
                SQLITE_FCNTL_FILE_POINTER,
                (&mut file_ptr as *mut *mut SqliteUnixFilePrefix).cast(),
            )
        };
        if rc_fp == SQLITE_NOTFOUND || (rc_fp == SQLITE_OK && file_ptr.is_null()) {
            return Ok(None);
        }
        if rc_fp != SQLITE_OK {
            return Err(CoreError::Storage(format!(
                "sqlite3_file_control(FILE_POINTER) failed (rc={rc_fp})"
            )));
        }
        let fd = unsafe { (*file_ptr).h };
        if fd < 0 {
            return Ok(None);
        }
        crate::artifact_fs::file_identity_from_raw_fd(fd)
            .map(Some)
            .map_err(|err| {
                CoreError::Storage(format!("failed reading SQLite main VFS fd identity: {err}"))
            })
    }
}

/// Reads the OS `FileIdentity` directly from SQLite's own open `main` VFS file handle/fd via
/// `sqlite3_file_control` BEFORE issuing any pager queries (only falling back to a read-only
/// `PRAGMA schema_version` probe if SQLite has not lazily opened the backing file yet).
pub(crate) async fn sqlite_main_vfs_file_identity(
    conn: &mut sqlx::SqliteConnection,
) -> CoreResult<crate::artifact_fs::FileIdentity> {
    if let Some(id) = try_sqlite_main_vfs_file_identity(conn).await? {
        return Ok(id);
    }
    // Backing file was not lazily opened yet: trigger a strictly read-only schema probe and re-check.
    let _: i64 = sqlx::query_scalar("PRAGMA schema_version")
        .fetch_one(&mut *conn)
        .await
        .map_err(|err| CoreError::Storage(format!("PRAGMA schema_version failed: {err}")))?;
    try_sqlite_main_vfs_file_identity(conn)
        .await?
        .ok_or_else(|| {
            CoreError::Storage(
                "SQLite main VFS handle unavailable after read-only pager initialization".into(),
            )
        })
}

pub(crate) fn refresh_protected_sidecar_identities(
    pinned: &crate::artifact_fs::PinnedDbSource,
    protected: &mut Vec<crate::artifact_fs::ProtectedExportTarget>,
) -> CoreResult<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut name = pinned.file_name.clone();
        name.push(suffix);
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
) -> CoreResult<(
    sqlx::SqliteConnection,
    crate::artifact_fs::PinnedDbSource,
    Vec<crate::artifact_fs::ProtectedExportTarget>,
    PathBuf,
)> {
    use sqlx::Connection;

    let canonical = resolve_existing_canonical_db_path(path)?;
    // Pin DB file + parent directory BEFORE SQLite opens the path so the DB/directory cannot be
    // swapped mid-open on Windows and VFS handle identity is strictly verified post-open on all OSes.
    let pinned = crate::artifact_fs::PinnedDbSource::pin(&canonical)?;
    let mut protected_paths = vec![
        canonical.clone(),
        append_db_suffix(&canonical, "-wal"),
        append_db_suffix(&canonical, "-shm"),
        append_db_suffix(&canonical, "-journal"),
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
        for suffix in ["-wal", "-shm", "-journal"] {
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

    let mut conn = sqlx::SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(&canonical)
            .read_only(true),
    )
    .await
    .map_err(|err| CoreError::Storage(format!("failed opening SQLite read-only: {err}")))?;

    // Verify the ACTUAL OS handle/fd opened by SQLite's `main` VFS pager matches `pinned.file_id`
    // (closes any pathname swap between `PinnedDbSource::pin` and SQLite's open without re-statting paths).
    let vfs_file_id = sqlite_main_vfs_file_identity(&mut conn).await?;
    if vfs_file_id != pinned.file_id {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "SQLite main VFS handle identity does not match pinned source database",
        ));
    }
    let opened_main = read_sqlite_main_file_path(&mut conn).await?;
    let opened_parent = opened_main
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let opened_parent_id =
        crate::artifact_fs::file_identity_of_path(opened_parent).map_err(|err| {
            CoreError::Storage(format!(
                "failed verifying opened SQLite parent identity `{}`: {err}",
                opened_parent.display()
            ))
        })?;
    if opened_parent_id != Some(pinned.parent_id) {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "SQLite parent directory changed while opening read-only connection",
        ));
    }
    refresh_protected_sidecar_identities(&pinned, &mut protected)?;
    Ok((conn, pinned, protected, opened_main))
}

pub(crate) async fn connect_read_only(path: &Path) -> CoreResult<sqlx::SqliteConnection> {
    let (conn, _pinned, _protected, _opened_main) = connect_read_only_pinned(path).await?;
    Ok(conn)
}

/// Resolves an EXISTING SQLite database path to its canonical on-disk path (failing closed on
/// missing files, dangling symlinks, loops, permission errors, or directories) WITHOUT creating
/// any parent directories. Used by read-only `export`, `doctor`, and IPC DB-identity matching.
pub fn resolve_existing_canonical_db_path(database_path: &Path) -> CoreResult<PathBuf> {
    std::fs::symlink_metadata(database_path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            CoreError::NotFound(format!("database `{}`", database_path.display()))
        } else {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "failed inspecting database path `{}`: {err}",
                    database_path.display()
                ),
            )
        }
    })?;
    let canonical = database_path.canonicalize().map_err(|err| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "refusing dangling or unresolvable database path `{}`: {err}",
                database_path.display()
            ),
        )
    })?;
    let meta = std::fs::metadata(&canonical).map_err(|err| {
        CoreError::Storage(format!(
            "failed stating canonical database `{}`: {err}",
            canonical.display()
        ))
    })?;
    if !meta.is_file() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "database path `{}` is not a regular file",
                canonical.display()
            ),
        ));
    }
    Ok(canonical)
}

/// Resolves a writer SQLite database path to its canonical on-disk identity so daemon startup
/// and offline CLI maintenance ALWAYS derive the exact same `.lock` path and SQLite target path.
/// Fails closed on dangling symlinks, lookup/permission/loop errors, directories, and multiply
/// hard-linked database files (`nlink > 1`) that could split writer locks or WAL sidecars.
pub fn resolve_canonical_db_path(database_path: &Path) -> CoreResult<PathBuf> {
    match std::fs::symlink_metadata(database_path) {
        Ok(_) => {
            let canonical = resolve_existing_canonical_db_path(database_path)?;
            let links = crate::artifact_fs::file_link_count(&canonical).map_err(|err| {
                CoreError::Storage(format!(
                    "failed checking link count for database `{}`: {err}",
                    canonical.display()
                ))
            })?;
            if links > 1 {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "refusing to open multiply hard-linked SQLite database `{}` (link count {links})",
                        canonical.display()
                    ),
                ));
            }
            Ok(canonical)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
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
            std::fs::create_dir_all(parent).map_err(|e| {
                CoreError::Storage(format!("failed to create database directory: {e}"))
            })?;
            let canonical_parent = parent.canonicalize().map_err(|e| {
                CoreError::Storage(format!("failed to canonicalize database directory: {e}"))
            })?;
            Ok(canonical_parent.join(file_name))
        }
        Err(err) => Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "failed inspecting database path `{}`: {err}",
                database_path.display()
            ),
        )),
    }
}

/// Derives the canonical singleton `.lock` file path for `database_path`.
pub fn resolve_db_lock_path(database_path: &Path) -> CoreResult<PathBuf> {
    Ok(resolve_canonical_db_path(database_path)?.with_extension("lock"))
}

/// Single-writer SQLite WAL repository owning all durable Guild state.
/// Holds an exclusive OS file lock (`<db>.lock`) for on-disk databases so two daemon
/// processes can never concurrently open the same DB or advance `daemon_epoch` (B1).
#[derive(Clone)]
pub struct SqliteStore {
    pool: SqlitePool,
    daemon_epoch: DaemonEpoch,
    canonical_database_path: Option<PathBuf>,
    database_file_identity: Option<crate::artifact_fs::FileIdentity>,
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
        let (canonical_db, singleton_lock) = if !in_memory {
            if !run_daemon_startup {
                // Offline maintenance requires an existing database and must never create a new one.
                let _ = resolve_existing_canonical_db_path(database_path)?;
            }
            let canonical_db = resolve_canonical_db_path(database_path)?;
            let lock_path = canonical_db.with_extension("lock");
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
            (Some(canonical_db), Some(file))
        } else {
            (None, None)
        };

        let pre_open_file_id = if let Some(ref cdb) = canonical_db {
            match std::fs::symlink_metadata(cdb) {
                Ok(_) => Some(crate::artifact_fs::file_identity_no_follow(cdb)?),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => {
                    return Err(CoreError::Storage(format!(
                        "failed inspecting database identity before open: {e}"
                    )));
                }
            }
        } else {
            None
        };

        let expected_db_id =
            Arc::new(std::sync::OnceLock::<crate::artifact_fs::FileIdentity>::new());
        if let Some(id) = pre_open_file_id {
            let _ = expected_db_id.set(id);
        }

        let pool = if in_memory {
            let connect_options = SqliteConnectOptions::from_str("sqlite::memory:")
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .foreign_keys(true);
            // Disable `test_before_acquire` on single-connection in-memory pools so SQLx's 30s
            // acquire timeout can never discard the sole in-memory database mid-ping (R16 P2 #3).
            SqlitePoolOptions::new()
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
                .map_err(|e| CoreError::Storage(format!("failed to open SQLite database: {e}")))?
        } else {
            let open_path = canonical_db.as_deref().unwrap_or(database_path);
            open_verified_disk_pool(open_path, run_daemon_startup, Arc::clone(&expected_db_id))
                .await?
        };

        let database_file_identity = if !in_memory {
            let bound = expected_db_id.get().copied().ok_or_else(|| {
                CoreError::Storage(
                    "SQLite main VFS handle identity was not bound during connection open".into(),
                )
            })?;
            Some(bound)
        } else {
            None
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

        let daemon_epoch = if run_daemon_startup {
            verify_schema_and_advance_epoch(&pool).await?
        } else {
            read_existing_daemon_epoch(&pool).await?
        };

        let store = Self {
            pool,
            daemon_epoch,
            canonical_database_path: canonical_db,
            database_file_identity,
            startup_write_gate: Arc::new(tokio::sync::Semaphore::new(1)),
            _singleton_lock: Arc::new(singleton_lock),
        };
        if run_daemon_startup {
            // Crash recovery: expire stale prior-epoch approvals and move in-flight ops to Indeterminate.
            store.expire_approvals_before_epoch(daemon_epoch).await?;
            store
                .mark_prior_epoch_ops_indeterminate(daemon_epoch)
                .await?;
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

pub(crate) async fn open_verified_disk_pool(
    open_path: &Path,
    create_if_missing: bool,
    expected_db_id: Arc<std::sync::OnceLock<crate::artifact_fs::FileIdentity>>,
) -> CoreResult<SqlitePool> {
    use std::sync::atomic::{AtomicBool, Ordering};

    // Do NOT set `journal_mode(Wal)` or `synchronous(...)` on `SqliteConnectOptions` so SQLx
    // NEVER executes write-capable PRAGMAs before `after_connect` verifies SQLite's actual main
    // VFS handle identity. Start strictly in `query_only = ON`!
    let connect_options = SqliteConnectOptions::new()
        .filename(open_path)
        .create_if_missing(create_if_missing)
        .foreign_keys(true)
        .pragma("query_only", "ON");

    // Single serialized writer connection with per-connection VFS handle-identity verification
    // BEFORE enabling writes/WAL (P1-10, R6/R7 P1-1): applies to BOTH initial open AND any
    // future pool reconnect so a substituted DELETE-mode DB is rejected without modifying a byte!
    let expected_for_hook = Arc::clone(&expected_db_id);
    let mismatch_flag = Arc::new(AtomicBool::new(false));
    let mismatch_flag_hook = Arc::clone(&mismatch_flag);
    let mismatch_notify = Arc::new(tokio::sync::Notify::new());
    let mismatch_notify_hook = Arc::clone(&mismatch_notify);

    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .test_before_acquire(true)
        .after_connect(move |conn, _meta| {
            let expected = Arc::clone(&expected_for_hook);
            let flag = Arc::clone(&mismatch_flag_hook);
            let notify = Arc::clone(&mismatch_notify_hook);
            Box::pin(async move {
                conn.execute("PRAGMA query_only = ON;").await?;
                let actual_id = sqlite_main_vfs_file_identity(conn)
                    .await
                    .map_err(|err| sqlx::Error::Protocol(err.to_string()))?;
                let bound_id = *expected.get_or_init(|| actual_id);
                if actual_id != bound_id {
                    flag.store(true, Ordering::SeqCst);
                    notify.notify_one();
                    return Err(sqlx::Error::Protocol(
                        "SQLite database VFS handle identity changed across open/reconnect".into(),
                    ));
                }
                conn.execute("PRAGMA query_only = OFF;").await?;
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
        .connect_lazy_with(connect_options);

    // Eagerly acquire the initial connection and abort immediately on VFS mismatch instead of
    // letting SQLx's pool retry loop stall until `acquire_timeout` (30s).
    let init_res = tokio::select! {
        biased;
        _ = mismatch_notify.notified() => {
            pool.close().await;
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "SQLite database VFS handle identity changed across open/reconnect",
            ));
        }
        conn_res = pool.acquire() => conn_res,
    };
    if mismatch_flag.load(Ordering::SeqCst) {
        pool.close().await;
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "SQLite database VFS handle identity changed across open/reconnect",
        ));
    }
    let conn =
        init_res.map_err(|e| CoreError::Storage(format!("failed to open SQLite database: {e}")))?;
    drop(conn);
    Ok(pool)
}

#[cfg(test)]
mod vfs_guard_tests {
    use super::*;
    use sqlx::Connection;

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

        let original_id = crate::artifact_fs::file_identity_no_follow(&original_path).unwrap();
        let expected = Arc::new(std::sync::OnceLock::new());
        expected.set(original_id).unwrap();

        // Attempting to open `substituted_path` when expecting `original_id` MUST fail with
        // Conflict BEFORE any `PRAGMA journal_mode = WAL` runs!
        let err = open_verified_disk_pool(&substituted_path, false, expected)
            .await
            .unwrap_err();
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
