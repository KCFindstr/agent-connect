use std::cmp::Ordering;
use std::time::Duration;

use acr_core::error::{CoreError, CoreRejection, RejectionCode};
use chrono::Utc;
use reqwest::StatusCode;
use semver::{BuildMetadata, Version};
use serde::{Deserialize, Serialize};
use tauri::{Url, WebviewWindow};

const REPO_OWNER: &str = "KCFindstr";
const REPO_NAME: &str = "agent-connect";
const LATEST_RELEASE_API_URL: &str =
    "https://api.github.com/repos/KCFindstr/agent-connect/releases/latest";
const RELEASES_LIST_API_URL: &str =
    "https://api.github.com/repos/KCFindstr/agent-connect/releases?per_page=10";
const MAX_RELEASE_BODY_BYTES: usize = 512 * 1024;
const MAX_RELEASE_NOTES_CHARS: usize = 420;
const MAX_RELEASE_NAME_CHARS: usize = 120;
const MAX_ASSET_NAME_CHARS: usize = 160;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(6);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);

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
    pub checked_at: String,
}

#[derive(Debug, Deserialize)]
struct GitHubLatestRelease {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    html_url: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubReleaseAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubReleaseAsset {
    name: String,
    browser_download_url: String,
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
        checked_at,
    }
}

pub(crate) fn parse_semver(raw: &str) -> Option<Version> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    if stripped.is_empty() || stripped.len() > 64 {
        return None;
    }
    Version::parse(stripped).ok()
}

fn without_build_metadata(version: &Version) -> Version {
    let mut normalized = version.clone();
    normalized.build = BuildMetadata::EMPTY;
    normalized
}

pub(crate) fn compare_versions(current: &Version, latest: &Version) -> Ordering {
    without_build_metadata(latest).cmp(&without_build_metadata(current))
}

pub(crate) fn is_newer_version(current: &Version, latest: &Version) -> bool {
    compare_versions(current, latest).is_gt()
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

fn sanitize_published_at(raw: Option<&str>) -> Option<String> {
    let value = raw?.trim();
    if value.is_empty() || value.len() > 64 {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|dt| dt.to_rfc3339())
}

fn asset_arch_hint(lower_name: &str) -> Option<&'static str> {
    if lower_name.contains("aarch64") || lower_name.contains("arm64") {
        return Some("aarch64");
    }
    if lower_name.contains("x86_64")
        || lower_name.contains("amd64")
        || lower_name.contains("_x64")
        || lower_name.contains("-x64")
        || lower_name.contains(".x64")
    {
        return Some("x86_64");
    }
    None
}

fn is_ignored_asset(lower_name: &str) -> bool {
    lower_name.ends_with(".txt")
        || lower_name.ends_with(".sha256")
        || lower_name.ends_with(".sig")
        || lower_name.ends_with(".asc")
        || lower_name.ends_with(".json")
}

fn score_asset_for_platform(lower_name: &str, target_os: &str, target_arch: &str) -> Option<i32> {
    if is_ignored_asset(lower_name) {
        return None;
    }

    let base_score = match target_os {
        "windows" => {
            if lower_name.ends_with("-setup.exe") {
                120
            } else if lower_name.ends_with(".exe") {
                100
            } else if lower_name.ends_with(".msi") {
                80
            } else {
                return None;
            }
        }
        "macos" => {
            if lower_name.ends_with(".dmg") {
                120
            } else if lower_name.ends_with(".app.tar.gz") {
                80
            } else {
                return None;
            }
        }
        "linux" => {
            if lower_name.ends_with(".appimage") {
                120
            } else if lower_name.ends_with(".deb") {
                95
            } else if lower_name.ends_with(".rpm") {
                80
            } else {
                return None;
            }
        }
        _ => return None,
    };

    if let Some(hint) = asset_arch_hint(lower_name) {
        if hint == target_arch {
            Some(base_score + 25)
        } else {
            None
        }
    } else {
        Some(base_score)
    }
}

