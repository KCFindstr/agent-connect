//! Dedicated read-only Tauri custom protocol (`acr-artifact`) for rendering verified HTML
//! whiteboard artifacts, bounded inline HTML previews, and containment-verified workspace
//! subresources inside sandboxed iframes without weakening the main window's `script-src 'self'`
//! CSP.
//!
//! Routes:
//! - Route A: `<origin>/<projectId>/<artifactId>[?escapeToken=...]`
//!   Reads a verified HTML whiteboard artifact, mints an opaque preview-scoped `_ws` token,
//!   injects a first-position `<base href>` plus matching CSP and Escape bridge, and serves
//!   trusted or explicitly consented HTTPS assets.
//! - Route B: `<origin>/_ws/<scopeToken>/<relPath...>`
//!   Resolves `(project_id, seat_id)` strictly from the server-side scope-token table (never from
//!   client-controlled project/seat IDs), rejects HTML/XHTML documents, and reads a
//!   containment-verified workspace subresource via `DaemonHandle::read_workspace_file_bytes`.
//! - Route C: `<origin>/_inline/<previewId>[?escapeToken=...]`
//!   Reads a bounded in-memory inline HTML preview from `InlineHtmlPreviewStore` with the same
//!   Escape bridge, scoped `<base href>`, and trusted/opt-in CSP headers. Chat embeds can
//!   request a height bridge and inherited typography with `heightToken` and CSS values.
//!
//! Security guarantees:
//! 1. Only serves `GET` requests originating from the privileged `main` webview on a valid
//!    `acr-artifact` custom-protocol origin.
//! 2. Preserves workspace containment, symlink/reparse rejection, size caps, and SHA-256
//!    verification through `DaemonHandle`.
//! 3. External HTTPS asset opt-in is strictly controlled via privileged Tauri IPC
//!    (`register_inline_html_preview` / `allow_artifact_external_assets`), never via query params.
//! 4. Always attaches `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
//! 5. Attaches authoritative HTTP `Content-Security-Policy` headers keeping `connect-src 'none'`,
//!    `form-action 'none'`, `frame-src 'none'`, and `object-src 'none'`, while gating external
//!    `https:` assets on project trust or explicit user consent.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};

use acr_core::artifact_fs::MAX_PINNED_ARTIFACT_BYTES;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{validate_single_component_id, ProjectId, SeatId};
use acr_core::policy::Principal;
use acr_core::whiteboard::ArtifactProvenance;
use acr_daemon::DaemonHandle;
use serde::Serialize;
use tauri::http::{header, HeaderValue, Method, Request, Response, StatusCode};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};
use uuid::Uuid;

pub(crate) const ARTIFACT_PROTOCOL_SCHEME: &str = "acr-artifact";

/// Maximum number of inline HTML previews kept in the bounded LRU store.
pub(crate) const MAX_INLINE_HTML_PREVIEWS: usize = 32;

/// Maximum UTF-8 byte length of a single inline HTML preview entry (256 KiB).
pub(crate) const MAX_INLINE_HTML_BYTES: usize = 256 * 1024;

/// Maximum number of explicit per-artifact external HTTPS consents kept in LRU memory.
pub(crate) const MAX_ARTIFACT_EXTERNAL_CONSENTS: usize = 128;

/// Maximum number of opaque server-side `_ws` preview scope tokens kept in LRU memory.
pub(crate) const MAX_WORKSPACE_SCOPE_TOKENS: usize = 128;

#[cfg(test)]
const FRAME_ANCESTORS_DIRECTIVE: &str = "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost http://localhost:1420 http://127.0.0.1:1420";

/// Defense-in-depth `<meta>` CSP when external HTTPS assets are blocked (untrusted default).
pub(crate) const HTML_ARTIFACT_META_CSP_OFFLINE: &str = "default-src 'none'; script-src 'unsafe-inline' acr-artifact: http://acr-artifact.localhost; style-src 'unsafe-inline' data: blob: acr-artifact: http://acr-artifact.localhost; img-src data: blob: acr-artifact: http://acr-artifact.localhost; font-src data: blob: acr-artifact: http://acr-artifact.localhost; media-src data: blob: acr-artifact: http://acr-artifact.localhost; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri acr-artifact: http://acr-artifact.localhost";

/// Defense-in-depth `<meta>` CSP when external HTTPS assets are allowed (trusted project or consent).
pub(crate) const HTML_ARTIFACT_META_CSP_EXTERNAL: &str = "default-src 'none'; script-src 'unsafe-inline' https: acr-artifact: http://acr-artifact.localhost; style-src 'unsafe-inline' https: data: blob: acr-artifact: http://acr-artifact.localhost; img-src data: blob: https: acr-artifact: http://acr-artifact.localhost; font-src data: blob: https: acr-artifact: http://acr-artifact.localhost; media-src data: blob: https: acr-artifact: http://acr-artifact.localhost; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri acr-artifact: http://acr-artifact.localhost";

/// Authoritative HTTP CSP for HTML artifacts when external HTTPS assets are blocked.
pub(crate) const HTML_ARTIFACT_HTTP_CSP_OFFLINE: &str = "default-src 'none'; script-src 'unsafe-inline' acr-artifact: http://acr-artifact.localhost; style-src 'unsafe-inline' data: blob: acr-artifact: http://acr-artifact.localhost; img-src data: blob: acr-artifact: http://acr-artifact.localhost; font-src data: blob: acr-artifact: http://acr-artifact.localhost; media-src data: blob: acr-artifact: http://acr-artifact.localhost; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri acr-artifact: http://acr-artifact.localhost; frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost http://localhost:1420 http://127.0.0.1:1420";

/// Authoritative HTTP CSP for HTML artifacts when external HTTPS assets are allowed.
pub(crate) const HTML_ARTIFACT_HTTP_CSP_EXTERNAL: &str = "default-src 'none'; script-src 'unsafe-inline' https: acr-artifact: http://acr-artifact.localhost; style-src 'unsafe-inline' https: data: blob: acr-artifact: http://acr-artifact.localhost; img-src data: blob: https: acr-artifact: http://acr-artifact.localhost; font-src data: blob: https: acr-artifact: http://acr-artifact.localhost; media-src data: blob: https: acr-artifact: http://acr-artifact.localhost; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri acr-artifact: http://acr-artifact.localhost; frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost http://localhost:1420 http://127.0.0.1:1420";

/// Restrictive CSP applied to all Route B (`_ws`) subresource responses so direct document
/// navigation to workspace assets (e.g. SVG) can never execute scripts or frame content.
pub(crate) const WORKSPACE_ASSET_HTTP_CSP: &str = "default-src 'none'; script-src 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; frame-ancestors 'none'";

