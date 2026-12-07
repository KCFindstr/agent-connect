//! Dedicated read-only Tauri custom protocol (`acr-artifact`) for rendering verified HTML
//! whiteboard artifacts inside a sandboxed iframe without weakening the main window's
//! `script-src 'self'` CSP.
//!
//! Security guarantees:
//! 1. Only serves `GET` requests originating from the privileged `main` webview.
//! 2. Reads verified bytes through `DaemonHandle::read_whiteboard_artifact` (preserving workspace
//!    containment, symlink/reparse rejection, size cap, and SHA-256 verification).
//! 3. Only serves valid UTF-8 HTML documents (rejects non-HTML MIME types and NUL bytes).
//! 4. Attaches an authoritative HTTP `Content-Security-Policy` blocking network fetches, forms,
//!    nested frames, plugins, and base-uri hijacking, while permitting self-contained inline
//!    scripts inside the iframe's opaque `sandbox="allow-scripts"` origin (no `allow-same-origin`,
//!    and Tauri IPC init scripts are main-frame-only).

use acr_core::ids::{validate_single_component_id, ProjectId};
use acr_daemon::DaemonHandle;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};

pub(crate) const ARTIFACT_PROTOCOL_SCHEME: &str = "acr-artifact";

/// Authoritative HTTP CSP for HTML artifacts served over `acr-artifact`.
pub(crate) const HTML_ARTIFACT_HTTP_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost http://localhost:1420 http://127.0.0.1:1420";

/// Defense-in-depth `<meta>` CSP matching `apps/web/src/features/shared/artifactPreview.tsx`.
const HTML_ARTIFACT_META_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'";

#[derive(Debug, Clone, PartialEq, Eq)]
struct ArtifactRequestParams {
    project_id: ProjectId,
    artifact_id: String,
    escape_token: Option<String>,
}

