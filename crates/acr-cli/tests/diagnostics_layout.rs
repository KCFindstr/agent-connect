use std::ffi::{c_char, c_int, c_void, CString};
use std::path::Path;
use std::process::{Command, Output};

use acr_core::settings::CampusLayoutExport;
use acr_core::sqlite::SqliteStore;
use serde_json::Value;
use uuid::Uuid;

fn command(dir: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_acr"));
    command
        .current_dir(dir)
        .env("HOME", dir)
        .env("USERPROFILE", dir)
        .env("LOCALAPPDATA", dir)
        .env("CODEX_HOME", dir.join("codex-home"))
        .env("CLAUDE_CONFIG_DIR", dir.join("claude-home"))
        .env("PATH", dir);
    command
}

fn assert_success(output: Output) -> Vec<u8> {
    assert!(
        output.status.success(),
        "acr failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

// An independent SQLite client can hold a read transaction without taking the ACR
// writer lease. Use the same bundled SQLite library as the CLI for these fixtures.
extern "C" {
    fn sqlite3_open_v2(
        filename: *const c_char,
        db: *mut *mut c_void,
        flags: c_int,
        vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_exec(
        db: *mut c_void,
        sql: *const c_char,
        callback: Option<
            unsafe extern "C" fn(*mut c_void, c_int, *mut *mut c_char, *mut *mut c_char) -> c_int,
        >,
        context: *mut c_void,
        message: *mut *mut c_char,
    ) -> c_int;
    fn sqlite3_close(db: *mut c_void) -> c_int;
}

struct TestSqlite(*mut c_void);

impl TestSqlite {
    fn open(path: &Path) -> Self {
        const READ_WRITE_CREATE: c_int = 0x02 | 0x04;
        let path = CString::new(path.to_str().unwrap()).unwrap();
        let mut db = Self(std::ptr::null_mut());
        let rc = unsafe {
            sqlite3_open_v2(
                path.as_ptr(),
                &mut db.0,
                READ_WRITE_CREATE,
                std::ptr::null(),
            )
        };
        assert_eq!(rc, 0, "opening SQLite fixture");
        db
    }

    fn exec(&self, sql: &str) {
        let rc = self.try_exec(sql);
        assert_eq!(rc, 0, "{sql}");
    }

    fn try_exec(&self, sql: &str) -> c_int {
        let statement = CString::new(sql).unwrap();
        unsafe {
            sqlite3_exec(
                self.0,
                statement.as_ptr(),
                None,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        }
    }
}

impl Drop for TestSqlite {
    fn drop(&mut self) {
        unsafe { sqlite3_close(self.0) };
    }
}

fn run_child_helper(mode: &str, envs: &[(&str, &std::ffi::OsStr)]) {
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args([
        "--exact",
        "child_process_helper",
        "--ignored",
        "--test-threads=1",
    ])
    .env("ACR_DIAG_CHILD_MODE", mode);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let output = cmd.output().unwrap();
    assert!(
        output.status.success(),
        "child helper `{mode}` failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn sample_file_in_child(path: &Path) -> Vec<u8> {
    let out = std::env::temp_dir().join(format!("acr-diag-sample-{}", Uuid::new_v4()));
    run_child_helper(
        "sample",
        &[
            ("ACR_DIAG_CHILD_PATH", path.as_os_str()),
            ("ACR_DIAG_CHILD_OUT", out.as_os_str()),
        ],
    );
    let bytes = std::fs::read(&out).unwrap();
    let _ = std::fs::remove_file(&out);
    bytes
}

fn copy_file_in_child(src: &Path, dst: &Path) {
    let bytes = sample_file_in_child(src);
    std::fs::write(dst, bytes).unwrap();
}

#[cfg(windows)]
fn assert_shm_dms_lock_held(shm: &Path, _writer_pid: u32) {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: *mut c_void,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn LockFileEx(
            h_file: *mut c_void,
            dw_flags: u32,
            dw_reserved: u32,
            n_number_of_bytes_to_lock_low: u32,
            n_number_of_bytes_to_lock_high: u32,
            lp_overlapped: *mut Overlapped,
        ) -> c_int;
        fn UnlockFileEx(
            h_file: *mut c_void,
            dw_reserved: u32,
            n_number_of_bytes_to_unlock_low: u32,
            n_number_of_bytes_to_unlock_high: u32,
            lp_overlapped: *mut Overlapped,
        ) -> c_int;
    }
    const LOCKFILE_FAIL_IMMEDIATELY: u32 = 0x0000_0001;
    const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x0000_0002;
    const ERROR_LOCK_VIOLATION: i32 = 33;
    const SQLITE_SHM_DMS_BYTE: u32 = 128;

    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(shm)
        .unwrap();
    let mut ov = Overlapped {
        internal: 0,
        internal_high: 0,
        offset: SQLITE_SHM_DMS_BYTE,
        offset_high: 0,
        h_event: std::ptr::null_mut(),
    };
    let acquired = unsafe {
        LockFileEx(
            file.as_raw_handle(),
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            1,
            0,
            &mut ov,
        )
    };
    if acquired != 0 {
        unsafe {
            UnlockFileEx(file.as_raw_handle(), 0, 1, 0, &mut ov);
        }
        panic!(
            "expected live writer to hold shared SQLite SHM DMS lock at byte 128 of {}",
            shm.display()
        );
    }
    let err = std::io::Error::last_os_error();
    assert_eq!(
        err.raw_os_error(),
        Some(ERROR_LOCK_VIOLATION),
        "unexpected LockFileEx error probing SHM DMS byte 128: {err}"
    );
}

#[cfg(unix)]
fn assert_shm_dms_lock_held(shm: &Path, writer_pid: u32) {
    use std::os::fd::AsRawFd;

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[repr(C)]
    struct PosixFlock {
        l_type: i16,
        l_whence: i16,
        l_start: i64,
        l_len: i64,
        l_pid: i32,
    }
    #[cfg(target_vendor = "apple")]
    #[repr(C)]
    struct PosixFlock {
        l_start: i64,
        l_len: i64,
        l_pid: i32,
        l_type: i16,
        l_whence: i16,
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    const F_GETLK: c_int = 5;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    const F_WRLCK: i16 = 1;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    const F_UNLCK: i16 = 2;

    #[cfg(target_vendor = "apple")]
    const F_GETLK: c_int = 7;
    #[cfg(target_vendor = "apple")]
    const F_WRLCK: i16 = 3;
    #[cfg(target_vendor = "apple")]
    const F_UNLCK: i16 = 2;

    const SEEK_SET: i16 = 0;
    const SQLITE_SHM_DMS_BYTE: i64 = 128;

    extern "C" {
        fn fcntl(fd: c_int, cmd: c_int, ...) -> c_int;
    }

    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(shm)
        .unwrap();
    let mut fl = PosixFlock {
        l_type: F_WRLCK,
        l_whence: SEEK_SET,
        l_start: SQLITE_SHM_DMS_BYTE,
        l_len: 1,
        l_pid: 0,
    };
    let rc = unsafe { fcntl(file.as_raw_fd(), F_GETLK, &mut fl) };
    assert_eq!(
        rc,
        0,
        "fcntl(F_GETLK) failed on {}: {}",
        shm.display(),
        std::io::Error::last_os_error()
    );
    assert_ne!(
        fl.l_type,
        F_UNLCK,
        "expected live writer to hold POSIX SHM DMS lock at byte 128 of {}",
        shm.display()
    );
    assert_eq!(
        fl.l_pid as u32, writer_pid,
        "expected POSIX SHM DMS lock owner PID to match live writer"
    );
}

fn assert_writer_locks_held_in_child(db: &Path, shm: &Path, legacy_lock: &Path) {
    let writer_pid = std::ffi::OsString::from(std::process::id().to_string());
    run_child_helper(
        "assert_writer_locks",
        &[
            ("ACR_DIAG_CHILD_DB", db.as_os_str()),
            ("ACR_DIAG_CHILD_SHM", shm.as_os_str()),
            ("ACR_DIAG_CHILD_LEGACY_LOCK", legacy_lock.as_os_str()),
            ("ACR_DIAG_WRITER_PID", writer_pid.as_os_str()),
        ],
    );
}

#[test]
#[ignore = "child-process helper invoked by diagnostics_layout live-lock tests"]
fn child_process_helper() {
    let Ok(mode) = std::env::var("ACR_DIAG_CHILD_MODE") else {
        return;
    };
    match mode.as_str() {
        "sample" => {
            let src = std::env::var_os("ACR_DIAG_CHILD_PATH").unwrap();
            let dst = std::env::var_os("ACR_DIAG_CHILD_OUT").unwrap();
            let bytes = std::fs::read(Path::new(&src)).unwrap();
            std::fs::write(Path::new(&dst), bytes).unwrap();
        }
        "assert_writer_locks" => {
            let db = std::env::var_os("ACR_DIAG_CHILD_DB").unwrap();
            let shm = std::env::var_os("ACR_DIAG_CHILD_SHM").unwrap();
            let legacy_lock = std::env::var_os("ACR_DIAG_CHILD_LEGACY_LOCK").unwrap();
            let writer_pid: u32 = std::env::var("ACR_DIAG_WRITER_PID")
                .unwrap()
                .parse()
                .unwrap();
            for lock_path in [Path::new(&db), Path::new(&legacy_lock)] {
                let probe = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(lock_path)
                    .unwrap();
                assert!(
                    matches!(probe.try_lock(), Err(std::fs::TryLockError::WouldBlock)),
                    "expected live writer lock to block external lock probe on {}",
                    lock_path.display()
                );
            }
            // Probe SQLite's shared OS byte-range DMS lock at byte 128 of `-shm` BEFORE
            // opening SQLite in the child (on Unix, a missing DMS lock would let SQLite's
            // first-opener path reset `-shm`, and `journal_mode=DELETE` alone only checks the
            // DB-file SHARED lock).
            assert_shm_dms_lock_held(Path::new(&shm), writer_pid);
            // Also verify the live writer's main DB-file SHARED lock still blocks switching
            // out of WAL mode from an external SQLite connection (SQLITE_BUSY = 5).
            let probe_db = TestSqlite::open(Path::new(&db));
            probe_db.exec("PRAGMA busy_timeout = 0;");
            let rc = probe_db.try_exec("PRAGMA journal_mode = DELETE;");
            assert_eq!(
                rc, 5,
                "expected SQLITE_BUSY (5) because the live writer still holds its DB-file SHARED lock"
            );
        }
        other => panic!("unknown child helper mode: {other}"),
    }
}

#[tokio::test]
async fn doctor_reports_wal_health_under_writer_lock_and_only_scans_path() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let wal = dir.join("guild.sqlite-wal");
    let shm = dir.join("guild.sqlite-shm");
    let legacy_lock = dir.join("guild.lock");
    std::fs::write(&legacy_lock, b"old lock file").unwrap();
    let writer = SqliteStore::open(&db, false).await.unwrap();
    writer.seed_starter_campus_if_empty().await.unwrap();
    // Sample the live DB, WAL, and SHM from a separate child process so the writer process
    // never closes independent descriptors for DB/SHM (which on Unix would drop POSIX locks).
    let db_before = sample_file_in_child(&db);
    let wal_before = sample_file_in_child(&wal);
    let shm_before = sample_file_in_child(&shm);
    assert!(!wal_before.is_empty());
    #[cfg(windows)]
    let tool = {
        let tool = dir.join("git.CMD");
        std::fs::write(&tool, "@echo tool was run > executed-tool\r\n").unwrap();
        tool
    };
    #[cfg(unix)]
    let tool = {
        use std::os::unix::fs::PermissionsExt;
        let tool = dir.join("git");
        std::fs::write(&tool, "#!/bin/sh\necho tool was run > executed-tool\n").unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        tool
    };
    let stdout = assert_success(
        command(&dir)
            .env("PATH", &dir)
            .env("PATHEXT", ".EXE;.CMD;.BAT")
            .args(["doctor", "--json", "--data-dir"])
            .arg(&dir)
            .output()
            .unwrap(),
    );
    let report: Value = serde_json::from_slice(&stdout).unwrap();
    assert_eq!(report["dataDirReadable"], true);
    assert_eq!(report["dataDirWritable"], true);
    assert_eq!(report["databaseReadable"], true);
    assert_eq!(
        report["database"]["schemaVersion"],
        acr_core::store::SCHEMA_VERSION
    );
    assert_eq!(report["database"]["daemonEpoch"], writer.daemon_epoch());
    assert_eq!(report["database"]["journalMode"], "wal");
    assert_eq!(report["database"]["quickCheck"], serde_json::json!(["ok"]));
    assert_eq!(report["database"]["counts"]["projects"], 1);
    assert_eq!(report["database"]["counts"]["seats"], 3);
    assert_eq!(report["database"]["counts"]["town_tiles"], 100);
    assert_eq!(report["database"]["counts"]["activity_log"], 0);
    assert_eq!(report["database"]["dbFileBytes"], db_before.len());
    assert_eq!(report["database"]["walFileBytes"], wal_before.len());
    assert_eq!(report["database"]["shmFileBytes"], shm_before.len());
    let page_size = report["database"]["pageSize"].as_u64().unwrap();
    let page_count = report["database"]["pageCount"].as_u64().unwrap();
    let freelist_count = report["database"]["freelistCount"].as_u64().unwrap();
    assert!(page_size > 0);
    assert!(page_count > 0);
    assert!(freelist_count <= page_count);
    assert_eq!(
        report["database"]["estimatedFreeBytes"],
        freelist_count * page_size
    );
    assert_eq!(report.get("checkpoint"), Some(&Value::Null));
    assert_eq!(report["tools"]["git"], tool.to_string_lossy().as_ref());
    assert!(!dir.join("executed-tool").exists());

    let blocked = command(&dir)
        .args(["doctor", "--checkpoint", "--data-dir"])
        .arg(&dir)
        .output()
        .unwrap();
    assert!(!blocked.status.success());
    assert!(String::from_utf8_lossy(&blocked.stderr)
        .contains("--checkpoint requires the daemon to be stopped"));
    assert_eq!(sample_file_in_child(&db), db_before);
    assert_eq!(sample_file_in_child(&wal), wal_before);
    assert_eq!(sample_file_in_child(&shm), shm_before);
    assert!(SqliteStore::open_for_maintenance(&db).await.is_err());
    // Verify from a separate process that both writer leases (`guild.sqlite` and `guild.lock`),
    // SQLite's shared OS byte-range DMS lock at byte 128 of `guild.sqlite-shm`, AND the DB-file
    // SHARED lock all survived the live probes.
    assert_writer_locks_held_in_child(&db, &shm, &legacy_lock);

    writer.close().await;
    assert_eq!(std::fs::read(&legacy_lock).unwrap(), b"old lock file");
    drop(writer);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_preserves_clean_wal_database_without_sidecars() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-clean-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let wal = dir.join("guild.sqlite-wal");
    let shm = dir.join("guild.sqlite-shm");
    let writer = TestSqlite::open(&db);
    writer.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE projects(id); INSERT INTO projects VALUES (1);",
    );
    drop(writer);
    assert!(!wal.exists());
    assert!(!shm.exists());
    let db_bytes = std::fs::read(&db).unwrap();
    let canonical_db = db.canonicalize().unwrap();
    for (path, wal_bytes) in [
        (Path::new("guild.sqlite"), None),
        (canonical_db.as_path(), Some(0)),
    ] {
        if wal_bytes.is_some() {
            std::fs::write(&wal, []).unwrap();
        }
        let stdout = assert_success(
            command(&dir)
                .args(["doctor", "--json", "--db"])
                .arg(path)
                .output()
                .unwrap(),
        );
        let report: Value = serde_json::from_slice(&stdout).unwrap();
        assert_eq!(report["database"]["journalMode"], "wal");
        assert_eq!(report["database"]["counts"]["projects"], 1);
        assert_eq!(
            report["database"]["walFileBytes"],
            serde_json::json!(wal_bytes)
        );
        assert_eq!(report["database"]["shmFileBytes"], Value::Null);
        assert_eq!(wal.exists(), wal_bytes.is_some());
        if wal_bytes.is_some() {
            assert_eq!(std::fs::metadata(&wal).unwrap().len(), 0);
        }
        assert!(!shm.exists());
        assert_eq!(std::fs::read(&db).unwrap(), db_bytes);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_reads_committed_wal_without_source_shm_and_checkpoints_legacy_schema() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-legacy-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let live_db = dir.join("live.sqlite");
    let writer = TestSqlite::open(&live_db);
    writer.exec(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE daemon_meta(key TEXT PRIMARY KEY, value TEXT);
         INSERT INTO daemon_meta VALUES ('schema_version', '1'), ('daemon_epoch', '7');
         CREATE TABLE projects(id);
         PRAGMA wal_checkpoint(TRUNCATE);
         INSERT INTO projects VALUES (1), (2);",
    );
    let db = dir.join("guild.sqlite");
    let wal = dir.join("guild.sqlite-wal");
    let shm = dir.join("guild.sqlite-shm");
    copy_file_in_child(&live_db, &db);
    std::fs::copy(dir.join("live.sqlite-wal"), &wal).unwrap();
    drop(writer);

    let db_bytes = std::fs::read(&db).unwrap();
    let wal_bytes = std::fs::read(&wal).unwrap();
    assert!(!wal_bytes.is_empty());
    assert!(!shm.exists());
    let stdout = assert_success(
        command(&dir)
            .args(["doctor", "--json", "--db"])
            .arg(&db)
            .output()
            .unwrap(),
    );
    let report: Value = serde_json::from_slice(&stdout).unwrap();
    assert_eq!(report["database"]["counts"]["projects"], 2);
    assert_eq!(report["database"]["shmFileBytes"], Value::Null);
    assert!(!shm.exists());
    assert_eq!(std::fs::read(&db).unwrap(), db_bytes);
    assert_eq!(std::fs::read(&wal).unwrap(), wal_bytes);

    let stdout = assert_success(
        command(&dir)
            .args(["doctor", "--checkpoint", "--json", "--db"])
            .arg(&db)
            .output()
            .unwrap(),
    );
    let report: Value = serde_json::from_slice(&stdout).unwrap();
    assert_eq!(report["checkpoint"]["busy"], 0);
    assert_eq!(report["checkpoint"]["walBytesBefore"], wal_bytes.len());
    assert_eq!(report["checkpoint"]["walBytesAfter"], 0);
    assert_eq!(std::fs::metadata(&wal).unwrap().len(), 0);
    assert_ne!(std::fs::read(&db).unwrap(), db_bytes);
    assert_eq!(report["database"]["schemaVersion"], 1);
    assert_eq!(report["database"]["daemonEpoch"], 7);
    assert_eq!(report["database"]["counts"]["projects"], 2);
    assert_eq!(report["database"]["counts"]["town_tiles"], Value::Null);
    assert!(std::fs::read_dir(&dir).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains("pre-migration")
    }));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_checkpoint_keeps_busy_report_and_exits_nonzero() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-busy-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let wal = dir.join("guild.sqlite-wal");
    let writer = TestSqlite::open(&db);
    writer.exec(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE projects(id);
         PRAGMA wal_checkpoint(TRUNCATE);
         INSERT INTO projects VALUES (1);",
    );
    let reader = TestSqlite::open(&db);
    reader.exec("BEGIN; SELECT * FROM projects;");
    writer.exec("INSERT INTO projects VALUES (2);");
    drop(writer);
    let wal_size = std::fs::metadata(&wal).unwrap().len();
    assert!(wal_size > 0);

    let output = command(&dir)
        .args(["doctor", "--checkpoint", "--json", "--db"])
        .arg(&db)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(report["checkpointError"]
        .as_str()
        .unwrap()
        .contains("incomplete"));
    let checkpoint = &report["checkpoint"];
    assert_eq!(checkpoint["busy"], 1);
    assert!(checkpoint["logFrames"].as_i64().unwrap() > 0);
    assert!(checkpoint["checkpointedFrames"].as_i64().unwrap() >= 0);
    assert_eq!(checkpoint["walBytesBefore"], wal_size);
    assert_eq!(checkpoint["walBytesAfter"], wal_size);
    assert_eq!(report["database"]["counts"]["projects"], 2);

    let output = command(&dir)
        .args(["doctor", "--checkpoint", "--db"])
        .arg(&db)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.contains("WAL checkpoint (busy 1, log frames"));
    assert!(stdout.contains("checkpointed frames"));
    assert!(stdout.contains(&format!("WAL bytes before {wal_size}, after {wal_size}")));
    assert!(stdout.contains("checkpoint incomplete"));

    drop(reader);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_checkpoint_leaves_rollback_journal_mode_unchanged() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-rollback-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let writer = TestSqlite::open(&db);
    writer.exec("PRAGMA journal_mode=DELETE; CREATE TABLE projects(id);");
    drop(writer);
    let before = std::fs::read(&db).unwrap();
    let stdout = assert_success(
        command(&dir)
            .args(["doctor", "--checkpoint", "--json", "--db"])
            .arg(&db)
            .output()
            .unwrap(),
    );
    let report: Value = serde_json::from_slice(&stdout).unwrap();
    assert_eq!(report["database"]["journalMode"], "delete");
    assert_eq!(report["checkpoint"]["busy"], 0);
    assert_eq!(report["checkpoint"]["logFrames"], -1);
    assert_eq!(report["checkpoint"]["walBytesBefore"], Value::Null);
    assert_eq!(report["checkpoint"]["walBytesAfter"], Value::Null);
    assert_eq!(std::fs::read(&db).unwrap(), before);
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
    assert_eq!(std::fs::metadata(dir.join("guild.lock")).unwrap().len(), 0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_uses_only_published_wal_frames_and_rejects_a_torn_index() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-published-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let active = dir.join("active.sqlite");
    let writer = TestSqlite::open(&active);
    writer.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE projects(id); INSERT INTO projects VALUES (1);",
    );
    let published = sample_file_in_child(&dir.join("active.sqlite-shm"));
    writer.exec("INSERT INTO projects VALUES (2);");
    let db = dir.join("guild.sqlite");
    let wal = dir.join("guild.sqlite-wal");
    let shm = dir.join("guild.sqlite-shm");
    let db_bytes = sample_file_in_child(&active);
    let wal_bytes = std::fs::read(dir.join("active.sqlite-wal")).unwrap();
    drop(writer);
    std::fs::write(&db, &db_bytes).unwrap();
    std::fs::write(&wal, &wal_bytes).unwrap();
    std::fs::write(&shm, &published).unwrap();

    let inspect = || {
        command(&dir)
            .args(["doctor", "--json", "--db"])
            .arg(&db)
            .output()
            .unwrap()
    };
    let report: Value = serde_json::from_slice(&assert_success(inspect())).unwrap();
    assert_eq!(report["database"]["counts"]["projects"], 1);
    assert_eq!(report["database"]["walFileBytes"], wal_bytes.len());
    assert_eq!(std::fs::read(&shm).unwrap(), published);

    let mut torn = published;
    torn[48 + 40] ^= 1;
    std::fs::write(&shm, &torn).unwrap();
    let output = inspect();
    assert!(!output.status.success());
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["databaseReadable"], true);
    assert!(report["database"].is_null());
    assert!(report["databaseError"]
        .as_str()
        .unwrap()
        .contains("published WAL index"));
    assert_eq!(std::fs::read(&shm).unwrap(), torn);

    std::fs::remove_file(shm).unwrap();
    let report: Value = serde_json::from_slice(&assert_success(inspect())).unwrap();
    assert_eq!(report["database"]["counts"]["projects"], 2);
    assert_eq!(std::fs::read(&db).unwrap(), db_bytes);
    assert_eq!(std::fs::read(&wal).unwrap(), wal_bytes);
    assert!(!dir.join("guild.sqlite-shm").exists());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_rejects_a_missing_or_short_wal_with_published_frames() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-missing-wal-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let active = dir.join("active.sqlite");
    let writer = TestSqlite::open(&active);
    writer.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE projects(id); INSERT INTO projects VALUES (1);",
    );
    let db = dir.join("guild.sqlite");
    let wal = dir.join("guild.sqlite-wal");
    let shm = dir.join("guild.sqlite-shm");
    copy_file_in_child(&active, &db);
    copy_file_in_child(&dir.join("active.sqlite-shm"), &shm);
    let wal_bytes = std::fs::read(dir.join("active.sqlite-wal")).unwrap();
    drop(writer);

    for bytes in [None, Some(&[][..]), Some(&wal_bytes[..wal_bytes.len() - 1])] {
        if let Some(bytes) = bytes {
            std::fs::write(&wal, bytes).unwrap();
        }
        let output = command(&dir)
            .args(["doctor", "--json", "--db"])
            .arg(&db)
            .output()
            .unwrap();
        assert!(!output.status.success());
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["databaseReadable"], true);
        assert!(report["database"].is_null());
        assert!(report["databaseError"]
            .as_str()
            .unwrap()
            .contains("published WAL index"));
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_rejects_a_corrupted_intermediate_published_wal_frame() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-wal-checksum-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let active = dir.join("active.sqlite");
    let writer = TestSqlite::open(&active);
    writer.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE projects(id);
                 INSERT INTO projects VALUES (1); INSERT INTO projects VALUES (2);",
    );
    let db = dir.join("guild.sqlite");
    let wal = dir.join("guild.sqlite-wal");
    let shm = dir.join("guild.sqlite-shm");
    copy_file_in_child(&active, &db);
    let index = sample_file_in_child(&dir.join("active.sqlite-shm"));
    let mut wal_bytes = std::fs::read(dir.join("active.sqlite-wal")).unwrap();
    drop(writer);
    std::fs::write(&shm, &index).unwrap();
    std::fs::write(&wal, &wal_bytes).unwrap();

    let inspect = || {
        command(&dir)
            .args(["doctor", "--json", "--db"])
            .arg(&db)
            .output()
            .unwrap()
    };
    let report: Value = serde_json::from_slice(&assert_success(inspect())).unwrap();
    assert_eq!(report["database"]["counts"]["projects"], 2);

    let frames = u32::from_ne_bytes(index[16..20].try_into().unwrap());
    assert!(frames > 2);
    let page_size = u32::from_be_bytes(wal_bytes[8..12].try_into().unwrap()) as usize;
    // Corrupt the penultimate frame's payload, leaving every frame header intact.
    let offset = 32 + (frames as usize - 2) * (24 + page_size) + 24;
    wal_bytes[offset] ^= 1;
    std::fs::write(&wal, &wal_bytes).unwrap();
    let output = inspect();
    assert!(!output.status.success());
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(report["database"].is_null());
    assert!(report["databaseError"]
        .as_str()
        .unwrap()
        .contains("WAL checksum chain"));
    assert_eq!(std::fs::read(&wal).unwrap(), wal_bytes);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_checkpoint_refuses_a_nonempty_rollback_journal() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-hot-journal-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let writer = TestSqlite::open(&db);
    writer.exec("CREATE TABLE projects(id);");
    drop(writer);
    let before = std::fs::read(&db).unwrap();
    let journal = dir.join("guild.sqlite-journal");
    // Even an otherwise unused, zeroed journal must make checkpoint fail closed.
    let journal_bytes = vec![0; 512];
    std::fs::write(&journal, &journal_bytes).unwrap();
    let output = command(&dir)
        .args(["doctor", "--checkpoint", "--json", "--db"])
        .arg(&db)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["databaseReadable"], true);
    assert!(report["checkpoint"].is_null());
    assert!(report["checkpointError"]
        .as_str()
        .unwrap()
        .contains("rollback journal is non-empty"));
    assert_eq!(std::fs::read(&db).unwrap(), before);
    assert_eq!(std::fs::read(&journal).unwrap(), journal_bytes);
    assert!(!dir.join("guild.sqlite-wal").exists());
    assert!(!dir.join("guild.sqlite-shm").exists());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_checkpoint_respects_a_legacy_writer_lease_and_refuses_a_linked_lock() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-legacy-lease-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let writer = TestSqlite::open(&db);
    writer.exec("CREATE TABLE projects(id);");
    drop(writer);
    let lock = dir.join("guild.lock");
    let legacy = std::fs::File::create_new(&lock).unwrap();
    legacy.try_lock().unwrap();
    let checkpoint = || {
        let output = command(&dir)
            .args(["doctor", "--checkpoint", "--json", "--db"])
            .arg(&db)
            .output()
            .unwrap();
        assert!(!output.status.success());
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["databaseReadable"], true);
        assert!(report["checkpoint"].is_null());
        report
    };
    assert!(checkpoint()["checkpointError"]
        .as_str()
        .unwrap()
        .contains("requires the daemon to be stopped"));
    drop(legacy);
    std::fs::remove_file(&lock).unwrap();
    let unrelated = dir.join("unrelated");
    std::fs::write(&unrelated, b"unchanged").unwrap();
    std::fs::hard_link(&unrelated, &lock).unwrap();
    assert!(checkpoint()["checkpointError"]
        .as_str()
        .unwrap()
        .contains("exactly one hard link"));
    assert_eq!(std::fs::read(unrelated).unwrap(), b"unchanged");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_rejects_linked_sidecars_before_inspection_or_checkpoint() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-unsafe-{}", Uuid::new_v4()));
    let outside = dir.join("outside");
    let source = dir.join("source");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::create_dir(&source).unwrap();
    let target = outside.join("preserve");
    std::fs::write(&target, b"outside bytes").unwrap();
    let db = source.join("guild.sqlite");
    let writer = TestSqlite::open(&db);
    writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE projects(id);");
    drop(writer);
    let before = std::fs::read(&db).unwrap();

    let assert_refused = |path: &Path, checkpoint: bool| {
        let mut acr = command(&dir);
        acr.args(["doctor", "--json", "--db"]).arg(&db);
        if checkpoint {
            acr.arg("--checkpoint");
        }
        let output = acr.output().unwrap();
        assert!(
            !output.status.success(),
            "doctor accepted {}",
            path.display()
        );
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(report["databaseError"]
            .as_str()
            .unwrap()
            .contains(path.file_name().unwrap().to_str().unwrap()));
        assert!(report["checkpoint"].is_null());
        if checkpoint {
            assert!(report["checkpointError"].is_string());
        }
        assert_eq!(std::fs::read(&target).unwrap(), b"outside bytes");
        assert_eq!(std::fs::read(&db).unwrap(), before);
    };
    for suffix in ["-wal", "-shm", "-journal"] {
        let path = source.join(format!("guild.sqlite{suffix}"));
        std::fs::hard_link(&target, &path).unwrap();
        assert_refused(&path, false);
        assert_refused(&path, true);
        std::fs::remove_file(&path).unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &path).unwrap();
        #[cfg(windows)]
        let junction = if let Err(err) = std::os::windows::fs::symlink_file(&target, &path) {
            assert_eq!(err.raw_os_error(), Some(1314));
            assert_success(
                Command::new("cmd")
                    .args(["/C", "mklink", "/J"])
                    .arg(&path)
                    .arg(&outside)
                    .output()
                    .unwrap(),
            );
            true
        } else {
            false
        };
        assert_refused(&path, false);
        assert_refused(&path, true);
        #[cfg(windows)]
        if junction {
            std::fs::remove_dir(&path).unwrap();
            continue;
        }
        std::fs::remove_file(&path).unwrap();
    }
    assert_eq!(std::fs::read_dir(&source).unwrap().count(), 2);
    assert_eq!(
        std::fs::metadata(source.join("guild.lock")).unwrap().len(),
        0
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn doctor_checkpoints_an_offline_database_and_reports_the_new_state() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-checkpoint-{}", Uuid::new_v4()));
    let source_dir = dir.join("source");
    std::fs::create_dir_all(&source_dir).unwrap();
    let source_db = source_dir.join("guild.sqlite");
    let writer = SqliteStore::open(&source_db, false).await.unwrap();
    writer.seed_starter_campus_if_empty().await.unwrap();
    let daemon_epoch = writer.daemon_epoch();

    // Copy the committed WAL while it is live to model an offline DB left by an abrupt shutdown.
    let db = dir.join("guild.sqlite");
    let wal = dir.join("guild.sqlite-wal");
    copy_file_in_child(&source_db, &db);
    let wal_bytes = std::fs::copy(source_dir.join("guild.sqlite-wal"), &wal).unwrap();
    assert!(wal_bytes > 0);
    writer.close().await;
    drop(writer);

    let stdout = assert_success(
        command(&dir)
            .args(["doctor", "--checkpoint", "--json", "--data-dir"])
            .arg(&dir)
            .output()
            .unwrap(),
    );
    let report: Value = serde_json::from_slice(&stdout).unwrap();
    assert_eq!(report["checkpoint"]["busy"], 0);
    assert!(report["checkpoint"]["logFrames"].as_i64().unwrap() >= 0);
    assert!(report["checkpoint"]["checkpointedFrames"].as_i64().unwrap() >= 0);
    assert_eq!(report["checkpoint"]["walBytesBefore"], wal_bytes);
    assert_eq!(report["checkpoint"]["walBytesAfter"], 0);
    let database = &report["database"];
    assert_eq!(database["journalMode"], "wal");
    assert_eq!(database["quickCheck"], serde_json::json!(["ok"]));
    assert_eq!(database["daemonEpoch"], daemon_epoch);
    assert_eq!(database["counts"]["town_tiles"], 100);
    assert_eq!(
        database["dbFileBytes"],
        std::fs::metadata(&db).unwrap().len()
    );
    let reported_wal = database.get("walFileBytes").unwrap();
    assert!(reported_wal.is_null() || reported_wal == 0);
    match std::fs::metadata(&wal) {
        Ok(meta) => assert_eq!(meta.len(), 0),
        Err(err) => assert_eq!(err.kind(), std::io::ErrorKind::NotFound),
    }

    let human = assert_success(
        command(&dir)
            .args(["doctor", "--checkpoint", "--data-dir"])
            .arg(&dir)
            .output()
            .unwrap(),
    );
    let human = String::from_utf8(human).unwrap();
    assert!(human.contains("File sizes in bytes (DB "));
    assert!(human.contains("freelist pages"));
    assert!(human.contains("WAL checkpoint (busy 0,"));
    assert!(human.contains("WAL bytes before "));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn doctor_checkpoint_requires_an_existing_database() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-missing-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let output = command(&dir)
        .args(["doctor", "--checkpoint", "--json", "--data-dir"])
        .arg(&dir)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["databaseExists"], false);
    assert!(report["databaseError"].is_null());
    assert!(report["checkpointError"]
        .as_str()
        .unwrap()
        .contains("--checkpoint requires an existing SQLite database"));
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn layout_cli_exports_with_writer_lock_and_imports_offline() {
    let dir = std::env::temp_dir().join(format!("acr-layout-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let file = dir.join("layout.json");
    let writer = SqliteStore::open(&db, false).await.unwrap();
    writer.seed_starter_campus_if_empty().await.unwrap();
    assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&db)
            .arg("--out")
            .arg(&file)
            .output()
            .unwrap(),
    );
    let prior: CampusLayoutExport =
        serde_json::from_reader(std::fs::File::open(&file).unwrap()).unwrap();
    prior.validate().unwrap();
    assert_eq!(prior.tiles.len(), 100);
    assert!(!prior.decor.is_empty());
    let mut changed = prior.clone();
    changed.tiles[0].tile_kind = "tile_accent".into();
    std::fs::write(&file, serde_json::to_vec(&changed).unwrap()).unwrap();
    writer.close().await;
    drop(writer);

    let stdout = assert_success(
        command(&dir)
            .args(["layout", "import"])
            .arg(&file)
            .arg("--db")
            .arg(&db)
            .output()
            .unwrap(),
    );
    assert!(String::from_utf8_lossy(&stdout).contains("Undo ID undo-"));
    let exported = assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&db)
            .output()
            .unwrap(),
    );
    let actual: CampusLayoutExport = serde_json::from_slice(&exported).unwrap();
    assert_eq!(actual.tiles, changed.tiles);
    assert_eq!(actual.decor, changed.decor);

    let writer = SqliteStore::open(&db, false).await.unwrap();
    writer.undo_last_build_edit().await.unwrap().unwrap();
    assert_eq!(writer.list_tiles().await.unwrap(), prior.tiles);
    writer.close().await;
    drop(writer);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn layout_export_rejects_hardlink_alias_and_sqlite_sidecars() {
    let dir = std::env::temp_dir().join(format!("acr-export-clobber-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let writer = SqliteStore::open(&db, false).await.unwrap();
    writer.seed_starter_campus_if_empty().await.unwrap();

    let wal = dir.join("guild.sqlite-wal");
    let shm = dir.join("guild.sqlite-shm");
    let journal = dir.join("guild.sqlite-journal");
    assert!(
        wal.exists(),
        "WAL sidecar should exist while writer is open"
    );
    let assert_export_refused = |target: &Path| {
        let out = command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&db)
            .arg("--out")
            .arg(target)
            .output()
            .unwrap();
        assert!(
            !out.status.success(),
            "layout export MUST reject protected destination `{}`",
            target.display()
        );
    };
    for target in [&db, &wal, &shm, &journal] {
        assert_export_refused(target);
    }
    for (source, name) in [(&db, "db-hardlink.json"), (&wal, "wal-hardlink.json")] {
        let hardlink = dir.join(name);
        std::fs::hard_link(source, &hardlink).unwrap();
        assert_export_refused(&hardlink);
        assert!(SqliteStore::inspect_database(&db).await.is_err());
        std::fs::remove_file(hardlink).unwrap();
    }

    // Close the process-local writer before directly reading its database file.
    writer.close().await;
    drop(writer);
    let header = &std::fs::read(&db).unwrap()[..16];
    assert_eq!(
        header, b"SQLite format 3\0",
        "SQLite database bytes must remain untouched"
    );
    let diag = SqliteStore::inspect_database(&db).await.unwrap();
    assert_eq!(diag.quick_check, vec!["ok".to_string()]);

    // Windows trailing dot/space aliases still target protected sidecar names after close.
    #[cfg(windows)]
    {
        for alias in [
            dir.join("guild.sqlite-wal."),
            dir.join("guild.sqlite-wal "),
            dir.join("guild.sqlite-shm."),
            dir.join("guild.sqlite-journal "),
            dir.join("guild.lock."),
        ] {
            let out = command(&dir)
                .args(["layout", "export", "--db"])
                .arg(&db)
                .arg("--out")
                .arg(&alias)
                .output()
                .unwrap();
            assert!(
                !out.status.success(),
                "layout export MUST reject Windows dot/space sidecar alias `{}`",
                alias.display()
            );
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn layout_cli_4096_tile_roundtrip_succeeds_under_1mib_cap() {
    let dir = std::env::temp_dir().join(format!("acr-layout-4096-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let export_file = dir.join("full-4096.json");

    let store = SqliteStore::open(&db, false).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    let mut full = store.export_campus_layout().await.unwrap();
    full.tiles = (0..64)
        .flat_map(|gx| {
            (0..64).map(move |gz| acr_core::domain::TownTile {
                gx,
                gz,
                tile_kind: "tile_wood".into(),
                variant: None,
            })
        })
        .collect();
    assert_eq!(full.tiles.len(), acr_core::settings::MAX_LAYOUT_TILES);
    store.import_campus_layout(&full).await.unwrap();
    store.close().await;
    drop(store);

    // Export 4,096 pretty-printed tiles (~400 KB) and immediately re-import via CLI.
    assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&db)
            .arg("--out")
            .arg(&export_file)
            .output()
            .unwrap(),
    );
    let exported_bytes = std::fs::metadata(&export_file).unwrap().len() as usize;
    assert!(
        exported_bytes > 256 * 1024
            && exported_bytes <= acr_core::settings::MAX_LAYOUT_IMPORT_BYTES,
        "4096-tile pretty JSON ({exported_bytes} bytes) must fit inside 1 MiB cap"
    );
    assert_success(
        command(&dir)
            .args(["layout", "import"])
            .arg(&export_file)
            .arg("--db")
            .arg(&db)
            .output()
            .unwrap(),
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn layout_import_rejects_oversized_and_directory_inputs_before_parsing() {
    let dir = std::env::temp_dir().join(format!("acr-import-cap-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let writer = SqliteStore::open(&db, false).await.unwrap();
    writer.seed_starter_campus_if_empty().await.unwrap();
    writer.close().await;
    drop(writer);

    let big_file = dir.join("oversized.json");
    let big_blob = "a".repeat(acr_core::settings::MAX_LAYOUT_IMPORT_BYTES + 1024);
    std::fs::write(&big_file, format!(r#"{{"padding":"{big_blob}"}}"#)).unwrap();

    let out_big = command(&dir)
        .args(["layout", "import"])
        .arg(&big_file)
        .arg("--db")
        .arg(&db)
        .output()
        .unwrap();
    assert!(
        !out_big.status.success(),
        "oversized layout import (>256 KiB) must be rejected"
    );

    let out_dir = command(&dir)
        .args(["layout", "import"])
        .arg(&dir)
        .arg("--db")
        .arg(&db)
        .output()
        .unwrap();
    assert!(
        !out_dir.status.success(),
        "directory input to layout import must be rejected"
    );

    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn offline_layout_import_preserves_daemon_epoch_pending_approvals_and_inflight_ops() {
    use acr_core::commands::PromptInputEnvelope;
    use acr_core::domain::{DispatchTarget, HarnessKind, TrustProfile};
    use acr_core::ids::NativeRequestId;
    use acr_core::policy::{OperationAdmissionRequest, Principal};
    use acr_core::runtime::{
        ApprovalChoice, ApprovalDecisionState, ApprovalDeliveryState, ApprovalRecord,
        ApprovalRiskClass, ApprovalState, OperationState, PendingRequestPayload,
        VendorResolutionState,
    };

    let dir = std::env::temp_dir().join(format!("acr-import-maint-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");

    let (epoch_before, initial_layout, op_id) = {
        let store = SqliteStore::open(&db, false).await.unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let epoch = store.daemon_epoch();
        store
            .record_harness_session(
                &"conn-maint-1".to_owned(),
                &"seat-claude-lead".to_owned(),
                HarnessKind::ClaudeCode,
                "2.1.330",
                "h-maint-1",
                Some("sess-maint-1"),
                "C:\\repo",
                TrustProfile::Untrusted,
                None,
                1,
            )
            .await
            .unwrap();
        let layout = store.export_campus_layout().await.unwrap();
        let created_at = layout.exported_at;
        let expires_at = serde_json::from_value(serde_json::json!("2099-01-01T00:00:00Z")).unwrap();
        store
            .record_pending_approval(&ApprovalRecord {
                approval_id: "app-maint-1".into(),
                connection_id: "conn-maint-1".into(),
                seat_id: "seat-claude-lead".into(),
                child_id: None,
                daemon_epoch: epoch,
                conn_gen: 1,
                native_request_id: "42".into(),
                native_request_key: NativeRequestId::Int { value: 42 },
                thread_id: None,
                turn_id: None,
                item_id: None,
                title: "Run cargo check".into(),
                canonical_payload: "cargo check".into(),
                payload_byte_len: 11,
                canonical_action_digest: "a".repeat(64),
                cwd: None,
                risk_class: ApprovalRiskClass::Low,
                allowed_choices: vec![ApprovalChoice::AllowOnce],
                offered_choices: vec![],
                questions: vec![],
                request_payload: PendingRequestPayload::ToolApproval {
                    canonical_payload: "cargo check".into(),
                    payload_byte_len: 11,
                    canonical_action_digest: "a".repeat(64),
                    cwd: None,
                    risk_class: ApprovalRiskClass::Low,
                    offered_choices: vec![],
                },
                state: ApprovalState::Pending,
                decision_state: ApprovalDecisionState::Pending,
                delivery_state: ApprovalDeliveryState::NotSent,
                vendor_resolution: VendorResolutionState::Open,
                chosen: None,
                decided_by: None,
                created_at,
                expires_at,
            })
            .await
            .unwrap();
        let admitted = store
            .admit_operation(
                &Principal::Desktop,
                &OperationAdmissionRequest {
                    attachment_ids: Vec::new(),
                    client_request_id: "maint-op-1".into(),
                    target: DispatchTarget::Seat {
                        seat_id: "seat-claude-lead".into(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "check workspace".into(),
                        attributed_context: vec![],
                    },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                },
            )
            .await
            .unwrap();
        let claimed = store.claim_next_queued_operation().await.unwrap();
        assert!(claimed.is_some());
        store.close().await;
        (epoch, layout, admitted.ack.operation_id)
    };

    // 1. Failing offline import (decor ID collision) must NOT touch daemon_epoch, pending approvals, or in-flight ops.
    let mut colliding = initial_layout.clone();
    colliding.decor[0].id = "obj-desk-claude".into();
    let collide_file = dir.join("collide.json");
    std::fs::write(&collide_file, serde_json::to_vec(&colliding).unwrap()).unwrap();
    let collide_out = command(&dir)
        .args(["layout", "import"])
        .arg(&collide_file)
        .arg("--db")
        .arg(&db)
        .output()
        .unwrap();
    assert!(!collide_out.status.success());

    // 2. Succeeding offline import must ALSO leave daemon_epoch, pending approvals, and in-flight ops intact.
    let mut valid = initial_layout.clone();
    valid.tiles[0].tile_kind = "tile_accent".into();
    let valid_file = dir.join("valid.json");
    std::fs::write(&valid_file, serde_json::to_vec(&valid).unwrap()).unwrap();
    assert_success(
        command(&dir)
            .args(["layout", "import"])
            .arg(&valid_file)
            .arg("--db")
            .arg(&db)
            .output()
            .unwrap(),
    );

    let diag = SqliteStore::inspect_database(&db).await.unwrap();
    assert_eq!(
        diag.daemon_epoch,
        Some(epoch_before as u64),
        "offline layout import must never advance daemon_epoch"
    );

    let maint = SqliteStore::open_for_maintenance(&db).await.unwrap();
    let pending = maint
        .list_pending_approvals(Some("seat-claude-lead"))
        .await
        .unwrap();
    assert_eq!(
        pending.len(),
        1,
        "offline layout import must not expire pending approvals"
    );
    assert_eq!(pending[0].decision_state, ApprovalDecisionState::Pending);
    let op = maint.get_operation(&op_id).await.unwrap();
    assert_eq!(
        op.state,
        OperationState::Dispatching,
        "offline layout import must not mark in-flight operations indeterminate"
    );
    maint.close().await;
    drop(maint);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn doctor_exits_nonzero_on_corrupt_sqlite_file() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-corrupt-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    std::fs::write(&db, b"this is definitely not a valid sqlite database").unwrap();

    let output = command(&dir)
        .args(["doctor", "--json", "--data-dir"])
        .arg(&dir)
        .output()
        .unwrap();
    assert!(
        !output.status.success(),
        "acr doctor MUST exit non-zero when SQLite inspection fails"
    );
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["databaseReadable"], true);
    assert!(report["database"].is_null());
    assert!(
        report["databaseError"].is_string(),
        "doctor --json must still emit databaseError details before exiting non-zero"
    );

    // P2-2: When symlink_metadata succeeds on an existing but unreadable DB, `acr doctor` must
    // exit nonzero AND preserve the `File::open` OS error in `databaseError`!
    let unreadable_db = dir.join("unreadable.sqlite");
    std::fs::write(&unreadable_db, b"SQLite format 3\0").unwrap();
    #[cfg(windows)]
    let _exclusive_lock = {
        use std::os::windows::fs::OpenOptionsExt;
        // share_mode(0) lets symlink_metadata succeed while blocking File::open with sharing violation.
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&unreadable_db)
            .unwrap()
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&unreadable_db, std::fs::Permissions::from_mode(0o000)).unwrap();
    }
    let unread_out = command(&dir)
        .args(["doctor", "--json", "--db"])
        .arg(&unreadable_db)
        .output()
        .unwrap();
    #[cfg(windows)]
    drop(_exclusive_lock);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&unreadable_db, std::fs::Permissions::from_mode(0o600));
    }
    assert!(
        !unread_out.status.success(),
        "acr doctor MUST exit non-zero on unreadable database"
    );
    let unread_report: Value = serde_json::from_slice(&unread_out.stdout).unwrap();
    assert_eq!(unread_report["databaseExists"], true);
    assert_eq!(unread_report["databaseReadable"], false);
    assert!(
        unread_report["databaseError"]
            .as_str()
            .is_some_and(|msg| !msg.is_empty()),
        "acr doctor MUST preserve File::open error in databaseError, got: {unread_report}"
    );

    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn layout_export_non_ascii_sidecar_and_import_symlink_ancestor_and_hardlink_db_guards() {
    let dir = std::env::temp_dir().join(format!("acr-r3-fs-guards-{}", Uuid::new_v4()));
    let real_dir = dir.join("real");
    std::fs::create_dir_all(&real_dir).unwrap();

    // P0-2: Non-ASCII SQLite DB name `Ä.sqlite` MUST reject absent `ä.sqlite-journal` / `ä.sqlite-wal.` on Windows.
    let unicode_db = real_dir.join("Ä.sqlite");
    let store = SqliteStore::open(&unicode_db, false).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    store.close().await;
    drop(store);

    #[cfg(windows)]
    {
        for alias in [
            real_dir.join("ä.sqlite-journal"),
            real_dir.join("ä.sqlite-wal."),
            real_dir.join("Ä.sqlite-shm "),
        ] {
            let out = command(&dir)
                .args(["layout", "export", "--db"])
                .arg(&unicode_db)
                .arg("--out")
                .arg(&alias)
                .output()
                .unwrap();
            assert!(
                !out.status.success(),
                "layout export MUST reject Windows non-ASCII sidecar alias `{}`",
                alias.display()
            );
        }
    }

    // P0-1: Exporting to a new file and then overwriting that existing regular file succeeds atomically.
    let valid_export = real_dir.join("export.json");
    assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&unicode_db)
            .arg("--out")
            .arg(&valid_export)
            .output()
            .unwrap(),
    );
    assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&unicode_db)
            .arg("--out")
            .arg(&valid_export)
            .output()
            .unwrap(),
    );

    // P1-5: CLI `layout import` MUST reject an input file reached via a symlink/junction ancestor dir!
    let linked_dir = dir.join("linked-dir");
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &linked_dir.to_string_lossy(),
                &real_dir.to_string_lossy(),
            ])
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J must succeed");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&real_dir, &linked_dir).unwrap();
    }
    let linked_import = linked_dir.join("export.json");
    let out_linked = command(&dir)
        .args(["layout", "import"])
        .arg(&linked_import)
        .arg("--db")
        .arg(&unicode_db)
        .output()
        .unwrap();
    assert!(
        !out_linked.status.success(),
        "layout import through symlink/junction ancestor MUST be rejected"
    );

    // Layout export supports the alias and still sees committed WAL edits.
    // Doctor requires a path without any symlink or junction components.
    let live_writer = SqliteStore::open(&unicode_db, false).await.unwrap();
    let mut edited_layout = live_writer.export_campus_layout().await.unwrap();
    edited_layout.tiles = vec![acr_core::domain::TownTile {
        gx: 7,
        gz: 9,
        tile_kind: "tile_accent".into(),
        variant: Some("wal_marker".into()),
    }];
    live_writer
        .import_campus_layout(&edited_layout)
        .await
        .unwrap();
    let aliased_db = linked_dir.join("Ä.sqlite");
    let aliased_export = assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&aliased_db)
            .output()
            .unwrap(),
    );
    let parsed_export: Value = serde_json::from_slice(&aliased_export).unwrap();
    assert_eq!(parsed_export["tiles"][0]["gx"], 7);
    assert_eq!(parsed_export["tiles"][0]["gz"], 9);
    assert_eq!(parsed_export["tiles"][0]["variant"], "wal_marker");
    for mode in [
        vec!["doctor", "--json", "--db"],
        vec!["doctor", "--checkpoint", "--json", "--db"],
    ] {
        let aliased_doctor = command(&dir).args(mode).arg(&aliased_db).output().unwrap();
        assert!(!aliased_doctor.status.success());
        let doctor_json: Value = serde_json::from_slice(&aliased_doctor.stdout).unwrap();
        assert!(doctor_json["database"].is_null());
        assert!(doctor_json["databaseError"]
            .as_str()
            .unwrap()
            .contains("symlink"));
    }
    let doctor = assert_success(
        command(&dir)
            .args(["doctor", "--json", "--db"])
            .arg(&unicode_db)
            .output()
            .unwrap(),
    );
    let doctor_json: Value = serde_json::from_slice(&doctor).unwrap();
    assert_eq!(doctor_json["database"]["counts"]["town_tiles"], 1);
    live_writer.close().await;
    drop(live_writer);

    // P1-6: Writer opens (`SqliteStore::open` and `open_for_maintenance`) MUST reject multiply
    // hard-linked DB files (`nlink > 1`) so writer locks and WAL sidecars can never split.
    let db_hardlink = real_dir.join("hardlinked-copy.sqlite");
    std::fs::hard_link(&unicode_db, &db_hardlink).unwrap();
    assert!(
        SqliteStore::open(&unicode_db, false).await.is_err(),
        "SqliteStore::open must reject multiply hard-linked DB"
    );
    assert!(
        SqliteStore::open_for_maintenance(&db_hardlink)
            .await
            .is_err(),
        "SqliteStore::open_for_maintenance must reject multiply hard-linked DB"
    );
    std::fs::remove_file(&db_hardlink).unwrap();

    // P1-8: A valid 4,096-tile + variant campus whose pretty-printed JSON exceeds 1 MiB MUST
    // export via compact fallback <= 1 MiB and re-import cleanly via CLI!
    let store = SqliteStore::open(&unicode_db, false).await.unwrap();
    let dense_tiles: Vec<acr_core::domain::TownTile> = (0..64)
        .flat_map(|gx| {
            (0..64).map(move |gz| acr_core::domain::TownTile {
                gx,
                gz,
                tile_kind: "tile_wood".into(),
                variant: Some("v".repeat(175)),
            })
        })
        .collect();
    let dense_layout = acr_core::settings::CampusLayoutExport {
        schema_version: acr_core::settings::CAMPUS_LAYOUT_EXPORT_SCHEMA_VERSION,
        exported_at: serde_json::from_str("\"2026-12-01T00:00:00Z\"").unwrap(),
        tiles: dense_tiles,
        decor: vec![],
    };
    let pretty_len = serde_json::to_vec_pretty(&dense_layout).unwrap().len();
    let compact_len = serde_json::to_vec(&dense_layout).unwrap().len();
    assert!(
        pretty_len > acr_core::settings::MAX_LAYOUT_IMPORT_BYTES
            && compact_len < acr_core::settings::MAX_LAYOUT_IMPORT_BYTES,
        "fixture must exceed 1 MiB pretty ({pretty_len}) while fitting compact ({compact_len})"
    );
    store.import_campus_layout(&dense_layout).await.unwrap();
    store.close().await;
    drop(store);

    let compact_out = real_dir.join("dense-4096.json");
    assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&unicode_db)
            .arg("--out")
            .arg(&compact_out)
            .output()
            .unwrap(),
    );
    let exported_size = std::fs::metadata(&compact_out).unwrap().len() as usize;
    assert!(
        exported_size <= acr_core::settings::MAX_LAYOUT_IMPORT_BYTES,
        "compact fallback export ({exported_size} bytes) must stay within 1 MiB"
    );
    assert_success(
        command(&dir)
            .args(["layout", "import"])
            .arg(&compact_out)
            .arg("--db")
            .arg(&unicode_db)
            .output()
            .unwrap(),
    );

    #[cfg(windows)]
    {
        let _ = std::fs::remove_dir(&linked_dir);
    }
    std::fs::remove_dir_all(dir).unwrap();
}