/// Handle returned by `register_inline_html_preview` so the frontend can mount an inline HTML
/// preview iframe and decide whether to show the external HTTPS opt-in chip.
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
struct InlineHtmlPreviewInner {
    order: VecDeque<String>,
    entries: HashMap<String, InlineHtmlPreviewEntry>,
    consent_order: VecDeque<(ProjectId, String)>,
    consent_set: HashSet<(ProjectId, String)>,
    scope_order: VecDeque<String>,
    scope_entries: HashMap<String, WorkspaceScopeBinding>,
}

/// Thread-safe bounded in-memory LRU store managing:
/// - Inline HTML chat previews (max 32 entries, max 256 KiB HTML per entry)
/// - Explicit per-artifact external HTTPS opt-in consents (max 128 entries)
/// - Opaque server-side `_ws` preview scope tokens (max 128 entries)
#[derive(Debug, Clone, Default)]
pub struct InlineHtmlPreviewStore {
    inner: Arc<Mutex<InlineHtmlPreviewInner>>,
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
        let url = inline_preview_url(&preview_id);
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
            if let Some(oldest_id) = guard.order.pop_front() {
                guard.entries.remove(&oldest_id);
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

    /// Records explicit user consent (granted via privileged IPC) to load external HTTPS assets
    /// for a specific `(project_id, artifact_id)` whiteboard artifact.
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

    pub(crate) fn is_artifact_external_allowed(&self, project_id: &str, artifact_id: &str) -> bool {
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

    /// Mints an opaque preview-scoped token bound server-side to `(project_id, seat_id)` for
    /// Route B (`_ws`) subresource reads.
    pub(crate) fn mint_workspace_scope_token(
        &self,
        project_id: ProjectId,
        seat_id: Option<SeatId>,
    ) -> CoreResult<String> {
        validate_single_component_id("project_id", &project_id)?;
        if let Some(ref sid) = seat_id {
            validate_single_component_id("seat_id", sid)?;
        }

        let token = format!("ws_{}", Uuid::new_v4().simple());
        let binding = WorkspaceScopeBinding {
            project_id,
            seat_id,
        };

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
        guard.scope_entries.insert(token.clone(), binding);
        Ok(token)
    }

    pub(crate) fn resolve_workspace_scope_token(
        &self,
        scope_token: &str,
    ) -> Option<(ProjectId, Option<SeatId>)> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let binding = guard.scope_entries.get(scope_token)?.clone();
        if let Some(pos) = guard.scope_order.iter().position(|t| t == scope_token) {
            guard.scope_order.remove(pos);
        }
        guard.scope_order.push_back(scope_token.to_owned());
        Some((binding.project_id, binding.seat_id))
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entries
            .len()
    }

    #[cfg(test)]
    fn consent_len(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .consent_set
            .len()
    }

    #[cfg(test)]
    fn scope_len(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .scope_entries
            .len()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ArtifactRoute {
    /// Route A: `<origin>/<projectId>/<artifactId>`
    WhiteboardArtifact {
        origin: String,
        project_id: ProjectId,
        artifact_id: String,
        escape_token: Option<String>,
    },
    /// Route B: `<origin>/_ws/<scopeToken>/<relPath...>`
    WorkspaceAsset {
        scope_token: String,
        rel_path: String,
    },
    /// Route C: `<origin>/_inline/<previewId>`
    InlinePreview {
        origin: String,
        preview_id: String,
        escape_token: Option<String>,
        inline: Option<InlineHtmlFrameOptions>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InlineHtmlFrameOptions {
    height_token: String,
    color: String,
    color_scheme: String,
    font_family: String,
    font_size: String,
    font_weight: String,
    line_height: String,
}

pub(crate) fn html_artifact_http_csp(allow_external: bool) -> &'static str {
    if allow_external {
        HTML_ARTIFACT_HTTP_CSP_EXTERNAL
    } else {
        HTML_ARTIFACT_HTTP_CSP_OFFLINE
    }
}

pub(crate) fn html_artifact_meta_csp(allow_external: bool) -> &'static str {
    if allow_external {
        HTML_ARTIFACT_META_CSP_EXTERNAL
    } else {
        HTML_ARTIFACT_META_CSP_OFFLINE
    }
}

pub(crate) fn inline_preview_url(preview_id: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!("http://{ARTIFACT_PROTOCOL_SCHEME}.localhost/_inline/{preview_id}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("{ARTIFACT_PROTOCOL_SCHEME}://localhost/_inline/{preview_id}")
    }
}

/// Conservatively detects external `https://`, `http://`, or protocol-relative resource URLs in
/// HTML so untrusted projects can offer the 1-click "Load external HTTPS assets" chip.
/// Standard W3C XML namespace URIs (e.g. `http://www.w3.org/2000/svg`) are ignored because
/// browsers never perform network requests for namespace identifiers.
pub(crate) fn detect_external_urls(html: &str) -> bool {
    const SAFE_XML_NAMESPACES: &[&str] = &[
        "http://www.w3.org/2000/svg",
        "http://www.w3.org/1999/xhtml",
        "http://www.w3.org/1999/xlink",
        "http://www.w3.org/2000/xmlns/",
    ];

    let lower = html.to_ascii_lowercase();
    for needle in ["https://", "http://"] {
        let mut search_from = 0;
        while let Some(rel) = lower[search_from..].find(needle) {
            let idx = search_from + rel;
            let tail = &lower[idx..];
            let is_xml_ns = SAFE_XML_NAMESPACES.iter().any(|ns| {
                if let Some(after) = tail.strip_prefix(ns) {
                    after.is_empty()
                        || after.starts_with('"')
                        || after.starts_with('\'')
                        || after.starts_with('>')
                        || after.as_bytes()[0].is_ascii_whitespace()
                } else {
                    false
                }
            });
            if !is_xml_ns {
                return true;
            }
            search_from = idx + needle.len();
        }
    }

    for proto_rel in [
        "src=\"//",
        "src='//",
        "href=\"//",
        "href='//",
        "url(//",
        "url(\"//",
        "url('//",
    ] {
        if lower.contains(proto_rel) {
            return true;
        }
    }

    false
}

fn plain_response(status: StatusCode, body: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CACHE_CONTROL, "no-store")
        .body(body.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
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

fn validate_frame_token(raw: &str) -> Option<String> {
    if !(8..=64).contains(&raw.len()) {
        return None;
    }
    if raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Some(raw.to_owned())
    } else {
        None
    }
}

fn extract_protocol_origin(parsed: &tauri::Url) -> Option<String> {
    match (parsed.scheme(), parsed.host_str()) {
        (scheme, Some("localhost")) if scheme == ARTIFACT_PROTOCOL_SCHEME => {
            Some(format!("{ARTIFACT_PROTOCOL_SCHEME}://localhost"))
        }
        (scheme @ ("http" | "https"), Some(host))
            if host.eq_ignore_ascii_case("acr-artifact.localhost") =>
        {
            Some(format!("{scheme}://acr-artifact.localhost"))
        }
        _ => None,
    }
}

/// Parses safe query options for HTML routes. External HTTPS permissions are NEVER accepted
/// from query strings (they must come from project trust or privileged Tauri IPC).
fn parse_escape_token_query(parsed: &tauri::Url) -> Option<Option<String>> {
    let mut escape_token = None;
    for (key, value) in parsed.query_pairs() {
        if key == "escapeToken" {
            escape_token = Some(validate_frame_token(&value)?);
        }
    }
    Some(escape_token)
}

fn safe_css_value(raw: &str, max_len: usize, allowed: impl Fn(u8) -> bool) -> Option<String> {
    (!raw.is_empty() && raw.len() <= max_len && raw.bytes().all(allowed)).then(|| raw.to_owned())
}

fn parse_inline_frame_query(parsed: &tauri::Url) -> Option<Option<InlineHtmlFrameOptions>> {
    let mut height_token = None;
    let mut color = None;
    let mut color_scheme = None;
    let mut font_family = None;
    let mut font_size = None;
    let mut font_weight = None;
    let mut line_height = None;
    let size_char = |b: u8| b.is_ascii_digit() || b".px".contains(&b);
    let weight_char = |b: u8| b.is_ascii_digit() || b == b'.';
    for (key, value) in parsed.query_pairs() {
        match key.as_ref() {
            "heightToken" => height_token = Some(validate_frame_token(&value)?),
            "color" => {
                color = safe_css_value(&value, 128, |b| {
                    b.is_ascii_alphanumeric() || b" #.,%()+/-".contains(&b)
                });
            }
            "colorScheme" => {
                color_scheme = match value.as_ref() {
                    "dark" => Some("dark".to_owned()),
                    "light" => Some("light".to_owned()),
                    _ => None,
                };
            }
            "fontFamily" => {
                font_family = safe_css_value(&value, 256, |b| {
                    b.is_ascii_alphanumeric() || b" ,\"'-".contains(&b)
                });
            }
            "fontSize" => font_size = safe_css_value(&value, 24, size_char),
            "fontWeight" => font_weight = safe_css_value(&value, 12, weight_char),
            "lineHeight" => line_height = safe_css_value(&value, 24, size_char),
            _ => {}
        }
    }
    Some(height_token.map(|height_token| InlineHtmlFrameOptions {
        height_token,
        color: color.unwrap_or_else(|| "CanvasText".to_owned()),
        color_scheme: color_scheme.unwrap_or_else(|| "light".to_owned()),
        font_family: font_family.unwrap_or_else(|| "system-ui".to_owned()),
        font_size: font_size.unwrap_or_else(|| "13px".to_owned()),
        font_weight: font_weight.unwrap_or_else(|| "400".to_owned()),
        line_height: line_height.unwrap_or_else(|| "1.45".to_owned()),
    }))
}

fn validate_workspace_rel_segment(decoded: &str) -> bool {
    !decoded.is_empty()
        && decoded != "."
        && decoded != ".."
        && !decoded.contains('/')
        && !decoded.contains('\\')
        && !decoded.contains('\0')
        && !decoded.contains(':')
}

fn is_valid_ws_scope_token(token: &str) -> bool {
    token.starts_with("ws_") && validate_single_component_id("scope_token", token).is_ok()
}

pub(crate) fn parse_protocol_uri(uri_str: &str) -> Option<ArtifactRoute> {
    let parsed = tauri::Url::parse(uri_str).ok()?;
    let origin = extract_protocol_origin(&parsed)?;
    // Inspect the raw unnormalized path from `uri_str` rather than `parsed.path()`, because
    // WHATWG URL parsing silently collapses `.` / `..` / `%2e%2e` dot segments.
    let without_query_or_frag = uri_str.split(&['?', '#'][..]).next()?;
    let after_scheme = without_query_or_frag.split_once("://")?.1;
    if after_scheme.contains('\\') {
        return None;
    }
    let raw_path = after_scheme
        .split_once('/')
        .map(|(_, path)| path)
        .unwrap_or("");
    if raw_path.is_empty() {
        return None;
    }

    if !raw_path.contains('/') {
        // `convertFileSrc("proj/art", "acr-artifact")` or `convertFileSrc("_inline/id", ...)`
        // encodes `/` as `%2F`.
        let decoded = percent_decode_utf8(raw_path)?;
        let (left, right) = decoded.split_once('/')?;
        if right.contains('/') {
            return None;
        }
        let escape_token = parse_escape_token_query(&parsed)?;
        if left == "_inline" {
            validate_single_component_id("preview_id", right).ok()?;
            return Some(ArtifactRoute::InlinePreview {
                origin,
                preview_id: right.to_owned(),
                escape_token,
                inline: parse_inline_frame_query(&parsed)?,
            });
        }
        if left == "_ws" {
            return None;
        }
        validate_single_component_id("project_id", left).ok()?;
        validate_single_component_id("artifact_id", right).ok()?;
        return Some(ArtifactRoute::WhiteboardArtifact {
            origin,
            project_id: left.to_owned(),
            artifact_id: right.to_owned(),
            escape_token,
        });
    }

    let segments: Vec<&str> = raw_path.split('/').collect();
    match segments.first().copied()? {
        "_ws" => {
            if segments.len() < 3 {
                return None;
            }
            let scope_token = percent_decode_utf8(segments[1])?;
            if !is_valid_ws_scope_token(&scope_token) {
                return None;
            }

            let mut rel_segments = Vec::with_capacity(segments.len() - 2);
            for raw_seg in &segments[2..] {
                if raw_seg.is_empty() {
                    return None;
                }
                let decoded = percent_decode_utf8(raw_seg)?;
                if !validate_workspace_rel_segment(&decoded) {
                    return None;
                }
                rel_segments.push(decoded);
            }
            if rel_segments.is_empty() {
                return None;
            }

            Some(ArtifactRoute::WorkspaceAsset {
                scope_token,
                rel_path: rel_segments.join("/"),
            })
        }
        "_inline" => {
            if segments.len() != 2 {
                return None;
            }
            let preview_id = percent_decode_utf8(segments[1])?;
            validate_single_component_id("preview_id", &preview_id).ok()?;
            let escape_token = parse_escape_token_query(&parsed)?;
            Some(ArtifactRoute::InlinePreview {
                origin,
                preview_id,
                escape_token,
                inline: parse_inline_frame_query(&parsed)?,
            })
        }
        _ => {
            if segments.len() != 2 {
                return None;
            }
            let project_id = percent_decode_utf8(segments[0])?;
            let artifact_id = percent_decode_utf8(segments[1])?;
            validate_single_component_id("project_id", &project_id).ok()?;
            validate_single_component_id("artifact_id", &artifact_id).ok()?;
            let escape_token = parse_escape_token_query(&parsed)?;
            Some(ArtifactRoute::WhiteboardArtifact {
                origin,
                project_id,
                artifact_id,
                escape_token,
            })
        }
    }
}

/// Builds a safe, percent-encoded `<base href>` URL pointing to Route B (`_ws`) using an opaque
/// server-side `scope_token`, for either a repository HTML artifact's parent dir or workspace root.
pub(crate) fn build_workspace_base_href(
    origin: &str,
    scope_token: &str,
    source_rel_path: Option<&str>,
) -> Option<String> {
    if !is_valid_ws_scope_token(scope_token) {
        return None;
    }

    let mut href = format!("{origin}/_ws/{}/", encode_uri_segment(scope_token));

    if let Some(rel_path) = source_rel_path {
        let normalized = rel_path.replace('\\', "/");
        let raw_parts: Vec<&str> = normalized.split('/').collect();
        if raw_parts.is_empty() {
            return None;
        }
        // Validate all parts including the filename so suspicious paths never emit a `<base>`.
        let mut clean_parts = Vec::with_capacity(raw_parts.len());
        for (idx, part) in raw_parts.iter().enumerate() {
            if *part == "." && idx == 0 {
                continue;
            }
            if !validate_workspace_rel_segment(part) {
                return None;
            }
            clean_parts.push(*part);
        }
        if clean_parts.len() > 1 {
            for dir in &clean_parts[..clean_parts.len() - 1] {
                href.push_str(&encode_uri_segment(dir));
                href.push('/');
            }
        }
    }

    Some(href)
}

fn is_html_mime(raw_mime: &str) -> bool {
    let normalized = raw_mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    normalized == "text/html" || normalized == "application/xhtml+xml"
}

fn skip_ws_and_comments(html: &str, start: usize) -> usize {
    let bytes = html.as_bytes();
    let mut pos = start;
    while pos < bytes.len() {
        while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        if html[pos..].starts_with("<!--") {
            let after_open = pos + 4;
            let tail = &html[after_open..];
            // Handle HTML5 abrupt comment closes (`<!-->`, `<!--->`) as well as standard `-->`
            // and incorrectly-closed-comment `--!>`.
            if tail.starts_with('>') {
                pos = after_open + 1;
                continue;
            }
            if tail.starts_with("->") {
                pos = after_open + 2;
                continue;
            }
            let end_std = tail.find("-->").map(|offset| after_open + offset + 3);
            let end_bang = tail.find("--!>").map(|offset| after_open + offset + 4);
            match (end_std, end_bang) {
                (Some(a), Some(b)) => pos = a.min(b),
                (Some(a), None) => pos = a,
                (None, Some(b)) => pos = b,
                (None, None) => return bytes.len(),
            }
            continue;
        }
        break;
    }
    pos
}

fn match_opening_tag_end(html: &str, start: usize, tag_name: &str) -> Option<usize> {
    let prefix_len = 1 + tag_name.len();
    let tail = html.get(start..)?;
    if tail.len() < prefix_len || !tail.starts_with('<') {
        return None;
    }
    if !tail.get(1..prefix_len)?.eq_ignore_ascii_case(tag_name) {
        return None;
    }
    let after_name = *tail.as_bytes().get(prefix_len)?;
    if after_name != b'>' && after_name != b'/' && !after_name.is_ascii_whitespace() {
        return None;
    }
    let mut quote: Option<u8> = None;
    for (idx, &b) in tail.as_bytes()[prefix_len..].iter().enumerate() {
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            return Some(start + prefix_len + idx + 1);
        }
    }
    None
}

fn build_head_injection(
    allow_external: bool,
    base_href: Option<&str>,
    escape_token: Option<&str>,
    inline: Option<&InlineHtmlFrameOptions>,
) -> String {
    let meta_csp = html_artifact_meta_csp(allow_external);
    let mut injected =
        format!(r#"<meta http-equiv="Content-Security-Policy" content="{meta_csp}">"#);
    if let Some(InlineHtmlFrameOptions {
        height_token,
        color,
        color_scheme,
        font_family,
        font_size,
        font_weight,
        line_height,
    }) = inline
    {
        let reporter = include_str!("../../../web/src/features/shared/artifactHeightReporter.js");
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
    if let Some(token) = escape_token {
        injected.push_str(&format!(
            r#"<script>(function(){{window.addEventListener("keydown",function(e){{if(e.key==="Escape"&&!e.defaultPrevented&&!e.isComposing){{e.preventDefault();window.parent.postMessage({{type:"acr:artifact-escape",token:"{token}"}},"*");}}}},true);}})();</script>"#
        ));
    }
    injected
}

pub(crate) fn prepare_html_artifact_document(
    raw_html: &str,
    allow_external: bool,
    base_href: Option<&str>,
    escape_token: Option<&str>,
    inline: Option<&InlineHtmlFrameOptions>,
) -> String {
    let clean = raw_html.strip_prefix('\u{FEFF}').unwrap_or(raw_html);
    let injected = build_head_injection(allow_external, base_href, escape_token, inline);

    let mut pos = skip_ws_and_comments(clean, 0);
    let mut after_doctype: Option<usize> = None;
    if clean
        .get(pos..pos + 9)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("<!doctype"))
    {
        if let Some(offset) = clean[pos + 9..].find('>') {
            let close_end = pos + 9 + offset + 1;
            after_doctype = Some(close_end);
            pos = skip_ws_and_comments(clean, close_end);
        }
    }

    if let Some(after_html) = match_opening_tag_end(clean, pos, "html") {
        let head_pos = skip_ws_and_comments(clean, after_html);
        if let Some(after_head) = match_opening_tag_end(clean, head_pos, "head") {
            return format!(
                "{}{}{}",
                &clean[..after_head],
                injected,
                &clean[after_head..]
            );
        }
        return format!(
            "{}<head>{}</head>{}",
            &clean[..after_html],
            injected,
            &clean[after_html..]
        );
    }

    if let Some(after_head) = match_opening_tag_end(clean, pos, "head") {
        return format!(
            "{}{}{}",
            &clean[..after_head],
            injected,
            &clean[after_head..]
        );
    }

    if let Some(doctype_end) = after_doctype {
        return format!(
            "{}<head>{}</head>{}",
            &clean[..doctype_end],
            injected,
            &clean[doctype_end..]
        );
    }

    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\">{injected}</head><body>{clean}</body></html>"
    )
}

fn build_html_response(html: String, allow_external: bool) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(
            header::CONTENT_SECURITY_POLICY,
            html_artifact_http_csp(allow_external),
        )
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CACHE_CONTROL, "no-store")
        .body(html.into_bytes())
        .unwrap_or_else(|_| plain_response(StatusCode::INTERNAL_SERVER_ERROR, "response error"))
}

