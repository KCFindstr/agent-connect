//! Shared HTML artifact sanitization, external URL detection, and state-machine `<head>`
//! injection used identically by the Tauri desktop custom protocol (`acr-artifact://`) and the
//! Remote PC (`companion:desktop`) `/api/v1/artifact-frame/*` server.

use crate::ids::validate_single_component_id;

/// Maximum UTF-8 byte length of a single inline HTML preview entry (4 MiB): a self-contained report
/// with embedded images or a bundled chart library still renders.
pub const MAX_INLINE_HTML_BYTES: usize = 4 * 1024 * 1024;

/// Longest workspace-relative source path a preview keeps; the byte limits above only count its HTML.
const MAX_SOURCE_REL_PATH_BYTES: usize = 4096;

/// Total HTML bytes an inline preview store holds before it drops the least recently used entries (32 MiB).
pub const MAX_INLINE_HTML_TOTAL_BYTES: usize = 32 * 1024 * 1024;

/// Height reporter script injected into chat-embedded inline HTML previews.
pub const ARTIFACT_HEIGHT_REPORTER_JS: &str =
    include_str!("../../../apps/web/src/features/shared/artifactHeightReporter.js");

/// Validated query options for chat-embedded inline HTML preview iframes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InlineHtmlFrameOptions {
    pub height_token: String,
    pub color: String,
    pub color_scheme: String,
    pub font_family: String,
    pub font_size: String,
    pub font_weight: String,
    pub line_height: String,
}

/// Validates an opaque per-frame postMessage correlation token (`8..=64` ASCII `[A-Za-z0-9_-]`).
pub fn validate_frame_token(raw: &str) -> Option<String> {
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

/// Validates a bounded CSS property value against an allowlist of safe bytes.
pub fn safe_css_value(raw: &str, max_len: usize, allowed: impl Fn(u8) -> bool) -> Option<String> {
    (!raw.is_empty() && raw.len() <= max_len && raw.bytes().all(allowed)).then(|| raw.to_owned())
}

/// Builds validated [`InlineHtmlFrameOptions`] from raw untrusted query parameters.
#[allow(clippy::too_many_arguments)]
pub fn sanitize_inline_frame_options(
    height_token: Option<&str>,
    color: Option<&str>,
    color_scheme: Option<&str>,
    font_family: Option<&str>,
    font_size: Option<&str>,
    font_weight: Option<&str>,
    line_height: Option<&str>,
) -> Option<InlineHtmlFrameOptions> {
    let height_token = validate_frame_token(height_token?)?;
    let color = color
        .and_then(|v| {
            safe_css_value(v, 128, |b| {
                b.is_ascii_alphanumeric() || b" #.,%()+/-".contains(&b)
            })
        })
        .unwrap_or_else(|| "CanvasText".to_owned());
    let color_scheme = match color_scheme {
        Some("dark") => "dark".to_owned(),
        _ => "light".to_owned(),
    };
    let font_family = font_family
        .and_then(|v| {
            safe_css_value(v, 256, |b| {
                b.is_ascii_alphanumeric() || b" ,\"'-".contains(&b)
            })
        })
        .unwrap_or_else(|| "system-ui".to_owned());
    let size_char = |b: u8| b.is_ascii_digit() || b".px".contains(&b);
    let weight_char = |b: u8| b.is_ascii_digit() || b == b'.';
    let font_size = font_size
        .and_then(|v| safe_css_value(v, 24, size_char))
        .unwrap_or_else(|| "13px".to_owned());
    let font_weight = font_weight
        .and_then(|v| safe_css_value(v, 12, weight_char))
        .unwrap_or_else(|| "400".to_owned());
    let line_height = line_height
        .and_then(|v| safe_css_value(v, 24, size_char))
        .unwrap_or_else(|| "1.45".to_owned());
    Some(InlineHtmlFrameOptions {
        height_token,
        color,
        color_scheme,
        font_family,
        font_size,
        font_weight,
        line_height,
    })
}

/// Validates a single relative path segment for workspace subresource serving.
pub fn validate_workspace_rel_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && !seg.contains('/')
        && !seg.contains('\\')
        && !seg.contains('\0')
        && !seg.contains(':')
}

/// Validates a server-minted `_ws` scope token (`ws_<single_component>`).
pub fn is_valid_ws_scope_token(token: &str) -> bool {
    token.starts_with("ws_") && validate_single_component_id("scope_token", token).is_ok()
}

