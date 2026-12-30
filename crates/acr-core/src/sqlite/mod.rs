//! Single-writer SQLite WAL authoritative store (§5.3, G9, P0-02).

/// True when causal root `$c` and its cross-project origin root (if any) are both unstopped.
macro_rules! chain_not_stopped_sql {
    ($c:literal) => {
        concat!(
            $c,
            ".stopped_at_ms IS NULL AND NOT EXISTS (\
                SELECT 1 FROM causal_roots _origin \
                WHERE _origin.root_id = ",
            $c,
            ".origin_root_id AND _origin.stopped_at_ms IS NOT NULL\
            )"
        )
    };
}

/// True when a turn in chain `c` may still continue by itself for seat `s` of project `p`.
macro_rules! quota_resume_allowed_sql {
    () => {
        concat!(
            chain_not_stopped_sql!("c"),
            " AND s.lifecycle_state = 'active' AND p.orphaned_at IS NULL"
        )
    };
}

/// True when inbox row `$i` (linked to target root `$c`) is not stopped on its own root,
/// on its origin root, or on a cross-project sender's root in the same chain family.
macro_rules! inbox_item_not_stopped_sql {
    ($i:literal, $c:literal) => {
        concat!(
            chain_not_stopped_sql!($c),
            " AND (",
            $i,
            ".from_seat_id IS NULL OR NOT EXISTS (\
                SELECT 1 FROM seat_instances _snd \
                JOIN causal_roots _sc ON _sc.project_id = _snd.project_id \
                  AND (_sc.root_id = COALESCE(",
            $c,
            ".origin_root_id, ",
            $c,
            ".root_id) OR _sc.origin_root_id = COALESCE(",
            $c,
            ".origin_root_id, ",
            $c,
            ".root_id)) \
                WHERE _snd.seat_id = ",
            $i,
            ".from_seat_id AND _snd.project_id != ",
            $c,
            ".project_id AND _sc.stopped_at_ms IS NOT NULL\
            ))"
        )
    };
}

/// True when root `$root_expr` has an inbox item delivered (`woke`/`steered`/`in_next_turn`) into
/// an active (`dispatching`/`accepted`/`cancelling`) operation (even before `turns` increments).
macro_rules! root_delivered_running_sql {
    ($root_expr:literal) => {
        concat!(
            "EXISTS (\
                SELECT 1 FROM agent_inbox _ri \
                JOIN operations _ro ON _ro.op_id = _ri.delivered_op_id \
                WHERE _ri.root_id = ",
            $root_expr,
            " AND _ri.state IN ('woke', 'steered', 'in_next_turn') \
              AND _ro.state IN ('dispatching', 'accepted', 'cancelling')\
            )"
        )
    };
}

/// True when root `$root_expr` has an active (`dispatching`/`accepted`/`cancelling`) operation
/// either directly on that root or via a delivered (`woke`/`steered`/`in_next_turn`) inbox item.
macro_rules! root_running_sql {
    ($root_expr:literal) => {
        concat!(
            "(EXISTS (\
                SELECT 1 FROM operations _ro \
                WHERE _ro.root_causal_id = ",
            $root_expr,
            " AND _ro.state IN ('dispatching', 'accepted', 'cancelling')\
            ) OR ",
            root_delivered_running_sql!($root_expr),
            ")"
        )
    };
}

/// True when any unstopped cross-project bridge root of `$origin_expr` is currently running
/// (either directly or merged into another running operation via `delivered_op_id`).
macro_rules! bridge_running_sql {
    ($origin_expr:literal) => {
        concat!(
            "EXISTS (\
                SELECT 1 FROM causal_roots _br \
                WHERE _br.origin_root_id = ",
            $origin_expr,
            " AND ",
            chain_not_stopped_sql!("_br"),
            " AND ",
            root_running_sql!("_br.root_id"),
            ")"
        )
    };
}

/// True when any unstopped cross-project bridge root of `$origin_expr` has an eligible pending
/// inbox item (strictly excluding `next_turn`-parked or stopped items).
macro_rules! bridge_waiting_sql {
    ($origin_expr:literal) => {
        concat!(
            "EXISTS (\
                SELECT 1 FROM causal_roots _bw \
                JOIN agent_inbox _bwi ON _bwi.root_id = _bw.root_id \
                WHERE _bw.origin_root_id = ",
            $origin_expr,
            " AND ",
            chain_not_stopped_sql!("_bw"),
            " AND _bwi.state = 'pending' \
              AND _bwi.wait_reason != 'next_turn' \
              AND ",
            inbox_item_not_stopped_sql!("_bwi", "_bw"),
            ")"
        )
    };
}

pub mod activity;
pub mod approvals;
pub mod btw;
pub mod causal;
pub mod chat;
pub mod coins;
pub mod devices;
pub mod diagnostics;
mod history;
pub mod inbox;
pub mod ledgers;
pub mod mailbox;
mod management;
pub mod operations;
pub mod personas;
pub mod project_actions;
pub mod prompt_attachments;
pub mod prompt_queue;
pub mod quota_resume;
pub mod retention;
pub mod review;
pub mod room_events;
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
use uuid::Uuid;

use crate::artifact_fs::{
    file_identity_no_follow, is_symlink_or_reparse, reject_symlink_or_reparse_ancestors,
    FileIdentity,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{DaemonEpoch, MAX_SAFE_JS_INT};
use crate::settings::StarterCampusSeed;
use crate::store::INITIAL_SCHEMA_SQL;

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
    lock_file: std::fs::File,
}

impl Drop for DiskWriterLease {
    fn drop(&mut self) {
        // On Unix a child forked by another thread shares this lock until it execs, so closing
        // our handle alone can leave the lock held for a moment.
        let _ = self.lock_file.unlock();
    }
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
        Ok(Self { lock_file })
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
    /// Stable, non-sensitive random UUID persisted in `daemon_meta['store_id']` identifying this
    /// SQLite database across restarts and distinguishing different data directories / hosts.
    store_id: String,
    canonical_database_path: Option<PathBuf>,
    database_file_identity: Option<FileIdentity>,
    /// Single-permit store-wide gate bounding detached deadline-aware startup writes to <= 1
    /// queued transaction across concurrent seat drains (R16 P2 #2).
    startup_write_gate: Arc<tokio::sync::Semaphore>,
}

impl SqliteStore {
    /// Opens SQLite in WAL + `synchronous = FULL` + `foreign_keys = ON` + `recursive_triggers = ON`
    /// mode (enforced on EVERY connection via `after_connect`), acquires an exclusive singleton
    /// file lock for on-disk DBs, refuses databases that need a newer app BEFORE DDL, initializes
    /// fresh databases from `MIGRATIONS`, advances `daemon_epoch` with checked safe-integer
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

        // Check existing schema state BEFORE applying any DDL (B1, P0-02).
        prepare_schema(&pool, resolved_db_path.as_deref(), MIGRATIONS, APP_VERSION).await?;

        let (daemon_epoch, store_id) = if run_daemon_startup {
            verify_schema_and_advance_epoch(&pool).await?
        } else {
            read_existing_daemon_epoch_and_store_id(&pool).await?
        };

