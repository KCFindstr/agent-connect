//! Isolated, unprivileged secondary preview WebView (§2, §6.5, P0-6).
//!
//! Hardened isolation guarantees:
//! 1. App-command ACL manifest (`build.rs` + `capabilities/default.json`) excludes all `preview-*` labels.
//! 2. Requires a daemon-registered exact preview origin by `previewId` (blocks arbitrary ports,
//!    privileged desktop dev origin `:1420`, Companion origins, and URL credentials).
//! 3. Enforces exact origin lock on EVERY top-level navigation (`on_navigation`), denies popups
//!    (`on_new_window`), and isolates storage via ephemeral incognito context.

use agc_core::error::{CoreError, CoreRejection, RejectionCode};
use agc_core::ids::validate_single_component_id;
use agc_daemon::DaemonHandle;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};

const PREVIEW_LABEL_PREFIX: &str = "preview-";

/// Opens (or focuses) an isolated secondary preview WebView bound to a daemon-registered origin.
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

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "preview URLs must not embed credentials",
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

    let label = format!("{PREVIEW_LABEL_PREFIX}{preview_id}");
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.set_focus();
        return Ok(());
    }

    let expected_origin = registered.origin.clone();
    let window_title = title.unwrap_or(registered.title);
    WebviewWindowBuilder::new(&app, label, WebviewUrl::External(parsed))
        .title(window_title)
        .inner_size(1024.0, 720.0)
        .resizable(true)
        .incognito(true)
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