fn build_workspace_asset_response(mime_type: &str, bytes: Vec<u8>) -> Response<Vec<u8>> {
    let content_type = HeaderValue::from_str(mime_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, WORKSPACE_ASSET_HTTP_CSP)
        .body(bytes)
        .unwrap_or_else(|_| plain_response(StatusCode::INTERNAL_SERVER_ERROR, "response error"))
}

fn map_rejection_status(code: RejectionCode) -> StatusCode {
    match code {
        RejectionCode::NotFound | RejectionCode::SeatNotFound => StatusCode::NOT_FOUND,
        RejectionCode::PolicyDenied
        | RejectionCode::CrossProjectDenied
        | RejectionCode::Forbidden
        | RejectionCode::Unauthorized => StatusCode::FORBIDDEN,
        RejectionCode::AttachmentTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
        RejectionCode::ServiceUnavailable => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::BAD_REQUEST,
    }
}

pub(crate) fn handle_request<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if ctx.webview_label() != "main" {
        responder.respond(plain_response(StatusCode::FORBIDDEN, "forbidden webview"));
        return;
    }
    if request.method() != Method::GET {
        responder.respond(plain_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "method not allowed",
        ));
        return;
    }

    let uri_str = request.uri().to_string();
    let Some(route) = parse_protocol_uri(&uri_str) else {
        responder.respond(plain_response(
            StatusCode::BAD_REQUEST,
            "invalid artifact uri",
        ));
        return;
    };

    let Some(daemon) = ctx.app_handle().try_state::<DaemonHandle>() else {
        responder.respond(plain_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "daemon unavailable",
        ));
        return;
    };
    let Some(inline_store) = ctx.app_handle().try_state::<InlineHtmlPreviewStore>() else {
        responder.respond(plain_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "preview store unavailable",
        ));
        return;
    };
    let daemon = daemon.inner().clone();
    let store = inline_store.inner().clone();

    tauri::async_runtime::spawn(async move {
        let response = match route {
            ArtifactRoute::WhiteboardArtifact {
                origin,
                project_id,
                artifact_id,
                escape_token,
            } => {
                handle_whiteboard_artifact(
                    &daemon,
                    &store,
                    &origin,
                    &project_id,
                    &artifact_id,
                    escape_token.as_deref(),
                )
                .await
            }
            ArtifactRoute::WorkspaceAsset {
                scope_token,
                rel_path,
            } => handle_workspace_asset(&daemon, &store, &scope_token, &rel_path).await,
            ArtifactRoute::InlinePreview {
                origin,
                preview_id,
                escape_token,
                inline,
            } => {
                handle_inline_preview(
                    &daemon,
                    &store,
                    &origin,
                    &preview_id,
                    escape_token.as_deref(),
                    inline.as_ref(),
                )
                .await
            }
        };
        responder.respond(response);
    });
}