        let store = Self {
            pool,
            disk_lease,
            daemon_epoch,
            store_id,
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

    /// Stable, non-sensitive opaque ID persisted in `daemon_meta['store_id']`.
    pub fn store_id(&self) -> &str {
        &self.store_id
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
                "INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, driver_id, canonical_model_family, avatar_family, model_slug, seat_role, lifecycle_state, role_monogram, seat_object_id, approval_mode, autonomy_mode, trust_profile, user_paused)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const MIN_APP_VERSION_KEY: &str = "min_app_version";
const DOWNGRADE_GUIDE_URL: &str =
    "https://github.com/KCFindstr/agent-connect/blob/main/docs/user-guide.md#going-back-to-an-older-version";

#[derive(Clone, Copy)]
struct MigrationStep {
    version: u32,
    name: &'static str,
    sql: &'static str,
    /// Oldest app version that can still open the database after this step.
    min_app_version: &'static str,
}

/// Numbered schema steps. A released step, including `0001_init`, never changes: add a new one.
///
/// Keep steps additive so older apps can still open the database: only new tables, new indexes,
/// and new columns that are nullable or have a default. Such a step repeats the previous
/// `min_app_version`. Older apps leave the new columns empty, so read them as optional.
///
/// Anything else is breaking (renames, removals, type changes, required columns, new rules on
/// existing tables, or giving existing values a new meaning) and must raise `min_app_version` to
/// the release that ships it. `compat_tests` checks the structure, but cannot see new meanings.
const MIGRATIONS: &[MigrationStep] = &[
    MigrationStep {
        version: 1,
        name: "0001_init",
        sql: INITIAL_SCHEMA_SQL,
        min_app_version: "0.1.0",
    },
    MigrationStep {
        version: 2,
        name: "0002_operations_seat_terminal_index",
        sql: "CREATE INDEX IF NOT EXISTS idx_operations_seat_terminal ON operations(seat_id, terminal_at_ms DESC) WHERE terminal_at_ms IS NOT NULL;",
        min_app_version: "0.1.0",
    },
    MigrationStep {
        version: 3,
        name: "0003_town_walls",
        sql: "CREATE TABLE IF NOT EXISTS town_walls (side TEXT NOT NULL CHECK (side IN ('nw', 'ne')), slot INTEGER NOT NULL, style TEXT NOT NULL, PRIMARY KEY (side, slot));
              CREATE TABLE IF NOT EXISTS town_wall_undo_log (id INTEGER PRIMARY KEY AUTOINCREMENT, description TEXT NOT NULL, inverse_request_json TEXT NOT NULL, created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL);",
        min_app_version: "0.1.0",
    },
    MigrationStep {
        version: 4,
        name: "0004_seat_avatar_family",
        sql: "ALTER TABLE seat_instances ADD COLUMN avatar_family TEXT;",
        min_app_version: "0.1.0",
    },
    // Breaking: 0.1.1 and older cannot read `harness = 'grok'`, so they must not open it.
    MigrationStep {
        version: 5,
        name: "0005_grok_harness",
        sql: "INSERT OR IGNORE INTO agent_presets (id, name, harness, canonical_model_family, model_slug, default_approval_mode, default_autonomy_mode, character_skin_id, system_prompt_override)
              VALUES ('preset-grok', 'Grok (ACP)', 'grok', 'grok', '', 'manual', 'living', 'grok', NULL);",
        min_app_version: "0.1.2",
    },
    // Breaking: drops the reward tables and adds a rule to `seat_instances`.
    MigrationStep {
        version: 6,
        name: "0006_coin_economy",
        sql: include_str!("../../migrations/0006_coin_economy.sql"),
        min_app_version: "0.1.3",
    },
    // Additive: a nullable seat column. It clears the old auto-wake sources, so an older app reads
    // auto-wake as Off.
    MigrationStep {
        version: 7,
        name: "0007_per_agent_auto_wake",
        sql: include_str!("../../migrations/0007_per_agent_auto_wake.sql"),
        min_app_version: "0.1.3",
    },
    // Additive: the agent mailbox table and two nullable notice columns on `whiteboard_posts`.
    MigrationStep {
        version: 8,
        name: "0008_agent_mailbox",
        sql: include_str!("../../migrations/0008_agent_mailbox.sql"),
        min_app_version: "0.1.3",
    },
    // Additive: a `from_user` column with a default on `whiteboard_posts` and `agent_inbox`. It
    // also clears wrong "cut" marks on old chat messages.
    MigrationStep {
        version: 9,
        name: "0009_from_user",
        sql: include_str!("../../migrations/0009_from_user.sql"),
        min_app_version: "0.1.3",
    },
    // Breaking for 0.1.3: adds `room_events` and persists `ActivityKind::RoomSpoke` (`room_spoke`)
    // in `activity_log`, which 0.1.3 rejects during strict enum deserialization.
    MigrationStep {
        version: 10,
        name: "0010_room_events",
        sql: include_str!("../../migrations/0010_room_events.sql"),
        min_app_version: "0.2.0",
    },
    // Additive: a new table. Its turns use the operation and chat kind `quota_resume`, which only
    // 0.2.0 and newer can read, and step 10 already asks for that.
    MigrationStep {
        version: 11,
        name: "0011_quota_resumes",
        sql: include_str!("../../migrations/0011_quota_resumes.sql"),
        min_app_version: "0.2.0",
    },
    // Additive: a `paused` column with a default on `quota_resumes`.
    MigrationStep {
        version: 12,
        name: "0012_quota_resume_switch",
        sql: include_str!("../../migrations/0012_quota_resume_switch.sql"),
        min_app_version: "0.2.0",
    },
    // Additive: two side tables (`whiteboard_artifact_pins`, `whiteboard_artifact_versions`)
    // leaving `whiteboard_artifacts` and its immutability trigger untouched.
    MigrationStep {
        version: 13,
        name: "0013_artifact_pins_and_versions",
        sql: include_str!("../../migrations/0013_artifact_pins_and_versions.sql"),
        min_app_version: "0.2.0",
    },
    // Additive: a `branch_created_by_app` column with default 0 on `managed_worktrees`.
    MigrationStep {
        version: 14,
        name: "0014_worktree_managed_branch",
        sql: include_str!("../../migrations/0014_worktree_managed_branch.sql"),
        min_app_version: "0.2.0",
    },
    // Additive: three new tables (`btw_chats`, `btw_entries`, `btw_attachments`) for durable
    // multi-session `/btw` side chats.
    MigrationStep {
        version: 15,
        name: "0015_btw_chats",
        sql: include_str!("../../migrations/0015_btw_chats.sql"),
        min_app_version: "0.2.0",
    },
    MigrationStep {
        version: 16,
        name: "0016_cli_policy_revision",
        sql: include_str!("../../migrations/0016_cli_policy_revision.sql"),
        min_app_version: "0.2.0",
    },
];

enum ExistingSchemaState {
    Empty,
    Version(u32),
    Corrupt(String),
}

fn migration_checksum(sql: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(sql.as_bytes());
    hex::encode(hasher.finalize())
}

async fn set_pragma_user_version_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    version: u32,
) -> CoreResult<()> {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!("PRAGMA user_version = {version};")))
        .execute(&mut **tx)
        .await
        .map_err(|e| CoreError::Storage(format!("failed updating PRAGMA user_version: {e}")))?;
    Ok(())
}

async fn read_pragma_user_version(pool: &SqlitePool) -> CoreResult<u32> {
    let raw: i64 = sqlx::query_scalar("PRAGMA user_version;")
        .fetch_one(pool)
        .await
        .map_err(|e| CoreError::Storage(format!("failed reading PRAGMA user_version: {e}")))?;
    u32::try_from(raw)
        .map_err(|_| CoreError::Storage(format!("corrupt negative/overflow PRAGMA user_version {raw}")))
}

async fn record_migration_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    version: u32,
    name: &str,
    sql: &str,
) -> CoreResult<()> {
    let now = Utc::now();
    sqlx::query(
        "INSERT OR IGNORE INTO schema_migrations (version, name, checksum, applied_at, applied_at_ms)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(i64::from(version))
    .bind(name)
    .bind(migration_checksum(sql))
    .bind(now.to_rfc3339())
    .bind(now.timestamp_millis())
    .execute(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(format!("failed recording schema migration v{version}: {e}")))?;
    Ok(())
}

async fn upsert_reconciled_migration_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    version: u32,
    name: &str,
    checksum_input: &str,
) -> CoreResult<()> {
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at, applied_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(version) DO UPDATE SET
             name = excluded.name,
             checksum = excluded.checksum,
             applied_at = excluded.applied_at,
             applied_at_ms = excluded.applied_at_ms",
    )
    .bind(i64::from(version))
    .bind(name)
    .bind(migration_checksum(checksum_input))
    .bind(now.to_rfc3339())
    .bind(now.timestamp_millis())
    .execute(&mut **tx)
    .await
    .map_err(|e| {
        CoreError::Storage(format!(
            "failed recording reconciled schema migration v{version}: {e}"
        ))
    })?;
    Ok(())
}

async fn read_existing_schema_state(
    pool: &SqlitePool,
    known_version: u32,
) -> CoreResult<ExistingSchemaState> {
    let pragma_ver = read_pragma_user_version(pool).await?;
    let user_table_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .fetch_one(pool)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    if user_table_count == 0 {
        if pragma_ver > known_version {
            return Ok(ExistingSchemaState::Version(pragma_ver));
        }
        if pragma_ver > 0 {
            return Ok(ExistingSchemaState::Corrupt(format!(
                "empty database has unexpected PRAGMA user_version={pragma_ver}"
            )));
        }
        return Ok(ExistingSchemaState::Empty);
    }

    let meta_exists: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'daemon_meta'",
    )
    .fetch_one(pool)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    if meta_exists == 0 {
        if pragma_ver > known_version {
            return Ok(ExistingSchemaState::Version(pragma_ver));
        }
        return Ok(ExistingSchemaState::Corrupt(
            "missing daemon_meta table in non-empty database".into(),
        ));
    }

    let row = sqlx::query("SELECT value FROM daemon_meta WHERE key = 'schema_version'")
        .fetch_optional(pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    let meta_ver: u32 = match row {
        Some(r) => {
            let raw: String = r
                .try_get("value")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let v: u32 = raw.parse().map_err(|_| {
                CoreError::Storage(format!("corrupt schema_version `{raw}` in daemon_meta"))
            })?;
            if v == 0 {
                return Ok(ExistingSchemaState::Corrupt(
                    "invalid schema_version 0 in daemon_meta".into(),
                ));
            }
            v
        }
        None => {
            if pragma_ver > known_version {
                return Ok(ExistingSchemaState::Version(pragma_ver));
            }
            return Ok(ExistingSchemaState::Corrupt(
                "missing schema_version row in daemon_meta".into(),
            ));
        }
    };

    let mig_table_exists: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .fetch_one(pool)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    let max_mig_ver: Option<u32> = if mig_table_exists > 0 {
        let (count, min_v, max_v): (i64, Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT COUNT(*), MIN(version), MAX(version) FROM schema_migrations",
        )
        .fetch_one(pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if count == 0 {
            return Ok(ExistingSchemaState::Corrupt(
                "schema_migrations table is empty in initialized database".into(),
            ));
        }
        let min_v = min_v.unwrap_or(0);
        let max_v = max_v.unwrap_or(0);
        if min_v < 1 || max_v < 1 {
            return Ok(ExistingSchemaState::Corrupt(format!(
                "invalid version range ({min_v}..={max_v}) in schema_migrations"
            )));
        }
        let parsed = u32::try_from(max_v).map_err(|_| {
            CoreError::Storage(format!("overflow schema_migrations version {max_v}"))
        })?;
        Some(parsed)
    } else {
        None
    };

    // Validate cross-source consistency, also for newer databases. The ONLY allowed `PRAGMA user_version = 0` is a
    // pre-0.1.0 legacy v1 database that predates both `PRAGMA user_version` and `schema_migrations`.
    if let Some(mig_ver) = max_mig_ver {
        if mig_ver != meta_ver || pragma_ver != meta_ver {
            return Ok(ExistingSchemaState::Corrupt(format!(
                "conflicting schema versions: daemon_meta=v{meta_ver}, PRAGMA user_version={pragma_ver}, schema_migrations=v{mig_ver}"
            )));
        }
    } else {
        let valid_legacy_v1_zero = meta_ver == 1 && pragma_ver == 0;
        if !valid_legacy_v1_zero && pragma_ver != meta_ver {
            return Ok(ExistingSchemaState::Corrupt(format!(
                "conflicting schema versions: daemon_meta=v{meta_ver}, PRAGMA user_version={pragma_ver} without schema_migrations"
            )));
        }
    }

    Ok(ExistingSchemaState::Version(meta_ver))
}

/// Brings the database to the last of `steps`, or leaves a newer compatible database as it is.
async fn prepare_schema(
    pool: &SqlitePool,
    db_path: Option<&Path>,
    steps: &[MigrationStep],
    app_version: &str,
) -> CoreResult<()> {
    let known_version = steps.iter().map(|s| s.version).max().unwrap_or(0);
    let version = match read_existing_schema_state(pool, known_version).await? {
        ExistingSchemaState::Corrupt(reason) => {
            return Err(CoreError::Storage(format!(
                "corrupt SQLite database metadata ({reason}); refusing to re-initialize over existing tables"
            )));
        }
        ExistingSchemaState::Empty => {
            for step in steps {
                apply_migration_step(pool, step).await?;
            }
            return Ok(());
        }
        ExistingSchemaState::Version(version) => version,
    };

    let min_app_version = read_min_app_version(pool).await?;
    let can_open = match &min_app_version {
        Some(min) => parse_app_version(min)
            .zip(parse_app_version(app_version))
            .is_some_and(|(min, app)| min <= app),
        // Databases from before this number existed.
        None => version <= known_version,
    };
    if !can_open {
        return Err(newer_database_error(
            db_path,
            min_app_version.as_deref(),
            app_version,
        ));
    }
    if version > known_version {
        // Newer but compatible: no migrations, and both stored numbers stay as they are.
        return Ok(());
    }

    if version == 1 {
        reconcile_v1_dev_schema(pool, db_path).await?;
    }
    apply_pending_migrations(pool, db_path, version, steps).await?;
    if min_app_version.is_none() {
        if let Some(step) = steps.iter().find(|step| step.version == known_version) {
            let mut tx = pool
                .begin()
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            persist_meta_tx(&mut tx, MIN_APP_VERSION_KEY, step.min_app_version).await?;
            tx.commit()
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        }
    }
    if let Some(path) = db_path {
        remove_old_backups(path);
    }
    Ok(())
}

async fn read_min_app_version(pool: &SqlitePool) -> CoreResult<Option<String>> {
    if !table_exists(pool, "daemon_meta").await? {
        return Ok(None);
    }
    sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = ?")
        .bind(MIN_APP_VERSION_KEY)
        .fetch_optional(pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))
}

