//! Confined HTML artifact & inline HTML preview store shared by Remote PC (`companion:desktop`).
//!
//! Strictly serves ONLY:
//! - Registered whiteboard HTML artifacts (`/<projectId>/<artifactId>`)
//! - Registered bounded inline HTML previews (`/_inline/<previewId>`)
//! - Workspace subresources bound to an opaque server-side scope token (`/_ws/<scopeToken>/<relPath...>`)
//!   confined to the project/seat workspace root (no `..`, no symlinks/junctions, no arbitrary host files).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use acr_core::artifact_fs::MAX_PINNED_ARTIFACT_BYTES;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::html_artifact::{
    build_scoped_base_href, detect_external_urls, is_html_mime, is_valid_ws_scope_token,
    normalize_workspace_source_rel_path, prepare_html_artifact_document,
    sanitize_inline_frame_options, validate_frame_token, validate_workspace_rel_segment,
    MAX_INLINE_HTML_BYTES, MAX_INLINE_HTML_TOTAL_BYTES,
};
use acr_core::ids::{validate_single_component_id, ProjectId, SeatId};
use acr_core::policy::Principal;
use acr_core::whiteboard::ArtifactProvenance;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::Response;
use serde::Serialize;
use uuid::Uuid;

use crate::state::DaemonHandle;

pub const MAX_INLINE_HTML_PREVIEWS: usize = 32;
pub const MAX_ARTIFACT_EXTERNAL_CONSENTS: usize = 128;
pub const MAX_WORKSPACE_SCOPE_TOKENS: usize = 128;
/// Maximum lifetime of an opaque `_ws/<scopeToken>` subresource token minted for an HTML frame.
pub const WORKSPACE_SCOPE_TOKEN_TTL: Duration = Duration::from_secs(15 * 60);

const REMOTE_WS_ASSET_CSP: &str = "default-src 'none'; script-src 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; frame-ancestors 'none'";

/// Builds the defense-in-depth `<meta>` CSP and authoritative HTTP CSP for Remote PC HTML frames.
///
/// Sandboxed frames (`sandbox allow-scripts`) run in an opaque `null` origin, so `'self'` does NOT
/// match same-origin workspace subresources; scoping explicitly to `{allowed_origin}/api/v1/artifact-frame/_ws/`
/// allows only confined workspace assets while keeping all API routes and other origins blocked.
fn remote_html_csps(allowed_origin: &str, allow_external: bool) -> (String, String) {
    let origin = allowed_origin.trim_end_matches('/');
    let ws_src = format!("{origin}/api/v1/artifact-frame/_ws/");
    let ext = if allow_external { " https:" } else { "" };
    let meta = format!(
        "default-src 'none'; script-src 'unsafe-inline'{ext} {ws_src}; style-src 'unsafe-inline'{ext} data: blob: {ws_src}; img-src data: blob:{ext} {ws_src}; font-src data: blob:{ext} {ws_src}; media-src data: blob:{ext} {ws_src}; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri {ws_src}"
    );
    let http = format!("sandbox allow-scripts; {meta}; frame-ancestors 'self'");
    (meta, http)
}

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
    strict_offline: bool,
    source_rel_path: Option<String>,
}

#[derive(Debug, Clone)]
pub struct WorkspaceScopeBinding {
    pub project_id: ProjectId,
    pub seat_id: Option<SeatId>,
    pub principal: Principal,
    pub expires_at: Instant,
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

#[derive(Debug, Clone)]
pub struct InlineHtmlPreviewStore {
    inner: Arc<Mutex<StoreInner>>,
    scope_token_ttl_secs: Arc<AtomicU64>,
}

impl Default for InlineHtmlPreviewStore {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(StoreInner::default())),
            scope_token_ttl_secs: Arc::new(AtomicU64::new(WORKSPACE_SCOPE_TOKEN_TTL.as_secs())),
        }
    }
}