fn pick_platform_asset(
    assets: &[GitHubReleaseAsset],
    target_os: &str,
    target_arch: &str,
) -> Option<(String, String)> {
    let mut best: Option<(i32, String, String)> = None;
    for asset in assets {
        let Some(validated_url) = validate_github_release_url(&asset.browser_download_url) else {
            continue;
        };
        let Some(clean_name) = sanitize_text(&asset.name, MAX_ASSET_NAME_CHARS, false) else {
            continue;
        };
        let lower_name = clean_name.to_ascii_lowercase();
        let Some(score) = score_asset_for_platform(&lower_name, target_os, target_arch) else {
            continue;
        };
        if best
            .as_ref()
            .is_none_or(|(best_score, _, _)| score > *best_score)
        {
            best = Some((score, validated_url, clean_name));
        }
    }
    best.map(|(_, url, name)| (url, name))
}

pub(crate) fn map_http_error_status(status: StatusCode) -> UpdateUnavailableReason {
    match status {
        StatusCode::NOT_FOUND => UpdateUnavailableReason::NotPublished,
        StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
            UpdateUnavailableReason::RateLimited
        }
        _ => UpdateUnavailableReason::Network,
    }
}

pub(crate) fn release_api_url_for_version(current_version_raw: &str) -> (&'static str, bool) {
    if parse_semver(current_version_raw).is_some_and(|v| !v.pre.is_empty()) {
        // Prerelease builds query the releases feed so newer RCs/betas and the final stable
        // release are all discoverable (GitHub's /releases/latest omits prereleases).
        (RELEASES_LIST_API_URL, true)
    } else {
        (LATEST_RELEASE_API_URL, false)
    }
}

fn evaluate_release_record(
    release: &GitHubLatestRelease,
    current: &Version,
    target_os: &str,
    target_arch: &str,
    checked_at: String,
) -> UpdateCheckResult {
    let current_str = current.to_string();
    if release.draft {
        return unavailable_result(
            &current_str,
            UpdateUnavailableReason::NotPublished,
            checked_at,
        );
    }

    let Some(latest) = parse_semver(&release.tag_name) else {
        return unavailable_result(
            &current_str,
            UpdateUnavailableReason::InvalidResponse,
            checked_at,
        );
    };

    let Some(release_url) = validate_github_release_url(&release.html_url) else {
        return unavailable_result(
            &current_str,
            UpdateUnavailableReason::InvalidResponse,
            checked_at,
        );
    };

    let latest_str = latest.to_string();
    let skip_prerelease = release.prerelease && current.pre.is_empty();

    if !skip_prerelease && is_newer_version(current, &latest) {
        let (download_url, download_asset_name) =
            match pick_platform_asset(&release.assets, target_os, target_arch) {
                Some((url, name)) => (Some(url), Some(name)),
                None => (None, None),
            };
        let release_name = release
            .name
            .as_deref()
            .and_then(|value| sanitize_text(value, MAX_RELEASE_NAME_CHARS, false));
        let release_notes = release
            .body
            .as_deref()
            .and_then(|value| sanitize_text(value, MAX_RELEASE_NOTES_CHARS, true));
        let published_at = sanitize_published_at(release.published_at.as_deref());

        UpdateCheckResult {
            status: UpdateCheckStatus::UpdateAvailable,
            current_version: current_str,
            latest_version: Some(latest_str),
            release_name,
            release_url: Some(release_url),
            download_url,
            download_asset_name,
            release_notes,
            published_at,
            unavailable_reason: None,
            checked_at,
        }
    } else {
        UpdateCheckResult {
            status: UpdateCheckStatus::UpToDate,
            current_version: current_str,
            latest_version: Some(latest_str),
            release_name: None,
            release_url: Some(release_url),
            download_url: None,
            download_asset_name: None,
            release_notes: None,
            published_at: sanitize_published_at(release.published_at.as_deref()),
            unavailable_reason: None,
            checked_at,
        }
    }
}

pub(crate) fn evaluate_release_payload(
    body: &[u8],
    current_version_raw: &str,
    target_os: &str,
    target_arch: &str,
    checked_at: String,
) -> UpdateCheckResult {
    let Some(current) = parse_semver(current_version_raw) else {
        return unavailable_result(
            current_version_raw,
            UpdateUnavailableReason::InvalidResponse,
            checked_at,
        );
    };
    let current_str = current.to_string();

    let Ok(release) = serde_json::from_slice::<GitHubLatestRelease>(body) else {
        return unavailable_result(
            &current_str,
            UpdateUnavailableReason::InvalidResponse,
            checked_at,
        );
    };

    evaluate_release_record(&release, &current, target_os, target_arch, checked_at)
}