/// Ignores prerelease tags, so `0.2.0-rc.1` can open what `0.2.0` can.
fn parse_app_version(raw: &str) -> Option<(u64, u64, u64)> {
    let mut parts = raw.split(['-', '+']).next()?.split('.').map(str::parse);
    let version = (
        parts.next()?.ok()?,
        parts.next()?.ok()?,
        parts.next()?.ok()?,
    );
    parts.next().is_none().then_some(version)
}

fn newer_database_error(
    db_path: Option<&Path>,
    min_app_version: Option<&str>,
    app_version: &str,
) -> CoreError {
    let needed = match min_app_version.filter(|min| parse_app_version(min).is_some()) {
        Some(min) => format!("It needs version {min} or later, and this is {app_version}."),
        None => format!("This is version {app_version}."),
    };
    let folder = db_path
        .and_then(Path::parent)
        .map(|dir| {
            let dir = dir.display().to_string();
            format!(" in {}", dir.strip_prefix(r"\\?\").unwrap_or(&dir))
        })
        .unwrap_or_default();
    CoreError::NewerDatabase(format!(
        "Your data was upgraded by a newer version of Agent Connect. {needed} Your data was not changed.\n\n\
         Install the newer version again, or restore a backup{folder}. Steps:\n{DOWNGRADE_GUIDE_URL}"
    ))
}

/// How many upgrade backups stay next to the database.
const KEPT_BACKUPS: usize = 2;

async fn apply_pending_migrations(
    pool: &SqlitePool,
    db_path: Option<&Path>,
    current_version: u32,
    steps: &[MigrationStep],
) -> CoreResult<()> {
    let mut pending = steps
        .iter()
        .filter(|step| step.version > current_version)
        .peekable();
    // One backup for the whole upgrade. The versions between two steps were never in use, and a
    // copy of each would push the one an older app can open out of the few that are kept.
    if let (Some(path), true) = (db_path, pending.peek().is_some()) {
        let suffix = format!(
            ".bak-v{current_version}-{}",
            Utc::now().format("%Y%m%d%H%M%S")
        );
        let backup_path = append_db_suffix(path, &suffix);
        if !backup_path.exists() {
            if let Err(err) = vacuum_into(pool, &backup_path).await {
                let _ = std::fs::remove_file(&backup_path);
                return Err(err);
            }
        }
    }
    for step in pending {
        apply_migration_step(pool, step).await?;
    }
    Ok(())
}

/// Deletes all but the newest [`KEPT_BACKUPS`] upgrade backups next to the database. Only files
/// with the exact name the app gives them count, so a renamed copy stays. A file that cannot be
/// deleted is left for the next start.
fn remove_old_backups(db_path: &Path) {
    let (Some(dir), Some(db_name)) = (
        db_path.parent(),
        db_path.file_name().and_then(|name| name.to_str()),
    ) else {
        return;
    };
    let prefix = format!("{db_name}.bak-v");
    let is_number = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let mut backups: Vec<(String, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let (version, time) = name.strip_prefix(&prefix)?.split_once('-')?;
            (is_number(version) && is_number(time) && time.len() == 14)
                .then(|| (time.to_owned(), entry.path()))
        })
        .collect();
    backups.sort_unstable_by(|a, b| b.cmp(a));
    for (_, path) in backups.iter().skip(KEPT_BACKUPS) {
        let _ = std::fs::remove_file(path);
    }
}

async fn apply_migration_step(pool: &SqlitePool, step: &MigrationStep) -> CoreResult<()> {
    let mut tx = pool.begin().await.map_err(|e| {
        CoreError::Storage(format!("failed starting migration v{} tx: {e}", step.version))
    })?;
    sqlx::raw_sql(step.sql).execute(&mut *tx).await.map_err(|e| {
        CoreError::Storage(format!(
            "failed applying SQLite migration v{} ({}): {e}",
            step.version, step.name
        ))
    })?;
    record_migration_tx(&mut tx, step.version, step.name, step.sql).await?;
    persist_meta_tx(&mut tx, "schema_version", &step.version.to_string()).await?;
    persist_meta_tx(&mut tx, MIN_APP_VERSION_KEY, step.min_app_version).await?;
    set_pragma_user_version_tx(&mut tx, step.version).await?;
    tx.commit().await.map_err(|e| {
        CoreError::Storage(format!(
            "failed committing migration v{} ({}): {e}",
            step.version, step.name
        ))
    })
}

async fn table_exists(pool: &SqlitePool, table: &str) -> CoreResult<bool> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .bind(table)
    .fetch_one(pool)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok(count > 0)
}

async fn table_sql(pool: &SqlitePool, table: &str) -> CoreResult<Option<String>> {
    sqlx::query_scalar(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .bind(table)
    .fetch_optional(pool)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))
}

async fn trigger_sql(pool: &SqlitePool, name: &str) -> CoreResult<Option<String>> {
    sqlx::query_scalar(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?",
    )
    .bind(name)
    .fetch_optional(pool)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))
}

async fn index_exists(pool: &SqlitePool, name: &str) -> CoreResult<bool> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?",
    )
    .bind(name)
    .fetch_one(pool)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok(count > 0)
}

async fn column_exists(pool: &SqlitePool, table: &str, column: &str) -> CoreResult<bool> {
    let rows = sqlx::query("SELECT name FROM pragma_table_info(?)")
        .bind(table)
        .fetch_all(pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok(rows
        .iter()
        .any(|row| row.get::<String, _>("name") == column))
}

fn normalize_sql_ws(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len());
    let mut prev_space = false;
    for ch in sql.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch.to_ascii_lowercase());
            prev_space = false;
        }
    }
    out
}

#[derive(Clone, Copy)]
struct V1CheckSpec {
    id: &'static str,
    table: &'static str,
    ddl_needle: &'static str,
    violation_where: &'static str,
    new_violation_when: &'static str,
}

impl V1CheckSpec {
    fn insert_trigger_name(&self) -> String {
        format!("trg_v1_check_{}_ins", self.id)
    }

    fn update_trigger_name(&self) -> String {
        format!("trg_v1_check_{}_upd", self.id)
    }
}

/// All 11 CHECK constraints added across 9 tables when finalizing `0001_init.sql` for v0.1.0.
/// Legacy v1 databases missing native table CHECK clauses receive equivalent BEFORE INSERT/UPDATE
/// triggers after verifying zero historical rows violate the constraints.
const V1_RECONCILE_CHECKS: &[V1CheckSpec] = &[
    V1CheckSpec {
        id: "projects_default_models",
        table: "projects",
        ddl_needle: "json_valid(default_models)",
        violation_where: "NOT (json_valid(default_models) AND json_type(default_models) = 'object')",
        new_violation_when: "NOT (json_valid(NEW.default_models) AND json_type(NEW.default_models) = 'object')",
    },
    V1CheckSpec {
        id: "projects_auto_cleanup",
        table: "projects",
        ddl_needle: "auto_cleanup_worktrees_on_retire in (0, 1)",
        violation_where: "auto_cleanup_worktrees_on_retire NOT IN (0, 1)",
        new_violation_when: "NEW.auto_cleanup_worktrees_on_retire NOT IN (0, 1)",
    },
    V1CheckSpec {
        id: "seat_creation_requests_draft_json",
        table: "seat_creation_requests",
        ddl_needle: "json_valid(draft_json)",
        violation_where: "NOT json_valid(draft_json)",
        new_violation_when: "NOT json_valid(NEW.draft_json)",
    },
    V1CheckSpec {
        id: "seat_personas_persona_json",
        table: "seat_personas",
        ddl_needle: "json_valid(persona_json)",
        violation_where: "persona_json IS NOT NULL AND NOT (json_valid(persona_json) AND json_type(persona_json) = 'object')",
        new_violation_when: "NEW.persona_json IS NOT NULL AND NOT (json_valid(NEW.persona_json) AND json_type(NEW.persona_json) = 'object')",
    },
    V1CheckSpec {
        id: "prompt_attachment_blobs_available",
        table: "prompt_attachment_blobs",
        ddl_needle: "available in (0, 1)",
        violation_where: "available NOT IN (0, 1)",
        new_violation_when: "NEW.available NOT IN (0, 1)",
    },
    V1CheckSpec {
        id: "prompt_attachments_used",
        table: "prompt_attachments",
        ddl_needle: "used in (0, 1)",
        violation_where: "used NOT IN (0, 1)",
        new_violation_when: "NEW.used NOT IN (0, 1)",
    },
    V1CheckSpec {
        id: "project_actions_steps_json",
        table: "project_actions",
        ddl_needle: "json_valid(steps_json)",
        violation_where: "NOT json_valid(steps_json)",
        new_violation_when: "NOT json_valid(NEW.steps_json)",
    },
    V1CheckSpec {
        id: "project_actions_inputs_json",
        table: "project_actions",
        ddl_needle: "json_valid(inputs_json)",
        violation_where: "NOT json_valid(inputs_json)",
        new_violation_when: "NOT json_valid(NEW.inputs_json)",
    },
    V1CheckSpec {
        id: "project_action_runs_operation_ids",
        table: "project_action_runs",
        ddl_needle: "json_valid(operation_ids)",
        violation_where: "NOT json_valid(operation_ids)",
        new_violation_when: "NOT json_valid(NEW.operation_ids)",
    },
    V1CheckSpec {
        id: "approval_decisions_resolution_json",
        table: "approval_decisions",
        ddl_needle: "json_valid(resolution_json)",
        violation_where: "resolution_json IS NOT NULL AND NOT json_valid(resolution_json)",
        new_violation_when: "NEW.resolution_json IS NOT NULL AND NOT json_valid(NEW.resolution_json)",
    },
    V1CheckSpec {
        id: "agent_inbox_event_pending",
        table: "agent_inbox",
        ddl_needle: "event_pending in (0, 1)",
        violation_where: "event_pending NOT IN (0, 1)",
        new_violation_when: "NEW.event_pending NOT IN (0, 1)",
    },
];