fn plain_response(status: StatusCode, body: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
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

fn validate_escape_token(raw: &str) -> Option<String> {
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

fn parse_artifact_uri(uri_str: &str) -> Option<ArtifactRequestParams> {
    let parsed = tauri::Url::parse(uri_str).ok()?;
    let raw_path = parsed.path().trim_start_matches('/');
    if raw_path.is_empty() {
        return None;
    }

    // `convertFileSrc("proj/art", "acr-artifact")` encodes `/` as `%2F`, while direct calls may
    // pass `/proj/art`. Support both and validate each single component strictly.
    let (project_raw, artifact_raw) = if let Some((left, right)) = raw_path.split_once('/') {
        if right.contains('/') {
            return None;
        }
        (percent_decode_utf8(left)?, percent_decode_utf8(right)?)
    } else {
        let decoded = percent_decode_utf8(raw_path)?;
        let (left, right) = decoded.split_once('/')?;
        if right.contains('/') {
            return None;
        }
        (left.to_owned(), right.to_owned())
    };

    validate_single_component_id("project_id", &project_raw).ok()?;
    validate_single_component_id("artifact_id", &artifact_raw).ok()?;

    let mut escape_token = None;
    for (key, value) in parsed.query_pairs() {
        if key == "escapeToken" {
            escape_token = Some(validate_escape_token(&value)?);
        }
    }

    Some(ArtifactRequestParams {
        project_id: project_raw,
        artifact_id: artifact_raw,
        escape_token,
    })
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
            match html[pos + 4..].find("-->") {
                Some(offset) => pos = pos + 4 + offset + 3,
                None => return bytes.len(),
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

fn build_head_injection(escape_token: Option<&str>) -> String {
    let mut injected = format!(
        r#"<meta http-equiv="Content-Security-Policy" content="{HTML_ARTIFACT_META_CSP}">"#
    );
    if let Some(token) = escape_token {
        injected.push_str(&format!(
            r#"<script>(function(){{window.addEventListener("keydown",function(e){{if(e.key==="Escape"&&!e.defaultPrevented&&!e.isComposing){{e.preventDefault();window.parent.postMessage({{type:"acr:artifact-escape",token:"{token}"}},"*");}}}},true);}})();</script>"#
        ));
    }
    injected
}

pub(crate) fn prepare_html_artifact_document(raw_html: &str, escape_token: Option<&str>) -> String {
    let clean = raw_html.strip_prefix('\u{FEFF}').unwrap_or(raw_html);
    let injected = build_head_injection(escape_token);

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
            return format!("{}{}{}", &clean[..after_head], injected, &clean[after_head..]);
        }
        return format!(
            "{}<head>{}</head>{}",
            &clean[..after_html],
            injected,
            &clean[after_html..]
        );
    }

    if let Some(after_head) = match_opening_tag_end(clean, pos, "head") {
        return format!("{}{}{}", &clean[..after_head], injected, &clean[after_head..]);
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

fn build_html_response(html: String) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, HTML_ARTIFACT_HTTP_CSP)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CACHE_CONTROL, "no-store")
        .body(html.into_bytes())
        .unwrap_or_else(|_| plain_response(StatusCode::INTERNAL_SERVER_ERROR, "response error"))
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
    let Some(params) = parse_artifact_uri(&uri_str) else {
        responder.respond(plain_response(StatusCode::BAD_REQUEST, "invalid artifact uri"));
        return;
    };

    let Some(daemon) = ctx.app_handle().try_state::<DaemonHandle>() else {
        responder.respond(plain_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "daemon unavailable",
        ));
        return;
    };
    let daemon = daemon.inner().clone();

    tauri::async_runtime::spawn(async move {
        let response = match daemon
            .read_whiteboard_artifact(&params.project_id, &params.artifact_id)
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
                            prepare_html_artifact_document(&text, params.escape_token.as_deref()),
                        ),
                        _ => plain_response(
                            StatusCode::UNSUPPORTED_MEDIA_TYPE,
                            "artifact is not valid UTF-8 HTML",
                        ),
                    }
                }
            }
            Err(_) => plain_response(StatusCode::NOT_FOUND, "artifact not found"),
        };
        responder.respond(response);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_both_encoded_and_segmented_artifact_uris() {
        let win = parse_artifact_uri(
            "http://acr-artifact.localhost/proj-1%2Fart-42?escapeToken=abc12345_XYZ",
        )
        .unwrap();
        assert_eq!(win.project_id.as_str(), "proj-1");
        assert_eq!(win.artifact_id, "art-42");
        assert_eq!(win.escape_token.as_deref(), Some("abc12345_XYZ"));

        let unix = parse_artifact_uri("acr-artifact://localhost/proj-2/art-99").unwrap();
        assert_eq!(unix.project_id.as_str(), "proj-2");
        assert_eq!(unix.artifact_id, "art-99");
        assert_eq!(unix.escape_token, None);

        for bad in [
            "http://acr-artifact.localhost/",
            "http://acr-artifact.localhost/only-one",
            "http://acr-artifact.localhost/proj-1/art-1/extra",
            "http://acr-artifact.localhost/..%2Fart-1",
            "http://acr-artifact.localhost/proj-1%2F..%2Fsecret",
            "http://acr-artifact.localhost/proj-1%2Fart-1?escapeToken=bad\"quote",
            "http://acr-artifact.localhost/proj-1%2Fart-1?escapeToken=short",
        ] {
            assert!(
                parse_artifact_uri(bad).is_none(),
                "expected URI rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn html_mime_and_document_preparation_preserve_doctype_and_escape_bridge() {
        assert!(is_html_mime("text/html"));
        assert!(is_html_mime("text/html; charset=utf-8"));
        assert!(is_html_mime("application/xhtml+xml"));
        assert!(!is_html_mime("text/plain"));
        assert!(!is_html_mime("image/png"));

        let raw = "<!doctype html><html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>";
        let without_escape = prepare_html_artifact_document(raw, None);
        assert!(without_escape.starts_with("<!doctype html>"));
        assert!(without_escape.contains("Content-Security-Policy"));
        assert!(!without_escape.contains("acr:artifact-escape"));

        let with_escape = prepare_html_artifact_document(raw, Some("tok_12345678"));
        assert!(with_escape.starts_with("<!doctype html>"));
        assert!(with_escape.contains("acr:artifact-escape"));
        assert!(with_escape.contains("tok_12345678"));
    }

    #[test]
    fn html_response_sets_strict_authoritative_csp_headers() {
        let resp = build_html_response("<!doctype html><p>ok</p>".to_owned());
        assert_eq!(resp.status(), StatusCode::OK);
        let csp = resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("default-src 'none'"));
        assert!(csp.contains("script-src 'unsafe-inline'"));
        assert!(csp.contains("connect-src 'none'"));
        assert!(csp.contains("frame-src 'none'"));
        assert!(csp.contains("frame-ancestors 'self'"));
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
                .get(header::REFERRER_POLICY)
                .unwrap()
                .to_str()
                .unwrap(),
            "no-referrer"
        );
    }
}
