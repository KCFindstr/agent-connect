//! One-time, staged, copy-only migration of essential legacy Tauri WebView storage from the
//! pre-0.1.0 identifier (`dev.agentconnect.recode`) to the v0.1.0 identifier (`com.rabimimi.acr`).
//!
//! Runs strictly BEFORE `tauri::Builder` initializes the main WebView so Windows WebView2,
//! Linux WebKitGTK, and macOS WKWebView pick up existing `localStorage` entries (including
//! unworn custom personas under `acr.persona.v1`) on first launch without touching or deleting
//! the legacy directory.
//!
//! Safety, concurrency & recovery guarantees:
//! - Acquires an exclusive OS file lock (`.com.rabimimi.acr.migration.lock`) before inspecting,
//!   cleaning owned stale staging dirs, staging, or publishing, so dual-launch instances never
//!   delete each other's active staging directories.
//! - Copies ONLY essential WebView persistence subtrees (never caches or lock files).
//! - Stages into an isolated sibling temporary directory tagged with `.acr-staging-owner`,
//!   verifies every copied file's byte count, and fails hard on any I/O error or size-cap breach
//!   without writing a success marker or leaving partial files in the target directory.
//! - On failure, records persistent retry state (`.com.rabimimi.acr.migration-state.json`) and
//!   offers a pre-WebView Retry / Exit decision before the main WebView can initialize and seal
//!   off retryability. If app initialization created non-essential files (such as `Preferences`),
//!   a subsequent restart still retries cleanly; if real essential storage already exists in the
//!   target, returns `RecoveryRequired` rather than overwriting newer user data.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

pub const LEGACY_APP_IDENTIFIER: &str = "dev.agentconnect.recode";
pub const CURRENT_APP_IDENTIFIER: &str = "com.rabimimi.acr";
const MIGRATION_MARKER_FILE: &str = ".migrated-from-dev-agentconnect-recode";
const MIGRATION_LOCK_FILE: &str = ".com.rabimimi.acr.migration.lock";
const MIGRATION_STATE_FILE: &str = ".com.rabimimi.acr.migration-state.json";
const STAGING_DIR_PREFIX: &str = ".com.rabimimi.acr.migrating-";
const STAGING_OWNER_FILE: &str = ".acr-staging-owner";
const SKIP_MIGRATION_ENV: &str = "ACR_SKIP_LEGACY_WEBVIEW_MIGRATION";
const MAX_MIGRATION_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const MAX_MIGRATION_SINGLE_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_MIGRATION_DEPTH: usize = 16;
const LOCK_WAIT_TIMEOUT: Duration = Duration::from_secs(10);
const LOCK_WAIT_POLL: Duration = Duration::from_millis(50);

/// Essential persistent WebView storage subtrees across Windows WebView2, Linux WebKitGTK,
/// and macOS WKWebView. Non-essential profile boilerplate (`Preferences`, `Local State`, `Cache`,
/// `Code Cache`, `GPUCache`, etc.) is excluded so neither caches nor fresh non-storage init files
/// break or permanently block migration.
const ESSENTIAL_STORAGE_REL_PATHS: &[&[&str]] = &[
    &["EBWebView", "Default", "Local Storage"],
    &["localstorage"],
    &["Local Storage"],
    &["WebsiteData", "LocalStorage"],
    &["WebsiteData", "Default"],
];

