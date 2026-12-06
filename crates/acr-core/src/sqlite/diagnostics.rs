use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};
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
        let storage_error = |err: sqlx::Error| CoreError::Storage(err.to_string());
        let snapshot = Snapshot::capture(path)?;
        let mut conn =
            open_sqlite_connection(&snapshot.db_path, true, !snapshot.has_wal).await?;
        let result = Self::inspect_snapshot(&mut conn, &snapshot).await;
        let closed = conn.close().await;
        let diagnostics = result?;
        closed.map_err(storage_error)?;
        Ok(diagnostics)
    }

    async fn inspect_snapshot(
        conn: &mut SqliteConnection,
        snapshot: &Snapshot,
    ) -> CoreResult<DatabaseDiagnostics> {
        let storage_error = |err: sqlx::Error| CoreError::Storage(err.to_string());
        let mut tx = conn.begin().await.map_err(storage_error)?;
        // SQLite reports DELETE for immutable connections, including WAL-mode files.
        let journal_mode = if snapshot.wal_mode {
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
            db_file_bytes: snapshot.db_bytes,
            wal_file_bytes: snapshot.wal_bytes,
            shm_file_bytes: snapshot.shm_bytes,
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
            let mut db_file = File::open(path).map_err(snapshot_io_error)?;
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

fn open_regular_no_follow(path: &Path) -> CoreResult<Option<(File, u64)>> {
    if inspect_regular_no_follow(path)?.is_none() {
        return Ok(None);
    }
    match File::open(path) {
        Ok(file) => {
            let meta = file.metadata().map_err(snapshot_io_error)?;
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "SQLite entry `{}` must be a regular non-symlink/non-reparse file",
                        path.display()
                    ),
                ));
            }
            Ok(Some((file, meta.len())))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(snapshot_io_error(err)),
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
    let read = read_at(file, &mut header, 0).map_err(snapshot_io_error)?;
    Ok(read == header.len() && &header[..16] == b"SQLite format 3\0" && header[18..20] == [2, 2])
}

fn snapshot_io_error(err: std::io::Error) -> CoreError {
    CoreError::Storage(format!("SQLite diagnostics snapshot I/O failed: {err}"))
}

/// Copies or hashes exactly the sampled length. The second pass detects a WAL reset,
/// append, or checkpoint during the copy, even when the filesystem doesn't update mtime.
fn snapshot_digest(
    file: &mut File,
    bytes: u64,
    mut output: Option<&mut File>,
) -> CoreResult<Option<sha2::digest::Output<Sha256>>> {
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    let mut offset = 0;
    while offset < bytes {
        let want = (bytes - offset).min(buffer.len() as u64) as usize;
        let len = read_at(file, &mut buffer[..want], offset).map_err(snapshot_io_error)?;
        if len == 0 {
            return Ok(None);
        }
        hash.update(&buffer[..len]);
        if let Some(ref mut output) = output {
            output
                .write_all(&buffer[..len])
                .map_err(snapshot_io_error)?;
        }
        offset += len as u64;
    }
    Ok(Some(hash.finalize()))
}

const WAL_HEADER_BYTES: u64 = 32;
const WAL_FRAME_HEADER_BYTES: u64 = 24;
const WAL_INDEX_HEADER_BYTES: usize = 48;
const WAL_VERSION: u32 = 3_007_000;

fn native_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_ne_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn big_endian_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn wal_checksum(
    bytes: &[u8],
    [mut first, mut second]: [u32; 2],
    word: fn([u8; 4]) -> u32,
) -> [u32; 2] {
    for pair in bytes.as_chunks::<8>().0 {
        first = first
            .wrapping_add(word(pair[..4].try_into().unwrap()))
            .wrapping_add(second);
        second = second
            .wrapping_add(word(pair[4..].try_into().unwrap()))
            .wrapping_add(first);
    }
    [first, second]
}

fn valid_index_header(header: &[u8]) -> bool {
    if native_u32(header, 0) != WAL_VERSION || header[12] != 1 || header[13] > 1 {
        return false;
    }
    wal_checksum(&header[..40], [0, 0], u32::from_ne_bytes)
        == [native_u32(header, 40), native_u32(header, 44)]
}

