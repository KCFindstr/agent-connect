use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use acr_core::error::{CoreError, CoreRejection, RejectionCode};
use acr_daemon::DaemonHandle;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State, Url, WebviewWindow};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};

const REPO_OWNER: &str = "KCFindstr";
const REPO_NAME: &str = "agent-connect";
const UPDATE_PROGRESS_EVENT: &str = "acr://update-progress";
const MAX_RELEASE_NOTES_CHARS: usize = 600;
const MAX_ASSET_NAME_CHARS: usize = 160;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);
const PROGRESS_EMIT_BYTES: u64 = 128 * 1024;
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_UPDATE_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UpdateCheckStatus {
    UpdateAvailable,
    UpToDate,
    Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UpdateUnavailableReason {
    NotPublished,
    RateLimited,
    Network,
    InvalidResponse,
    UnsupportedTransport,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UpdateDownloadPhase {
    Downloading,
    Ready,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateCheckResult {
    pub status: UpdateCheckStatus,
    pub current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_asset_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<UpdateUnavailableReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_update_invalidated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_auto_install: Option<bool>,
    pub checked_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateDownloadProgress {
    pub version: String,
    pub phase: UpdateDownloadPhase,
    pub downloaded_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Default)]
struct PendingUpdateSlot {
    update: Option<Update>,
    downloaded_version: Option<String>,
    downloaded_bytes: Option<Vec<u8>>,
    downloading: bool,
}

/// Managed desktop state holding the checked Tauri updater handle and verified download bytes.
#[derive(Default)]
pub(crate) struct UpdaterState {
    inner: tokio::sync::Mutex<PendingUpdateSlot>,
    did_shutdown: Arc<AtomicBool>,
}

impl UpdaterState {
    /// Installs an already-downloaded, signature-verified update during explicit app quit when
    /// `desktop.installOnQuit` is enabled. Returns `true` if installation ran (and handled daemon
    /// shutdown); returns `false` when no ready update exists or verification/install failed
    /// before shutdown so normal quit can proceed cleanly.
    pub(crate) async fn install_ready_update_on_quit(&self, daemon: &DaemonHandle) -> bool {
        let (update, bytes) = {
            let mut slot = self.inner.lock().await;
            if slot.downloading {
                return false;
            }
            let Some(update) = slot.update.clone() else {
                return false;
            };
            if slot.downloaded_version.as_deref() != Some(update.version.as_str()) {
                return false;
            }
            let Some(bytes) = slot.downloaded_bytes.take() else {
                return false;
            };
            (update, bytes)
        };

        if let Err(err) = update.verify(&bytes) {
            tracing::warn!(
                version = %update.version,
                error = %err,
                "skipping install-on-quit because update signature verification failed"
            );
            return false;
        }

        let version = update.version.clone();
        self.did_shutdown.store(false, Ordering::SeqCst);
        let joined = tokio::task::spawn_blocking(move || update.install(&bytes)).await;
        match joined {
            Ok(Ok(())) => {
                #[cfg(not(windows))]
                {
                    tracing::info!(
                        version = %version,
                        "installed downloaded update on quit; shutting down daemon cleanly"
                    );
                    if let Err(err) = daemon.graceful_shutdown().await {
                        tracing::warn!(
                            error = %err,
                            "daemon graceful_shutdown reported an error after install-on-quit"
                        );
                    }
                }
                #[cfg(windows)]
                {
                    let _ = (&version, daemon);
                }
                true
            }
            Ok(Err(err)) => {
                tracing::warn!(
                    version = %version,
                    error = %err,
                    "install-on-quit failed; falling back to normal quit"
                );
                self.did_shutdown.load(Ordering::SeqCst)
            }
            Err(err) => {
                tracing::warn!(
                    version = %version,
                    error = %err,
                    "install-on-quit task panicked; falling back to normal quit"
                );
                self.did_shutdown.load(Ordering::SeqCst)
            }
        }
    }
}

fn require_main_window(label: &str) -> Result<(), CoreRejection> {
    if label == "main" {
        return Ok(());
    }
    Err(CoreError::rejected(
        RejectionCode::Forbidden,
        "This command is restricted to the main window",
    )
    .to_wire_rejection())
}

fn unavailable_result(
    current_version: &str,
    reason: UpdateUnavailableReason,
    checked_at: String,
) -> UpdateCheckResult {
    UpdateCheckResult {
        status: UpdateCheckStatus::Unavailable,
        current_version: current_version.to_owned(),
        latest_version: None,
        release_name: None,
        release_url: None,
        download_url: None,
        download_asset_name: None,
        release_notes: None,
        published_at: None,
        unavailable_reason: Some(reason),
        cached_update_invalidated: None,
        can_auto_install: Some(true),
        checked_at,
    }
}

pub(crate) fn exceeds_download_limit(downloaded_bytes: u64, content_length: Option<u64>) -> bool {
    downloaded_bytes > MAX_UPDATE_BYTES
        || content_length.is_some_and(|declared| declared > MAX_UPDATE_BYTES)
}

/// Strictly validates that a GitHub release or asset download URL belongs to
/// `https://github.com/KCFindstr/agent-connect/releases/...` with no credentials,
/// custom ports, queries, fragments, or path tricks.
pub(crate) fn validate_github_release_url(raw: &str) -> Option<String> {
    if raw.is_empty()
        || raw.len() > 2048
        || raw.contains('\\')
        || raw.chars().any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return None;
    }
    let parsed = Url::parse(raw).ok()?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
        || parsed.host_str() != Some("github.com")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }

    let segments: Vec<&str> = parsed.path_segments()?.collect();
    if segments.len() < 5 || segments.iter().any(|segment| segment.is_empty()) {
        return None;
    }
    if segments[0] != REPO_OWNER || segments[1] != REPO_NAME || segments[2] != "releases" {
        return None;
    }

    let valid_release_subpath = match segments[3] {
        "tag" => segments.len() == 5,
        "download" => segments.len() == 6,
        _ => false,
    };
    if !valid_release_subpath {
        return None;
    }

    Some(parsed.to_string())
}

fn is_forbidden_text_char(ch: char, allow_newline: bool) -> bool {
    if allow_newline && (ch == '\n' || ch == '\t') {
        return false;
    }
    ch.is_control()
        || matches!(
            ch,
            '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{206f}'
        )
}

fn sanitize_text(raw: &str, max_chars: usize, preserve_newlines: bool) -> Option<String> {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut cleaned = String::new();
    let mut newline_run = 0usize;

    for ch in normalized.chars() {
        if is_forbidden_text_char(ch, preserve_newlines) {
            continue;
        }
        if ch == '\n' {
            newline_run += 1;
            if newline_run <= 2 {
                cleaned.push('\n');
            }
        } else {
            newline_run = 0;
            cleaned.push(ch);
        }
    }

    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }

    let total_chars = trimmed.chars().count();
    if total_chars <= max_chars {
        return Some(trimmed.to_owned());
    }

    let keep = max_chars.saturating_sub(3);
    let prefix: String = trimmed.chars().take(keep).collect();
    Some(format!("{}...", prefix.trim_end()))
}