const V1_REQUIRED_INDEXES: &[(&str, &str)] = &[
    (
        "idx_approvals_pending",
        "CREATE INDEX IF NOT EXISTS idx_approvals_pending ON approvals(decision_state, expires_at_ms) WHERE decision_state = 'pending';",
    ),
    (
        "idx_chat_entries_streaming",
        "CREATE INDEX IF NOT EXISTS idx_chat_entries_streaming ON chat_entries(daemon_epoch) WHERE status = 'streaming';",
    ),
    (
        "idx_chat_entries_seat_seq",
        "CREATE INDEX IF NOT EXISTS idx_chat_entries_seat_seq ON chat_entries(seat_id, seq);",
    ),
    (
        "idx_seat_instances_desk",
        "CREATE INDEX IF NOT EXISTS idx_seat_instances_desk ON seat_instances(seat_object_id) WHERE seat_object_id IS NOT NULL;",
    ),
    (
        "idx_town_objects_project",
        "CREATE INDEX IF NOT EXISTS idx_town_objects_project ON town_objects(project_id) WHERE project_id IS NOT NULL;",
    ),
    (
        "idx_worktree_bindings_path",
        "CREATE INDEX IF NOT EXISTS idx_worktree_bindings_path ON worktree_bindings(worktree_path);",
    ),
    (
        "idx_operations_queued_all",
        "CREATE INDEX IF NOT EXISTS idx_operations_queued_all ON operations(seat_id, queue_priority, created_at_ms) WHERE state = 'queued';",
    ),
    (
        "idx_operations_root_causal",
        "CREATE INDEX IF NOT EXISTS idx_operations_root_causal ON operations(root_causal_id);",
    ),
    (
        "idx_operations_seat_session_started",
        "CREATE INDEX IF NOT EXISTS idx_operations_seat_session_started ON operations(seat_id, harness_session_id, started_at_ms);",
    ),
    (
        "idx_operations_steered_into",
        "CREATE INDEX IF NOT EXISTS idx_operations_steered_into ON operations(steered_into_operation_id) WHERE steered_into_operation_id IS NOT NULL;",
    ),
    (
        "idx_messages_seat",
        "CREATE INDEX IF NOT EXISTS idx_messages_seat ON messages(seat_id);",
    ),
    (
        "idx_tool_calls_seat",
        "CREATE INDEX IF NOT EXISTS idx_tool_calls_seat ON tool_calls(seat_id);",
    ),
    (
        "idx_whiteboard_tasks_project",
        "CREATE INDEX IF NOT EXISTS idx_whiteboard_tasks_project ON whiteboard_tasks(project_id, created_at_ms ASC);",
    ),
    (
        "idx_whiteboard_artifacts_project",
        "CREATE INDEX IF NOT EXISTS idx_whiteboard_artifacts_project ON whiteboard_artifacts(project_id, created_at_ms DESC);",
    ),
    (
        "idx_reward_events_family_created",
        "CREATE INDEX IF NOT EXISTS idx_reward_events_family_created ON reward_events(canonical_model_family, created_at_ms DESC, reward_id DESC);",
    ),
];

const V1_RECONCILED_MIGRATION_NAME: &str = "0001_init_reconciled";
const V1_RECONCILED_CHECKSUM_SEED: &str = concat!(
    "0001_init_reconciled:v0.1.0:",
    "projects(default_models,auto_cleanup_worktrees_on_retire):",
    "seat_creation_requests(draft_json):",
    "seat_personas(persona_json):",
    "prompt_attachment_blobs(available):",
    "prompt_attachments(used):",
    "project_actions(steps_json,inputs_json):",
    "project_action_runs(operation_ids):",
    "approval_decisions(resolution_json):",
    "agent_inbox(event_pending):",
    "custom_personas(deleted_at):seat_rewind_resume:driver_id:daemon_epoch"
);

struct V1ReconcilePlan {
    needs_schema_migrations_table: bool,
    needs_reconciled_migration_row: bool,
    needs_custom_personas: bool,
    needs_custom_personas_deleted_at: bool,
    needs_driver_id_col: bool,
    needs_seat_rewind_resume: bool,
    has_legacy_claude_rewind: bool,
    needs_rename_process_epoch: bool,
    drop_messages_cli_version: bool,
    drop_messages_mentions_json: bool,
    drop_tool_calls_parent_tool_use_id: bool,
    drop_whiteboard_artifacts_blob_path: bool,
    has_legacy_agy_executable: bool,
    needs_desk_trigger_update: bool,
    has_legacy_activity_project_index: bool,
    missing_indexes: Vec<(&'static str, &'static str)>,
    missing_check_specs: Vec<&'static V1CheckSpec>,
    needs_pragma_user_version: bool,
}

impl V1ReconcilePlan {
    fn has_any_work(&self) -> bool {
        self.needs_schema_migrations_table
            || self.needs_reconciled_migration_row
            || self.needs_custom_personas
            || self.needs_custom_personas_deleted_at
            || self.needs_driver_id_col
            || self.needs_seat_rewind_resume
            || self.has_legacy_claude_rewind
            || self.needs_rename_process_epoch
            || self.drop_messages_cli_version
            || self.drop_messages_mentions_json
            || self.drop_tool_calls_parent_tool_use_id
            || self.drop_whiteboard_artifacts_blob_path
            || self.has_legacy_agy_executable
            || self.needs_desk_trigger_update
            || self.has_legacy_activity_project_index
            || !self.missing_indexes.is_empty()
            || !self.missing_check_specs.is_empty()
            || self.needs_pragma_user_version
    }

    /// True whenever reconciliation performs destructive column/table drops or schema-mutating DDL
    /// that merits a pre-change online backup.
    fn requires_backup(&self) -> bool {
        self.has_legacy_claude_rewind
            || self.needs_rename_process_epoch
            || self.drop_messages_cli_version
            || self.drop_messages_mentions_json
            || self.drop_tool_calls_parent_tool_use_id
            || self.drop_whiteboard_artifacts_blob_path
            || self.has_legacy_agy_executable
            || self.has_legacy_activity_project_index
            || self.needs_custom_personas
            || self.needs_custom_personas_deleted_at
            || self.needs_driver_id_col
            || self.needs_seat_rewind_resume
            || !self.missing_check_specs.is_empty()
    }
}