fn read_at_exact(file: &mut File, mut buffer: &mut [u8], mut offset: u64) -> CoreResult<bool> {
    while !buffer.is_empty() {
        let read = read_at(file, buffer, offset).map_err(snapshot_io_error)?;
        if read == 0 {
            return Ok(false);
        }
        offset += read as u64;
        buffer = &mut buffer[read..];
    }
    Ok(true)
}

/// Returns None for an unpublished or torn sample. SQLite publishes the second
/// header first and the first header last, separated by a memory barrier.
fn published_wal_index(shm: &mut File) -> CoreResult<Option<[u8; WAL_INDEX_HEADER_BYTES]>> {
    let mut first = [0; WAL_INDEX_HEADER_BYTES];
    let mut second = [0; WAL_INDEX_HEADER_BYTES];
    if !read_at_exact(shm, &mut first, 0)?
        || !read_at_exact(shm, &mut second, WAL_INDEX_HEADER_BYTES as u64)?
        || !valid_index_header(&first)
        || first != second
    {
        return Ok(None);
    }

    Ok(Some(first))
}

fn published_wal_boundary(index: &[u8; WAL_INDEX_HEADER_BYTES], wal_bytes: u64) -> Option<u64> {
    let frames = u64::from(native_u32(index, 16));
    if frames == 0 {
        return Some(0);
    }
    let encoded_page_size = u64::from(u16::from_ne_bytes([index[14], index[15]]));
    // The WAL index stores 65536 as 1.
    let page_size = if encoded_page_size == 1 {
        65_536
    } else {
        encoded_page_size
    };
    if !(512..=65_536).contains(&page_size) || !page_size.is_power_of_two() {
        return None;
    }
    let boundary = WAL_HEADER_BYTES + frames * (WAL_FRAME_HEADER_BYTES + page_size);
    (boundary <= wal_bytes).then_some(boundary)
}

/// Verify the bytes SQLite will recover from, including every frame's rolling checksum.
fn verify_published_wal(
    wal: &mut File,
    index: &[u8; WAL_INDEX_HEADER_BYTES],
    boundary: u64,
) -> CoreResult<bool> {
    let frames = u64::from(native_u32(index, 16));
    let page_size = (boundary - WAL_HEADER_BYTES) / frames - WAL_FRAME_HEADER_BYTES;
    let mut header = [0; WAL_HEADER_BYTES as usize];
    if !read_at_exact(wal, &mut header, 0)?
        || big_endian_u32(&header, 0) != (0x377f_0682 | u32::from(index[13]))
        || big_endian_u32(&header, 4) != WAL_VERSION
        || u64::from(big_endian_u32(&header, 8)) != page_size
        || header[16..24] != index[32..40]
    {
        return Ok(false);
    }
    let word = if index[13] == 0 {
        u32::from_le_bytes
    } else {
        u32::from_be_bytes
    };
    let mut checksum = wal_checksum(&header[..24], [0, 0], word);
    if checksum != [big_endian_u32(&header, 24), big_endian_u32(&header, 28)] {
        return Ok(false);
    }

    let frame_bytes = WAL_FRAME_HEADER_BYTES + page_size;
    let mut frame = vec![0; frame_bytes as usize];
    for offset in (WAL_HEADER_BYTES..boundary).step_by(frame.len()) {
        if !read_at_exact(wal, &mut frame, offset)?
            || big_endian_u32(&frame, 0) == 0
            || frame[8..16] != header[16..24]
        {
            return Ok(false);
        }
        checksum = wal_checksum(&frame[..8], checksum, word);
        checksum = wal_checksum(&frame[WAL_FRAME_HEADER_BYTES as usize..], checksum, word);
        if checksum != [big_endian_u32(&frame, 16), big_endian_u32(&frame, 20)] {
            return Ok(false);
        }
    }
    let committed_pages = big_endian_u32(&frame, 4);
    Ok(committed_pages != 0
        && committed_pages == native_u32(index, 20)
        && checksum == [native_u32(index, 24), native_u32(index, 28)])
}

struct TempSnapshotDir {
    path: PathBuf,
}

