//! Isolated, unprivileged secondary preview WebView (§2, §6.5, P0-6, F1).
//!
//! Hardened isolation guarantees:
//! 1. App-command ACL manifest (`build.rs` + `capabilities/default.json`) excludes all `preview-*` labels.
//! 2. Requires a daemon-registered exact preview origin by `previewId` (strictly `http://localhost:<port>`
//!    or `http://127.0.0.1:<port>`, blocking `:1420`, Companion bind, and URL credentials).
//! 3. Enforces exact origin lock on EVERY top-level navigation (`on_navigation`), denies popups
//!    (`on_new_window`), AND isolates storage via BOTH `incognito(true)` and a dedicated ephemeral
//!    `data_directory` (defending against WebView2 private-mode fallback, F1).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use acr_core::error::{CoreError, CoreRejection, RejectionCode};
use acr_core::ids::validate_single_component_id;
use acr_core::settings::GuildSettings;
use acr_daemon::DaemonHandle;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};

const PREVIEW_LABEL_PREFIX: &str = "preview-";
const PREVIEW_SIZE_FILE: &str = "preview-size.json";
const DEFAULT_PREVIEW_WIDTH: f64 = 1024.0;
const DEFAULT_PREVIEW_HEIGHT: f64 = 720.0;
static PREVIEW_LAUNCH_SEQ: AtomicU64 = AtomicU64::new(1);
static REMEMBER_PREVIEW_SIZE: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
struct PersistedPreviewSize {
    width: f64,
    height: f64,
}

pub(crate) fn apply_settings(settings: &GuildSettings) {
    REMEMBER_PREVIEW_SIZE.store(
        settings.effective_bool("desktop.rememberPreviewSize", None),
        Ordering::Relaxed,
    );
}

fn load_preview_size(data_dir: &Path) -> (f64, f64) {
    let path = data_dir.join(PREVIEW_SIZE_FILE);
    let Ok(bytes) = std::fs::read(&path) else {
        return (DEFAULT_PREVIEW_WIDTH, DEFAULT_PREVIEW_HEIGHT);
    };
    let Ok(saved) = serde_json::from_slice::<PersistedPreviewSize>(&bytes) else {
        return (DEFAULT_PREVIEW_WIDTH, DEFAULT_PREVIEW_HEIGHT);
    };
    if !saved.width.is_finite() || !saved.height.is_finite() {
        return (DEFAULT_PREVIEW_WIDTH, DEFAULT_PREVIEW_HEIGHT);
    }
    (
        saved.width.clamp(320.0, 3840.0),
        saved.height.clamp(240.0, 2160.0),
    )
}

fn save_preview_size(data_dir: &Path, width: f64, height: f64) {
    if !width.is_finite() || !height.is_finite() {
        return;
    }
    let payload = PersistedPreviewSize {
        width: width.clamp(320.0, 3840.0),
        height: height.clamp(240.0, 2160.0),
    };
    if let Ok(json) = serde_json::to_string(&payload) {
        let _ = acr_daemon::state::write_atomic_owner_file(&data_dir.join(PREVIEW_SIZE_FILE), &json);
    }
}

fn preview_cache_root(data_dir: &Path) -> PathBuf {
    data_dir.join("cache").join("preview-isolated")
}

/// Best-effort cleanup of ephemeral isolated preview WebView profiles under `<data_dir>/cache`.
pub(crate) fn cleanup_stale_preview_dirs(data_dir: &Path) {
    let root = preview_cache_root(data_dir);
    let Ok(entries) = std::fs::read_dir(&root) else {
        return;
    };
    for entry in entries.flatten() {
        let _ = std::fs::remove_dir_all(entry.path());
    }
}