static LAST_MIGRATION_WARNING: Mutex<Option<String>> = Mutex::new(None);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartupMigrationDecision {
    Proceed,
    AbortLaunch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationFailureAction {
    Retry,
    AbortLaunch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MigrationOutcome {
    Migrated { files: usize, bytes: u64 },
    Skipped(&'static str),
    /// Another instance currently holds the exclusive migration lock and is actively migrating.
    /// Launchers MUST NOT proceed to initialize WebView storage while another instance migrates.
    LockBusy,
    /// A previous migration attempt failed AND the target directory now contains essential storage
    /// files; automatic overwrite is refused so newer user data is preserved alongside legacy data.
    RecoveryRequired { reason: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistentMigrationFailureState {
    schema_version: u32,
    status: String,
    legacy_dir: String,
    target_dir: String,
    reason: String,
    attempts: u32,
    failed_at_unix_ms: u64,
}

/// Returns any human-readable warning recorded when pre-launch legacy WebView migration failed
/// or required manual recovery.
#[allow(dead_code)]
pub fn last_migration_warning() -> Option<String> {
    LAST_MIGRATION_WARNING
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

fn record_warning(message: String) {
    if let Ok(mut guard) = LAST_MIGRATION_WARNING.lock() {
        *guard = Some(message);
    }
}

/// Runs the one-time legacy WebView data migration across all applicable OS profile roots BEFORE
/// `tauri::Builder` initializes the main WebView. Returns `StartupMigrationDecision::AbortLaunch`
/// when migration fails and the user cancels (or headless launch refuses to seal off retryability).
pub fn migrate_legacy_webview_data_before_launch() -> StartupMigrationDecision {
    if std::env::var(SKIP_MIGRATION_ENV)
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
    {
        tracing::warn!(
            env = SKIP_MIGRATION_ENV,
            "legacy WebView storage migration bypassed via explicit environment override"
        );
        return StartupMigrationDecision::Proceed;
    }

    for base in platform_webview_base_dirs() {
        let legacy_dir = base.join(LEGACY_APP_IDENTIFIER);
        let target_dir = base.join(CURRENT_APP_IDENTIFIER);
        let decision = run_startup_migration_for_dir(
            &legacy_dir,
            &target_dir,
            &mut default_prompt_migration_failure,
        );
        if decision == StartupMigrationDecision::AbortLaunch {
            return StartupMigrationDecision::AbortLaunch;
        }
    }
    StartupMigrationDecision::Proceed
}

fn run_startup_migration_for_dir<P>(
    legacy_dir: &Path,
    target_dir: &Path,
    prompt_on_failure: &mut P,
) -> StartupMigrationDecision
where
    P: FnMut(&Path, &Path, &io::Error) -> MigrationFailureAction,
{
    run_startup_migration_for_dir_with_options(
        legacy_dir,
        target_dir,
        MigrationLimits::default(),
        LOCK_WAIT_TIMEOUT,
        &mut |src, dst| fs::copy(src, dst),
        prompt_on_failure,
    )
}

fn run_startup_migration_for_dir_with_options<F, P>(
    legacy_dir: &Path,
    target_dir: &Path,
    limits: MigrationLimits,
    lock_wait: Duration,
    copy_file: &mut F,
    prompt_on_failure: &mut P,
) -> StartupMigrationDecision
where
    F: FnMut(&Path, &Path) -> io::Result<u64>,
    P: FnMut(&Path, &Path, &io::Error) -> MigrationFailureAction,
{
    loop {
        match migrate_directory_if_needed_with_options(
            legacy_dir, target_dir, limits, lock_wait, copy_file,
        ) {
            Ok(MigrationOutcome::Migrated { files, bytes }) => {
                tracing::info!(
                    legacy = %legacy_dir.display(),
                    target = %target_dir.display(),
                    files,
                    bytes,
                    "migrated essential legacy WebView storage from pre-0.1.0 identifier"
                );
                return StartupMigrationDecision::Proceed;
            }
            Ok(MigrationOutcome::Skipped(_)) => {
                return StartupMigrationDecision::Proceed;
            }
            Ok(MigrationOutcome::LockBusy) => {
                let message = format!(
                    "Another Agent Connect instance is actively migrating legacy WebView storage from {} to {}. \
                     Exiting this second launch before WebView initialization to prevent profile conflicts.",
                    legacy_dir.display(),
                    target_dir.display()
                );
                record_warning(message.clone());
                tracing::warn!(
                    legacy = %legacy_dir.display(),
                    target = %target_dir.display(),
                    "{message}"
                );
                return StartupMigrationDecision::AbortLaunch;
            }
            Ok(MigrationOutcome::RecoveryRequired { reason }) => {
                let message = format!(
                    "Legacy WebView storage migration from {} to {} requires manual recovery ({reason}). \
                     Both directories were preserved untouched.",
                    legacy_dir.display(),
                    target_dir.display()
                );
                record_warning(message.clone());
                tracing::error!(
                    legacy = %legacy_dir.display(),
                    target = %target_dir.display(),
                    "{message}"
                );
                return StartupMigrationDecision::Proceed;
            }
            Err(err) => {
                let message = format!(
                    "Legacy WebView storage migration from {} to {} failed ({err}). \
                     Your pre-0.1.0 data is intact and migration was not marked complete.",
                    legacy_dir.display(),
                    target_dir.display()
                );
                record_warning(message.clone());
                tracing::error!(
                    legacy = %legacy_dir.display(),
                    target = %target_dir.display(),
                    error = %err,
                    "{message}"
                );
                match prompt_on_failure(legacy_dir, target_dir, &err) {
                    MigrationFailureAction::Retry => continue,
                    MigrationFailureAction::AbortLaunch => {
                        return StartupMigrationDecision::AbortLaunch;
                    }
                }
            }
        }
    }
}

#[cfg(windows)]
fn default_prompt_migration_failure(
    legacy_dir: &Path,
    target_dir: &Path,
    err: &io::Error,
) -> MigrationFailureAction {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            hwnd: *mut std::ffi::c_void,
            lp_text: *const u16,
            lp_caption: *const u16,
            u_type: u32,
        ) -> i32;
    }

    const MB_RETRYCANCEL: u32 = 0x0000_0005;
    const MB_ICONWARNING: u32 = 0x0000_0030;
    const MB_SETFOREGROUND: u32 = 0x0001_0000;
    const IDRETRY: i32 = 4;

    let title = "Agent Connect! Re: Code - Storage Migration";
    let body = format!(
        "Could not finish migrating your pre-0.1.0 WebView data from:\n{}\n\nto:\n{}\n\n\
         Reason: {err}\n\n\
         Close any older Agent Connect window and click Retry, or click Cancel to exit \
         without creating a fresh profile so migration will retry on next launch.",
        legacy_dir.display(),
        target_dir.display()
    );
    let title_w: Vec<u16> = OsStr::new(title).encode_wide().chain(Some(0)).collect();
    let body_w: Vec<u16> = OsStr::new(&body).encode_wide().chain(Some(0)).collect();
    let choice = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            body_w.as_ptr(),
            title_w.as_ptr(),
            MB_RETRYCANCEL | MB_ICONWARNING | MB_SETFOREGROUND,
        )
    };
    if choice == IDRETRY {
        MigrationFailureAction::Retry
    } else {
        MigrationFailureAction::AbortLaunch
    }
}

#[cfg(not(windows))]
fn default_prompt_migration_failure(
    legacy_dir: &Path,
    target_dir: &Path,
    err: &io::Error,
) -> MigrationFailureAction {
    eprintln!(
        "Agent Connect! Re: Code: legacy WebView migration from {} to {} failed ({err}). \
         Exiting before creating a fresh profile so migration can retry on next launch \
         (set {SKIP_MIGRATION_ENV}=1 to start fresh without migrating).",
        legacy_dir.display(),
        target_dir.display()
    );
    MigrationFailureAction::AbortLaunch
}

#[derive(Debug, Clone, Copy)]
struct MigrationLimits {
    max_single_file_bytes: u64,
    max_total_bytes: u64,
}

impl Default for MigrationLimits {
    fn default() -> Self {
        Self {
            max_single_file_bytes: MAX_MIGRATION_SINGLE_FILE_BYTES,
            max_total_bytes: MAX_MIGRATION_TOTAL_BYTES,
        }
    }
}

fn platform_webview_base_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(windows)]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let path = PathBuf::from(local_app_data);
            if path.is_absolute() {
                dirs.push(path);
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(xdg_data) = std::env::var_os("XDG_DATA_HOME") {
            let path = PathBuf::from(xdg_data);
            if path.is_absolute() {
                dirs.push(path);
            }
        } else if let Some(home) = std::env::var_os("HOME") {
            let path = PathBuf::from(home).join(".local").join("share");
            if path.is_absolute() {
                dirs.push(path);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let home_path = PathBuf::from(home);
            if home_path.is_absolute() {
                dirs.push(home_path.join("Library").join("WebKit"));
                dirs.push(home_path.join("Library").join("Application Support"));
            }
        }
    }
    dirs
}

fn is_lock_or_marker_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "lock"
        || lower == ".parentlock"
        || lower.starts_with("singleton")
        || lower == MIGRATION_MARKER_FILE
}