async fn inspect_v1_reconcile_plan(pool: &SqlitePool) -> CoreResult<V1ReconcilePlan> {
    let has_schema_migrations = table_exists(pool, "schema_migrations").await?;
    let needs_custom_personas = !table_exists(pool, "custom_personas").await?;
    let needs_custom_personas_deleted_at =
        !needs_custom_personas && !column_exists(pool, "custom_personas", "deleted_at").await?;
    let needs_driver_id_col = !column_exists(pool, "seat_instances", "driver_id").await?;
    let needs_seat_rewind_resume = !table_exists(pool, "seat_rewind_resume").await?;
    let has_legacy_claude_rewind = table_exists(pool, "claude_rewind_resume").await?;
    let needs_rename_process_epoch = column_exists(pool, "messages", "process_epoch").await?
        && !column_exists(pool, "messages", "daemon_epoch").await?;
    let drop_messages_cli_version = column_exists(pool, "messages", "cli_version").await?;
    let drop_messages_mentions_json = column_exists(pool, "messages", "mentions_json").await?;
    let drop_tool_calls_parent_tool_use_id =
        column_exists(pool, "tool_calls", "parent_tool_use_id").await?;
    let drop_whiteboard_artifacts_blob_path =
        column_exists(pool, "whiteboard_artifacts", "blob_path").await?;

    let legacy_agy_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM daemon_meta WHERE key = 'agy_executable'")
            .fetch_one(pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    let has_legacy_agy_executable = legacy_agy_count > 0;

    let desk_trigger = trigger_sql(pool, "trg_town_objects_desk_project_guard").await?;
    let needs_desk_trigger_update = match desk_trigger {
        None => true,
        Some(sql) => normalize_sql_ws(&sql).contains("new.project_id is null"),
    };

    let has_legacy_activity_project_index = index_exists(pool, "activity_project_history").await?;

    let mut missing_indexes = Vec::new();
    for &(name, create_sql) in V1_REQUIRED_INDEXES {
        if !index_exists(pool, name).await? {
            missing_indexes.push((name, create_sql));
        }
    }

    let mut missing_check_specs = Vec::new();
    for spec in V1_RECONCILE_CHECKS {
        let Some(raw_table_sql) = table_sql(pool, spec.table).await? else {
            continue;
        };
        let norm = normalize_sql_ws(&raw_table_sql);
        if norm.contains(spec.ddl_needle) {
            continue;
        }
        let ins_ok = trigger_sql(pool, &spec.insert_trigger_name())
            .await?
            .is_some();
        let upd_ok = trigger_sql(pool, &spec.update_trigger_name())
            .await?
            .is_some();
        if !(ins_ok && upd_ok) {
            missing_check_specs.push(spec);
        }
    }

    let pragma_ver = read_pragma_user_version(pool).await?;
    let needs_pragma_user_version = pragma_ver != 1;

    // A reconciled legacy DB must never masquerade under the fresh `0001_init` checksum.
    let mut needs_reconciled_migration_row = !has_schema_migrations;
    if has_schema_migrations {
        let existing_v1: Option<(String, String)> =
            sqlx::query_as("SELECT name, checksum FROM schema_migrations WHERE version = 1")
                .fetch_optional(pool)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        let any_structural_legacy_delta = needs_custom_personas
            || needs_custom_personas_deleted_at
            || needs_driver_id_col
            || needs_seat_rewind_resume
            || has_legacy_claude_rewind
            || needs_rename_process_epoch
            || drop_messages_cli_version
            || drop_messages_mentions_json
            || drop_tool_calls_parent_tool_use_id
            || drop_whiteboard_artifacts_blob_path
            || has_legacy_agy_executable
            || needs_desk_trigger_update
            || has_legacy_activity_project_index
            || !missing_indexes.is_empty()
            || !missing_check_specs.is_empty();
        if existing_v1.is_none() || any_structural_legacy_delta {
            needs_reconciled_migration_row = true;
        } else if let Some((name, checksum)) = existing_v1 {
            if name == V1_RECONCILED_MIGRATION_NAME
                && checksum != migration_checksum(V1_RECONCILED_CHECKSUM_SEED)
            {
                needs_reconciled_migration_row = true;
            }
        }
    }

    Ok(V1ReconcilePlan {
        needs_schema_migrations_table: !has_schema_migrations,
        needs_reconciled_migration_row,
        needs_custom_personas,
        needs_custom_personas_deleted_at,
        needs_driver_id_col,
        needs_seat_rewind_resume,
        has_legacy_claude_rewind,
        needs_rename_process_epoch,
        drop_messages_cli_version,
        drop_messages_mentions_json,
        drop_tool_calls_parent_tool_use_id,
        drop_whiteboard_artifacts_blob_path,
        has_legacy_agy_executable,
        needs_desk_trigger_update,
        has_legacy_activity_project_index,
        missing_indexes,
        missing_check_specs,
        needs_pragma_user_version,
    })
}

/// Lightweight, idempotent self-check for pre-0.1.0 development v1 databases so existing local
/// databases upgrade seamlessly without losing rows when `0001_init.sql` is finalized for v0.1.0.
///
/// - Fast read-only probe returns immediately with zero writes/backups on already-current v1 DBs.
/// - Takes an online `VACUUM INTO` backup BEFORE applying destructive column/table DDL on disk.
/// - Audits historical rows against all 11 newly tightened v1 CHECK constraints and fails cleanly
///   (rolling back with zero dropped rows) if any historical violation is found.
/// - Installs equivalent `BEFORE INSERT` / `BEFORE UPDATE` triggers on legacy tables lacking
///   native table-level `CHECK` clauses, and records an honest `0001_init_reconciled` checksum.
async fn reconcile_v1_dev_schema(pool: &SqlitePool, db_path: Option<&Path>) -> CoreResult<()> {
    let plan = inspect_v1_reconcile_plan(pool).await?;
    if !plan.has_any_work() {
        return Ok(());
    }

    // Create a recoverable online backup BEFORE any destructive/structural DDL on disk.
    if plan.requires_backup() {
        if let Some(path) = db_path {
            let suffix = format!(
                ".bak-v1-reconcile-{}-{}",
                Utc::now().format("%Y%m%d%H%M%S"),
                &uuid::Uuid::new_v4().simple().to_string()[..6]
            );
            let backup_path = append_db_suffix(path, &suffix);
            vacuum_into(pool, &backup_path).await?;
        }
    }

    let mut tx = pool.begin().await.map_err(|e| {
        CoreError::Storage(format!("failed starting v1 schema reconciliation tx: {e}"))
    })?;

    // Audit historical data BEFORE installing equivalent constraint triggers or dropping anything.
    for spec in &plan.missing_check_specs {
        let count_sql = format!(
            "SELECT COUNT(*) FROM \"{}\" WHERE {}",
            spec.table, spec.violation_where
        );
        let violations: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(count_sql.as_str()))
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| {
                CoreError::Storage(format!(
                    "failed auditing legacy rows in `{}` for constraint `{}`: {e}",
                    spec.table, spec.id
                ))
            })?;
        if violations > 0 {
            return Err(CoreError::Storage(format!(
                "refusing v1 schema reconciliation: table `{}` contains {violations} historical row(s) violating constraint `{}`; fix or restore from backup before upgrading",
                spec.table, spec.id
            )));
        }
    }

    if plan.needs_schema_migrations_table {
        sqlx::raw_sql(
            "CREATE TABLE schema_migrations (
                version INTEGER PRIMARY KEY NOT NULL CHECK (version >= 1),
                name TEXT NOT NULL,
                checksum TEXT NOT NULL,
                applied_at TEXT NOT NULL,
                applied_at_ms INTEGER NOT NULL CHECK (applied_at_ms >= 0)
            );",
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    if plan.needs_custom_personas {
        sqlx::raw_sql(
            "CREATE TABLE custom_personas (
                persona_id TEXT PRIMARY KEY NOT NULL,
                family TEXT NOT NULL CHECK (length(trim(family)) > 0),
                persona_json TEXT NOT NULL
                    CHECK (json_valid(persona_json) AND json_type(persona_json) = 'object'),
                revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                deleted_at TEXT
            );",
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    if plan.needs_custom_personas_deleted_at {
        sqlx::raw_sql("ALTER TABLE custom_personas ADD COLUMN deleted_at TEXT;")
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    if plan.needs_driver_id_col {
        sqlx::raw_sql("ALTER TABLE seat_instances ADD COLUMN driver_id TEXT;")
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    if plan.needs_seat_rewind_resume {
        sqlx::raw_sql(
            "CREATE TABLE seat_rewind_resume (
                seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
                harness TEXT NOT NULL DEFAULT 'claude_code' CHECK (length(trim(harness)) > 0),
                source_session TEXT NOT NULL,
                resume_at TEXT,
                fork_id TEXT NOT NULL
            );",
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    if plan.has_legacy_claude_rewind {
        let src_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM claude_rewind_resume")
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        // Strict INSERT (never `OR IGNORE`) so invalid or conflicting rows fail cleanly instead
        // of being silently dropped before `DROP TABLE claude_rewind_resume`.
        let inserted = sqlx::query(
            "INSERT INTO seat_rewind_resume (seat_id, harness, source_session, resume_at, fork_id)
             SELECT seat_id, 'claude_code', source_session, resume_at, fork_id FROM claude_rewind_resume",
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            CoreError::Storage(format!(
                "refusing lossy claude_rewind_resume migration (would lose or conflict rows): {e}"
            ))
        })?
        .rows_affected();
        if i64::try_from(inserted).unwrap_or(-1) != src_count {
            return Err(CoreError::Storage(format!(
                "refusing lossy claude_rewind_resume migration: expected {src_count} rows, copied {inserted}"
            )));
        }
        sqlx::raw_sql("DROP TABLE claude_rewind_resume;")
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    if plan.needs_rename_process_epoch {
        sqlx::raw_sql("ALTER TABLE messages RENAME COLUMN process_epoch TO daemon_epoch;")
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    }
    if plan.drop_messages_cli_version {
        sqlx::raw_sql("ALTER TABLE messages DROP COLUMN cli_version;")
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    }
    if plan.drop_messages_mentions_json {
        sqlx::raw_sql("ALTER TABLE messages DROP COLUMN mentions_json;")
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    }
    if plan.drop_tool_calls_parent_tool_use_id {
        sqlx::raw_sql("ALTER TABLE tool_calls DROP COLUMN parent_tool_use_id;")
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    }
    if plan.drop_whiteboard_artifacts_blob_path {
        sqlx::raw_sql(
            "DROP TRIGGER IF EXISTS trg_whiteboard_artifacts_immutable;
             ALTER TABLE whiteboard_artifacts DROP COLUMN blob_path;
             CREATE TRIGGER trg_whiteboard_artifacts_immutable
             BEFORE UPDATE ON whiteboard_artifacts
             WHEN NOT (
                 OLD.pinned_by_seat_id IS NOT NULL AND NEW.pinned_by_seat_id IS NULL
                 AND NEW.artifact_id = OLD.artifact_id
                 AND NEW.project_id = OLD.project_id
                 AND NEW.title = OLD.title
                 AND NEW.sha256 = OLD.sha256
                 AND NEW.byte_size = OLD.byte_size
                 AND NEW.mime_type = OLD.mime_type
                 AND NEW.provenance_kind = OLD.provenance_kind
                 AND NEW.generated_producer IS OLD.generated_producer
                 AND NEW.source_branch IS OLD.source_branch
                 AND NEW.source_commit_sha IS OLD.source_commit_sha
                 AND NEW.source_rel_path = OLD.source_rel_path
                 AND NEW.created_at = OLD.created_at
                 AND NEW.created_at_ms = OLD.created_at_ms
             )
             BEGIN
                 SELECT RAISE(ABORT, 'whiteboard_artifacts rows are content-addressed and immutable');
             END;",
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    if plan.has_legacy_agy_executable {
        // Rename legacy `agy_executable` meta key to `acp_executable` without losing configured path.
        sqlx::raw_sql(
            "INSERT OR IGNORE INTO daemon_meta (key, value, updated_at, updated_at_ms)
             SELECT 'acp_executable', value, updated_at, updated_at_ms
             FROM daemon_meta WHERE key = 'agy_executable';
             DELETE FROM daemon_meta WHERE key = 'agy_executable';",
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    if plan.needs_desk_trigger_update {
        sqlx::raw_sql(
            "DROP TRIGGER IF EXISTS trg_town_objects_desk_project_guard;
             CREATE TRIGGER trg_town_objects_desk_project_guard
             BEFORE UPDATE OF project_id ON town_objects
             WHEN EXISTS (
                 SELECT 1 FROM seat_instances s
                 WHERE s.seat_object_id = OLD.id
                   AND NEW.project_id IS NOT NULL
                   AND NEW.project_id != s.project_id
             )
             BEGIN
                 SELECT RAISE(ABORT, 'cannot move a town_object referenced by seat_instances.seat_object_id to another project');
             END;",
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    if plan.has_legacy_activity_project_index {
        sqlx::raw_sql("DROP INDEX IF EXISTS activity_project_history;")
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    for &(_name, create_sql) in &plan.missing_indexes {
        sqlx::raw_sql(create_sql)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    // Install equivalent BEFORE INSERT/UPDATE constraint triggers for all 9 legacy tables.
    for spec in &plan.missing_check_specs {
        let ins_name = spec.insert_trigger_name();
        let upd_name = spec.update_trigger_name();
        let ddl = format!(
            "CREATE TRIGGER IF NOT EXISTS \"{ins_name}\"
             BEFORE INSERT ON \"{table}\"
             WHEN {when}
             BEGIN
                 SELECT RAISE(ABORT, 'CHECK constraint failed: {id}');
             END;
             CREATE TRIGGER IF NOT EXISTS \"{upd_name}\"
             BEFORE UPDATE ON \"{table}\"
             WHEN {when}
             BEGIN
                 SELECT RAISE(ABORT, 'CHECK constraint failed: {id}');
             END;",
            table = spec.table,
            when = spec.new_violation_when,
            id = spec.id,
        );
        sqlx::raw_sql(sqlx::AssertSqlSafe(ddl.as_str()))
            .execute(&mut *tx)
            .await
            .map_err(|e| {
                CoreError::Storage(format!(
                    "failed installing equivalent v1 constraint triggers for `{}`: {e}",
                    spec.id
                ))
            })?;
    }

    if plan.needs_reconciled_migration_row {
        upsert_reconciled_migration_tx(
            &mut tx,
            1,
            V1_RECONCILED_MIGRATION_NAME,
            V1_RECONCILED_CHECKSUM_SEED,
        )
        .await?;
    }

    if plan.needs_pragma_user_version {
        set_pragma_user_version_tx(&mut tx, 1).await?;
    }

    tx.commit().await.map_err(|e| {
        CoreError::Storage(format!("failed committing v1 schema reconciliation tx: {e}"))
    })?;
    Ok(())
}

async fn persist_meta_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    key: &str,
    value: &str,
) -> CoreResult<()> {
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_at_ms = excluded.updated_at_ms",
    )
    .bind(key)
    .bind(value)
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

async fn verify_schema_and_advance_epoch(pool: &SqlitePool) -> CoreResult<(DaemonEpoch, String)> {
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

    let store_id = if let Some(row) =
        sqlx::query("SELECT value FROM daemon_meta WHERE key = 'store_id'")
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
    {
        let raw: String = row
            .try_get("value")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            let generated = Uuid::new_v4().to_string();
            sqlx::query(
                "UPDATE daemon_meta SET value = ?, updated_at = ?, updated_at_ms = ? WHERE key = 'store_id'",
            )
            .bind(&generated)
            .bind(&now_rfc)
            .bind(now_ms)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            generated
        } else {
            trimmed.to_owned()
        }
    } else {
        let generated = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('store_id', ?, ?, ?)",
        )
        .bind(&generated)
        .bind(&now_rfc)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        generated
    };

    tx.commit()
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok((next_epoch, store_id))
}

async fn read_existing_daemon_epoch_and_store_id(
    pool: &SqlitePool,
) -> CoreResult<(DaemonEpoch, String)> {
    let row = sqlx::query("SELECT value FROM daemon_meta WHERE key = 'daemon_epoch'")
        .fetch_optional(pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    let epoch = if let Some(row) = row {
        let raw: String = row
            .try_get("value")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let epoch: i64 = raw.parse().map_err(|_| {
            CoreError::Storage(format!("corrupt daemon_epoch `{raw}` in daemon_meta"))
        })?;
        if !(0..=MAX_SAFE_JS_INT).contains(&epoch) {
            return Err(CoreError::Storage(
                "daemon_epoch outside safe JS integer bound".into(),
            ));
        }
        epoch
    } else {
        0
    };
    let store_id: String = sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = 'store_id'")
        .fetch_optional(pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .map(|s: String| s.trim().to_owned())
        .unwrap_or_default();
    Ok((epoch, store_id))
}

async fn open_disk_pool(
    db_path: &Path,
    create_if_missing: bool,
    lease: DiskWriterLease,
) -> CoreResult<(SqlitePool, DiskLeaseSlot)> {
    let connect_options = SqliteConnectOptions::new()
        .filename(db_path)
        .create_if_missing(create_if_missing)
        .busy_timeout(std::time::Duration::from_secs(5))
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
                     PRAGMA recursive_triggers = ON; \
                     PRAGMA wal_autocheckpoint = 1000;",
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
mod coins_tests;
#[cfg(test)]
mod mailbox_tests;
#[cfg(test)]
mod compat_tests;
#[cfg(test)]
mod history_tests;
#[cfg(test)]
mod wall_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::SCHEMA_VERSION;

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
        // A forked child holds the same open file; releasing the lease must free the lock anyway.
        let inherited = first.lock_file.try_clone().unwrap();
        drop(first);
        let reacquired = DiskWriterLease::acquire(&db).unwrap();
        drop(inherited);
        drop(reacquired);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn corrupt_database_missing_schema_version_row_is_rejected() {
        let dir = std::env::temp_dir().join(format!("acr-db-corrupt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        {
            let store = SqliteStore::open(&db, false).await.unwrap();
            sqlx::query("DELETE FROM daemon_meta WHERE key = 'schema_version'")
                .execute(store.pool())
                .await
                .unwrap();
            store.close().await;
        }

        let err = SqliteStore::open(&db, false)
            .await
            .err()
            .expect("database with user tables and missing schema_version must be rejected");
        assert!(
            err.to_string().contains("corrupt") || err.to_string().contains("schema_version"),
            "unexpected error: {err}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn legacy_pre_0_1_0_v1_database_reconciles_losslessly_on_open() {
        let dir = std::env::temp_dir().join(format!("acr-db-legacy-v1-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        {
            // Seed directly from the frozen v1 schema (`MIGRATIONS[..1]`) so later migrations
            // (v2..vN) never exist prematurely, then mutate only the pre-0.1.0 v1 dev artifacts
            // (`claude_rewind_resume`, `agy_executable`, legacy columns, missing `schema_migrations`
            // / `custom_personas`, and `PRAGMA user_version = 0`).
            let pool = open_raw_sqlite_pool(&db).await;
            prepare_schema(&pool, Some(&db), &MIGRATIONS[..1], "0.1.0")
                .await
                .unwrap();
            let now = Utc::now().to_rfc3339();
            let now_ms = Utc::now().timestamp_millis();
            sqlx::raw_sql(
                "INSERT INTO projects (id, name, accent_color, shape_glyph, collaboration_mode, created_at, created_at_ms)
                   VALUES ('proj-starter-guild', 'Starter Guild', '#3366ff', '*', 'guild_swarm', '2026-01-01T00:00:00Z', 1);
                 INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug)
                   VALUES ('seat-claude-lead', 'proj-starter-guild', 'preset-claude', 'Claude', 'claude_code', 'claude', '');
                 INSERT INTO messages (id, seat_id, turn_id, seq, daemon_epoch, role, content_md, created_at, created_at_ms)
                   VALUES ('msg-1', 'seat-claude-lead', 'turn-1', 1, 1, 'assistant', 'preserved reply', '2026-01-01T00:00:00Z', 1);
                 INSERT INTO whiteboard_artifacts (
                     artifact_id, project_id, title, sha256, byte_size, mime_type, provenance_kind,
                     source_branch, source_commit_sha, source_rel_path, pinned_by_seat_id,
                     created_at, created_at_ms
                 ) VALUES (
                     'art-1', 'proj-starter-guild', 'Design',
                     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                     4, 'text/plain', 'repository',
                     'main', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'README.md',
                     'seat-claude-lead', '2026-01-01T00:00:00Z', 1
                 );
                 DROP TABLE custom_personas;
                 DROP TABLE schema_migrations;
                 DROP TABLE seat_rewind_resume;
                 CREATE TABLE claude_rewind_resume (
                     seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
                     source_session TEXT NOT NULL,
                     resume_at TEXT,
                     fork_id TEXT NOT NULL
                 );
                 INSERT INTO claude_rewind_resume (seat_id, source_session, resume_at, fork_id)
                   VALUES ('seat-claude-lead', 'sess-old', 'turn-3', 'fork-1');
                 ALTER TABLE messages RENAME COLUMN daemon_epoch TO process_epoch;
                 ALTER TABLE messages ADD COLUMN cli_version TEXT;
                 ALTER TABLE messages ADD COLUMN mentions_json TEXT NOT NULL DEFAULT '[]';
                 ALTER TABLE tool_calls ADD COLUMN parent_tool_use_id TEXT;
                 DROP TRIGGER IF EXISTS trg_whiteboard_artifacts_immutable;
                 ALTER TABLE whiteboard_artifacts ADD COLUMN blob_path TEXT NOT NULL DEFAULT '';
                 DELETE FROM daemon_meta WHERE key IN ('acp_executable', 'min_app_version');",
            )
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('agy_executable', '/opt/agy', ?, ?)",
            )
            .bind(&now)
            .bind(now_ms)
            .execute(&pool)
            .await
            .unwrap();
            sqlx::raw_sql("PRAGMA user_version = 0;")
                .execute(&pool)
                .await
                .unwrap();
            pool.close().await;
        }

        // Reopen: v1 reconciliation + all sequential migrations must upgrade losslessly to SCHEMA_VERSION.
        let store = SqliteStore::open(&db, false).await.unwrap();
        let integrity: String = sqlx::query_scalar("PRAGMA integrity_check;")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(integrity, "ok");
        let user_version: i64 = sqlx::query_scalar("PRAGMA user_version;")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(user_version, i64::from(SCHEMA_VERSION));

        let msg: (String, i64) =
            sqlx::query_as("SELECT content_md, daemon_epoch FROM messages WHERE id = 'msg-1'")
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(msg.0, "preserved reply");
        assert_eq!(msg.1, 1);

        let rewind: (String, String) = sqlx::query_as(
            "SELECT harness, source_session FROM seat_rewind_resume WHERE seat_id = 'seat-claude-lead'",
        )
        .fetch_one(store.pool())
        .await
        .unwrap();
        assert_eq!(rewind, ("claude_code".to_string(), "sess-old".to_string()));

        let acp_exec: Option<String> =
            sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = 'acp_executable'")
                .fetch_optional(store.pool())
                .await
                .unwrap();
        assert_eq!(acp_exec.as_deref(), Some("/opt/agy"));
        let legacy_agy: Option<String> =
            sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = 'agy_executable'")
                .fetch_optional(store.pool())
                .await
                .unwrap();
        assert!(legacy_agy.is_none());

        assert!(
            !column_exists(store.pool(), "whiteboard_artifacts", "blob_path")
                .await
                .unwrap()
        );
        assert!(
            trigger_sql(store.pool(), "trg_whiteboard_artifacts_immutable")
                .await
                .unwrap()
                .is_some()
        );

        let recorded: Vec<i64> =
            sqlx::query_scalar("SELECT version FROM schema_migrations ORDER BY version ASC")
                .fetch_all(store.pool())
                .await
                .unwrap();
        assert_eq!(recorded, (1..=i64::from(SCHEMA_VERSION)).collect::<Vec<_>>());
        let v1_name: String =
            sqlx::query_scalar("SELECT name FROM schema_migrations WHERE version = 1")
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(v1_name, V1_RECONCILED_MIGRATION_NAME);

        store.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sequential_migration_runner_applies_pending_versions_and_creates_disk_backup() {
        let dir = std::env::temp_dir().join(format!("acr-db-migrate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        let store = SqliteStore::open(&db, false).await.unwrap();

        let v_next = SCHEMA_VERSION + 1;
        let v_next2 = SCHEMA_VERSION + 2;
        let mut steps = MIGRATIONS.to_vec();
        steps.push(MigrationStep {
            version: v_next,
            name: "test_table",
            sql: "CREATE TABLE migration_probe (id INTEGER PRIMARY KEY, label TEXT NOT NULL);",
            min_app_version: MIGRATIONS.last().unwrap().min_app_version,
        });
        steps.push(MigrationStep {
            version: v_next2,
            name: "test_seed",
            sql: "INSERT INTO migration_probe (id, label) VALUES (1, 'upgraded');",
            min_app_version: MIGRATIONS.last().unwrap().min_app_version,
        });

        apply_pending_migrations(store.pool(), Some(&db), SCHEMA_VERSION, &steps)
            .await
            .unwrap();

        let label: String = sqlx::query_scalar("SELECT label FROM migration_probe WHERE id = 1")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(label, "upgraded");

        let user_version: i64 = sqlx::query_scalar("PRAGMA user_version;")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(user_version, i64::from(v_next2));

        let recorded: Vec<i64> =
            sqlx::query_scalar("SELECT version FROM schema_migrations ORDER BY version ASC")
                .fetch_all(store.pool())
                .await
                .unwrap();
        assert_eq!(recorded, (1..=i64::from(v_next2)).collect::<Vec<_>>());

        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        let backups: Vec<&String> = names.iter().filter(|n| n.contains(".bak-v")).collect();
        assert_eq!(backups.len(), 1, "one backup per upgrade: {names:?}");
        assert!(backups[0].contains(&format!(".bak-v{SCHEMA_VERSION}-")));

        store.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn opening_the_database_keeps_the_two_newest_backups() {
        let dir = std::env::temp_dir().join(format!("acr-db-backups-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        SqliteStore::open(&db, false).await.unwrap().close().await;

        let kept = [
            // By time, not by version: this one was made after going back to an older backup.
            "guild.sqlite.bak-v2-20260301000000",
            "guild.sqlite.bak-v10-20260201000000",
            // Not names the app gives an upgrade backup.
            "guild.sqlite.bak-v9-20260101000000-mine",
            "guild.sqlite.bak-v9-old",
            "guild.sqlite.bak",
            "other.sqlite.bak-v1-20250101000000",
        ];
        let removed = [
            "guild.sqlite.bak-v9-20260101000000",
            "guild.sqlite.bak-v11-20251231000000",
        ];
        for name in kept.iter().chain(&removed) {
            std::fs::write(dir.join(name), "x").unwrap();
        }

        SqliteStore::open(&db, false).await.unwrap().close().await;
        for name in kept {
            assert!(dir.join(name).exists(), "{name} must stay");
        }
        for name in removed {
            assert!(!dir.join(name).exists(), "{name} must go");
        }
        assert!(db.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    const REAL_HEAD_LEGACY_V1_SQL: &str = include_str!("fixtures/legacy_v1_head.sql");

    async fn open_raw_sqlite_pool(db: &Path) -> SqlitePool {
        let opts = SqliteConnectOptions::new()
            .filename(db)
            .create_if_missing(true)
            .foreign_keys(true);
        SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap()
    }

    async fn create_real_head_legacy_db(db: &Path) {
        let pool = open_raw_sqlite_pool(db).await;
        sqlx::raw_sql(REAL_HEAD_LEGACY_V1_SQL)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::raw_sql(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES
                 ('schema_version', '1', '2026-01-01T00:00:00Z', 1),
                 ('daemon_epoch', '1', '2026-01-01T00:00:00Z', 1),
                 ('agy_executable', '/opt/legacy-agy', '2026-01-01T00:00:00Z', 1);
             INSERT INTO projects (id, name, accent_color, shape_glyph, created_at, created_at_ms)
                 VALUES ('proj-legacy', 'Legacy Guild', '#3366ff', 'star', '2026-01-01T00:00:00Z', 1);
             INSERT INTO seat_instances (
                 seat_id, project_id, preset_id, display_name, harness, canonical_model_family,
                 model_slug, seat_role, lifecycle_state, approval_mode, autonomy_mode
             ) VALUES (
                 'seat-legacy', 'proj-legacy', 'preset-claude', 'Claude', 'claude_code', 'claude',
                 'claude-sonnet', 'lead', 'active', 'manual', 'living'
             );
             INSERT INTO harness_sessions (
                 connection_id, seat_id, harness, cli_version, schema_hash, harness_session_id,
                 canonical_cwd, trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms
             ) VALUES (
                 'conn-legacy', 'seat-legacy', 'claude_code', '1.0.0', 'hash-1', 'hs-legacy',
                 '/tmp/legacy', 'untrusted', 1, 1, '2026-01-01T00:00:00Z', 1
             );
             INSERT INTO approvals (
                 approval_id, connection_id, seat_id, daemon_epoch, conn_gen,
                 native_request_id_kind, native_request_id_value, title, request_payload_json,
                 canonical_payload, payload_byte_len, canonical_action_digest, risk_class,
                 allowed_choices_json, created_at, created_at_ms
             ) VALUES (
                 'appr-legacy', 'conn-legacy', 'seat-legacy', 1, 1,
                 'str', 'req-1', 'Approve', '{}', '{}', 2, 'digest-1', 'low',
                 '[\"allow_once\"]', '2026-01-01T00:00:00Z', 1
             );
             INSERT INTO causal_roots (root_id, created_at, created_at_ms, project_id, activity_ms, turns)
                 VALUES ('root-legacy', '2026-01-01T00:00:00Z', 1, 'proj-legacy', 1, 1);
             INSERT INTO claude_rewind_resume (seat_id, source_session, resume_at, fork_id)
                 VALUES ('seat-legacy', 'sess-legacy', 'turn-2', 'fork-legacy');
             INSERT INTO messages (
                 id, seat_id, turn_id, seq, process_epoch, cli_version, role, content_md,
                 mentions_json, created_at, created_at_ms
             ) VALUES (
                 'msg-legacy-1', 'seat-legacy', 'turn-1', 1, 1, '1.0.0', 'assistant',
                 'legacy preserved message', '[]', '2026-01-01T00:00:00Z', 1
             );
             INSERT INTO whiteboard_artifacts (
                 artifact_id, project_id, title, sha256, byte_size, mime_type, provenance_kind,
                 source_branch, source_commit_sha, source_rel_path, blob_path, pinned_by_seat_id,
                 created_at, created_at_ms
             ) VALUES (
                 'art-legacy-1', 'proj-legacy', 'Notes',
                 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                 4, 'text/plain', 'repository',
                 'main', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'README.md',
                 'blobs/aaaa', 'seat-legacy', '2026-01-01T00:00:00Z', 1
             );
             PRAGMA user_version = 0;",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;
    }

    #[tokio::test]
    async fn real_head_legacy_v1_database_reconciles_with_equivalent_checks_backup_and_idempotent_reopen() {
        let dir = std::env::temp_dir().join(format!("acr-db-real-head-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        create_real_head_legacy_db(&db).await;

        let store = SqliteStore::open(&db, false).await.unwrap();

        let integrity: String = sqlx::query_scalar("PRAGMA integrity_check;")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(integrity, "ok");

        let user_version: i64 = sqlx::query_scalar("PRAGMA user_version;")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(user_version, i64::from(SCHEMA_VERSION));

        // Reconciled legacy DB records an honest `0001_init_reconciled` checksum, never masquerading
        // as a fresh `0001_init` install.
        let (mig_name, mig_checksum): (String, String) =
            sqlx::query_as("SELECT name, checksum FROM schema_migrations WHERE version = 1")
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(mig_name, V1_RECONCILED_MIGRATION_NAME);
        assert_eq!(mig_checksum, migration_checksum(V1_RECONCILED_CHECKSUM_SEED));
        assert_ne!(mig_checksum, migration_checksum(INITIAL_SCHEMA_SQL));

        // Verify a single recoverable pre-reconcile backup was created and retains the old schema/rows.
        let backups: Vec<PathBuf> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .contains(".bak-v1-reconcile-")
            })
            .collect();
        assert_eq!(backups.len(), 1, "expected exactly one pre-reconcile backup");
        {
            let backup_pool = open_raw_sqlite_pool(&backups[0]).await;
            let old_row: (i64, String) = sqlx::query_as(
                "SELECT process_epoch, cli_version FROM messages WHERE id = 'msg-legacy-1'",
            )
            .fetch_one(&backup_pool)
            .await
            .unwrap();
            assert_eq!(old_row, (1, "1.0.0".to_string()));
            let old_rewind: String = sqlx::query_scalar(
                "SELECT source_session FROM claude_rewind_resume WHERE seat_id = 'seat-legacy'",
            )
            .fetch_one(&backup_pool)
            .await
            .unwrap();
            assert_eq!(old_rewind, "sess-legacy");
            backup_pool.close().await;
        }

        // Verify lossless data preservation after reconciliation.
        let msg: (String, i64) = sqlx::query_as(
            "SELECT content_md, daemon_epoch FROM messages WHERE id = 'msg-legacy-1'",
        )
        .fetch_one(store.pool())
        .await
        .unwrap();
        assert_eq!(msg, ("legacy preserved message".to_string(), 1));
        let rewind: (String, String) = sqlx::query_as(
            "SELECT harness, source_session FROM seat_rewind_resume WHERE seat_id = 'seat-legacy'",
        )
        .fetch_one(store.pool())
        .await
        .unwrap();
        assert_eq!(rewind, ("claude_code".to_string(), "sess-legacy".to_string()));
        let acp_exec: Option<String> =
            sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = 'acp_executable'")
                .fetch_optional(store.pool())
                .await
                .unwrap();
        assert_eq!(acp_exec.as_deref(), Some("/opt/legacy-agy"));

        // Verify ALL 11 newly added CHECK constraints across all 9 tables are enforced equivalently.
        // 1. projects.default_models (invalid JSON and non-object JSON array)
        assert!(sqlx::raw_sql(
            "INSERT INTO projects (id, name, accent_color, shape_glyph, default_models, created_at, created_at_ms)
             VALUES ('p-bad-json', 'Bad', '#000', 'x', 'not-json', '2026-01-01T00:00:00Z', 1);"
        ).execute(store.pool()).await.is_err());
        assert!(sqlx::raw_sql(
            "INSERT INTO projects (id, name, accent_color, shape_glyph, default_models, created_at, created_at_ms)
             VALUES ('p-bad-arr', 'Bad', '#000', 'x', '[1,2]', '2026-01-01T00:00:00Z', 1);"
        ).execute(store.pool()).await.is_err());

        // 2. projects.auto_cleanup_worktrees_on_retire
        assert!(sqlx::raw_sql(
            "INSERT INTO projects (id, name, accent_color, shape_glyph, auto_cleanup_worktrees_on_retire, created_at, created_at_ms)
             VALUES ('p-bad-bool', 'Bad', '#000', 'x', 2, '2026-01-01T00:00:00Z', 1);"
        ).execute(store.pool()).await.is_err());

        // 3. seat_creation_requests.draft_json
        assert!(sqlx::raw_sql(
            "INSERT INTO seat_creation_requests (client_request_id, draft_json, seat_id)
             VALUES ('req-bad', '{bad', 'seat-legacy');"
        ).execute(store.pool()).await.is_err());

        // 4. seat_personas.persona_json
        assert!(sqlx::raw_sql(
            "INSERT INTO seat_personas (seat_id, persona_json, revision, updated_at)
             VALUES ('seat-legacy', '[]', 1, '2026-01-01T00:00:00Z');"
        ).execute(store.pool()).await.is_err());

        // 5. prompt_attachment_blobs.available (both INSERT and UPDATE)
        assert!(sqlx::raw_sql(
            "INSERT INTO prompt_attachment_blobs (sha256, size_bytes, created_at_ms, available)
             VALUES ('blob-bad', 10, 1, 2);"
        ).execute(store.pool()).await.is_err());
        sqlx::raw_sql(
            "INSERT INTO prompt_attachment_blobs (sha256, size_bytes, created_at_ms, available)
             VALUES ('blob-ok', 10, 1, 1);"
        ).execute(store.pool()).await.unwrap();
        assert!(sqlx::raw_sql(
            "UPDATE prompt_attachment_blobs SET available = 2 WHERE sha256 = 'blob-ok';"
        ).execute(store.pool()).await.is_err());

        // 6. prompt_attachments.used
        assert!(sqlx::raw_sql(
            "INSERT INTO prompt_attachments (attachment_id, sha256, owner, name, mime, kind, created_at, created_at_ms, used)
             VALUES ('att-bad', 'blob-ok', 'desktop', 'a.txt', 'text/plain', 'file', '2026-01-01T00:00:00Z', 1, 2);"
        ).execute(store.pool()).await.is_err());

        // 7 & 8. project_actions.steps_json and inputs_json
        assert!(sqlx::raw_sql(
            "INSERT INTO project_actions (id, project_id, name, steps_json, inputs_json, revision, position, created_at, updated_at)
             VALUES ('act-bad-1', 'proj-legacy', 'Build', '{bad', '[]', 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');"
        ).execute(store.pool()).await.is_err());
        assert!(sqlx::raw_sql(
            "INSERT INTO project_actions (id, project_id, name, steps_json, inputs_json, revision, position, created_at, updated_at)
             VALUES ('act-bad-2', 'proj-legacy', 'Build', '[]', '{bad', 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');"
        ).execute(store.pool()).await.is_err());
        sqlx::raw_sql(
            "INSERT INTO project_actions (id, project_id, name, steps_json, inputs_json, revision, position, created_at, updated_at)
             VALUES ('act-ok', 'proj-legacy', 'Build', '[]', '[]', 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');"
        ).execute(store.pool()).await.unwrap();

        // 9. project_action_runs.operation_ids
        assert!(sqlx::raw_sql(
            "INSERT INTO project_action_runs (run_id, action_id, project_id, daemon_epoch, principal_id, state, started_at_ms, operation_ids)
             VALUES ('run-bad', 'act-ok', 'proj-legacy', 1, 'desktop', 'succeeded', 1, '{bad');"
        ).execute(store.pool()).await.is_err());

        // 10. approval_decisions.resolution_json
        assert!(sqlx::raw_sql(
            "INSERT INTO approval_decisions (approval_id, principal_id, client_request_id, chosen_choice, resolution_json, decided_at, decided_at_ms)
             VALUES ('appr-legacy', 'desktop', 'crid-1', 'allow_once', '{bad', '2026-01-01T00:00:00Z', 1);"
        ).execute(store.pool()).await.is_err());

        // 11. agent_inbox.event_pending
        assert!(sqlx::raw_sql(
            "INSERT INTO agent_inbox (id, target_seat_id, sender_name, kind, text, post_id, root_id, depth, created_at_ms, event_pending)
             VALUES ('inb-bad', 'seat-legacy', 'Guild', 'mention', 'hi', 'post-1', 'root-legacy', 1, 1, 2);"
        ).execute(store.pool()).await.is_err());

        store.close().await;

        // Second open must be completely idempotent and create NO additional backup file.
        let store2 = SqliteStore::open(&db, false).await.unwrap();
        store2.close().await;
        let backups_after_reopen = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .contains(".bak-v1-reconcile-")
            })
            .count();
        assert_eq!(
            backups_after_reopen, 1,
            "second open on reconciled database must not write another backup"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn legacy_v1_database_with_invalid_historical_rows_is_rejected_without_dropping_rows() {
        let dir = std::env::temp_dir().join(format!("acr-db-bad-hist-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        create_real_head_legacy_db(&db).await;
        {
            let pool = open_raw_sqlite_pool(&db).await;
            sqlx::raw_sql(
                "INSERT INTO prompt_attachment_blobs (sha256, size_bytes, created_at_ms, available)
                 VALUES ('bad-legacy-blob', 42, 1, 2);",
            )
            .execute(&pool)
            .await
            .unwrap();
            pool.close().await;
        }

        let err = SqliteStore::open(&db, false)
            .await
            .err()
            .expect("historical row violating v1 CHECK must abort reconciliation");
        assert!(
            err.to_string().contains("prompt_attachment_blobs"),
            "unexpected error: {err}"
        );

        // Transaction rolled back cleanly: row is intact (never silently dropped) and user_version stays 0.
        let pool = open_raw_sqlite_pool(&db).await;
        let avail: i64 = sqlx::query_scalar(
            "SELECT available FROM prompt_attachment_blobs WHERE sha256 = 'bad-legacy-blob'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(avail, 2);
        let uv: i64 = sqlx::query_scalar("PRAGMA user_version;")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(uv, 0);
        pool.close().await;

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn future_or_conflicting_schema_version_metadata_refuses_writes_and_preserves_user_version() {
        let higher = SCHEMA_VERSION + 1;
        // Case A: PRAGMA user_version = higher while daemon_meta says current schema_version.
        let dir_a = std::env::temp_dir().join(format!("acr-db-fut-uv-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir_a).unwrap();
        let db_a = dir_a.join("guild.sqlite");
        {
            let store = SqliteStore::open(&db_a, false).await.unwrap();
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!("PRAGMA user_version = {higher};")))
                .execute(store.pool())
                .await
                .unwrap();
            store.close().await;
        }
        let err_a = SqliteStore::open(&db_a, false)
            .await
            .err()
            .expect("higher PRAGMA user_version alone must be refused");
        assert!(
            err_a.to_string().contains("conflicting schema versions"),
            "unexpected error: {err_a}"
        );
        {
            let pool = open_raw_sqlite_pool(&db_a).await;
            let uv: i64 = sqlx::query_scalar("PRAGMA user_version;")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(uv, i64::from(higher), "must not overwrite higher PRAGMA user_version");
            pool.close().await;
        }
        let _ = std::fs::remove_dir_all(&dir_a);

        // Case B: schema_migrations records higher version while daemon_meta and user_version say current.
        let dir_b = std::env::temp_dir().join(format!("acr-db-fut-mig-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir_b).unwrap();
        let db_b = dir_b.join("guild.sqlite");
        {
            let store = SqliteStore::open(&db_b, false).await.unwrap();
            sqlx::query(
                "INSERT INTO schema_migrations (version, name, checksum, applied_at, applied_at_ms)
                 VALUES (?, '0003_future', 'deadbeef', '2026-01-01T00:00:00Z', 1);",
            )
            .bind(i64::from(higher))
            .execute(store.pool())
            .await
            .unwrap();
            store.close().await;
        }
        let err_b = SqliteStore::open(&db_b, false)
            .await
            .err()
            .expect("higher schema_migrations version alone must be refused");
        assert!(
            err_b.to_string().contains("conflicting schema versions"),
            "unexpected error: {err_b}"
        );
        let _ = std::fs::remove_dir_all(&dir_b);

        // Case C: Conflicting PRAGMA user_version = 0 when schema_migrations already records v1.
        let dir_c = std::env::temp_dir().join(format!("acr-db-conflict-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir_c).unwrap();
        let db_c = dir_c.join("guild.sqlite");
        {
            let store = SqliteStore::open(&db_c, false).await.unwrap();
            sqlx::raw_sql("PRAGMA user_version = 0;")
                .execute(store.pool())
                .await
                .unwrap();
            store.close().await;
        }
        let err_c = SqliteStore::open(&db_c, false)
            .await
            .err()
            .expect("contradictory user_version=0 with schema_migrations v1 must fail closed");
        assert!(
            err_c.to_string().contains("conflicting schema versions"),
            "unexpected error: {err_c}"
        );
        {
            let pool = open_raw_sqlite_pool(&db_c).await;
            let uv: i64 = sqlx::query_scalar("PRAGMA user_version;")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(uv, 0, "conflicting metadata must be rejected without writing user_version");
            pool.close().await;
        }
        let _ = std::fs::remove_dir_all(&dir_c);
    }

    #[tokio::test]
    async fn fresh_v1_database_reopen_keeps_0001_init_checksum_and_writes_no_reconcile_backup() {
        let dir = std::env::temp_dir().join(format!("acr-db-fresh-v1-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("guild.sqlite");

        // Seed a genuine v1 database using only `MIGRATIONS[..1]`, then reopen on current version.
        {
            std::fs::write(&db, b"").unwrap();
            let pool = open_raw_sqlite_pool(&db).await;
            prepare_schema(&pool, Some(&db), &MIGRATIONS[..1], APP_VERSION)
                .await
                .unwrap();
            pool.close().await;
        }
        let store = SqliteStore::open(&db, false).await.unwrap();
        let (mig_name, mig_checksum): (String, String) =
            sqlx::query_as("SELECT name, checksum FROM schema_migrations WHERE version = 1")
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(mig_name, "0001_init");
        assert_eq!(mig_checksum, migration_checksum(INITIAL_SCHEMA_SQL));
        let user_version: i64 = sqlx::query_scalar("PRAGMA user_version;")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(user_version, i64::from(SCHEMA_VERSION));
        store.close().await;

        let backup_count = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .contains(".bak-v1-reconcile-")
            })
            .count();
        assert_eq!(backup_count, 0, "clean v1 reopen must not write any reconcile backup");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