impl InlineHtmlPreviewStore {
    /// Updates the lifetime for newly minted `_ws/<scopeToken>` preview subresource tokens
    /// (`remote.previewMinutes`, 5..=240 minutes).
    pub fn set_scope_token_ttl_secs(&self, secs: u64) {
        self.scope_token_ttl_secs
            .store(secs.clamp(5 * 60, 240 * 60), Ordering::Relaxed);
    }
    #[allow(clippy::too_many_arguments)]
    pub fn register(
        &self,
        project_id: ProjectId,
        seat_id: Option<SeatId>,
        html: String,
        allow_external: bool,
        strict_offline: bool,
        source_rel_path: Option<String>,
        project_trusted: bool,
    ) -> CoreResult<InlineHtmlPreviewHandle> {
        validate_single_component_id("project_id", &project_id)?;
        if let Some(ref sid) = seat_id {
            validate_single_component_id("seat_id", sid)?;
        }
        let normalized_source_rel_path = match source_rel_path {
            Some(ref raw) => Some(normalize_workspace_source_rel_path(raw).ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "inline HTML preview sourceRelPath must be a safe workspace-relative path",
                )
            })?),
            None => None,
        };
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
        let effective_allow_external = !strict_offline && (project_trusted || allow_external);
        let entry = InlineHtmlPreviewEntry {
            project_id,
            seat_id,
            html,
            allow_external,
            strict_offline,
            source_rel_path: normalized_source_rel_path,
        };

        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut held_bytes: usize = guard.entries.values().map(|held| held.html.len()).sum();
        while guard.entries.len() >= MAX_INLINE_HTML_PREVIEWS
            || held_bytes + entry.html.len() > MAX_INLINE_HTML_TOTAL_BYTES
        {
            let Some(oldest) = guard.order.pop_front() else {
                break;
            };
            if let Some(dropped) = guard.entries.remove(&oldest) {
                held_bytes -= dropped.html.len();
            }
        }
        guard.order.push_back(preview_id.clone());
        guard.entries.insert(preview_id.clone(), entry);

        Ok(InlineHtmlPreviewHandle {
            preview_id,
            url,
            has_external_urls,
            external_allowed: effective_allow_external,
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
        principal: Principal,
    ) -> CoreResult<String> {
        validate_single_component_id("project_id", &project_id)?;
        if let Some(ref sid) = seat_id {
            validate_single_component_id("seat_id", sid)?;
        }
        let token = format!("ws_{}", Uuid::new_v4().simple());
        let ttl = Duration::from_secs(self.scope_token_ttl_secs.load(Ordering::Relaxed));
        let expires_at = Instant::now() + ttl;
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
                principal,
                expires_at,
            },
        );
        Ok(token)
    }

    pub fn resolve_workspace_scope_binding(&self, token: &str) -> Option<WorkspaceScopeBinding> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let binding = guard.scope_entries.get(token)?.clone();
        if Instant::now() >= binding.expires_at {
            guard.scope_entries.remove(token);
            if let Some(pos) = guard.scope_order.iter().position(|t| t == token) {
                guard.scope_order.remove(pos);
            }
            return None;
        }
        if let Some(pos) = guard.scope_order.iter().position(|t| t == token) {
            guard.scope_order.remove(pos);
        }
        guard.scope_order.push_back(token.to_owned());
        Some(binding)
    }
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

fn build_remote_base_href(
    allowed_origin: &str,
    scope_token: &str,
    source_rel_path: Option<&str>,
) -> Option<String> {
    let origin = allowed_origin.trim_end_matches('/');
    let ws_prefix = format!("{origin}/api/v1/artifact-frame/_ws");
    build_scoped_base_href(&ws_prefix, scope_token, source_rel_path)
}

#[derive(Debug, Clone)]
pub struct InlineFrameQuery {
    pub escape_token: Option<String>,
    pub ready_token: Option<String>,
    pub height_token: Option<String>,
    pub color: Option<String>,
    pub color_scheme: Option<String>,
    pub font_family: Option<String>,
    pub font_size: Option<String>,
    pub font_weight: Option<String>,
    pub line_height: Option<String>,
}

fn html_response(html: String, http_csp: &str) -> Response<axum::body::Body> {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, http_csp)
        .header(header::X_FRAME_OPTIONS, "SAMEORIGIN")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CACHE_CONTROL, "no-store")
        .body(axum::body::Body::from(html.into_bytes()))
        .unwrap_or_else(|_| plain_response(StatusCode::INTERNAL_SERVER_ERROR, "response error"))
}