impl TempSnapshotDir {
    fn create() -> CoreResult<Self> {
        let path = std::env::temp_dir().join(format!("acr-doctor-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path)
            .map_err(|err| CoreError::Storage(format!("creating diagnostics snapshot dir: {err}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o700));
        }
        Ok(Self { path })
    }
}

impl Drop for TempSnapshotDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct Snapshot {
    _dir: TempSnapshotDir,
    db_path: PathBuf,
    db_bytes: u64,
    wal_bytes: Option<u64>,
    shm_bytes: Option<u64>,
    has_wal: bool,
    wal_mode: bool,
}

impl Snapshot {
    fn capture(db_path: &Path) -> CoreResult<Self> {
        let wal_path = append_db_suffix(db_path, "-wal");
        let shm_path = append_db_suffix(db_path, "-shm");
        for _ in 0..3 {
            verify_sqlite_sidecars(db_path)?;
            let mut db_file = File::open(db_path).map_err(snapshot_io_error)?;
            let db_bytes = db_file.metadata().map_err(snapshot_io_error)?.len();
            let mut wal_file = open_regular_no_follow(&wal_path)?;
            let mut shm_file = open_regular_no_follow(&shm_path)?;
            let wal_bytes = wal_file.as_ref().map(|(_, bytes)| *bytes);
            let shm_bytes = shm_file.as_ref().map(|(_, bytes)| *bytes);
            let (published, copy_bytes) = if let Some((ref mut shm, _)) = shm_file {
                let Some(index) = published_wal_index(shm)? else {
                    continue;
                };
                let Some(boundary) = published_wal_boundary(&index, wal_bytes.unwrap_or(0)) else {
                    continue;
                };
                (Some(index), boundary)
            } else {
                (None, wal_bytes.unwrap_or(0))
            };
            let wal_mode = read_wal_mode(&mut db_file)?;
            if !wal_mode {
                verify_no_hot_journal(db_path)?;
            }

            let dir = TempSnapshotDir::create()?;
            let snapshot_db_path = dir.path.join("diagnostics.sqlite");
            let mut snapshot_file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&snapshot_db_path)
                .map_err(snapshot_io_error)?;
            let db_digest = snapshot_digest(&mut db_file, db_bytes, Some(&mut snapshot_file))?;
            drop(snapshot_file);

            let captured_wal = if let (Some((ref mut wal, _)), true) = (&mut wal_file, copy_bytes > 0)
            {
                let mut snapshot_wal = OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .open(dir.path.join("diagnostics.sqlite-wal"))
                    .map_err(snapshot_io_error)?;
                let digest = snapshot_digest(wal, copy_bytes, Some(&mut snapshot_wal))?;
                if digest.is_none() || digest != snapshot_digest(wal, copy_bytes, None)? {
                    continue;
                }
                Some(snapshot_wal)
            } else {
                None
            };
            let stable_db =
                db_digest.is_some() && db_digest == snapshot_digest(&mut db_file, db_bytes, None)?;
            if !wal_mode {
                verify_no_hot_journal(db_path)?;
            }
            let stable_index = match shm_file {
                Some((ref mut shm, _)) => published_wal_index(shm)? == published,
                None => true,
            };
            if stable_db
                && stable_index
                && inspect_regular_no_follow(db_path)? == Some(db_bytes)
                && inspect_regular_no_follow(&wal_path)? == wal_bytes
                && inspect_regular_no_follow(&shm_path)? == shm_bytes
            {
                if let (Some(index), Some(mut file)) = (published, captured_wal) {
                    if !verify_published_wal(&mut file, &index, copy_bytes)? {
                        return Err(CoreError::rejected(
                            RejectionCode::Conflict,
                            "SQLite WAL checksum chain or commit does not match the published WAL index",
                        ));
                    }
                }
                return Ok(Self {
                    _dir: dir,
                    db_path: snapshot_db_path,
                    db_bytes,
                    wal_bytes,
                    shm_bytes,
                    has_wal: copy_bytes > 0,
                    wal_mode,
                });
            }
        }
        Err(CoreError::rejected(
            RejectionCode::Conflict,
            "SQLite database, WAL, or published WAL index changed during diagnostics snapshot",
        ))
    }
}

fn verify_no_hot_journal(db_path: &Path) -> CoreResult<()> {
    if let Some((mut journal, _)) = open_regular_no_follow(&append_db_suffix(db_path, "-journal"))?
    {
        // SQLite can leave a persisted journal with a zeroed header after a clean commit.
        let mut first_byte = [0];
        read_at(&mut journal, &mut first_byte, 0).map_err(snapshot_io_error)?;
        if first_byte[0] != 0 {
            return Err(CoreError::Storage(
                "SQLite rollback journal requires recovery before a read-only inspection".into(),
            ));
        }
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