fn join_components(base: &Path, parts: &[&str]) -> PathBuf {
    let mut path = base.to_path_buf();
    for part in parts {
        path.push(part);
    }
    path
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

/// Cross-process exclusive lock guarding migration state, owned staging cleanup, and atomic
/// publishing under `parent` BEFORE Tauri's single-instance plugin initializes.
struct MigrationProcessLock {
    _file: fs::File,
}

impl MigrationProcessLock {
    fn acquire(parent: &Path, wait_timeout: Duration) -> io::Result<Option<Self>> {
        let lock_path = parent.join(MIGRATION_LOCK_FILE);
        if let Ok(meta) = fs::symlink_metadata(&lock_path) {
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unsafe migration lock path at {}", lock_path.display()),
                ));
            }
        }
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(&lock_path)?;
        let deadline = std::time::Instant::now() + wait_timeout;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Some(Self { _file: file })),
                Err(fs::TryLockError::WouldBlock) => {
                    if std::time::Instant::now() >= deadline {
                        return Ok(None);
                    }
                    std::thread::sleep(LOCK_WAIT_POLL);
                }
                Err(fs::TryLockError::Error(err)) => return Err(err),
            }
        }
    }
}

fn migration_state_path(parent: &Path) -> PathBuf {
    parent.join(MIGRATION_STATE_FILE)
}

fn read_failure_state(parent: &Path) -> Option<PersistentMigrationFailureState> {
    let path = migration_state_path(parent);
    let meta = fs::symlink_metadata(&path).ok()?;
    if is_symlink_or_reparse(&meta) || !meta.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_failure_state(parent: &Path, legacy_dir: &Path, target_dir: &Path, err: &io::Error) {
    let path = migration_state_path(parent);
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if is_symlink_or_reparse(&meta) || !meta.is_file() {
            return;
        }
    }
    let prev_attempts = read_failure_state(parent).map(|s| s.attempts).unwrap_or(0);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let state = PersistentMigrationFailureState {
        schema_version: 1,
        status: "failed".to_owned(),
        legacy_dir: legacy_dir.display().to_string(),
        target_dir: target_dir.display().to_string(),
        reason: err.to_string(),
        attempts: prev_attempts.saturating_add(1),
        failed_at_unix_ms: now_ms,
    };
    if let Ok(json) = serde_json::to_string_pretty(&state) {
        let _ = fs::write(&path, json);
    }
}

fn clear_failure_state(parent: &Path) {
    let path = migration_state_path(parent);
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if !is_symlink_or_reparse(&meta) && meta.is_file() {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Validates every existing component along `base / parts[..]` so neither `base` nor any
/// intermediate/leaf directory can traverse a symlink or Windows reparse point.
fn verify_existing_components_safe(base: &Path, parts: &[&str]) -> io::Result<()> {
    let mut cur = base.to_path_buf();
    if let Ok(meta) = fs::symlink_metadata(&cur) {
        if is_symlink_or_reparse(&meta) || !meta.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unsafe non-directory or reparse point at {}", cur.display()),
            ));
        }
    }
    for part in parts {
        cur.push(part);
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("unsafe non-directory or reparse point at {}", cur.display()),
                    ));
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => break,
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

/// Creates each component of `base / parts[..]` one level at a time, verifying after lookup that
/// no existing component is a symlink or Windows reparse point.
fn create_dir_components_safe(base: &Path, parts: &[&str]) -> io::Result<PathBuf> {
    let mut cur = base.to_path_buf();
    verify_existing_components_safe(base, parts)?;
    if !cur.exists() {
        fs::create_dir(&cur)?;
    }
    for part in parts {
        cur.push(part);
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("unsafe non-directory or reparse point at {}", cur.display()),
                    ));
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&cur)?;
            }
            Err(err) => return Err(err),
        }
    }
    Ok(cur)
}

