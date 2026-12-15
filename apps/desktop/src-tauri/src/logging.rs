//! Bounded temp-directory file logging for desktop production debugging.
//!
//! Writes structured `tracing` logs, Rust panics, and unhandled frontend errors to
//! `<OS temp dir>/agent-connect-logs/acr-desktop.log` with automatic rotation to
//! `acr-desktop.prev.log` (capped at 2 x 4 MiB total on disk).

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use acr_core::error::CoreRejection;
use tauri::WebviewWindow;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::EnvFilter;

const LOG_DIR_NAME: &str = "logs";
const LOG_FILE_NAME: &str = "acr-desktop.log";
const PREV_LOG_FILE_NAME: &str = "acr-desktop.prev.log";
const MAX_LOG_BYTES: u64 = 4 * 1024 * 1024;
const MAX_FRONTEND_TEXT: usize = 1024;

static INIT_ONCE: OnceLock<Option<PathBuf>> = OnceLock::new();

pub(crate) fn log_dir() -> PathBuf {
    acr_daemon::DaemonConfig::default().data_dir.join(LOG_DIR_NAME)
}

fn ensure_owner_dir(dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = std::fs::symlink_metadata(dir)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "log directory must not be a symlink",
            ));
        }
        let my_uid = unsafe { libc::geteuid() };
        if meta.uid() != my_uid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "log directory is not owned by the current user",
            ));
        }
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn open_log_file(path: &Path, truncate: bool) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).write(true);
    if truncate {
        opts.truncate(true);
    } else {
        opts.append(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    opts.open(path)
}

struct RotatingState {
    active_path: PathBuf,
    prev_path: PathBuf,
    max_bytes: u64,
    written: u64,
    file: Option<File>,
}

impl RotatingState {
    fn open(dir: &Path, max_bytes: u64) -> io::Result<Self> {
        ensure_owner_dir(dir)?;
        let active_path = dir.join(LOG_FILE_NAME);
        let prev_path = dir.join(PREV_LOG_FILE_NAME);
        if active_path.exists() {
            let _ = std::fs::remove_file(&prev_path);
            let _ = std::fs::rename(&active_path, &prev_path);
        }
        let file = open_log_file(&active_path, true)?;
        Ok(Self {
            active_path,
            prev_path,
            max_bytes,
            written: 0,
            file: Some(file),
        })
    }

    fn rotate(&mut self) {
        self.file = None;
        let _ = std::fs::remove_file(&self.prev_path);
        let _ = std::fs::rename(&self.active_path, &self.prev_path);
        self.file = open_log_file(&self.active_path, true).ok();
        self.written = 0;
    }

    fn write_bytes(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.written.saturating_add(buf.len() as u64) > self.max_bytes && self.written > 0 {
            self.rotate();
        }
        if let Some(file) = self.file.as_mut() {
            let n = file.write(buf)?;
            self.written = self.written.saturating_add(n as u64);
            let _ = file.flush();
            Ok(n)
        } else {
            Ok(buf.len())
        }
    }
}

#[derive(Clone)]
struct RotatingMakeWriter {
    state: Arc<Mutex<RotatingState>>,
    tee_stderr: bool,
}

struct RotatingWriterGuard {
    state: Arc<Mutex<RotatingState>>,
    tee_stderr: bool,
}

impl Write for RotatingWriterGuard {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let text = String::from_utf8_lossy(buf);
        let redacted = acr_core::redaction::redact_sensitive_text(&text);
        let bytes = redacted.as_bytes();
        if self.tee_stderr {
            let _ = io::stderr().write_all(bytes);
        }
        if let Ok(mut state) = self.state.lock() {
            let _ = state.write_bytes(bytes)?;
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.tee_stderr {
            let _ = io::stderr().flush();
        }
        if let Ok(mut state) = self.state.lock() {
            if let Some(file) = state.file.as_mut() {
                let _ = file.flush();
            }
        }
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for RotatingMakeWriter {
    type Writer = RotatingWriterGuard;

    fn make_writer(&'a self) -> Self::Writer {
        RotatingWriterGuard {
            state: self.state.clone(),
            tee_stderr: self.tee_stderr,
        }
    }
}

fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
            .unwrap_or("non-string panic payload");
        if let Some(location) = info.location() {
            tracing::error!(
                file = location.file(),
                line = location.line(),
                column = location.column(),
                panic = payload,
                "unhandled panic in acr-desktop"
            );
        } else {
            tracing::error!(panic = payload, "unhandled panic in acr-desktop");
        }
        previous(info);
    }));
}

/// Initializes rotating temp-file tracing and panic capture once per desktop process.
pub(crate) fn init() -> Option<PathBuf> {
    INIT_ONCE
        .get_or_init(|| {
            let dir = log_dir();
            let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                EnvFilter::new(
                    "warn,acr_desktop_lib=info,acr_daemon=info,acr_drivers=info,acr_core=info",
                )
            });
            let state = match RotatingState::open(&dir, MAX_LOG_BYTES) {
                Ok(state) => state,
                Err(_) => {
                    let _ = tracing_subscriber::fmt()
                        .with_env_filter(filter)
                        .with_ansi(false)
                        .try_init();
                    return None;
                }
            };
            let active_path = state.active_path.clone();
            let writer = RotatingMakeWriter {
                state: Arc::new(Mutex::new(state)),
                tee_stderr: cfg!(debug_assertions),
            };
            let _ = tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_ansi(false)
                .with_target(true)
                .with_writer(writer)
                .try_init();
            install_panic_hook();
            tracing::info!(
                version = env!("CARGO_PKG_VERSION"),
                log_file = %active_path.display(),
                "Agent Connect desktop logger initialized"
            );
            Some(active_path)
        })
        .clone()
}

fn sanitize_line(input: &str, max: usize) -> String {
    input
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .take(max)
        .collect::<String>()
        .trim()
        .to_owned()
}

#[tauri::command]
pub(crate) fn log_frontend_event(
    window: WebviewWindow,
    level: String,
    source: String,
    message: String,
) -> Result<(), CoreRejection> {
    crate::window_settings::require_main_window(window.label())?;
    let source = sanitize_line(&source, 80);
    let message = sanitize_line(&message, MAX_FRONTEND_TEXT);
    if message.is_empty() {
        return Ok(());
    }
    match level.as_str() {
        "warn" => tracing::warn!(target: "acr_frontend", %source, %message),
        "info" => tracing::info!(target: "acr_frontend", %source, %message),
        _ => tracing::error!(target: "acr_frontend", %source, %message),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotating_log_caps_size_and_rotates_previous_file() {
        let dir = std::env::temp_dir().join(format!("acr-log-test-{}", uuid::Uuid::new_v4()));
        {
            let mut state = RotatingState::open(&dir, 32).unwrap();
            state.write_bytes(b"first-entry-0123456789\n").unwrap();
            assert_eq!(state.written, 23);
            state
                .write_bytes(b"second-entry-triggers-rotate\n")
                .unwrap();
            assert!(dir.join(PREV_LOG_FILE_NAME).exists());
            let prev = std::fs::read_to_string(dir.join(PREV_LOG_FILE_NAME)).unwrap();
            let curr = std::fs::read_to_string(dir.join(LOG_FILE_NAME)).unwrap();
            assert_eq!(prev, "first-entry-0123456789\n");
            assert_eq!(curr, "second-entry-triggers-rotate\n");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_line_strips_controls_and_bounds_length() {
        assert_eq!(sanitize_line("  err\r\nline\t2  ", 64), "err  line 2");
        assert_eq!(sanitize_line("abcdef", 3), "abc");
    }
}
