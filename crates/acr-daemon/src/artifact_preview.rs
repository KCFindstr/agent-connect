//! Confined HTML artifact & inline HTML preview store shared by Remote PC (`companion:desktop`).
//!
//! Strictly serves ONLY:
//! - Registered whiteboard HTML artifacts (`/<projectId>/<artifactId>`)
//! - Registered bounded inline HTML previews (`/_inline/<previewId>`)
//! - Workspace subresources bound to an opaque server-side scope token (`/_ws/<scopeToken>/<relPath...>`)
//!   confined to the project/seat workspace root (no `..`, no symlinks/junctions, no arbitrary host files).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};

use acr_core::artifact_fs::MAX_PINNED_ARTIFACT_BYTES;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{validate_single_component_id, ProjectId, SeatId};
use acr_core::policy::Principal;
use acr_core::whiteboard::ArtifactProvenance;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::Response;
use serde::Serialize;
use uuid::Uuid;

use crate::state::DaemonHandle;

pub const MAX_INLINE_HTML_PREVIEWS: usize = 32;
pub const MAX_INLINE_HTML_BYTES: usize = 256 * 1024;
pub const MAX_ARTIFACT_EXTERNAL_CONSENTS: usize = 128;
pub const MAX_WORKSPACE_SCOPE_TOKENS: usize = 128;

/// Defense-in-depth `<meta>` CSP: omits `sandbox` and `frame-ancestors`, which browsers ignore in
/// `<meta>` tags and log warnings for; the HTTP response header below enforces both.
const REMOTE_HTML_META_CSP_OFFLINE: &str = "default-src 'none'; script-src 'unsafe-inline' 'self'; style-src 'unsafe-inline' data: blob: 'self'; img-src data: blob: 'self'; font-src data: blob: 'self'; media-src data: blob: 'self'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'";
const REMOTE_HTML_META_CSP_EXTERNAL: &str = "default-src 'none'; script-src 'unsafe-inline' https: 'self'; style-src 'unsafe-inline' https: data: blob: 'self'; img-src data: blob: https: 'self'; font-src data: blob: https: 'self'; media-src data: blob: https: 'self'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'";
/// Authoritative HTTP response CSP: keeps `sandbox allow-scripts` (opaque origin even if opened as
/// a top-level tab) and `frame-ancestors 'self'`.
const REMOTE_HTML_HTTP_CSP_OFFLINE: &str = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'self'; style-src 'unsafe-inline' data: blob: 'self'; img-src data: blob: 'self'; font-src data: blob: 'self'; media-src data: blob: 'self'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'";
const REMOTE_HTML_HTTP_CSP_EXTERNAL: &str = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' https: 'self'; style-src 'unsafe-inline' https: data: blob: 'self'; img-src data: blob: https: 'self'; font-src data: blob: https: 'self'; media-src data: blob: https: 'self'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'";
const REMOTE_WS_ASSET_CSP: &str = "default-src 'none'; script-src 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; frame-ancestors 'none'";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineHtmlPreviewHandle {
    pub preview_id: String,
    pub url: String,
    pub has_external_urls: bool,
    pub external_allowed: bool,
}

#[derive(Debug, Clone)]
struct InlineHtmlPreviewEntry {
    project_id: ProjectId,
    seat_id: Option<SeatId>,
    html: String,
    allow_external: bool,
}

#[derive(Debug, Clone)]
struct WorkspaceScopeBinding {
    project_id: ProjectId,
    seat_id: Option<SeatId>,
}

#[derive(Debug, Default)]
struct StoreInner {
    order: VecDeque<String>,
    entries: HashMap<String, InlineHtmlPreviewEntry>,
    consent_order: VecDeque<(ProjectId, String)>,
    consent_set: HashSet<(ProjectId, String)>,
    scope_order: VecDeque<String>,
    scope_entries: HashMap<String, WorkspaceScopeBinding>,
}

#[derive(Debug, Clone, Default)]
pub struct InlineHtmlPreviewStore {
    inner: Arc<Mutex<StoreInner>>,
}