/// True ONLY when `target_dir` already contains real files inside `ESSENTIAL_STORAGE_REL_PATHS`.
/// Non-essential profile boilerplate (`EBWebView/Default/Preferences`, `Local State`, `Cache`, etc.)
/// does NOT count as existing essential WebView storage and will not seal off migration retries.
fn target_has_existing_essential_storage(target_dir: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(target_dir) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("target path {} is not a real directory", target_dir.display()),
                ));
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err),
    }
    for rel_parts in ESSENTIAL_STORAGE_REL_PATHS {
        verify_existing_components_safe(target_dir, rel_parts)?;
        let candidate = join_components(target_dir, rel_parts);
        match fs::symlink_metadata(&candidate) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("unsafe target storage path {}", candidate.display()),
                    ));
                }
                if dir_has_any_regular_file(&candidate, MAX_MIGRATION_DEPTH)? {
                    return Ok(true);
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
    }
    Ok(false)
}

fn dir_has_any_regular_file(dir: &Path, max_depth: usize) -> io::Result<bool> {
    if max_depth == 0 {
        return Ok(false);
    }
    for entry_res in fs::read_dir(dir)? {
        let entry = entry_res?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if is_symlink_or_reparse(&meta) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unsafe reparse point at {}", path.display()),
            ));
        }
        if meta.is_file() {
            let name = entry.file_name();
            if !is_lock_or_marker_file(&name.to_string_lossy()) {
                return Ok(true);
            }
        } else if meta.is_dir() && dir_has_any_regular_file(&path, max_depth - 1)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Cleans ONLY owned stale staging directories while the caller holds `MigrationProcessLock`.
/// Because the exclusive migration lock guarantees no sibling launcher is currently migrating,
/// any leftover `.com.rabimimi.acr.migrating-*` containing our `.acr-staging-owner` sentinel is
/// provably abandoned from an earlier crashed run.
fn cleanup_owned_stale_staging_dirs(_lock: &MigrationProcessLock, parent: &Path) {
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with(STAGING_DIR_PREFIX) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_symlink_or_reparse(&meta) || !meta.is_dir() {
            continue;
        }
        let owner_sentinel = path.join(STAGING_OWNER_FILE);
        let Ok(owner_meta) = fs::symlink_metadata(&owner_sentinel) else {
            continue;
        };
        if !is_symlink_or_reparse(&owner_meta) && owner_meta.is_file() {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

#[allow(dead_code)]
pub fn migrate_directory_if_needed(
    legacy_dir: &Path,
    target_dir: &Path,
) -> io::Result<MigrationOutcome> {
    migrate_directory_if_needed_with_options(
        legacy_dir,
        target_dir,
        MigrationLimits::default(),
        LOCK_WAIT_TIMEOUT,
        &mut |src, dst| fs::copy(src, dst),
    )
}

fn migrate_directory_if_needed_with_options<F>(
    legacy_dir: &Path,
    target_dir: &Path,
    limits: MigrationLimits,
    lock_wait: Duration,
    copy_file: &mut F,
) -> io::Result<MigrationOutcome>
where
    F: FnMut(&Path, &Path) -> io::Result<u64>,
{
    let legacy_meta = match fs::symlink_metadata(legacy_dir) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Ok(MigrationOutcome::Skipped("legacy directory absent"));
        }
        Err(err) => return Err(err),
    };
    if is_symlink_or_reparse(&legacy_meta) || !legacy_meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("legacy path {} is not a real directory", legacy_dir.display()),
        ));
    }

    let parent = target_dir.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("target path {} has no parent directory", target_dir.display()),
        )
    })?;
    fs::create_dir_all(parent)?;

    let Some(lock) = MigrationProcessLock::acquire(parent, lock_wait)? else {
        return Ok(MigrationOutcome::LockBusy);
    };

    let result = migrate_locked(&lock, parent, legacy_dir, target_dir, limits, copy_file);
    match &result {
        Ok(MigrationOutcome::Migrated { .. }) => clear_failure_state(parent),
        Ok(MigrationOutcome::Skipped(_))
        | Ok(MigrationOutcome::LockBusy)
        | Ok(MigrationOutcome::RecoveryRequired { .. }) => {}
        Err(err) => write_failure_state(parent, legacy_dir, target_dir, err),
    }
    result
}

