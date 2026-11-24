//! Isolated, unprivileged secondary preview WebView (§2, §6.5).
//!
//! Preview windows are named `preview-<id>` and deliberately excluded from
//! `capabilities/default.json` (which only grants capabilities to `main`).

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

const PREVIEW_LABEL_PREFIX: &str = "preview-";

/// Opens (or focuses) an isolated secondary preview WebView strictly bound to localhost URLs.
#[tauri::command]
pub async fn open_preview_webview(
    app: AppHandle,
    preview_id: String,
    url: String,
    title: Option<String>,
) -> Result<(), String> {
    let parsed = tauri::Url::parse(&url).map_err(|err| format!("invalid preview URL: {err}"))?;
    let host = parsed.host_str().unwrap_or_default();
    if parsed.scheme() != "http" || (host != "localhost" && host != "127.0.0.1") {
        return Err("preview WebView only permits local http://localhost or http://127.0.0.1 URLs".into());
    }

    let label = format!("{PREVIEW_LABEL_PREFIX}{preview_id}");
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.set_focus();
        return Ok(());
    }

    let window_title = title.unwrap_or_else(|| format!("Live Preview — {preview_id}"));
    WebviewWindowBuilder::new(&app, label, WebviewUrl::External(parsed))
        .title(window_title)
        .inner_size(1024.0, 720.0)
        .resizable(true)
        .build()
        .map_err(|err| format!("failed to open isolated preview window: {err}"))?;

    Ok(())
}

/// Closes an open secondary preview WebView by ID.
#[tauri::command]
pub async fn close_preview_webview(app: AppHandle, preview_id: String) -> Result<(), String> {
    let label = format!("{PREVIEW_LABEL_PREFIX}{preview_id}");
    if let Some(existing) = app.get_webview_window(&label) {
        existing
            .close()
            .map_err(|err| format!("failed to close preview window: {err}"))?;
    }
    Ok(())
}