/// Opens (or recreates) an isolated secondary preview WebView bound to a daemon-registered origin.
#[tauri::command]
pub async fn open_preview_webview(
    app: AppHandle,
    daemon: State<'_, DaemonHandle>,
    preview_id: String,
    url: String,
    title: Option<String>,
) -> Result<(), CoreRejection> {
    validate_single_component_id("preview_id", &preview_id).map_err(|e| e.to_wire_rejection())?;

    let registered = daemon
        .get_registered_preview(&preview_id)
        .await
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::Forbidden,
                format!("preview `{preview_id}` is not registered by the daemon"),
            )
            .to_wire_rejection()
        })?;

    let parsed = tauri::Url::parse(&url).map_err(|err| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("invalid preview URL: {err}"),
        )
        .to_wire_rejection()
    })?;

    if parsed.scheme() != "http" || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "preview URLs must use plain http:// without embedded credentials",
        )
        .to_wire_rejection());
    }

    let origin = parsed.origin().ascii_serialization();
    if origin != registered.origin || parsed.port() == Some(1420) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!(
                "preview URL origin `{origin}` does not match registered origin `{}`",
                registered.origin
            ),
        )
        .to_wire_rejection());
    }

    // Always close and recreate an existing preview window so an updated registered origin
    // never reuses a stale navigation-guard closure (P1-01).
    let label = format!("{PREVIEW_LABEL_PREFIX}{preview_id}");
    if let Some(existing) = app.get_webview_window(&label) {
        existing.close().map_err(|err| {
            CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                format!("failed to replace existing preview window: {err}"),
            )
            .to_wire_rejection()
        })?;
    }

    // Fresh per-launch private profile directory inside `<data_dir>/cache` (owner-private, never `/tmp`).
    let launch_seq = PREVIEW_LAUNCH_SEQ.fetch_add(1, Ordering::SeqCst);
    let isolated_data_dir = preview_cache_root(&daemon.config().data_dir)
        .join(format!("{preview_id}-{}-{launch_seq}", std::process::id()));
    acr_core::artifact_fs::ensure_owner_dir(&isolated_data_dir).map_err(|err| {
        CoreError::rejected(
            RejectionCode::ServiceUnavailable,
            format!("failed to create isolated preview storage directory: {err}"),
        )
        .to_wire_rejection()
    })?;

    let expected_origin = registered.origin.clone();
    let window_title = title.unwrap_or(registered.title);
    let data_dir = daemon.config().data_dir.clone();
    let (init_w, init_h) = if REMEMBER_PREVIEW_SIZE.load(Ordering::Relaxed) {
        load_preview_size(&data_dir)
    } else {
        (DEFAULT_PREVIEW_WIDTH, DEFAULT_PREVIEW_HEIGHT)
    };
    let preview_window = WebviewWindowBuilder::new(&app, label, WebviewUrl::External(parsed))
        .title(window_title)
        .inner_size(init_w, init_h)
        .resizable(true)
        .incognito(true)
        .data_directory(isolated_data_dir)
        .on_navigation(move |nav_url| {
            nav_url.username().is_empty()
                && nav_url.password().is_none()
                && nav_url.origin().ascii_serialization() == expected_origin
        })
        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
        .build()
        .map_err(|err| {
            CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                format!("failed to open isolated preview window: {err}"),
            )
            .to_wire_rejection()
        })?;
    let win_for_resize = preview_window.clone();
    preview_window.on_window_event(move |event| {
        if let WindowEvent::Resized(size) = event {
            if !REMEMBER_PREVIEW_SIZE.load(Ordering::Relaxed)
                || size.width == 0
                || size.height == 0
            {
                return;
            }
            let scale = win_for_resize
                .scale_factor()
                .ok()
                .filter(|s| s.is_finite() && *s > 0.0)
                .unwrap_or(1.0);
            let logical_w = (f64::from(size.width) / scale).round();
            let logical_h = (f64::from(size.height) / scale).round();
            save_preview_size(&data_dir, logical_w, logical_h);
        }
    });

    Ok(())
}

/// Closes an open secondary preview WebView by ID.
#[tauri::command]
pub async fn close_preview_webview(
    app: AppHandle,
    preview_id: String,
) -> Result<(), CoreRejection> {
    validate_single_component_id("preview_id", &preview_id).map_err(|e| e.to_wire_rejection())?;
    let label = format!("{PREVIEW_LABEL_PREFIX}{preview_id}");
    if let Some(existing) = app.get_webview_window(&label) {
        existing.close().map_err(|err| {
            CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                format!("failed to close preview window: {err}"),
            )
            .to_wire_rejection()
        })?;
    }
    Ok(())
}