fn migrate_locked<F>(
    lock: &MigrationProcessLock,
    parent: &Path,
    legacy_dir: &Path,
    target_dir: &Path,
    limits: MigrationLimits,
    copy_file: &mut F,
) -> io::Result<MigrationOutcome>
where
    F: FnMut(&Path, &Path) -> io::Result<u64>,
{
    let target_exists = match fs::symlink_metadata(target_dir) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("target path {} is not a real directory", target_dir.display()),
                ));
            }
            true
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => false,
        Err(err) => return Err(err),
    };

    let prior_failure = read_failure_state(parent);
    let marker = target_dir.join(MIGRATION_MARKER_FILE);
    if target_exists {
        match fs::symlink_metadata(&marker) {
            Ok(meta) if !is_symlink_or_reparse(&meta) && meta.is_file() => {
                clear_failure_state(parent);
                return Ok(MigrationOutcome::Skipped("migration marker already present"));
            }
            Ok(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unsafe migration marker at {}", marker.display()),
                ));
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        if target_has_existing_essential_storage(target_dir)? {
            if let Some(prev) = prior_failure {
                return Ok(MigrationOutcome::RecoveryRequired {
                    reason: format!(
                        "previous migration failed ({}); target already contains essential WebView storage, refusing automatic overwrite",
                        prev.reason
                    ),
                });
            }
            return Ok(MigrationOutcome::Skipped(
                "target directory already has WebView storage",
            ));
        }
    }

    let mut subtrees_to_migrate: Vec<&[&str]> = Vec::new();
    for rel_parts in ESSENTIAL_STORAGE_REL_PATHS {
        verify_existing_components_safe(legacy_dir, rel_parts)?;
        let src_sub = join_components(legacy_dir, rel_parts);
        match fs::symlink_metadata(&src_sub) {
            Ok(meta) if !is_symlink_or_reparse(&meta) && meta.is_dir() => {
                if dir_has_any_regular_file(&src_sub, MAX_MIGRATION_DEPTH)? {
                    if target_exists {
                        verify_existing_components_safe(target_dir, rel_parts)?;
                        let dst_sub = join_components(target_dir, rel_parts);
                        if dst_sub.exists() {
                            return Err(io::Error::new(
                                io::ErrorKind::AlreadyExists,
                                format!(
                                    "refusing to merge into existing target storage directory {}",
                                    dst_sub.display()
                                ),
                            ));
                        }
                    }
                    subtrees_to_migrate.push(rel_parts);
                }
            }
            Ok(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unsafe legacy storage path {}", src_sub.display()),
                ));
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
    }

    if subtrees_to_migrate.is_empty() {
        return Ok(MigrationOutcome::Skipped(
            "no essential legacy WebView storage found",
        ));
    }

    cleanup_owned_stale_staging_dirs(lock, parent);

    let staging_dir = parent.join(format!("{STAGING_DIR_PREFIX}{}", uuid::Uuid::new_v4()));
    fs::create_dir(&staging_dir)?;
    let owner_path = staging_dir.join(STAGING_OWNER_FILE);
    fs::write(&owner_path, format!("pid={}\n", std::process::id()))?;

    let stage_result = (|| -> io::Result<StageStats> {
        let mut stats = StageStats::default();
        for rel_parts in &subtrees_to_migrate {
            let src_sub = join_components(legacy_dir, rel_parts);
            let dst_sub = create_dir_components_safe(&staging_dir, rel_parts)?;
            copy_essential_tree_strict(&src_sub, &dst_sub, 0, limits, &mut stats, copy_file)?;
        }
        for (staged_file, expected_len) in &stats.verified_files {
            let meta = fs::symlink_metadata(staged_file)?;
            if is_symlink_or_reparse(&meta) || !meta.is_file() || meta.len() != *expected_len {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "staged file verification failed for {} (expected {} bytes)",
                        staged_file.display(),
                        expected_len
                    ),
                ));
            }
        }
        Ok(stats)
    })();

    let stats = match stage_result {
        Ok(stats) => stats,
        Err(err) => {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(err);
        }
    };

    let marker_contents = format!(
        "migrated_from={LEGACY_APP_IDENTIFIER}\nfiles={}\nbytes={}\n",
        stats.files, stats.bytes
    );

    if !target_exists {
        // Remove staging owner file before renaming staging -> target so target only holds
        // essential storage and the completion marker.
        let _ = fs::remove_file(&owner_path);
        if let Err(err) = fs::write(staging_dir.join(MIGRATION_MARKER_FILE), &marker_contents)
            .and_then(|()| fs::rename(&staging_dir, target_dir))
        {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(err);
        }
    } else {
        let mut published_leaves: Vec<PathBuf> = Vec::new();
        let publish_res = (|| -> io::Result<()> {
            for rel_parts in &subtrees_to_migrate {
                let (parent_parts, leaf_part) = rel_parts.split_at(rel_parts.len() - 1);
                let target_parent = create_dir_components_safe(target_dir, parent_parts)?;
                let target_leaf = target_parent.join(leaf_part[0]);
                if fs::symlink_metadata(&target_leaf).is_ok() {
                    return Err(io::Error::new(
                        io::ErrorKind::AlreadyExists,
                        format!(
                            "refusing to overwrite existing target path {}",
                            target_leaf.display()
                        ),
                    ));
                }
                let staged_leaf = join_components(&staging_dir, rel_parts);
                fs::rename(&staged_leaf, &target_leaf)?;
                published_leaves.push(target_leaf);
            }
            fs::write(&marker, &marker_contents)?;
            Ok(())
        })();
        if let Err(err) = publish_res {
            for leaf in published_leaves.into_iter().rev() {
                let _ = fs::remove_dir_all(&leaf);
            }
            let _ = fs::remove_file(&marker);
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(err);
        }
        let _ = fs::remove_dir_all(&staging_dir);
    }

    Ok(MigrationOutcome::Migrated {
        files: stats.files,
        bytes: stats.bytes,
    })
}

#[derive(Default)]
struct StageStats {
    files: usize,
    bytes: u64,
    verified_files: Vec<(PathBuf, u64)>,
}