async fn handle_whiteboard_artifact(
    daemon: &DaemonHandle,
    store: &InlineHtmlPreviewStore,
    origin: &str,
    project_id: &ProjectId,
    artifact_id: &str,
    escape_token: Option<&str>,
) -> Response<Vec<u8>> {
    let artifact_meta = match daemon.store().get_whiteboard_artifact(artifact_id).await {
        Ok(Some(meta)) if meta.project_id == *project_id => meta,
        _ => return plain_response(StatusCode::NOT_FOUND, "artifact not found"),
    };

    let trusted = match daemon.is_project_trusted(project_id).await {
        Ok(trusted) => trusted,
        Err(err) => {
            return plain_response(
                map_rejection_status(err.to_wire_rejection().code),
                "project unavailable",
            );
        }
    };
    let effective_allow_external =
        trusted || store.is_artifact_external_allowed(project_id, artifact_id);

    let source_rel_path = match &artifact_meta.provenance {
        ArtifactProvenance::Repository { rel_path, .. } => Some(rel_path.as_str()),
        ArtifactProvenance::Generated { .. } => None,
    };
    let base_href = store
        .mint_workspace_scope_token(project_id.clone(), artifact_meta.pinned_by_seat_id.clone())
        .ok()
        .and_then(|scope_token| build_workspace_base_href(origin, &scope_token, source_rel_path));

    match daemon
        .read_whiteboard_artifact(project_id, artifact_id)
        .await
    {
        Ok((mime, bytes)) => {
            if !is_html_mime(&mime) {
                plain_response(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "artifact is not an HTML document",
                )
            } else {
                match String::from_utf8(bytes) {
                    Ok(text) if !text.contains('\0') => build_html_response(
                        prepare_html_artifact_document(
                            &text,
                            effective_allow_external,
                            base_href.as_deref(),
                            escape_token,
                            None,
                        ),
                        effective_allow_external,
                    ),
                    _ => plain_response(
                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                        "artifact is not valid UTF-8 HTML",
                    ),
                }
            }
        }
        Err(_) => plain_response(StatusCode::NOT_FOUND, "artifact not found"),
    }
}

