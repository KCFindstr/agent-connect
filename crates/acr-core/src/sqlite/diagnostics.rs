use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde::Serialize;
use sqlx::{Connection, SqliteConnection};

use crate::artifact_fs::{is_symlink_or_reparse, reject_symlink_or_reparse_ancestors_existing};
use crate::error::{CoreError, CoreResult, RejectionCode};

use super::{append_db_suffix, open_sqlite_connection, DiskWriterLease, SqliteStore};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseDiagnostics {
    pub journal_mode: String,
    pub quick_check: Vec<String>,
    pub schema_version: Option<u32>,
    pub daemon_epoch: Option<u64>,
    pub counts: BTreeMap<&'static str, Option<i64>>,
    pub db_file_bytes: u64,
    pub wal_file_bytes: Option<u64>,
    pub shm_file_bytes: Option<u64>,
    pub page_size: u64,
    pub page_count: u64,
    pub freelist_count: u64,
    pub estimated_free_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalCheckpointReport {
    pub busy: i64,
    pub log_frames: i64,
    pub checkpointed_frames: i64,
    pub wal_bytes_before: Option<u64>,
    pub wal_bytes_after: Option<u64>,
}

/// The checkpoint row remains available even if closing or verifying the files fails.
#[derive(Debug)]
pub struct WalCheckpointOutcome {
    pub report: WalCheckpointReport,
    pub post_error: Option<CoreError>,
}

impl SqliteStore {
    pub async fn inspect_database(path: &Path) -> CoreResult<DatabaseDiagnostics> {
        verify_db_path_no_symlinks(path)?;
        verify_sqlite_sidecars(path)?;
        let db_file_bytes = inspect_regular_no_follow(path)?
            .ok_or_else(|| CoreError::NotFound(format!("database `{}`", path.display())))?;
        let wal_file_bytes = inspect_regular_no_follow(&append_db_suffix(path, "-wal"))?;
        let shm_file_bytes = inspect_regular_no_follow(&append_db_suffix(path, "-shm"))?;
        let wal_mode = {
            let mut db_file = File::open(path).map_err(diagnostics_io_error)?;
            read_wal_mode(&mut db_file)?
        };
        if !wal_mode {
            verify_no_hot_journal(path)?;
        }
        // Open clean WAL files (no non-empty WAL and no SHM) as immutable so SQLite does not
        // materialize a `-shm` sidecar during read-only inspection.
        let immutable = wal_file_bytes.unwrap_or(0) == 0 && shm_file_bytes.is_none();
        let storage_error = |err: sqlx::Error| CoreError::Storage(err.to_string());
        let mut conn = open_sqlite_connection(path, true, immutable).await?;
        let result = Self::inspect_connection(
            &mut conn,
            immutable && wal_mode,
            db_file_bytes,
            wal_file_bytes,
            shm_file_bytes,
        )
        .await;
        let closed = conn.close().await;
        let diagnostics = result?;
        closed.map_err(storage_error)?;
        Ok(diagnostics)
    }

    async fn inspect_connection(
        conn: &mut SqliteConnection,
        immutable_wal_mode: bool,
        db_file_bytes: u64,
        wal_file_bytes: Option<u64>,
        shm_file_bytes: Option<u64>,
    ) -> CoreResult<DatabaseDiagnostics> {
        let storage_error = |err: sqlx::Error| CoreError::Storage(err.to_string());
        let mut tx = conn.begin().await.map_err(storage_error)?;
        // SQLite reports DELETE for immutable connections, including WAL-mode files.
        let journal_mode = if immutable_wal_mode {
            "wal".to_owned()
        } else {
            sqlx::query_scalar("PRAGMA journal_mode")
                .fetch_one(&mut *tx)
                .await
                .map_err(storage_error)?
        };
        let quick_check = sqlx::query_scalar("PRAGMA quick_check")
            .fetch_all(&mut *tx)
            .await
            .map_err(storage_error)?;
        let page_size: u64 = sqlx::query_scalar("PRAGMA page_size")
            .fetch_one(&mut *tx)
            .await
            .map_err(storage_error)?;
        let page_count: u64 = sqlx::query_scalar("PRAGMA page_count")
            .fetch_one(&mut *tx)
            .await
            .map_err(storage_error)?;
        let freelist_count: u64 = sqlx::query_scalar("PRAGMA freelist_count")
            .fetch_one(&mut *tx)
            .await
            .map_err(storage_error)?;
        let tables: Vec<String> =
            sqlx::query_scalar("SELECT name FROM sqlite_schema WHERE type = 'table'")
                .fetch_all(&mut *tx)
                .await
                .map_err(storage_error)?;
        let mut schema_version = None;
        let mut daemon_epoch = None;
        if tables.iter().any(|table| table == "daemon_meta") {
            let meta: Vec<(String, String)> = sqlx::query_as(
                "SELECT key, value FROM daemon_meta WHERE key IN ('schema_version', 'daemon_epoch')",
            )
            .fetch_all(&mut *tx).await.map_err(storage_error)?;
            for (key, value) in meta {
                let bad_value = || CoreError::Storage(format!("invalid {key} in daemon_meta"));
                match key.as_str() {
                    "schema_version" => {
                        schema_version = Some(value.parse().map_err(|_| bad_value())?)
                    }
                    "daemon_epoch" => daemon_epoch = Some(value.parse().map_err(|_| bad_value())?),
                    _ => {}
                }
            }
        }
        let mut counts = BTreeMap::new();
        for (name, table) in [
            ("projects", "projects"),
            ("seats", "seat_instances"),
            ("town_tiles", "town_tiles"),
            ("town_objects", "town_objects"),
            ("activity_log", "activity_log"),
        ] {
            let count = if tables.iter().any(|present| present == table) {
                Some(
                    sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(storage_error)?,
                )
            } else {
                None
            };
            counts.insert(name, count);
        }

        tx.commit().await.map_err(storage_error)?;
        Ok(DatabaseDiagnostics {
            journal_mode,
            quick_check,
            schema_version,
            daemon_epoch,
            counts,
            db_file_bytes,
            wal_file_bytes,
            shm_file_bytes,
            page_size,
            page_count,
            freelist_count,
            estimated_free_bytes: freelist_count.saturating_mul(page_size),
        })
    }

    /// Runs an offline truncating checkpoint without opening the migrating writer pool.
    pub async fn checkpoint_wal_truncate(path: &Path) -> CoreResult<WalCheckpointOutcome> {
        verify_db_path_no_symlinks(path)?;
        let _lease = DiskWriterLease::acquire(path).map_err(|err| match err {
            CoreError::Rejected {
                code: RejectionCode::WriterLeaseHeld,
                message,
            } => CoreError::rejected(
                RejectionCode::WriterLeaseHeld,
                format!("--checkpoint requires the daemon to be stopped ({message})"),
            ),
            other => other,
        })?;
        verify_sqlite_sidecars(path)?;
        let wal_path = append_db_suffix(path, "-wal");
        let wal_bytes_before = inspect_regular_no_follow(&wal_path)?;
        let journal_path = append_db_suffix(path, "-journal");
        if let Some(journal_bytes) = inspect_regular_no_follow(&journal_path)? {
            if journal_bytes != 0 {
                return Err(CoreError::Storage(
                    "SQLite rollback journal is non-empty and requires recovery before checkpoint"
                        .into(),
                ));
            }
        }
        let wal_mode = {
            let mut db_file = File::open(path).map_err(diagnostics_io_error)?;
            read_wal_mode(&mut db_file)?
        };
        let storage_error = |err: sqlx::Error| CoreError::Storage(err.to_string());

        let mut conn = open_sqlite_connection(path, !wal_mode, false).await?;
        disable_checkpoint_on_close(&mut conn).await?;
        if wal_mode {
            // Initialize the existing WAL pager without changing the journal mode or schema.
            sqlx::query("PRAGMA schema_version")
                .fetch_one(&mut conn)
                .await
                .map_err(storage_error)?;
        }

        let checkpoint = sqlx::query_as("PRAGMA wal_checkpoint(TRUNCATE)")
            .fetch_one(&mut conn)
            .await;
        let closed = conn.close().await;
        let (busy, log_frames, checkpointed_frames) = checkpoint.map_err(storage_error)?;
        Ok(finish_checkpoint(
            WalCheckpointReport {
                busy,
                log_frames,
                checkpointed_frames,
                wal_bytes_before,
                wal_bytes_after: None,
            },
            closed,
            &wal_path,
        ))
    }
}

fn finish_checkpoint(
    mut report: WalCheckpointReport,
    closed: Result<(), sqlx::Error>,
    wal_path: &Path,
) -> WalCheckpointOutcome {
    let mut post_errors = Vec::new();
    if let Err(err) = closed {
        post_errors.push(format!("closing SQLite after checkpoint failed: {err}"));
    }
    match inspect_regular_no_follow(wal_path) {
        Ok(bytes) => report.wal_bytes_after = bytes,
        Err(err) => post_errors.push(err.to_string()),
    }
    WalCheckpointOutcome {
        report,
        post_error: (!post_errors.is_empty()).then(|| CoreError::Storage(post_errors.join(". "))),
    }
}

fn verify_db_path_no_symlinks(path: &Path) -> CoreResult<()> {
    let meta = fs::symlink_metadata(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            CoreError::NotFound(format!("database `{}`", path.display()))
        } else {
            CoreError::Storage(format!("failed inspecting database `{}`: {err}", path.display()))
        }
    })?;
    if is_symlink_or_reparse(&meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!("blocked symlink/reparse point at `{}`", path.display()),
        ));
    }
    if !meta.is_file() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("database `{}` is not a regular file", path.display()),
        ));
    }
    reject_symlink_or_reparse_ancestors_existing(path)
}