fn release_tag_url(version: &str) -> Option<String> {
    let trimmed = version.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty() {
        return None;
    }
    validate_github_release_url(&format!(
        "https://github.com/{REPO_OWNER}/{REPO_NAME}/releases/tag/v{trimmed}"
    ))
}

fn asset_name_from_url(url: &Url) -> Option<String> {
    let last = url.path_segments()?.next_back()?;
    sanitize_text(last, MAX_ASSET_NAME_CHARS, false)
}

pub(crate) fn map_updater_error(err: &UpdaterError) -> UpdateUnavailableReason {
    match err {
        UpdaterError::ReleaseNotFound => UpdateUnavailableReason::NotPublished,
        UpdaterError::Reqwest(req_err) => match req_err.status().map(|s| s.as_u16()) {
            Some(404) => UpdateUnavailableReason::NotPublished,
            Some(403 | 429) => UpdateUnavailableReason::RateLimited,
            _ => UpdateUnavailableReason::Network,
        },
        UpdaterError::TargetNotFound(_)
        | UpdaterError::TargetsNotFound(_)
        | UpdaterError::Serialization(_)
        | UpdaterError::Semver(_)
        | UpdaterError::UrlParse(_)
        | UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::SignedVersionMismatch { .. }
        | UpdaterError::MissingSignedVersion
        | UpdaterError::InvalidUpdaterFormat
        | UpdaterError::FormatDate => UpdateUnavailableReason::InvalidResponse,
        UpdaterError::UnsupportedArch | UpdaterError::UnsupportedOs => {
            UpdateUnavailableReason::UnsupportedTransport
        }
        _ => UpdateUnavailableReason::Network,
    }
}