async fn handle_workspace_asset(
    daemon: &DaemonHandle,
    store: &InlineHtmlPreviewStore,
    scope_token: &str,
    rel_path: &str,
) -> Response<Vec<u8>> {
    let Some((project_id, seat_id)) = store.resolve_workspace_scope_token(scope_token) else {
        return plain_response(StatusCode::FORBIDDEN, "invalid workspace scope");
    };

    match daemon
        .read_workspace_file_bytes(
            &Principal::Desktop,
            &project_id,
            seat_id.as_deref(),
            rel_path,
            Some(MAX_PINNED_ARTIFACT_BYTES),
        )
        .await
    {
        Ok((_normalized_rel_path, mime_type, bytes)) => {
            if is_html_mime(&mime_type) {
                plain_response(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "HTML workspace assets cannot be served directly",
                )
            } else {
                build_workspace_asset_response(&mime_type, bytes)
            }
        }
        Err(err) => {
            let wire = err.to_wire_rejection();
            let status = if wire.code == RejectionCode::PolicyDenied
                && wire.message.to_ascii_lowercase().contains("exceeds")
            {
                StatusCode::PAYLOAD_TOO_LARGE
            } else {
                map_rejection_status(wire.code)
            };
            plain_response(status, "workspace asset unavailable")
        }
    }
}