impl InlineHtmlPreviewStore {
    pub fn register(
        &self,
        project_id: ProjectId,
        seat_id: Option<SeatId>,
        html: String,
        allow_external: bool,
        project_trusted: bool,
    ) -> CoreResult<InlineHtmlPreviewHandle> {
        validate_single_component_id("project_id", &project_id)?;
        if let Some(ref sid) = seat_id {
            validate_single_component_id("seat_id", sid)?;
        }
        if html.len() > MAX_INLINE_HTML_BYTES {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "inline HTML preview exceeds maximum size of {MAX_INLINE_HTML_BYTES} bytes"
                ),
            ));
        }
        if html.contains('\0') {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "inline HTML preview must not contain NUL bytes",
            ));
        }

        let has_external_urls = detect_external_urls(&html);
        let preview_id = format!("inl_{}", Uuid::new_v4().simple());
        let url = format!("/api/v1/artifact-frame/_inline/{preview_id}");
        let entry = InlineHtmlPreviewEntry {
            project_id,
            seat_id,
            html,
            allow_external,
        };

        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while guard.entries.len() >= MAX_INLINE_HTML_PREVIEWS {
            if let Some(oldest) = guard.order.pop_front() {
                guard.entries.remove(&oldest);
            } else {
                break;
            }
        }
        guard.order.push_back(preview_id.clone());
        guard.entries.insert(preview_id.clone(), entry);

        Ok(InlineHtmlPreviewHandle {
            preview_id,
            url,
            has_external_urls,
            external_allowed: project_trusted || allow_external,
        })
    }

    fn get_and_touch(&self, preview_id: &str) -> Option<InlineHtmlPreviewEntry> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = guard.entries.get(preview_id)?.clone();
        if let Some(pos) = guard.order.iter().position(|id| id == preview_id) {
            guard.order.remove(pos);
        }
        guard.order.push_back(preview_id.to_owned());
        Some(entry)
    }

    pub fn allow_artifact_external_assets(
        &self,
        project_id: ProjectId,
        artifact_id: String,
    ) -> CoreResult<()> {
        validate_single_component_id("project_id", &project_id)?;
        validate_single_component_id("artifact_id", &artifact_id)?;
        let key = (project_id, artifact_id);
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.consent_set.contains(&key) {
            if let Some(pos) = guard.consent_order.iter().position(|k| k == &key) {
                guard.consent_order.remove(pos);
            }
            guard.consent_order.push_back(key);
            return Ok(());
        }
        while guard.consent_set.len() >= MAX_ARTIFACT_EXTERNAL_CONSENTS {
            if let Some(oldest) = guard.consent_order.pop_front() {
                guard.consent_set.remove(&oldest);
            } else {
                break;
            }
        }
        guard.consent_set.insert(key.clone());
        guard.consent_order.push_back(key);
        Ok(())
    }

    fn is_artifact_external_allowed(&self, project_id: &str, artifact_id: &str) -> bool {
        let key = (project_id.to_owned(), artifact_id.to_owned());
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !guard.consent_set.contains(&key) {
            return false;
        }
        if let Some(pos) = guard.consent_order.iter().position(|k| k == &key) {
            guard.consent_order.remove(pos);
        }
        guard.consent_order.push_back(key);
        true
    }

    fn mint_workspace_scope_token(
        &self,
        project_id: ProjectId,
        seat_id: Option<SeatId>,
    ) -> CoreResult<String> {
        validate_single_component_id("project_id", &project_id)?;
        if let Some(ref sid) = seat_id {
            validate_single_component_id("seat_id", sid)?;
        }
        let token = format!("ws_{}", Uuid::new_v4().simple());
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while guard.scope_entries.len() >= MAX_WORKSPACE_SCOPE_TOKENS {
            if let Some(oldest) = guard.scope_order.pop_front() {
                guard.scope_entries.remove(&oldest);
            } else {
                break;
            }
        }
        guard.scope_order.push_back(token.clone());
        guard.scope_entries.insert(
            token.clone(),
            WorkspaceScopeBinding {
                project_id,
                seat_id,
            },
        );
        Ok(token)
    }

    fn resolve_workspace_scope_token(&self, token: &str) -> Option<(ProjectId, Option<SeatId>)> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let binding = guard.scope_entries.get(token)?.clone();
        if let Some(pos) = guard.scope_order.iter().position(|t| t == token) {
            guard.scope_order.remove(pos);
        }
        guard.scope_order.push_back(token.to_owned());
        Some((binding.project_id, binding.seat_id))
    }
}