fn emit_progress(app: &AppHandle, progress: &UpdateDownloadProgress) {
    let _ = app.emit_to("main", UPDATE_PROGRESS_EVENT, progress);
}

#[tauri::command]
pub(crate) async fn check_for_updates(
    app: AppHandle,
    window: WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    state: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, CoreRejection> {
    require_main_window(window.label())?;
    let current_version = env!("CARGO_PKG_VERSION").to_owned();
    let checked_at = Utc::now().to_rfc3339();

    let mut builder = app.updater_builder().timeout(CHECK_TIMEOUT);
    #[cfg(windows)]
    {
        // On Windows, Tauri runs `on_before_exit` strictly AFTER extracting the installer and right
        // before spawning NSIS + exiting, so failed extractions leave the daemon untouched.
        let daemon_for_exit = daemon.inner().clone();
        let did_shutdown = Arc::clone(&state.did_shutdown);
        let rt_handle = tokio::runtime::Handle::current();
        builder = builder.on_before_exit(move || {
            did_shutdown.store(true, Ordering::SeqCst);
            tracing::info!("shutting down daemon cleanly before launching Windows updater");
            if let Err(err) = rt_handle.block_on(daemon_for_exit.graceful_shutdown()) {
                tracing::warn!(error = %err, "daemon graceful_shutdown reported an error during Windows update install");
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = daemon;
    }

    let updater = match builder.build() {
        Ok(u) => u,
        Err(err) => {
            tracing::warn!(error = %err, "failed to initialize Tauri updater");
            return Ok(unavailable_result(
                &current_version,
                map_updater_error(&err),
                checked_at,
            ));
        }
    };

    match updater.check().await {
        Ok(Some(update)) => {
            let latest_version = update.version.clone();
            let release_url = release_tag_url(&latest_version);
            let Some(download_url) = validate_github_release_url(update.download_url.as_str())
            else {
                tracing::warn!(
                    url = %update.download_url,
                    "rejecting update whose download URL violates repository release URL policy"
                );
                let mut result = unavailable_result(
                    &current_version,
                    UpdateUnavailableReason::InvalidResponse,
                    checked_at,
                );
                let mut slot = state.inner.lock().await;
                if !slot.downloading {
                    slot.update = None;
                    slot.downloaded_version = None;
                    slot.downloaded_bytes = None;
                    result.cached_update_invalidated = Some(true);
                }
                return Ok(result);
            };
            let download_asset_name = asset_name_from_url(&update.download_url);
            let release_notes = update
                .body
                .as_deref()
                .and_then(|value| sanitize_text(value, MAX_RELEASE_NOTES_CHARS, true));
            let published_at = update.date.and_then(|dt| {
                chrono::DateTime::from_timestamp(dt.unix_timestamp(), dt.nanosecond())
                    .map(|c| c.to_rfc3339())
            });

            {
                let mut slot = state.inner.lock().await;
                let same_downloaded =
                    slot.downloaded_version.as_deref() == Some(latest_version.as_str());
                if !same_downloaded && !slot.downloading {
                    slot.downloaded_version = None;
                    slot.downloaded_bytes = None;
                }
                slot.update = Some(update);
            }

            Ok(UpdateCheckResult {
                status: UpdateCheckStatus::UpdateAvailable,
                current_version,
                latest_version: Some(latest_version.clone()),
                release_name: Some(format!("Agent Connect! Re: Code v{latest_version}")),
                release_url,
                download_url: Some(download_url),
                download_asset_name,
                release_notes,
                published_at,
                unavailable_reason: None,
                cached_update_invalidated: None,
                can_auto_install: Some(true),
                checked_at,
            })
        }
        Ok(None) => {
            {
                let mut slot = state.inner.lock().await;
                if !slot.downloading {
                    slot.update = None;
                    slot.downloaded_version = None;
                    slot.downloaded_bytes = None;
                }
            }

            Ok(UpdateCheckResult {
                status: UpdateCheckStatus::UpToDate,
                current_version: current_version.clone(),
                latest_version: Some(current_version.clone()),
                release_name: None,
                release_url: release_tag_url(&current_version),
                download_url: None,
                download_asset_name: None,
                release_notes: None,
                published_at: None,
                unavailable_reason: None,
                cached_update_invalidated: None,
                can_auto_install: Some(true),
                checked_at,
            })
        }
        Err(err) => {
            tracing::warn!(error = %err, "update check failed");
            Ok(unavailable_result(
                &current_version,
                map_updater_error(&err),
                checked_at,
            ))
        }
    }
}

#[tauri::command]
pub(crate) async fn download_update(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, UpdaterState>,
) -> Result<UpdateDownloadProgress, CoreRejection> {
    require_main_window(window.label())?;

    let mut update = {
        let mut slot = state.inner.lock().await;
        let Some(update) = slot.update.clone() else {
            return Err(CoreError::rejected(
                RejectionCode::NotFound,
                "No pending update available. Check for updates first.",
            )
            .to_wire_rejection());
        };
        if validate_github_release_url(update.download_url.as_str()).is_none() {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "Refused update download URL outside the official GitHub Releases repository.",
            )
            .to_wire_rejection());
        }
        if slot.downloaded_version.as_deref() == Some(update.version.as_str()) {
            if let Some(bytes) = slot.downloaded_bytes.as_ref() {
                let len = bytes.len() as u64;
                let ready = UpdateDownloadProgress {
                    version: update.version.clone(),
                    phase: UpdateDownloadPhase::Ready,
                    downloaded_bytes: len,
                    total_bytes: Some(len),
                    error: None,
                };
                emit_progress(&app, &ready);
                return Ok(ready);
            }
        }
        if slot.downloading {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "An update download is already in progress.",
            )
            .to_wire_rejection());
        }
        slot.downloading = true;
        update
    };

    // Give the binary download its own generous timeout instead of inheriting the 15s manifest
    // check timeout, and bound total download bytes so a bad response cannot exhaust memory.
    update.timeout = Some(DOWNLOAD_TIMEOUT);

    let version = update.version.clone();
    emit_progress(
        &app,
        &UpdateDownloadProgress {
            version: version.clone(),
            phase: UpdateDownloadPhase::Downloading,
            downloaded_bytes: 0,
            total_bytes: None,
            error: None,
        },
    );

    let downloaded = AtomicU64::new(0);
    let last_emit = StdMutex::new((Instant::now(), 0u64));
    let app_for_progress = app.clone();
    let version_for_progress = version.clone();
    let (size_exceeded_tx, mut size_exceeded_rx) = tokio::sync::watch::channel(false);

    let download_future = update.download(
        |chunk_len, content_length| {
            let total_so_far =
                downloaded.fetch_add(chunk_len as u64, Ordering::Relaxed) + chunk_len as u64;
            if exceeds_download_limit(total_so_far, content_length) {
                let _ = size_exceeded_tx.send(true);
                return;
            }
            if let Ok(mut guard) = last_emit.lock() {
                let (last_time, last_bytes) = *guard;
                if last_time.elapsed() >= PROGRESS_EMIT_INTERVAL
                    || total_so_far.saturating_sub(last_bytes) >= PROGRESS_EMIT_BYTES
                {
                    *guard = (Instant::now(), total_so_far);
                    emit_progress(
                        &app_for_progress,
                        &UpdateDownloadProgress {
                            version: version_for_progress.clone(),
                            phase: UpdateDownloadPhase::Downloading,
                            downloaded_bytes: total_so_far,
                            total_bytes: content_length,
                            error: None,
                        },
                    );
                }
            }
        },
        || {},
    );

    let outcome: Result<Vec<u8>, String> = tokio::select! {
        biased;
        _ = async {
            let _ = size_exceeded_rx.wait_for(|exceeded| *exceeded).await;
        } => {
            Err(format!(
                "Update download exceeded the maximum allowed size ({} MiB)",
                MAX_UPDATE_BYTES / (1024 * 1024)
            ))
        }
        timed = tokio::time::timeout(DOWNLOAD_TIMEOUT, download_future) => match timed {
            Ok(Ok(bytes)) if bytes.len() as u64 > MAX_UPDATE_BYTES => Err(format!(
                "Update download exceeded the maximum allowed size ({} MiB)",
                MAX_UPDATE_BYTES / (1024 * 1024)
            )),
            Ok(Ok(bytes)) => Ok(bytes),
            Ok(Err(err)) => Err(err.to_string()),
            Err(_) => Err("Update download timed out".to_owned()),
        }
    };

    let mut slot = state.inner.lock().await;
    slot.downloading = false;

    match outcome {
        Ok(bytes) => {
            let len = bytes.len() as u64;
            slot.downloaded_version = Some(version.clone());
            slot.downloaded_bytes = Some(bytes);
            let ready = UpdateDownloadProgress {
                version,
                phase: UpdateDownloadPhase::Ready,
                downloaded_bytes: len,
                total_bytes: Some(len),
                error: None,
            };
            emit_progress(&app, &ready);
            Ok(ready)
        }
        Err(message) => {
            tracing::warn!(version = %version, error = %message, "update download failed");
            let failed = UpdateDownloadProgress {
                version,
                phase: UpdateDownloadPhase::Error,
                downloaded_bytes: downloaded.load(Ordering::Relaxed),
                total_bytes: None,
                error: Some(message.clone()),
            };
            emit_progress(&app, &failed);
            Err(CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                format!("Failed to download update: {message}"),
            )
            .to_wire_rejection())
        }
    }
}