async fn handle_inline_preview(
    daemon: &DaemonHandle,
    store: &InlineHtmlPreviewStore,
    origin: &str,
    preview_id: &str,
    escape_token: Option<&str>,
    inline: Option<&InlineHtmlFrameOptions>,
) -> Response<Vec<u8>> {
    let Some(entry) = store.get_and_touch(preview_id) else {
        return plain_response(StatusCode::NOT_FOUND, "inline preview not found");
    };

    let trusted = match daemon.is_project_trusted(&entry.project_id).await {
        Ok(trusted) => trusted,
        Err(err) => {
            return plain_response(
                map_rejection_status(err.to_wire_rejection().code),
                "project unavailable",
            );
        }
    };
    let effective_allow_external = trusted || entry.allow_external;
    let base_href = store
        .mint_workspace_scope_token(entry.project_id.clone(), entry.seat_id.clone())
        .ok()
        .and_then(|scope_token| build_workspace_base_href(origin, &scope_token, None));

    let prepared = prepare_html_artifact_document(
        &entry.html,
        effective_allow_external,
        base_href.as_deref(),
        escape_token,
        inline,
    );
    build_html_response(prepared, effective_allow_external)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn csp_directive<'a>(csp: &'a str, name: &str) -> &'a str {
        csp.split(';')
            .map(str::trim)
            .find(|part| part.starts_with(name))
            .unwrap_or_else(|| panic!("missing CSP directive `{name}` in `{csp}`"))
    }

    #[test]
    fn parses_route_a_encoded_and_segmented_artifact_uris_and_ignores_allow_external_query() {
        let win = parse_protocol_uri(
            "http://acr-artifact.localhost/proj-1%2Fart-42?escapeToken=abc12345_XYZ&allow_external=1",
        )
        .unwrap();
        assert_eq!(
            win,
            ArtifactRoute::WhiteboardArtifact {
                origin: "http://acr-artifact.localhost".to_owned(),
                project_id: "proj-1".to_owned(),
                artifact_id: "art-42".to_owned(),
                escape_token: Some("abc12345_XYZ".to_owned()),
            }
        );

        let unix = parse_protocol_uri("acr-artifact://localhost/proj-2/art-99").unwrap();
        assert_eq!(
            unix,
            ArtifactRoute::WhiteboardArtifact {
                origin: "acr-artifact://localhost".to_owned(),
                project_id: "proj-2".to_owned(),
                artifact_id: "art-99".to_owned(),
                escape_token: None,
            }
        );

        for bad in [
            "http://acr-artifact.localhost/",
            "http://acr-artifact.localhost/only-one",
            "http://acr-artifact.localhost/proj-1/art-1/extra",
            "http://acr-artifact.localhost/..%2Fart-1",
            "http://acr-artifact.localhost/proj-1%2F..%2Fsecret",
            "http://acr-artifact.localhost/proj-1%2Fart-1?escapeToken=bad\"quote",
            "http://acr-artifact.localhost/proj-1%2Fart-1?escapeToken=short",
            "http://evil.example/proj-1/art-1",
            "acr-artifact://evil.example/proj-1/art-1",
        ] {
            assert!(
                parse_protocol_uri(bad).is_none(),
                "expected URI rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn parses_route_b_scoped_ws_uris_and_rejects_unscoped_or_traversal() {
        let asset = parse_protocol_uri(
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/docs/my%20chart.png",
        )
        .unwrap();
        assert_eq!(
            asset,
            ArtifactRoute::WorkspaceAsset {
                scope_token: "ws_0123456789abcdef".to_owned(),
                rel_path: "docs/my chart.png".to_owned(),
            }
        );

        let win_asset = parse_protocol_uri(
            "http://acr-artifact.localhost/_ws/ws_abcdef0123456789/assets/styles/app.css",
        )
        .unwrap();
        assert_eq!(
            win_asset,
            ArtifactRoute::WorkspaceAsset {
                scope_token: "ws_abcdef0123456789".to_owned(),
                rel_path: "assets/styles/app.css".to_owned(),
            }
        );

        for bad in [
            // Legacy unscoped project/seat URLs must be rejected.
            "acr-artifact://localhost/_ws/proj-1/_root/chart.png",
            "acr-artifact://localhost/_ws/proj-1/seat-a/chart.png",
            // Empty / missing rel path / traversal / invalid characters.
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/",
            "acr-artifact://localhost/_ws/ws_0123456789abcdef",
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/a//b.png",
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/%2e%2e/secret.txt",
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/docs/%2e%2e/secret.txt",
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/./chart.png",
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/docs%2fsecret.txt",
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/docs%5csecret.txt",
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/bad%00name.png",
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/C:/Windows/win.ini",
            "acr-artifact://localhost/_ws/../chart.png",
            "http://acr-artifact.localhost/_ws%2Fws_0123456789abcdef%2Fchart.png",
        ] {
            assert!(
                parse_protocol_uri(bad).is_none(),
                "expected _ws rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn parses_route_c_inline_uris() {
        let parsed = parse_protocol_uri(
            "acr-artifact://localhost/_inline/inl_abcdef123456?escapeToken=tok_12345678&allow_external=1",
        )
        .unwrap();
        assert_eq!(
            parsed,
            ArtifactRoute::InlinePreview {
                origin: "acr-artifact://localhost".to_owned(),
                preview_id: "inl_abcdef123456".to_owned(),
                escape_token: Some("tok_12345678".to_owned()),
                inline: None,
            }
        );

        let encoded =
            parse_protocol_uri("http://acr-artifact.localhost/_inline%2Finl_12345678").unwrap();
        assert_eq!(
            encoded,
            ArtifactRoute::InlinePreview {
                origin: "http://acr-artifact.localhost".to_owned(),
                preview_id: "inl_12345678".to_owned(),
                escape_token: None,
                inline: None,
            }
        );

        for bad in [
            "acr-artifact://localhost/_inline/",
            "acr-artifact://localhost/_inline/a/b",
            "acr-artifact://localhost/_inline/..",
            "acr-artifact://localhost/_inline/id?heightToken=%22bad_token",
        ] {
            assert!(
                parse_protocol_uri(bad).is_none(),
                "expected _inline rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn inline_route_injects_height_bridge_and_sanitizes_theme_after_csp() {
        let uri = "http://acr-artifact.localhost/_inline%2Finl_12345678?heightToken=height_12345678&color=oklch%280.8+0.1+30%29&fontFamily=%3C%2Fstyle%3E&fontSize=14px&fontWeight=600&lineHeight=20px";
        let Some(ArtifactRoute::InlinePreview { inline, .. }) = parse_protocol_uri(uri) else {
            panic!("expected inline preview route");
        };
        let html =
            prepare_html_artifact_document("<p>Test</p>", false, None, None, inline.as_ref());
        assert!(html.contains("\"><style>:where(html,body)"));
        assert!(html.contains("color:oklch(0.8 0.1 30);font-family:system-ui;font-size:14px;font-weight:600;line-height:20px;"));
        assert!(html.contains("<script data-height-token=\"height_12345678\">"));
        assert!(html.contains("acr:artifact-height"));
        assert_eq!(html.matches("</style>").count(), 1);
    }

    #[test]
    fn csp_headers_gate_https_and_enforce_strict_isolation() {
        let external_resp = build_html_response("<!doctype html><p>ok</p>".to_owned(), true);
        assert_eq!(external_resp.status(), StatusCode::OK);
        let ext_csp = external_resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .unwrap()
            .to_str()
            .unwrap();
        assert_eq!(csp_directive(ext_csp, "default-src"), "default-src 'none'");
        assert_eq!(csp_directive(ext_csp, "connect-src"), "connect-src 'none'");
        assert_eq!(csp_directive(ext_csp, "form-action"), "form-action 'none'");
        assert_eq!(csp_directive(ext_csp, "frame-src"), "frame-src 'none'");
        assert_eq!(csp_directive(ext_csp, "object-src"), "object-src 'none'");
        assert!(csp_directive(ext_csp, "base-uri").contains("acr-artifact:"));
        assert!(!csp_directive(ext_csp, "base-uri").contains("https:"));
        for dir in [
            "script-src",
            "style-src",
            "img-src",
            "font-src",
            "media-src",
        ] {
            let value = csp_directive(ext_csp, dir);
            assert!(
                value.contains("https:"),
                "expected https: in {dir}: {value}"
            );
            assert!(
                value.contains("acr-artifact:"),
                "expected acr-artifact: in {dir}: {value}"
            );
        }
        assert!(ext_csp.contains(FRAME_ANCESTORS_DIRECTIVE));

        let offline_resp = build_html_response("<!doctype html><p>ok</p>".to_owned(), false);
        let off_csp = offline_resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .unwrap()
            .to_str()
            .unwrap();
        assert_eq!(csp_directive(off_csp, "default-src"), "default-src 'none'");
        assert_eq!(csp_directive(off_csp, "connect-src"), "connect-src 'none'");
        assert_eq!(csp_directive(off_csp, "form-action"), "form-action 'none'");
        assert_eq!(csp_directive(off_csp, "frame-src"), "frame-src 'none'");
        assert_eq!(csp_directive(off_csp, "object-src"), "object-src 'none'");
        assert!(csp_directive(off_csp, "base-uri").contains("acr-artifact:"));
        for dir in [
            "script-src",
            "style-src",
            "img-src",
            "font-src",
            "media-src",
        ] {
            let value = csp_directive(off_csp, dir);
            assert!(
                !value.contains("https:"),
                "unexpected https: in untrusted {dir}: {value}"
            );
            assert!(
                value.contains("acr-artifact:"),
                "expected acr-artifact: in {dir}: {value}"
            );
        }
        assert_eq!(
            offline_resp
                .headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .unwrap()
                .to_str()
                .unwrap(),
            "nosniff"
        );
        assert_eq!(
            offline_resp
                .headers()
                .get(header::REFERRER_POLICY)
                .unwrap()
                .to_str()
                .unwrap(),
            "no-referrer"
        );
        assert_eq!(
            offline_resp
                .headers()
                .get(header::CACHE_CONTROL)
                .unwrap()
                .to_str()
                .unwrap(),
            "no-store"
        );
    }

    #[test]
    fn base_href_injection_is_first_handles_html5_comment_closes_and_encodes_segments() {
        let base_href = build_workspace_base_href(
            "acr-artifact://localhost",
            "ws_0123456789abcdef",
            Some("reports/q1 2026/chart.html"),
        )
        .unwrap();
        assert_eq!(
            base_href,
            "acr-artifact://localhost/_ws/ws_0123456789abcdef/reports/q1%202026/"
        );

        let root_href = build_workspace_base_href(
            "http://acr-artifact.localhost",
            "ws_0123456789abcdef",
            Some("index.html"),
        )
        .unwrap();
        assert_eq!(
            root_href,
            "http://acr-artifact.localhost/_ws/ws_0123456789abcdef/"
        );

        assert!(build_workspace_base_href(
            "acr-artifact://localhost",
            "not-a-ws-token",
            Some("index.html"),
        )
        .is_none());

        assert!(build_workspace_base_href(
            "acr-artifact://localhost",
            "ws_0123456789abcdef",
            Some("../escape/index.html"),
        )
        .is_none());

        let user_html = r#"<!doctype html><html><head><base href="https://evil.example/"><title>Demo</title></head><body><img src="./chart.png"></body></html>"#;
        let prepared = prepare_html_artifact_document(
            user_html,
            false,
            Some(&base_href),
            Some("tok_12345678"),
            None,
        );
        assert!(prepared.starts_with("<!doctype html>"));
        let injected_pos = prepared
            .find(&format!(r#"<base href="{base_href}">"#))
            .expect("injected base tag present");
        let user_base_pos = prepared
            .find(r#"<base href="https://evil.example/">"#)
            .expect("user base tag preserved later");
        assert!(injected_pos < user_base_pos);
        assert!(prepared.contains("acr:artifact-escape"));

        // Leading HTML5 `--!>` comment close must not swallow `<head>` into a later script's `-->`.
        let bang_comment_html = r#"<!-- tricky --!><html><head><title>Hi</title></head><body><script>var s="-->";</script></body></html>"#;
        let prepared_bang =
            prepare_html_artifact_document(bang_comment_html, false, Some(&base_href), None, None);
        let head_end = prepared_bang.find("<head>").unwrap() + "<head>".len();
        let injected_meta = prepared_bang
            .find(r#"<meta http-equiv="Content-Security-Policy""#)
            .unwrap();
        let script_pos = prepared_bang.find("<script>").unwrap();
        assert_eq!(injected_meta, head_end);
        assert!(injected_meta < script_pos);

        // Fragment HTML without `<head>` also gets injected `<base>` before body content.
        let frag = r#"<base href="https://evil.example/"><p>Hi</p>"#;
        let prepared_frag =
            prepare_html_artifact_document(frag, true, Some(&base_href), None, None);
        let frag_injected = prepared_frag
            .find(&format!(r#"<base href="{base_href}">"#))
            .unwrap();
        let frag_user = prepared_frag
            .find(r#"<base href="https://evil.example/">"#)
            .unwrap();
        assert!(frag_injected < frag_user);
    }

    #[test]
    fn inline_store_enforces_lru_eviction_size_cap_consents_and_scope_tokens() {
        let store = InlineHtmlPreviewStore::default();

        let oversized = "a".repeat(MAX_INLINE_HTML_BYTES + 1);
        let err = store
            .register("proj-1".to_owned(), None, oversized, false, false)
            .unwrap_err();
        assert_eq!(err.to_wire_rejection().code, RejectionCode::InvalidInput);

        let nul_err = store
            .register(
                "proj-1".to_owned(),
                None,
                "<p>\0</p>".to_owned(),
                false,
                false,
            )
            .unwrap_err();
        assert_eq!(
            nul_err.to_wire_rejection().code,
            RejectionCode::InvalidInput
        );

        let mut ids = Vec::new();
        for i in 0..MAX_INLINE_HTML_PREVIEWS {
            let handle = store
                .register(
                    "proj-1".to_owned(),
                    None,
                    format!("<p>entry {i}</p>"),
                    false,
                    false,
                )
                .unwrap();
            assert!(!handle.has_external_urls);
            assert!(!handle.external_allowed);
            ids.push(handle.preview_id);
        }
        assert_eq!(store.len(), MAX_INLINE_HTML_PREVIEWS);
        assert!(store.get_and_touch(&ids[0]).is_some());

        let extra = store
            .register(
                "proj-1".to_owned(),
                Some("seat-1".to_owned()),
                r#"<script src="https://cdn.example/chart.js"></script>"#.to_owned(),
                true,
                false,
            )
            .unwrap();
        assert!(extra.has_external_urls);
        assert!(extra.external_allowed);
        assert_eq!(store.len(), MAX_INLINE_HTML_PREVIEWS);
        assert!(store.get_and_touch(&ids[0]).is_some());
        assert!(store.get_and_touch(&ids[1]).is_none());
        assert!(store.get_and_touch(&extra.preview_id).is_some());

        // Per-artifact external HTTPS consent LRU (max 128 entries).
        assert!(!store.is_artifact_external_allowed("proj-1", "art-0"));
        for i in 0..MAX_ARTIFACT_EXTERNAL_CONSENTS {
            store
                .allow_artifact_external_assets("proj-1".to_owned(), format!("art-{i}"))
                .unwrap();
        }
        assert_eq!(store.consent_len(), MAX_ARTIFACT_EXTERNAL_CONSENTS);
        assert!(store.is_artifact_external_allowed("proj-1", "art-0"));
        store
            .allow_artifact_external_assets("proj-1".to_owned(), "art-overflow".to_owned())
            .unwrap();
        assert_eq!(store.consent_len(), MAX_ARTIFACT_EXTERNAL_CONSENTS);
        assert!(store.is_artifact_external_allowed("proj-1", "art-0"));
        assert!(!store.is_artifact_external_allowed("proj-1", "art-1"));
        assert!(store.is_artifact_external_allowed("proj-1", "art-overflow"));

        // Scoped `_ws` token LRU (max 128 entries) binds server-side `(project_id, seat_id)`.
        let mut tokens = Vec::new();
        for i in 0..MAX_WORKSPACE_SCOPE_TOKENS {
            let tok = store
                .mint_workspace_scope_token(format!("proj-{i}"), Some(format!("seat-{i}")))
                .unwrap();
            assert!(tok.starts_with("ws_"));
            tokens.push(tok);
        }
        assert_eq!(store.scope_len(), MAX_WORKSPACE_SCOPE_TOKENS);
        assert_eq!(
            store.resolve_workspace_scope_token(&tokens[0]),
            Some(("proj-0".to_owned(), Some("seat-0".to_owned())))
        );
        let tok_extra = store
            .mint_workspace_scope_token("proj-extra".to_owned(), None)
            .unwrap();
        assert_eq!(store.scope_len(), MAX_WORKSPACE_SCOPE_TOKENS);
        assert!(store.resolve_workspace_scope_token(&tokens[0]).is_some());
        assert!(store.resolve_workspace_scope_token(&tokens[1]).is_none());
        assert_eq!(
            store.resolve_workspace_scope_token(&tok_extra),
            Some(("proj-extra".to_owned(), None))
        );
    }

    #[test]
    fn detect_external_urls_ignores_svg_xmlns_and_catches_real_urls() {
        assert!(!detect_external_urls(
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="4"/></svg>"#
        ));
        assert!(!detect_external_urls(
            r#"<img src="./local.png"><p>Offline</p>"#
        ));
        assert!(detect_external_urls(
            r#"<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>"#
        ));
        assert!(detect_external_urls(
            r#"<img src="http://example.com/a.png">"#
        ));
        assert!(detect_external_urls(
            r#"<link rel="stylesheet" href="//cdn.example/a.css">"#
        ));
    }

    #[test]
    fn workspace_asset_response_sets_strict_csp_nosniff_and_no_wildcard_cors() {
        let resp = build_workspace_asset_response("image/png", vec![0x89, b'P', b'N', b'G']);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .unwrap()
                .to_str()
                .unwrap(),
            "image/png"
        );
        assert_eq!(
            resp.headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .unwrap()
                .to_str()
                .unwrap(),
            "nosniff"
        );
        assert_eq!(
            resp.headers()
                .get(header::CACHE_CONTROL)
                .unwrap()
                .to_str()
                .unwrap(),
            "no-store"
        );
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .unwrap()
                .to_str()
                .unwrap(),
            WORKSPACE_ASSET_HTTP_CSP
        );
        assert!(
            resp.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none(),
            "Route B must never emit wildcard CORS headers"
        );
    }

    #[test]
    fn inline_route_forwards_dark_color_scheme_and_sanitizes_invalid_values() {
        let dark_uri = "http://acr-artifact.localhost/_inline%2Finl_12345678?heightToken=height_12345678&color=%23e6f4ff&colorScheme=dark";
        let Some(ArtifactRoute::InlinePreview { inline, .. }) = parse_protocol_uri(dark_uri) else {
            panic!("expected inline preview route");
        };
        let dark_html =
            prepare_html_artifact_document("<div>Hi</div>", false, None, None, inline.as_ref());
        assert!(dark_html.contains(r#"<meta name="color-scheme" content="dark">"#));
        assert!(dark_html.contains("color-scheme:dark;background:transparent;color:#e6f4ff;"));

        let bad_uri = "http://acr-artifact.localhost/_inline%2Finl_12345678?heightToken=height_12345678&colorScheme=dark%3Bbackground%3Ared";
        let Some(ArtifactRoute::InlinePreview {
            inline: bad_inline, ..
        }) = parse_protocol_uri(bad_uri)
        else {
            panic!("expected inline preview route");
        };
        let fallback_html =
            prepare_html_artifact_document("<div>Hi</div>", false, None, None, bad_inline.as_ref());
        assert!(fallback_html.contains(r#"<meta name="color-scheme" content="light">"#));
        assert!(!fallback_html.contains("background:red"));
    }

    #[test]
    fn html_mime_check_accepts_html_and_xhtml_only() {
        assert!(is_html_mime("text/html"));
        assert!(is_html_mime("text/html; charset=utf-8"));
        assert!(is_html_mime("application/xhtml+xml"));
        assert!(!is_html_mime("text/plain"));
        assert!(!is_html_mime("image/png"));
    }
}