fn inspect_regular_no_follow(path: &Path) -> CoreResult<Option<u64>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "SQLite entry `{}` must be a regular non-symlink/non-reparse file",
                        path.display()
                    ),
                ));
            }
            Ok(Some(meta.len()))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(CoreError::Storage(format!(
            "failed inspecting `{}`: {err}",
            path.display()
        ))),
    }
}

fn verify_sqlite_sidecars(db_path: &Path) -> CoreResult<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        inspect_regular_no_follow(&append_db_suffix(db_path, suffix))?;
    }
    Ok(())
}

async fn disable_checkpoint_on_close(conn: &mut SqliteConnection) -> CoreResult<()> {
    use std::ffi::{c_int, c_void};
    extern "C" {
        fn sqlite3_db_config(db: *mut c_void, op: c_int, ...) -> c_int;
    }
    const SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE: c_int = 1006;
    let mut handle = conn
        .lock_handle()
        .await
        .map_err(|err| CoreError::Storage(err.to_string()))?;
    // Prevent an implicit checkpoint on close, including after a busy or failed TRUNCATE.
    let rc = unsafe {
        sqlite3_db_config(
            handle.as_raw_handle().as_ptr().cast(),
            SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE,
            1 as c_int,
            std::ptr::null_mut::<c_int>(),
        )
    };
    if rc != 0 {
        return Err(CoreError::Storage(format!(
            "disabling SQLite checkpoint on close failed (rc={rc})"
        )));
    }
    Ok(())
}