pub(crate) fn evaluate_releases_list_payload(
    body: &[u8],
    current_version_raw: &str,
    target_os: &str,
    target_arch: &str,
    checked_at: String,
) -> UpdateCheckResult {
    let Some(current) = parse_semver(current_version_raw) else {
        return unavailable_result(
            current_version_raw,
            UpdateUnavailableReason::InvalidResponse,
            checked_at,
        );
    };
    let current_str = current.to_string();

    let Ok(releases) = serde_json::from_slice::<Vec<GitHubLatestRelease>>(body) else {
        return unavailable_result(
            &current_str,
            UpdateUnavailableReason::InvalidResponse,
            checked_at,
        );
    };

    let allow_prerelease = !current.pre.is_empty();
    let mut best: Option<(Version, &GitHubLatestRelease)> = None;
    let mut saw_non_draft = false;

    for release in &releases {
        if release.draft {
            continue;
        }
        saw_non_draft = true;
        if release.prerelease && !allow_prerelease {
            continue;
        }
        let Some(version) = parse_semver(&release.tag_name) else {
            continue;
        };
        if validate_github_release_url(&release.html_url).is_none() {
            continue;
        }
        if best
            .as_ref()
            .is_none_or(|(best_ver, _)| is_newer_version(best_ver, &version))
        {
            best = Some((version, release));
        }
    }

    match best {
        Some((_, release)) => {
            evaluate_release_record(release, &current, target_os, target_arch, checked_at)
        }
        None if !saw_non_draft => unavailable_result(
            &current_str,
            UpdateUnavailableReason::NotPublished,
            checked_at,
        ),
        None => unavailable_result(
            &current_str,
            UpdateUnavailableReason::InvalidResponse,
            checked_at,
        ),
    }
}

fn build_http_client(current_version: &str) -> Option<reqwest::Client> {
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 2 {
            return attempt.stop();
        }
        let url = attempt.url();
        if url.scheme() == "https" && url.host_str() == Some("api.github.com") {
            attempt.follow()
        } else {
            attempt.stop()
        }
    });

    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .https_only(true)
        .redirect(redirect_policy)
        .user_agent(format!("Agent-Connect-ReCode/{current_version}"))
        .build()
        .ok()
}

fn accumulate_bounded_chunk<E>(
    bytes: &mut Vec<u8>,
    chunk: Result<Option<&[u8]>, E>,
    max_bytes: usize,
) -> Result<bool, UpdateUnavailableReason> {
    match chunk {
        Ok(Some(data)) => {
            if bytes.len().saturating_add(data.len()) > max_bytes {
                return Err(UpdateUnavailableReason::InvalidResponse);
            }
            bytes.extend_from_slice(data);
            Ok(true)
        }
        Ok(None) => Ok(false),
        Err(_) => Err(UpdateUnavailableReason::Network),
    }
}

async fn read_bounded_body(
    mut response: reqwest::Response,
) -> Result<Vec<u8>, UpdateUnavailableReason> {
    if response
        .content_length()
        .is_some_and(|len| len > MAX_RELEASE_BODY_BYTES as u64)
    {
        return Err(UpdateUnavailableReason::InvalidResponse);
    }
    let mut bytes = Vec::new();
    loop {
        let next = response.chunk().await;
        let step = accumulate_bounded_chunk(
            &mut bytes,
            next.as_ref().map(|opt| opt.as_deref()),
            MAX_RELEASE_BODY_BYTES,
        )?;
        if !step {
            return Ok(bytes);
        }
    }
}