pub fn detect_external_urls(html: &str) -> bool {
    const SAFE_XML_NS: &[&str] = &[
        "http://www.w3.org/2000/svg",
        "http://www.w3.org/1999/xhtml",
        "http://www.w3.org/1999/xlink",
        "http://www.w3.org/2000/xmlns/",
    ];
    let lower = html.to_ascii_lowercase();
    for needle in ["https://", "http://"] {
        let mut from = 0;
        while let Some(rel) = lower[from..].find(needle) {
            let idx = from + rel;
            let tail = &lower[idx..];
            let is_ns = SAFE_XML_NS.iter().any(|ns| {
                tail.strip_prefix(ns).is_some_and(|after| {
                    after.is_empty()
                        || after.starts_with('"')
                        || after.starts_with('\'')
                        || after.starts_with('>')
                        || after.as_bytes()[0].is_ascii_whitespace()
                })
            });
            if !is_ns {
                return true;
            }
            from = idx + needle.len();
        }
    }
    [
        "src=\"//",
        "src='//",
        "href=\"//",
        "href='//",
        "url(//",
        "url(\"//",
        "url('//",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn plain_response(status: StatusCode, body: &str) -> Response<axum::body::Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CACHE_CONTROL, "no-store")
        .body(axum::body::Body::from(body.as_bytes().to_vec()))
        .unwrap_or_else(|_| Response::new(axum::body::Body::empty()))
}

fn validate_frame_token(raw: &str) -> Option<String> {
    ((8..=64).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
    .then(|| raw.to_owned())
}

fn safe_css_value(raw: &str, max_len: usize, allowed: impl Fn(u8) -> bool) -> Option<String> {
    (!raw.is_empty() && raw.len() <= max_len && raw.bytes().all(allowed)).then(|| raw.to_owned())
}

fn validate_rel_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && !seg.contains('/')
        && !seg.contains('\\')
        && !seg.contains('\0')
        && !seg.contains(':')
}