/// Percent-encodes a single URI path segment per RFC 3986 unreserved characters.
pub fn encode_uri_segment(segment: &str) -> String {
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

/// Validates and normalizes a workspace-relative source file path (forward slashes, optional
/// leading `./`, no empty/`.`/`..`/`:`/NUL segments).
pub fn normalize_workspace_source_rel_path(source_rel_path: &str) -> Option<String> {
    if source_rel_path.len() > MAX_SOURCE_REL_PATH_BYTES {
        return None;
    }
    let normalized = source_rel_path.replace('\\', "/");
    let raw_parts: Vec<&str> = normalized.split('/').collect();
    if raw_parts.is_empty() {
        return None;
    }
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
    if clean_parts.is_empty() {
        return None;
    }
    Some(clean_parts.join("/"))
}

/// Builds a percent-encoded `<base href>` URL pointing to `<ws_prefix>/<scope_token>/[parent_dirs/]`.
pub fn build_scoped_base_href(
    ws_prefix: &str,
    scope_token: &str,
    source_rel_path: Option<&str>,
) -> Option<String> {
    if !is_valid_ws_scope_token(scope_token) {
        return None;
    }
    let prefix = ws_prefix.trim_end_matches('/');
    let mut href = format!("{prefix}/{}/", encode_uri_segment(scope_token));
    if let Some(rel_path) = source_rel_path {
        let normalized = normalize_workspace_source_rel_path(rel_path)?;
        let clean_parts: Vec<&str> = normalized.split('/').collect();
        if clean_parts.len() > 1 {
            for dir in &clean_parts[..clean_parts.len() - 1] {
                href.push_str(&encode_uri_segment(dir));
                href.push('/');
            }
        }
    }
    Some(href)
}

/// Returns whether a MIME type represents an HTML/XHTML document.
pub fn is_html_mime(raw_mime: &str) -> bool {
    let normalized = raw_mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    normalized == "text/html" || normalized == "application/xhtml+xml"
}

/// Conservatively detects external `https://`, `http://`, or protocol-relative resource URLs in
/// HTML so untrusted projects can offer the 1-click "Load external HTTPS assets" chip.
/// Standard W3C XML namespace URIs (e.g. `http://www.w3.org/2000/svg`) are ignored because
/// browsers never perform network requests for namespace identifiers.
pub fn detect_external_urls(html: &str) -> bool {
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
    meta_csp: &str,
    base_href: Option<&str>,
    escape_token: Option<&str>,
    ready_token: Option<&str>,
    inline: Option<&InlineHtmlFrameOptions>,
) -> String {
    let mut injected =
        format!(r#"<meta http-equiv="Content-Security-Policy" content="{meta_csp}">"#);
    if let Some(token) = ready_token {
        injected.push_str(&format!(
            r#"<script>window.parent.postMessage({{type:"acr:artifact-ready",token:"{token}"}},"*");</script>"#
        ));
    }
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
        injected.push_str(&format!(
            "<meta name=\"color-scheme\" content=\"{color_scheme}\">\
             <style>:where(html,body){{margin:0;padding:0;height:auto;color-scheme:{color_scheme};background:transparent;\
             color:{color};font-family:{font_family};font-size:{font_size};font-weight:{font_weight};line-height:{line_height};-webkit-font-smoothing:antialiased;overflow-wrap:anywhere;}}\
             :where(html){{overflow-y:auto;}}:where(body){{display:flow-root;}}:where(p){{margin:0;}}</style>\
             <script data-height-token=\"{height_token}\">{ARTIFACT_HEIGHT_REPORTER_JS}</script>"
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

/// Injects defense-in-depth `<meta>` CSP, optional inline typography/height bridge, `<base href>`,
/// and Escape-key bridge as the first elements inside `<head>` using a comment/quote-aware state
/// machine (never fooled by `<head>` substrings inside comments, strings, or scripts). With a
/// `ready_token` the page tells its host that it started, which a frame that failed to load cannot do.
pub fn prepare_html_artifact_document(
    raw_html: &str,
    meta_csp: &str,
    base_href: Option<&str>,
    escape_token: Option<&str>,
    ready_token: Option<&str>,
    inline: Option<&InlineHtmlFrameOptions>,
) -> String {
    let clean = raw_html.strip_prefix('\u{FEFF}').unwrap_or(raw_html);
    let injected = build_head_injection(meta_csp, base_href, escape_token, ready_token, inline);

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn head_injection_ignores_commented_head_and_attribute_gt() {
        let html = "<!-- <head><base href='https://evil.example/'> -->\n<!DOCTYPE html>\n<html data-x=\"a>b\"><head data-y=\"c>d\"><base href=\"https://evil.example/\"></head><body>ok</body></html>";
        let out = prepare_html_artifact_document(
            html,
            "default-src 'none'",
            Some("https://host.example/api/v1/artifact-frame/_ws/ws_123/"),
            None,
            None,
            None,
        );
        let injected_idx = out
            .find("<base href=\"https://host.example/api/v1/artifact-frame/_ws/ws_123/\">")
            .expect("injected base");
        let real_head_end = out.find("<head data-y=\"c>d\">").unwrap() + "<head data-y=\"c>d\">".len();
        let evil_base_idx = out.rfind("<base href=\"https://evil.example/\">").unwrap();
        assert!(injected_idx >= real_head_end && injected_idx < evil_base_idx);
        assert!(!out.contains("acr:artifact-ready"));
    }

    #[test]
    fn ready_token_reports_before_the_page_runs() {
        let out = prepare_html_artifact_document(
            "<html><head><script>own()</script></head></html>",
            "default-src 'none'",
            None,
            None,
            Some("tok_ready123"),
            None,
        );
        let ready = out
            .find(r#"{type:"acr:artifact-ready",token:"tok_ready123"}"#)
            .expect("ready report");
        assert!(ready < out.find("own()").unwrap());
    }

    #[test]
    fn source_rel_path_length_is_bounded() {
        let segment = "a".repeat(99);
        let long = vec![segment.as_str(); 40].join("/");
        assert_eq!(
            normalize_workspace_source_rel_path(&long).as_deref(),
            Some(long.as_str())
        );
        assert!(normalize_workspace_source_rel_path(&format!("{long}/{long}")).is_none());
    }
}