fn copy_essential_tree_strict<F>(
    src_dir: &Path,
    dst_dir: &Path,
    depth: usize,
    limits: MigrationLimits,
    stats: &mut StageStats,
    copy_file: &mut F,
) -> io::Result<()>
where
    F: FnMut(&Path, &Path) -> io::Result<u64>,
{
    if depth >= MAX_MIGRATION_DEPTH {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "legacy WebView storage exceeded maximum nesting depth at {}",
                src_dir.display()
            ),
        ));
    }
    let mut entries: Vec<fs::DirEntry> = Vec::new();
    for entry_res in fs::read_dir(src_dir)? {
        entries.push(entry_res?);
    }
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        let src_path = entry.path();
        let file_name = entry.file_name();
        let name_str = file_name.to_string_lossy();
        let meta = fs::symlink_metadata(&src_path)?;
        if is_symlink_or_reparse(&meta) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "refusing to migrate symlink or reparse point at {}",
                    src_path.display()
                ),
            ));
        }
        let dst_path = dst_dir.join(&file_name);
        if meta.is_dir() {
            fs::create_dir(&dst_path)?;
            copy_essential_tree_strict(
                &src_path,
                &dst_path,
                depth + 1,
                limits,
                stats,
                copy_file,
            )?;
        } else if meta.is_file() {
            if is_lock_or_marker_file(&name_str) {
                continue;
            }
            let len = meta.len();
            if len > limits.max_single_file_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "essential file {} ({len} bytes) exceeds single-file limit ({} bytes)",
                        src_path.display(),
                        limits.max_single_file_bytes
                    ),
                ));
            }
            let next_total = stats.bytes.saturating_add(len);
            if next_total > limits.max_total_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "essential storage exceeds total migration limit ({} bytes)",
                        limits.max_total_bytes
                    ),
                ));
            }
            let copied = copy_file(&src_path, &dst_path)?;
            if copied != len {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    format!(
                        "short copy for {}: expected {len} bytes, copied {copied} bytes",
                        src_path.display()
                    ),
                ));
            }
            stats.files += 1;
            stats.bytes = next_total;
            stats.verified_files.push((dst_path, len));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn unique_tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("acr-webview-mig-{name}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn has_any_staging_dir(root: &Path) -> bool {
        fs::read_dir(root)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with(STAGING_DIR_PREFIX))
    }

    #[test]
    fn migrates_legacy_local_storage_skips_cache_and_locks_and_preserves_legacy_dir() {
        let root = unique_tmp("happy");
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join(CURRENT_APP_IDENTIFIER);

        let leveldb = legacy
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&leveldb).unwrap();
        let persona_payload = br#"acr.persona.v1={"customs":[{"id":"custom.unworn-1"}],"seats":{}}"#;
        fs::write(leveldb.join("000001.ldb"), persona_payload).unwrap();
        fs::write(leveldb.join("LOCK"), b"").unwrap();

        let cache = legacy.join("EBWebView").join("Default").join("Cache");
        fs::create_dir_all(&cache).unwrap();
        fs::write(cache.join("data_0"), b"cached-bytes").unwrap();

        let outcome = migrate_directory_if_needed(&legacy, &target).unwrap();
        assert_eq!(
            outcome,
            MigrationOutcome::Migrated {
                files: 1,
                bytes: persona_payload.len() as u64,
            }
        );

        let copied = target
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb")
            .join("000001.ldb");
        assert_eq!(fs::read(&copied).unwrap(), persona_payload);
        assert!(
            !target
                .join("EBWebView")
                .join("Default")
                .join("Local Storage")
                .join("leveldb")
                .join("LOCK")
                .exists(),
            "lock files must be skipped"
        );
        assert!(
            !target.join("EBWebView").join("Default").join("Cache").exists(),
            "rebuildable caches must be skipped"
        );
        assert!(!has_any_staging_dir(&root), "staging directory must be cleaned up");
        assert!(!migration_state_path(&root).exists());
        assert_eq!(fs::read(leveldb.join("000001.ldb")).unwrap(), persona_payload);

        // Second invocation is strictly idempotent and preserves newer target data.
        fs::write(&copied, b"newer-target-data").unwrap();
        assert_eq!(
            migrate_directory_if_needed(&legacy, &target).unwrap(),
            MigrationOutcome::Skipped("migration marker already present")
        );
        assert_eq!(fs::read(&copied).unwrap(), b"newer-target-data");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn skips_when_target_already_has_existing_webview_storage() {
        let root = unique_tmp("existing");
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join(CURRENT_APP_IDENTIFIER);

        let legacy_ldb = legacy
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&legacy_ldb).unwrap();
        fs::write(legacy_ldb.join("000001.ldb"), b"old-data").unwrap();

        let target_ldb = target
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&target_ldb).unwrap();
        fs::write(target_ldb.join("000001.ldb"), b"fresh-data").unwrap();

        assert_eq!(
            migrate_directory_if_needed(&legacy, &target).unwrap(),
            MigrationOutcome::Skipped("target directory already has WebView storage")
        );
        assert_eq!(fs::read(target_ldb.join("000001.ldb")).unwrap(), b"fresh-data");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn oversize_essential_storage_fails_without_marker_or_partial_target_and_retries_cleanly() {
        let root = unique_tmp("oversize");
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join(CURRENT_APP_IDENTIFIER);

        let leveldb = legacy
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&leveldb).unwrap();
        fs::write(leveldb.join("000001.ldb"), vec![b'a'; 32]).unwrap();
        fs::write(leveldb.join("000002.ldb"), vec![b'b'; 96]).unwrap();

        let single_err = migrate_directory_if_needed_with_options(
            &legacy,
            &target,
            MigrationLimits {
                max_single_file_bytes: 64,
                max_total_bytes: 1024,
            },
            Duration::ZERO,
            &mut |src, dst| fs::copy(src, dst),
        )
        .unwrap_err();
        assert_eq!(single_err.kind(), io::ErrorKind::InvalidData);
        assert!(!target.exists(), "failed migration must leave target untouched");
        assert!(!target.join(MIGRATION_MARKER_FILE).exists());
        assert!(read_failure_state(&root).is_some(), "failure state must be persisted");
        assert!(!has_any_staging_dir(&root));

        let total_err = migrate_directory_if_needed_with_options(
            &legacy,
            &target,
            MigrationLimits {
                max_single_file_bytes: 100,
                max_total_bytes: 100,
            },
            Duration::ZERO,
            &mut |src, dst| fs::copy(src, dst),
        )
        .unwrap_err();
        assert_eq!(total_err.kind(), io::ErrorKind::InvalidData);
        assert!(!target.exists());
        assert!(!has_any_staging_dir(&root));

        let ok = migrate_directory_if_needed(&legacy, &target).unwrap();
        assert_eq!(
            ok,
            MigrationOutcome::Migrated {
                files: 2,
                bytes: 128,
            }
        );
        assert!(target.join(MIGRATION_MARKER_FILE).exists());
        assert!(read_failure_state(&root).is_none(), "failure state clears after success");
        assert_eq!(fs::read(leveldb.join("000002.ldb")).unwrap().len(), 96);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn failure_followed_by_app_init_preferences_still_retries_and_protects_real_new_storage() {
        // Regression for P1 #1:
        // 1) Launch 1 fails mid-copy -> persists failure state, leaves no marker, user aborts or
        //    non-essential WebView files (`EBWebView/Default/Preferences`, `Local State`) are created.
        // 2) Launch 2 STILL automatically retries and succeeds without sealing off migration!
        let root = unique_tmp("post-fail-app-init");
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join(CURRENT_APP_IDENTIFIER);

        let leveldb = legacy
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&leveldb).unwrap();
        fs::write(leveldb.join("000001.ldb"), b"first-complete-file").unwrap();
        fs::write(leveldb.join("000002.ldb"), b"second-file-fails-first-try").unwrap();

        let mut attempts = 0usize;
        let err = migrate_directory_if_needed_with_options(
            &legacy,
            &target,
            MigrationLimits::default(),
            Duration::ZERO,
            &mut |src, dst| {
                attempts += 1;
                if attempts == 2 {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "simulated locked leveldb segment",
                    ));
                }
                fs::copy(src, dst)
            },
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert!(read_failure_state(&root).is_some());
        assert!(!target.join(MIGRATION_MARKER_FILE).exists());

        // Simulate app/WebView2 initializing non-essential profile files after the failed attempt.
        let target_default = target.join("EBWebView").join("Default");
        fs::create_dir_all(&target_default).unwrap();
        fs::write(target_default.join("Preferences"), b"{\"profile\":{}}").unwrap();
        fs::write(target.join("EBWebView").join("Local State"), b"{}").unwrap();

        // Next launch MUST STILL retry and migrate essential Local Storage cleanly!
        let outcome = migrate_directory_if_needed(&legacy, &target).unwrap();
        assert_eq!(
            outcome,
            MigrationOutcome::Migrated {
                files: 2,
                bytes: (b"first-complete-file".len() + b"second-file-fails-first-try".len()) as u64,
            }
        );
        assert!(target.join(MIGRATION_MARKER_FILE).exists());
        assert!(read_failure_state(&root).is_none());
        assert_eq!(
            fs::read(target_default.join("Preferences")).unwrap(),
            b"{\"profile\":{}}",
            "non-essential Preferences file must remain intact"
        );
        assert_eq!(
            fs::read(
                target_default
                    .join("Local Storage")
                    .join("leveldb")
                    .join("000002.ldb")
            )
            .unwrap(),
            b"second-file-fails-first-try"
        );

        // Part B: If a failure occurred AND real essential storage files were already written into
        // `target/EBWebView/Default/Local Storage`, restart MUST NOT overwrite the newer user data
        // and MUST report RecoveryRequired without writing a success marker.
        let root_conflict = unique_tmp("post-fail-conflict");
        let legacy_c = root_conflict.join(LEGACY_APP_IDENTIFIER);
        let target_c = root_conflict.join(CURRENT_APP_IDENTIFIER);
        let ldb_c = legacy_c
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&ldb_c).unwrap();
        fs::write(ldb_c.join("000001.ldb"), b"legacy-data").unwrap();

        let _ = migrate_directory_if_needed_with_options(
            &legacy_c,
            &target_c,
            MigrationLimits::default(),
            Duration::ZERO,
            &mut |_src, _dst| Err(io::Error::new(io::ErrorKind::PermissionDenied, "locked")),
        )
        .unwrap_err();
        let new_target_ldb = target_c
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&new_target_ldb).unwrap();
        fs::write(new_target_ldb.join("000001.ldb"), b"brand-new-user-data").unwrap();

        let conflict_outcome = migrate_directory_if_needed(&legacy_c, &target_c).unwrap();
        assert!(
            matches!(conflict_outcome, MigrationOutcome::RecoveryRequired { .. }),
            "must report RecoveryRequired instead of silently skipping or clobbering new data: {conflict_outcome:?}"
        );
        assert!(!target_c.join(MIGRATION_MARKER_FILE).exists());
        assert_eq!(
            fs::read(new_target_ldb.join("000001.ldb")).unwrap(),
            b"brand-new-user-data"
        );
        assert_eq!(fs::read(ldb_c.join("000001.ldb")).unwrap(), b"legacy-data");

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&root_conflict);
    }

    #[test]
    fn startup_prompt_supports_pre_webview_retry_and_clean_abort_without_touching_target() {
        let root = unique_tmp("startup-prompt");
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join(CURRENT_APP_IDENTIFIER);
        let ldb = legacy
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&ldb).unwrap();
        fs::write(ldb.join("000001.ldb"), b"important-legacy-persona").unwrap();

        // Launch 1 fails and user chooses AbortLaunch -> target stays untouched (WebView never created).
        let decision1 = run_startup_migration_for_dir_with_options(
            &legacy,
            &target,
            MigrationLimits::default(),
            Duration::ZERO,
            &mut |_src, _dst| Err(io::Error::new(io::ErrorKind::PermissionDenied, "old app open")),
            &mut |_l, _t, _e| MigrationFailureAction::AbortLaunch,
        );
        assert_eq!(decision1, StartupMigrationDecision::AbortLaunch);
        assert!(!target.exists(), "aborted launch must leave target untouched");

        // Launch 2 fails once, user closes old app and clicks Retry -> succeeds before WebView opens!
        let mut tries = 0usize;
        let decision2 = run_startup_migration_for_dir_with_options(
            &legacy,
            &target,
            MigrationLimits::default(),
            Duration::ZERO,
            &mut |src, dst| {
                tries += 1;
                if tries == 1 {
                    Err(io::Error::new(io::ErrorKind::PermissionDenied, "still closing"))
                } else {
                    fs::copy(src, dst)
                }
            },
            &mut |_l, _t, _e| MigrationFailureAction::Retry,
        );
        assert_eq!(decision2, StartupMigrationDecision::Proceed);
        assert_eq!(tries, 2);
        assert!(target.join(MIGRATION_MARKER_FILE).exists());
        assert_eq!(
            fs::read(
                target
                    .join("EBWebView")
                    .join("Default")
                    .join("Local Storage")
                    .join("leveldb")
                    .join("000001.ldb")
            )
            .unwrap(),
            b"important-legacy-persona"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn concurrent_instance_respects_migration_lock_and_never_deletes_active_staging_dir() {
        let root = unique_tmp("lock-concurrency");
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join(CURRENT_APP_IDENTIFIER);
        let ldb = legacy
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&ldb).unwrap();
        fs::write(ldb.join("000001.ldb"), b"active-data").unwrap();

        // Simulate Instance 1 holding the exclusive migration lock and actively using a staging dir.
        let active_lock = MigrationProcessLock::acquire(&root, Duration::ZERO)
            .unwrap()
            .expect("instance 1 acquires migration lock");
        let active_staging = root.join(format!("{STAGING_DIR_PREFIX}in-use-by-instance-1"));
        fs::create_dir(&active_staging).unwrap();
        fs::write(active_staging.join(STAGING_OWNER_FILE), b"pid=12345\n").unwrap();
        fs::write(active_staging.join("in-flight.ldb"), b"partial").unwrap();

        // Instance 2 starts concurrently BEFORE single-instance plugin runs.
        // Low-level API reports LockBusy (distinct from Skipped), and the startup gate MUST
        // return AbortLaunch so Instance 2 never initializes a conflicting WebView profile!
        let outcome = migrate_directory_if_needed_with_options(
            &legacy,
            &target,
            MigrationLimits::default(),
            Duration::ZERO,
            &mut |src, dst| fs::copy(src, dst),
        )
        .unwrap();
        assert_eq!(outcome, MigrationOutcome::LockBusy);
        let startup_decision = run_startup_migration_for_dir_with_options(
            &legacy,
            &target,
            MigrationLimits::default(),
            Duration::ZERO,
            &mut |src, dst| fs::copy(src, dst),
            &mut |_l, _t, _e| MigrationFailureAction::Retry,
        );
        assert_eq!(
            startup_decision,
            StartupMigrationDecision::AbortLaunch,
            "second instance hitting a busy migration lock MUST abort launch before creating WebView"
        );
        assert!(
            !target.exists(),
            "aborted second instance must not create target WebView directory"
        );
        assert!(
            active_staging.join("in-flight.ldb").exists(),
            "second instance MUST NOT delete another instance's active staging directory"
        );

        // Once Instance 1 exits/releases the lock (e.g. crashed leaving owned staging behind),
        // a subsequent launch acquires the lock, cleans up the owned stale dir, and migrates.
        drop(active_lock);
        let migrated = migrate_directory_if_needed(&legacy, &target).unwrap();
        assert!(matches!(migrated, MigrationOutcome::Migrated { files: 1, .. }));
        assert!(!active_staging.exists(), "abandoned owned staging dir is cleaned under lock");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_unsafe_target_subdirectory_and_never_merges_existing_files() {
        let root = unique_tmp("unsafe-target");
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join(CURRENT_APP_IDENTIFIER);

        let leveldb = legacy
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&leveldb).unwrap();
        fs::write(leveldb.join("000001.ldb"), b"legacy-data").unwrap();

        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("EBWebView"), b"not-a-dir").unwrap();
        let err = migrate_directory_if_needed(&legacy, &target).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(!target.join(MIGRATION_MARKER_FILE).exists());
        assert!(!has_any_staging_dir(&root));

        fs::remove_file(target.join("EBWebView")).unwrap();
        fs::create_dir_all(target.join("EBWebView").join("Default").join("Local Storage")).unwrap();
        let merge_err = migrate_directory_if_needed(&legacy, &target).unwrap_err();
        assert_eq!(merge_err.kind(), io::ErrorKind::AlreadyExists);
        assert!(!target.join(MIGRATION_MARKER_FILE).exists());
        assert!(!has_any_staging_dir(&root));

        let _ = fs::remove_dir_all(&root);
    }
}