#[tauri::command]
pub(crate) async fn install_update(
    app: AppHandle,
    window: WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    state: State<'_, UpdaterState>,
) -> Result<(), CoreRejection> {
    require_main_window(window.label())?;

    let (update, bytes) = {
        let mut slot = state.inner.lock().await;
        if slot.downloading {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "Wait for the update download to finish before installing.",
            )
            .to_wire_rejection());
        }
        let Some(update) = slot.update.clone() else {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "No downloaded update is ready to install.",
            )
            .to_wire_rejection());
        };
        if slot.downloaded_version.as_deref() != Some(update.version.as_str()) {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "Download the latest update before installing.",
            )
            .to_wire_rejection());
        }
        let Some(bytes) = slot.downloaded_bytes.take() else {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "Download the latest update before installing.",
            )
            .to_wire_rejection());
        };
        (update, bytes)
    };

    // Verify minisign signature BEFORE attempting installation so a tampered or corrupted
    // payload never shuts down the daemon or launches an installer.
    if let Err(err) = update.verify(&bytes) {
        tracing::warn!(version = %update.version, error = %err, "update verification failed before install");
        return Err(CoreError::rejected(
            RejectionCode::ServiceUnavailable,
            format!("Update signature verification failed: {err}"),
        )
        .to_wire_rejection());
    }

    let version = update.version.clone();
    state.did_shutdown.store(false, Ordering::SeqCst);

    // On macOS/Linux, `update.install` completes before we touch the running daemon; if it fails
    // (e.g. cancelled Linux auth prompt or permission error), the daemon stays healthy and we
    // restore the cached bytes for retry. On Windows, `on_before_exit` shuts down the daemon right
    // before spawning NSIS.
    let joined = tokio::task::spawn_blocking(move || {
        let res = update.install(&bytes);
        (res, bytes)
    })
    .await;

    let (install_result, bytes) = match joined {
        Ok(pair) => pair,
        Err(err) => {
            if state.did_shutdown.load(Ordering::SeqCst) {
                tracing::error!(error = %err, "updater task panicked after daemon shutdown; restarting app to recover");
                app.restart();
            }
            return Err(CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                format!("Update installer task failed: {err}"),
            )
            .to_wire_rejection());
        }
    };

    if let Err(err) = install_result {
        if state.did_shutdown.load(Ordering::SeqCst) {
            tracing::error!(version = %version, error = %err, "native updater install failed after daemon shutdown; restarting app to recover");
            app.restart();
        }
        tracing::error!(version = %version, error = %err, "native updater install failed before daemon shutdown");
        let mut slot = state.inner.lock().await;
        if slot.downloaded_version.as_deref() == Some(version.as_str()) {
            slot.downloaded_bytes = Some(bytes);
        }
        return Err(CoreError::rejected(
            RejectionCode::ServiceUnavailable,
            format!("Failed to install update: {err}"),
        )
        .to_wire_rejection());
    }

    // On Windows, `update.install` spawns NSIS and exits the process automatically.
    // On macOS and Linux, shut down the daemon cleanly now that installation succeeded, then restart.
    #[cfg(not(windows))]
    {
        tracing::info!(version = %version, "shutting down daemon cleanly before restarting into updated app");
        if let Err(err) = daemon.graceful_shutdown().await {
            tracing::warn!(error = %err, "daemon graceful_shutdown reported an error during update restart");
        }
        app.restart();
    }

    #[cfg(windows)]
    {
        let _ = (app, daemon);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_url_validation_strictly_pins_github_repo_releases() {
        assert_eq!(
            validate_github_release_url(
                "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0"
            )
            .as_deref(),
            Some("https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0")
        );
        assert_eq!(
            validate_github_release_url(
                "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_x64-setup.exe"
            )
            .as_deref(),
            Some("https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_x64-setup.exe")
        );

        for bad in [
            "",
            "http://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
            "https://evil.github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
            "https://github.com.evil.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
            "https://github.com:8443/KCFindstr/agent-connect/releases/tag/v0.2.0",
            "https://user:pass@github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
            "https://github.com/KCFindstr/agent-connect-evil/releases/tag/v0.2.0",
            "https://github.com/other/agent-connect/releases/tag/v0.2.0",
            "https://github.com/KCFindstr/agent-connect/issues/1",
            "https://github.com/KCFindstr/agent-connect/releases",
            "https://github.com/KCFindstr/agent-connect/releases/tag/",
            "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0?foo=bar",
            "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0#frag",
            "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/../../evil/repo/releases/tag/v1",
            "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0\n",
            "https://github.com\\KCFindstr/agent-connect/releases/tag/v0.2.0",
            "file:///C:/Windows/System32/calc.exe",
        ] {
            assert!(
                validate_github_release_url(bad).is_none(),
                "expected URL rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn sanitize_text_strips_bidi_and_bounds_length() {
        let cleaned = sanitize_text(
            "## Highlights\r\n- Auto-update\u{202e}\n\n\n\nMore details",
            MAX_RELEASE_NOTES_CHARS,
            true,
        )
        .unwrap();
        assert!(!cleaned.contains('\u{202e}'));
        assert!(!cleaned.contains("\n\n\n"));
        assert!(cleaned.contains("Auto-update"));

        let truncated = sanitize_text(&"a".repeat(800), 20, false).unwrap();
        assert_eq!(truncated.chars().count(), 20);
        assert!(truncated.ends_with("..."));
    }

    #[test]
    fn maps_updater_errors_to_clear_unavailable_reasons() {
        assert_eq!(
            map_updater_error(&UpdaterError::ReleaseNotFound),
            UpdateUnavailableReason::NotPublished
        );
        assert_eq!(
            map_updater_error(&UpdaterError::TargetNotFound("linux-x86_64".into())),
            UpdateUnavailableReason::InvalidResponse
        );
        assert_eq!(
            map_updater_error(&UpdaterError::Network("timeout".into())),
            UpdateUnavailableReason::Network
        );
        assert_eq!(
            map_updater_error(&UpdaterError::UnsupportedOs),
            UpdateUnavailableReason::UnsupportedTransport
        );
    }

    #[test]
    fn enforces_max_installer_download_size_limit() {
        assert!(!exceeds_download_limit(0, None));
        assert!(!exceeds_download_limit(
            64 * 1024 * 1024,
            Some(64 * 1024 * 1024)
        ));
        assert!(!exceeds_download_limit(
            MAX_UPDATE_BYTES,
            Some(MAX_UPDATE_BYTES)
        ));
        assert!(exceeds_download_limit(MAX_UPDATE_BYTES + 1, None));
        assert!(exceeds_download_limit(1024, Some(MAX_UPDATE_BYTES + 1)));
    }
}