async fn check_for_updates_from_url(
    api_url: &str,
    is_list_endpoint: bool,
    current_version: &str,
) -> UpdateCheckResult {
    let checked_at = Utc::now().to_rfc3339();
    let Some(client) = build_http_client(current_version) else {
        return unavailable_result(
            current_version,
            UpdateUnavailableReason::Network,
            checked_at,
        );
    };

    let response = match client
        .get(api_url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(_) => {
            return unavailable_result(
                current_version,
                UpdateUnavailableReason::Network,
                checked_at,
            );
        }
    };

    if !response.status().is_success() {
        return unavailable_result(
            current_version,
            map_http_error_status(response.status()),
            checked_at,
        );
    }

    let body = match read_bounded_body(response).await {
        Ok(body) => body,
        Err(reason) => return unavailable_result(current_version, reason, checked_at),
    };

    if is_list_endpoint {
        evaluate_releases_list_payload(
            &body,
            current_version,
            std::env::consts::OS,
            std::env::consts::ARCH,
            checked_at,
        )
    } else {
        evaluate_release_payload(
            &body,
            current_version,
            std::env::consts::OS,
            std::env::consts::ARCH,
            checked_at,
        )
    }
}

#[tauri::command]
pub(crate) async fn check_for_updates(
    window: WebviewWindow,
) -> Result<UpdateCheckResult, CoreRejection> {
    require_main_window(window.label())?;
    let current_version = env!("CARGO_PKG_VERSION");
    let (api_url, is_list_endpoint) = release_api_url_for_version(current_version);
    Ok(check_for_updates_from_url(api_url, is_list_endpoint, current_version).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_parsing_and_comparison_follow_semver_precedence() {
        let v010 = parse_semver("0.1.0").unwrap();
        let v012 = parse_semver("v0.1.2").unwrap();
        let v0110 = parse_semver("V0.1.10").unwrap();
        let v020_rc1 = parse_semver("v0.2.0-rc.1").unwrap();
        let v020 = parse_semver("v0.2.0").unwrap();
        let v010_build = parse_semver("v0.1.0+20261206").unwrap();

        assert!(is_newer_version(&v010, &v012));
        assert!(is_newer_version(&v012, &v0110));
        assert!(is_newer_version(&v0110, &v020_rc1));
        assert!(is_newer_version(&v020_rc1, &v020));
        assert!(!is_newer_version(&v020, &v010));
        assert!(!is_newer_version(&v010, &v010));
        assert!(!is_newer_version(&v010, &v010_build));
        assert!(!is_newer_version(&v010_build, &v010));

        for invalid in ["", "latest", "v1.2", "vv1.0.0", "1.0.0.0", "not-a-version"] {
            assert!(
                parse_semver(invalid).is_none(),
                "expected semver rejection for {invalid:?}"
            );
        }
    }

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
    fn evaluates_valid_newer_release_and_picks_platform_installer() {
        let payload = serde_json::json!({
            "tag_name": "v0.2.0",
            "name": "Agent Connect: Re:Code v0.2.0",
            "html_url": "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
            "body": "## Highlights\r\n- Better HTML artifacts\r\n- Auto-update checks\u{202e}\n\n\n\nExtra details",
            "published_at": "2026-12-06T12:00:00Z",
            "draft": false,
            "prerelease": false,
            "assets": [
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/SHA256SUMS.txt"
                },
                {
                    "name": "Agent-Connect-ReCode_0.2.0_x64-setup.exe",
                    "browser_download_url": "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_x64-setup.exe"
                },
                {
                    "name": "Agent-Connect-ReCode_0.2.0_x64_en-US.msi",
                    "browser_download_url": "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_x64_en-US.msi"
                },
                {
                    "name": "Agent-Connect-ReCode_0.2.0_aarch64.dmg",
                    "browser_download_url": "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_aarch64.dmg"
                },
                {
                    "name": "Agent-Connect-ReCode_0.2.0_x64.dmg",
                    "browser_download_url": "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_x64.dmg"
                },
                {
                    "name": "Agent-Connect-ReCode_0.2.0_amd64.AppImage",
                    "browser_download_url": "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_amd64.AppImage"
                }
            ]
        });
        let raw = serde_json::to_vec(&payload).unwrap();

        let win = evaluate_release_payload(
            &raw,
            "0.1.0",
            "windows",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(win.status, UpdateCheckStatus::UpdateAvailable);
        assert_eq!(win.current_version, "0.1.0");
        assert_eq!(win.latest_version.as_deref(), Some("0.2.0"));
        assert_eq!(
            win.download_asset_name.as_deref(),
            Some("Agent-Connect-ReCode_0.2.0_x64-setup.exe")
        );
        assert_eq!(
            win.release_notes.as_deref(),
            Some("## Highlights\n- Better HTML artifacts\n- Auto-update checks\n\nExtra details")
        );

        let mac_arm = evaluate_release_payload(
            &raw,
            "0.1.0",
            "macos",
            "aarch64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(
            mac_arm.download_asset_name.as_deref(),
            Some("Agent-Connect-ReCode_0.2.0_aarch64.dmg")
        );

        let mac_x64 = evaluate_release_payload(
            &raw,
            "0.1.0",
            "macos",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(
            mac_x64.download_asset_name.as_deref(),
            Some("Agent-Connect-ReCode_0.2.0_x64.dmg")
        );

        let linux = evaluate_release_payload(
            &raw,
            "0.1.0",
            "linux",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(
            linux.download_asset_name.as_deref(),
            Some("Agent-Connect-ReCode_0.2.0_amd64.AppImage")
        );
    }

    #[test]
    fn rejects_untrusted_release_urls_and_malformed_payloads() {
        let untrusted_html = serde_json::to_vec(&serde_json::json!({
            "tag_name": "v0.2.0",
            "html_url": "https://evil.example.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
            "assets": []
        }))
        .unwrap();
        let res = evaluate_release_payload(
            &untrusted_html,
            "0.1.0",
            "windows",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(res.status, UpdateCheckStatus::Unavailable);
        assert_eq!(
            res.unavailable_reason,
            Some(UpdateUnavailableReason::InvalidResponse)
        );
        assert!(res.release_url.is_none());

        let untrusted_asset = serde_json::to_vec(&serde_json::json!({
            "tag_name": "v0.2.0",
            "html_url": "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
            "assets": [
                {
                    "name": "Agent-Connect-ReCode_0.2.0_x64-setup.exe",
                    "browser_download_url": "https://attacker.invalid/setup.exe"
                }
            ]
        }))
        .unwrap();
        let res_asset = evaluate_release_payload(
            &untrusted_asset,
            "0.1.0",
            "windows",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(res_asset.status, UpdateCheckStatus::UpdateAvailable);
        assert!(res_asset.download_url.is_none());
        assert_eq!(
            res_asset.release_url.as_deref(),
            Some("https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0")
        );

        let malformed = evaluate_release_payload(
            b"{not valid json",
            "0.1.0",
            "windows",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(malformed.status, UpdateCheckStatus::Unavailable);
        assert_eq!(
            malformed.unavailable_reason,
            Some(UpdateUnavailableReason::InvalidResponse)
        );
    }

    #[test]
    fn handles_up_to_date_draft_prerelease_and_http_error_statuses() {
        let same_version = serde_json::to_vec(&serde_json::json!({
            "tag_name": "v0.1.0",
            "html_url": "https://github.com/KCFindstr/agent-connect/releases/tag/v0.1.0",
            "assets": []
        }))
        .unwrap();
        let up_to_date = evaluate_release_payload(
            &same_version,
            "0.1.0",
            "windows",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(up_to_date.status, UpdateCheckStatus::UpToDate);
        assert_eq!(up_to_date.latest_version.as_deref(), Some("0.1.0"));

        let draft_payload = serde_json::to_vec(&serde_json::json!({
            "tag_name": "v0.9.0",
            "html_url": "https://github.com/KCFindstr/agent-connect/releases/tag/v0.9.0",
            "draft": true,
            "assets": []
        }))
        .unwrap();
        let draft = evaluate_release_payload(
            &draft_payload,
            "0.1.0",
            "windows",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(draft.status, UpdateCheckStatus::Unavailable);
        assert_eq!(
            draft.unavailable_reason,
            Some(UpdateUnavailableReason::NotPublished)
        );

        let prerelease_payload = serde_json::to_vec(&serde_json::json!({
            "tag_name": "v0.2.0-beta.1",
            "html_url": "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0-beta.1",
            "prerelease": true,
            "assets": []
        }))
        .unwrap();
        let stable_vs_pre = evaluate_release_payload(
            &prerelease_payload,
            "0.1.0",
            "windows",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(stable_vs_pre.status, UpdateCheckStatus::UpToDate);

        assert_eq!(
            map_http_error_status(StatusCode::NOT_FOUND),
            UpdateUnavailableReason::NotPublished
        );
        assert_eq!(
            map_http_error_status(StatusCode::FORBIDDEN),
            UpdateUnavailableReason::RateLimited
        );
        assert_eq!(
            map_http_error_status(StatusCode::TOO_MANY_REQUESTS),
            UpdateUnavailableReason::RateLimited
        );
        assert_eq!(
            map_http_error_status(StatusCode::BAD_GATEWAY),
            UpdateUnavailableReason::Network
        );
    }

    #[test]
    fn updater_command_restricts_access_to_main_window() {
        assert!(require_main_window("main").is_ok());
        assert_eq!(
            require_main_window("preview-1").unwrap_err().code,
            RejectionCode::Forbidden
        );
    }

    #[test]
    fn release_notes_truncation_respects_unicode_scalar_boundaries() {
        let long_notes = "更".repeat(MAX_RELEASE_NOTES_CHARS + 40);
        let truncated = sanitize_text(&long_notes, MAX_RELEASE_NOTES_CHARS, true).unwrap();
        assert_eq!(truncated.chars().count(), MAX_RELEASE_NOTES_CHARS);
        assert!(truncated.ends_with("..."));
    }

    #[test]
    fn prerelease_builds_query_releases_list_and_discover_next_rc_or_stable() {
        assert_eq!(
            release_api_url_for_version("0.1.0"),
            (LATEST_RELEASE_API_URL, false)
        );
        assert_eq!(
            release_api_url_for_version("0.2.0-rc.1"),
            (RELEASES_LIST_API_URL, true)
        );

        let list_payload = serde_json::to_vec(&serde_json::json!([
            {
                "tag_name": "v0.9.0",
                "html_url": "https://github.com/KCFindstr/agent-connect/releases/tag/v0.9.0",
                "draft": true,
                "prerelease": false,
                "assets": []
            },
            {
                "tag_name": "v0.2.0-rc.2",
                "name": "v0.2.0 RC 2",
                "html_url": "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0-rc.2",
                "draft": false,
                "prerelease": true,
                "assets": []
            },
            {
                "tag_name": "v0.1.0",
                "html_url": "https://github.com/KCFindstr/agent-connect/releases/tag/v0.1.0",
                "draft": false,
                "prerelease": false,
                "assets": []
            }
        ]))
        .unwrap();

        let rc1_res = evaluate_releases_list_payload(
            &list_payload,
            "0.2.0-rc.1",
            "windows",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(rc1_res.status, UpdateCheckStatus::UpdateAvailable);
        assert_eq!(rc1_res.latest_version.as_deref(), Some("0.2.0-rc.2"));

        let stable_res = evaluate_releases_list_payload(
            &list_payload,
            "0.1.0",
            "windows",
            "x86_64",
            "2026-12-06T13:00:00Z".into(),
        );
        assert_eq!(stable_res.status, UpdateCheckStatus::UpToDate);
        assert_eq!(stable_res.latest_version.as_deref(), Some("0.1.0"));
    }

    #[test]
    fn bounded_chunk_reader_propagates_network_and_size_errors() {
        let mut buf = Vec::new();
        assert_eq!(
            accumulate_bounded_chunk::<&str>(&mut buf, Ok(Some(b"{\"ok\":true}")), 64),
            Ok(true)
        );
        // A mid-stream transport failure must propagate Network instead of returning partial bytes.
        assert_eq!(
            accumulate_bounded_chunk(&mut buf, Err("connection reset"), 64),
            Err(UpdateUnavailableReason::Network)
        );
        // Oversized chunks reject with InvalidResponse.
        assert_eq!(
            accumulate_bounded_chunk::<&str>(&mut buf, Ok(Some(&[b'x'; 80])), 64),
            Err(UpdateUnavailableReason::InvalidResponse)
        );
        // Clean EOF finishes normally.
        assert_eq!(
            accumulate_bounded_chunk::<&str>(&mut buf, Ok(None), 64),
            Ok(false)
        );
    }
}