fn read_at(file: &mut File, buffer: &mut [u8], offset: u64) -> std::io::Result<usize> {
    file.seek(SeekFrom::Start(offset))?;
    file.read(buffer)
}

fn read_wal_mode(file: &mut File) -> CoreResult<bool> {
    let mut header = [0; 20];
    let read = read_at(file, &mut header, 0).map_err(diagnostics_io_error)?;
    Ok(read == header.len() && &header[..16] == b"SQLite format 3\0" && header[18..20] == [2, 2])
}

fn diagnostics_io_error(err: std::io::Error) -> CoreError {
    CoreError::Storage(format!("SQLite diagnostics I/O failed: {err}"))
}

fn verify_no_hot_journal(db_path: &Path) -> CoreResult<()> {
    let journal_path = append_db_suffix(db_path, "-journal");
    if inspect_regular_no_follow(&journal_path)?.is_none() {
        return Ok(());
    }
    let mut journal = match File::open(&journal_path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(diagnostics_io_error(err)),
    };
    // SQLite can leave a persisted journal with a zeroed header after a clean commit.
    let mut first_byte = [0];
    read_at(&mut journal, &mut first_byte, 0).map_err(diagnostics_io_error)?;
    if first_byte[0] != 0 {
        return Err(CoreError::Storage(
            "SQLite rollback journal requires recovery before a read-only inspection".into(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busy_checkpoint_row_survives_post_checkpoint_stat_failure() {
        let dir =
            std::env::temp_dir().join(format!("acr-doctor-post-stat-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let wal_dir = dir.join("guild.sqlite-wal");
        std::fs::create_dir(&wal_dir).unwrap();
        let outcome = finish_checkpoint(
            WalCheckpointReport {
                busy: 1,
                log_frames: 3,
                checkpointed_frames: 1,
                wal_bytes_before: Some(3),
                wal_bytes_after: None,
            },
            Ok(()),
            &wal_dir,
        );
        assert_eq!(outcome.report.busy, 1);
        assert_eq!(outcome.report.log_frames, 3);
        assert_eq!(outcome.report.checkpointed_frames, 1);
        assert_eq!(outcome.report.wal_bytes_before, Some(3));
        assert_eq!(outcome.report.wal_bytes_after, None);
        assert!(outcome.post_error.is_some());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn diagnostics_count_free_pages() {
        let dir =
            std::env::temp_dir().join(format!("acr-doctor-freelist-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        let writer = SqliteStore::open(&db, false).await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE doctor_freelist (payload BLOB);
             INSERT INTO doctor_freelist VALUES (zeroblob(1048576));
             DROP TABLE doctor_freelist;",
        )
        .execute(writer.pool())
        .await
        .unwrap();
        let freelist_count: u64 = sqlx::query_scalar("PRAGMA freelist_count")
            .fetch_one(writer.pool())
            .await
            .unwrap();
        assert!(freelist_count > 0);
        writer.close().await;
        let diagnostics = SqliteStore::inspect_database(&db).await.unwrap();
        assert_eq!(diagnostics.freelist_count, freelist_count);
        assert_eq!(
            diagnostics.estimated_free_bytes,
            freelist_count * diagnostics.page_size
        );
        drop(writer);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sidecar_check_never_follows_symlinks_or_junctions() {
        let dir = std::env::temp_dir().join(format!("acr-doctor-sidecar-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        let wal = dir.join("guild.sqlite-wal");
        let target = dir.join("different-file");
        std::fs::write(&db, b"database").unwrap();
        std::fs::write(&target, b"unrelated file with a different length").unwrap();
        assert_eq!(inspect_regular_no_follow(&wal).unwrap(), None);
        std::fs::write(&wal, b"wal").unwrap();
        assert_eq!(inspect_regular_no_follow(&wal).unwrap(), Some(3));
        std::fs::remove_file(&wal).unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &wal).unwrap();
        #[cfg(windows)]
        if let Err(err) = std::os::windows::fs::symlink_file(&target, &wal) {
            // A junction exercises the same reparse-point guard on hosts without symlink privilege.
            assert_eq!(err.raw_os_error(), Some(1314));
            let target_dir = dir.join("different-directory");
            std::fs::create_dir(&target_dir).unwrap();
            assert!(std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&wal)
                .arg(&target_dir)
                .output()
                .unwrap()
                .status
                .success());
        }
        assert!(verify_sqlite_sidecars(&db).is_err());
        assert!(inspect_regular_no_follow(&wal).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