/// Serves confined workspace subresources (`/_ws/<scopeToken>/<relPath...>`) authenticated strictly
/// by the high-entropy short-lived server scope token and live revocation verification of the
/// originating Remote PC device principal (so sandboxed opaque-origin iframes can load images/CSS
/// without sending `SameSite=Strict` cookies).
pub async fn serve_remote_workspace_subresource(
    daemon: &DaemonHandle,
    raw_rest: &str,
) -> Response<axum::body::Body> {
    if raw_rest.contains('\\') || raw_rest.contains('\0') {
        return plain_response(StatusCode::BAD_REQUEST, "invalid artifact path");
    }
    let trimmed = raw_rest.trim_start_matches('/');
    let segments: Vec<&str> = trimmed.split('/').collect();
    if segments.len() < 3 || segments[0] != "_ws" || segments.iter().any(|s| s.is_empty()) {
        return plain_response(StatusCode::BAD_REQUEST, "invalid workspace asset path");
    }
    let token = segments[1];
    if !is_valid_ws_scope_token(token) {
        return plain_response(StatusCode::FORBIDDEN, "invalid workspace scope token");
    }
    if !segments[2..]
        .iter()
        .all(|seg| validate_workspace_rel_segment(seg))
    {
        return plain_response(StatusCode::BAD_REQUEST, "invalid relative asset path");
    }
    let Some(binding) = daemon
        .artifact_previews()
        .resolve_workspace_scope_binding(token)
    else {
        return plain_response(StatusCode::FORBIDDEN, "expired workspace scope token");
    };
    if daemon
        .verify_remote_principal_active(&binding.principal)
        .await
        .is_err()
    {
        return plain_response(StatusCode::FORBIDDEN, "remote device session revoked");
    }
    let rel_path = segments[2..].join("/");
    let (_norm_path, mime, bytes) = match daemon
        .read_workspace_file_bytes(
            &binding.principal,
            &binding.project_id,
            binding.seat_id.as_deref(),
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
        .unwrap_or_else(|_| plain_response(StatusCode::INTERNAL_SERVER_ERROR, "response error"))
}

fn render_remote_inline_preview_entry(
    store: &InlineHtmlPreviewStore,
    principal: &Principal,
    allowed_origin: &str,
    entry: &InlineHtmlPreviewEntry,
    project_trusted: bool,
    escape_token: Option<&str>,
    ready_token: Option<&str>,
    inline_opts: Option<&acr_core::html_artifact::InlineHtmlFrameOptions>,
) -> (String, String) {
    let allow_external = !entry.strict_offline && (project_trusted || entry.allow_external);
    let base_href = if entry.strict_offline && entry.source_rel_path.is_none() {
        None
    } else {
        store
            .mint_workspace_scope_token(
                entry.project_id.clone(),
                entry.seat_id.clone(),
                principal.clone(),
            )
            .ok()
            .and_then(|token| {
                build_remote_base_href(allowed_origin, &token, entry.source_rel_path.as_deref())
            })
    };
    let (meta_csp, http_csp) = remote_html_csps(allowed_origin, allow_external);
    let html = prepare_html_artifact_document(
        &entry.html,
        &meta_csp,
        base_href.as_deref(),
        escape_token,
        ready_token,
        inline_opts,
    );
    (html, http_csp)
}

pub async fn serve_remote_artifact_frame(
    daemon: &DaemonHandle,
    principal: &Principal,
    allowed_origin: &str,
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
    let escape_token = query
        .escape_token
        .as_deref()
        .and_then(validate_frame_token);
    let ready_token = query.ready_token.as_deref().and_then(validate_frame_token);
    let inline_opts = sanitize_inline_frame_options(
        query.height_token.as_deref(),
        query.color.as_deref(),
        query.color_scheme.as_deref(),
        query.font_family.as_deref(),
        query.font_size.as_deref(),
        query.font_weight.as_deref(),
        query.line_height.as_deref(),
    );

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
            let (html, http_csp) = render_remote_inline_preview_entry(
                store,
                principal,
                allowed_origin,
                &entry,
                trusted,
                escape_token.as_deref(),
                ready_token.as_deref(),
                inline_opts.as_ref(),
            );
            html_response(html, &http_csp)
        }
        "_ws" => serve_remote_workspace_subresource(daemon, raw_rest).await,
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
                    principal.clone(),
                )
                .ok()
                .and_then(|token| build_remote_base_href(allowed_origin, &token, source_rel));
            let (meta_csp, http_csp) = remote_html_csps(allowed_origin, allow_external);
            let html = prepare_html_artifact_document(
                &raw_html,
                &meta_csp,
                base_href.as_deref(),
                escape_token.as_deref(),
                ready_token.as_deref(),
                None,
            );
            html_response(html, &http_csp)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn total_html_bytes_are_bounded_by_dropping_the_oldest_previews() {
        let store = InlineHtmlPreviewStore::default();
        let register = |html: String| {
            store
                .register("proj-1".to_owned(), None, html, false, false, None, false)
                .unwrap()
                .preview_id
        };
        let fits = MAX_INLINE_HTML_TOTAL_BYTES / MAX_INLINE_HTML_BYTES;
        let ids: Vec<String> = (0..fits)
            .map(|_| register("a".repeat(MAX_INLINE_HTML_BYTES)))
            .collect();
        assert!(store.get_and_touch(&ids[0]).is_some());
        let newest = register("<p>one more</p>".to_owned());
        assert!(
            store.get_and_touch(&ids[1]).is_none(),
            "the least recently used preview makes room"
        );
        assert!(store.get_and_touch(&ids[0]).is_some());
        assert!(store.get_and_touch(&newest).is_some());
    }

    #[test]
    fn strict_offline_remote_preview_blocks_external_assets_even_on_trusted_project() {
        let store = InlineHtmlPreviewStore::default();
        let html = r#"<!doctype html><html><head></head><body><script src="https://cdn.example/app.js"></script><img src="images/chart.png"></body></html>"#;

        // Nested workspace HTML document under a trusted project stays strictly offline and gets `docs/` base href.
        let handle = store
            .register(
                "proj-trusted".to_owned(),
                Some("seat-1".to_owned()),
                html.to_owned(),
                false,
                true,
                Some("docs/nested/guide.html".to_owned()),
                true,
            )
            .unwrap();
        assert!(handle.has_external_urls);
        assert!(
            !handle.external_allowed,
            "strict_offline must not inherit trusted project external asset permission"
        );

        let entry = store.get_and_touch(&handle.preview_id).unwrap();
        let (rendered, http_csp) = render_remote_inline_preview_entry(
            &store,
            &Principal::Desktop,
            "https://companion.example",
            &entry,
            true,
            None,
            None,
            None,
        );
        assert!(
            !http_csp.split_whitespace().any(|tok| tok == "https:"),
            "strict_offline HTTP CSP must not allow external https: scheme source: {http_csp}"
        );
        assert!(
            !rendered.contains("script-src 'unsafe-inline' https: "),
            "strict_offline meta CSP must not allow external https: scripts"
        );
        assert!(
            rendered.contains(
                r#"<base href="https://companion.example/api/v1/artifact-frame/_ws/ws_"#
            ) && rendered.contains(r#"/docs/nested/">"#),
            "nested workspace preview should scope `<base href>` to document directory: {rendered}"
        );

        // Outside-workspace strict_offline HTML preview (`source_rel_path: None`) omits `<base href>`.
        let outside = store
            .register(
                "proj-trusted".to_owned(),
                None,
                html.to_owned(),
                true,
                true,
                None,
                true,
            )
            .unwrap();
        assert!(!outside.external_allowed);
        let outside_entry = store.get_and_touch(&outside.preview_id).unwrap();
        let (outside_html, outside_csp) = render_remote_inline_preview_entry(
            &store,
            &Principal::Desktop,
            "https://companion.example",
            &outside_entry,
            true,
            None,
            None,
            None,
        );
        assert!(!outside_csp.split_whitespace().any(|tok| tok == "https:"));
        assert!(!outside_html.contains("<base href="));

        // Normal chat inline embed (`strict_offline: false`) still inherits project trust.
        let chat_embed = store
            .register(
                "proj-trusted".to_owned(),
                None,
                html.to_owned(),
                false,
                false,
                None,
                true,
            )
            .unwrap();
        assert!(chat_embed.external_allowed);
        let chat_entry = store.get_and_touch(&chat_embed.preview_id).unwrap();
        let (_chat_html, chat_csp) = render_remote_inline_preview_entry(
            &store,
            &Principal::Desktop,
            "https://companion.example",
            &chat_entry,
            true,
            None,
            None,
            None,
        );
        assert!(chat_csp.split_whitespace().any(|tok| tok == "https:"));

        // Invalid traversal `source_rel_path` is rejected.
        let bad = store
            .register(
                "proj-trusted".to_owned(),
                None,
                "<p>ok</p>".to_owned(),
                false,
                true,
                Some("../outside.html".to_owned()),
                true,
            )
            .unwrap_err();
        assert_eq!(bad.to_wire_rejection().code, RejectionCode::InvalidInput);
    }
}