fn encode_uri_segment(segment: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(segment.len());
    for &b in segment.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

fn build_remote_base_href(scope_token: &str, source_rel_path: Option<&str>) -> Option<String> {
    if !scope_token.starts_with("ws_")
        || validate_single_component_id("scope_token", scope_token).is_err()
    {
        return None;
    }
    let mut href = format!(
        "/api/v1/artifact-frame/_ws/{}/",
        encode_uri_segment(scope_token)
    );
    if let Some(rel_path) = source_rel_path {
        let normalized = rel_path.replace('\\', "/");
        let mut clean = Vec::new();
        for (idx, part) in normalized.split('/').enumerate() {
            if part == "." && idx == 0 {
                continue;
            }
            if !validate_rel_segment(part) {
                return None;
            }
            clean.push(part);
        }
        if clean.len() > 1 {
            for dir in &clean[..clean.len() - 1] {
                href.push_str(&encode_uri_segment(dir));
                href.push('/');
            }
        }
    }
    Some(href)
}

fn is_html_mime(raw_mime: &str) -> bool {
    let norm = raw_mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    norm == "text/html" || norm == "application/xhtml+xml"
}

#[derive(Debug, Clone)]
pub struct InlineFrameQuery {
    pub escape_token: Option<String>,
    pub height_token: Option<String>,
    pub color: Option<String>,
    pub color_scheme: Option<String>,
    pub font_family: Option<String>,
    pub font_size: Option<String>,
    pub font_weight: Option<String>,
    pub line_height: Option<String>,
}

fn prepare_remote_html(
    raw_html: &str,
    allow_external: bool,
    base_href: Option<&str>,
    query: &InlineFrameQuery,
) -> String {
    let clean = raw_html.strip_prefix('\u{FEFF}').unwrap_or(raw_html);
    let csp = if allow_external {
        REMOTE_HTML_META_CSP_EXTERNAL
    } else {
        REMOTE_HTML_META_CSP_OFFLINE
    };
    let mut injected = format!(r#"<meta http-equiv="Content-Security-Policy" content="{csp}">"#);
    if let Some(height_token) = query
        .height_token
        .as_deref()
        .and_then(validate_frame_token)
    {
        let color = query
            .color
            .as_deref()
            .and_then(|v| {
                safe_css_value(v, 128, |b| {
                    b.is_ascii_alphanumeric() || b" #.,%()+/-".contains(&b)
                })
            })
            .unwrap_or_else(|| "CanvasText".to_owned());
        let color_scheme = match query.color_scheme.as_deref() {
            Some("dark") => "dark",
            _ => "light",
        };
        let font_family = query
            .font_family
            .as_deref()
            .and_then(|v| {
                safe_css_value(v, 256, |b| {
                    b.is_ascii_alphanumeric() || b" ,\"'-".contains(&b)
                })
            })
            .unwrap_or_else(|| "system-ui".to_owned());
        let size_char = |b: u8| b.is_ascii_digit() || b".px".contains(&b);
        let weight_char = |b: u8| b.is_ascii_digit() || b == b'.';
        let font_size = query
            .font_size
            .as_deref()
            .and_then(|v| safe_css_value(v, 24, size_char))
            .unwrap_or_else(|| "13px".to_owned());
        let font_weight = query
            .font_weight
            .as_deref()
            .and_then(|v| safe_css_value(v, 12, weight_char))
            .unwrap_or_else(|| "400".to_owned());
        let line_height = query
            .line_height
            .as_deref()
            .and_then(|v| safe_css_value(v, 24, size_char))
            .unwrap_or_else(|| "1.45".to_owned());
        let reporter =
            include_str!("../../../apps/web/src/features/shared/artifactHeightReporter.js");
        injected.push_str(&format!(
            "<meta name=\"color-scheme\" content=\"{color_scheme}\">\
             <style>:where(html,body){{margin:0;padding:0;height:auto;color-scheme:{color_scheme};background:transparent;\
             color:{color};font-family:{font_family};font-size:{font_size};font-weight:{font_weight};line-height:{line_height};-webkit-font-smoothing:antialiased;overflow-wrap:anywhere;}}\
             :where(html){{overflow-y:auto;}}:where(body){{display:flow-root;}}:where(p){{margin:0;}}</style>\
             <script data-height-token=\"{height_token}\">{reporter}</script>"
        ));
    }
    if let Some(href) = base_href {
        injected.push_str(&format!(r#"<base href="{href}">"#));
    }
    if let Some(token) = query
        .escape_token
        .as_deref()
        .and_then(validate_frame_token)
    {
        injected.push_str(&format!(
            r#"<script>(function(){{window.addEventListener("keydown",function(e){{if(e.key==="Escape"&&!e.defaultPrevented&&!e.isComposing){{e.preventDefault();window.parent.postMessage({{type:"acr:artifact-escape",token:"{token}"}},"*");}}}},true);}})();</script>"#
        ));
    }

    let lower = clean.to_ascii_lowercase();
    if let Some(head_idx) = lower.find("<head") {
        if let Some(close_rel) = clean[head_idx..].find('>') {
            let insert_at = head_idx + close_rel + 1;
            return format!("{}{}{}", &clean[..insert_at], injected, &clean[insert_at..]);
        }
    }
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\">{injected}</head><body>{clean}</body></html>"
    )
}

fn html_response(html: String, allow_external: bool) -> Response<axum::body::Body> {
    let csp = if allow_external {
        REMOTE_HTML_HTTP_CSP_EXTERNAL
    } else {
        REMOTE_HTML_HTTP_CSP_OFFLINE
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, csp)
        .header(header::X_FRAME_OPTIONS, "SAMEORIGIN")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CACHE_CONTROL, "no-store")
        .body(axum::body::Body::from(html.into_bytes()))
        .unwrap_or_else(|_| plain_response(StatusCode::INTERNAL_SERVER_ERROR, "response error"))
}

pub async fn serve_remote_artifact_frame(
    daemon: &DaemonHandle,
    principal: &Principal,
    raw_rest: &str,
    query: &InlineFrameQuery,
) -> Response<axum::body::Body> {
    if raw_rest.contains('\\') || raw_rest.contains('\0') {
        return plain_response(StatusCode::BAD_REQUEST, "invalid artifact path");
    }
    let trimmed = raw_rest.trim_start_matches('/');
    let segments: Vec<&str> = trimmed.split('/').collect();
    if segments.is_empty() || segments.iter().any(|s| s.is_empty()) {
        return plain_response(StatusCode::BAD_REQUEST, "invalid artifact path");
    }
    let store = daemon.artifact_previews();

    match segments[0] {
        "_inline" => {
            if segments.len() != 2 {
                return plain_response(StatusCode::BAD_REQUEST, "invalid inline preview path");
            }
            let preview_id = segments[1];
            if validate_single_component_id("preview_id", preview_id).is_err() {
                return plain_response(StatusCode::BAD_REQUEST, "invalid preview id");
            }
            let Some(entry) = store.get_and_touch(preview_id) else {
                return plain_response(StatusCode::NOT_FOUND, "inline preview not found");
            };
            let Ok(trusted) = daemon.is_project_trusted(&entry.project_id).await else {
                return plain_response(StatusCode::NOT_FOUND, "project unavailable");
            };
            let allow_external = trusted || entry.allow_external;
            let base_href = store
                .mint_workspace_scope_token(entry.project_id.clone(), entry.seat_id.clone())
                .ok()
                .and_then(|token| build_remote_base_href(&token, None));
            let html = prepare_remote_html(&entry.html, allow_external, base_href.as_deref(), query);
            html_response(html, allow_external)
        }
        "_ws" => {
            if segments.len() < 3 {
                return plain_response(StatusCode::BAD_REQUEST, "invalid workspace asset path");
            }
            let token = segments[1];
            if !token.starts_with("ws_") || validate_single_component_id("scope_token", token).is_err()
            {
                return plain_response(StatusCode::FORBIDDEN, "invalid workspace scope token");
            }
            if !segments[2..].iter().all(|seg| validate_rel_segment(seg)) {
                return plain_response(StatusCode::BAD_REQUEST, "invalid relative asset path");
            }
            let Some((project_id, seat_id)) = store.resolve_workspace_scope_token(token) else {
                return plain_response(StatusCode::FORBIDDEN, "expired workspace scope token");
            };
            let rel_path = segments[2..].join("/");
            let (_norm_path, mime, bytes) = match daemon
                .read_workspace_file_bytes(
                    principal,
                    &project_id,
                    seat_id.as_deref(),
                    &rel_path,
                    Some(MAX_PINNED_ARTIFACT_BYTES),
                )
                .await
            {
                Ok(res) => res,
                Err(_) => return plain_response(StatusCode::NOT_FOUND, "workspace asset not found"),
            };
            if is_html_mime(&mime) {
                return plain_response(
                    StatusCode::FORBIDDEN,
                    "HTML documents cannot be served as workspace subresources",
                );
            }
            let content_type = HeaderValue::from_str(&mime)
                .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, content_type)
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .header(header::REFERRER_POLICY, "no-referrer")
                .header(header::CACHE_CONTROL, "no-store")
                .header(header::CONTENT_SECURITY_POLICY, REMOTE_WS_ASSET_CSP)
                .body(axum::body::Body::from(bytes))
                .unwrap_or_else(|_| {
                    plain_response(StatusCode::INTERNAL_SERVER_ERROR, "response error")
                })
        }
        _ => {
            if segments.len() != 2 {
                return plain_response(StatusCode::BAD_REQUEST, "invalid artifact path");
            }
            let (project_id, artifact_id) = (segments[0], segments[1]);
            if validate_single_component_id("project_id", project_id).is_err()
                || validate_single_component_id("artifact_id", artifact_id).is_err()
            {
                return plain_response(StatusCode::BAD_REQUEST, "invalid artifact identifier");
            }
            let artifact_meta = match daemon.store().get_whiteboard_artifact(artifact_id).await {
                Ok(Some(meta)) if meta.project_id == project_id => meta,
                _ => return plain_response(StatusCode::NOT_FOUND, "artifact not found"),
            };
            let Ok(trusted) = daemon.is_project_trusted(&artifact_meta.project_id).await else {
                return plain_response(StatusCode::NOT_FOUND, "project unavailable");
            };
            let allow_external =
                trusted || store.is_artifact_external_allowed(project_id, artifact_id);
            let Ok((mime, bytes)) = daemon
                .read_whiteboard_artifact(&artifact_meta.project_id, artifact_id)
                .await
            else {
                return plain_response(StatusCode::NOT_FOUND, "artifact unreadable");
            };
            if !is_html_mime(&mime) {
                return plain_response(StatusCode::FORBIDDEN, "artifact is not HTML");
            }
            let Ok(raw_html) = String::from_utf8(bytes) else {
                return plain_response(StatusCode::UNPROCESSABLE_ENTITY, "artifact is not UTF-8");
            };
            let source_rel = match &artifact_meta.provenance {
                ArtifactProvenance::Repository { rel_path, .. } => Some(rel_path.as_str()),
                ArtifactProvenance::Generated { .. } => None,
            };
            let base_href = store
                .mint_workspace_scope_token(
                    artifact_meta.project_id.clone(),
                    artifact_meta.pinned_by_seat_id.clone(),
                )
                .ok()
                .and_then(|token| build_remote_base_href(&token, source_rel));
            let html = prepare_remote_html(&raw_html, allow_external, base_href.as_deref(), query);
            html_response(html, allow_external)
        }
    }
}
