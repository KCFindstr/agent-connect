//! Secret redaction and untrusted-text sanitization helpers (P1-13, G5).

use serde_json::{Map, Value};

/// Returns true if `c` is a Unicode bidirectional override/isolate control character
/// commonly abused in trojan-source / prompt-injection payloads (G5).
pub fn is_bidi_override(c: char) -> bool {
    matches!(
        c,
        '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{200E}' | '\u{200F}' | '\u{061C}'
    )
}

/// Strips Unicode bidirectional override characters from untrusted display/repo strings (G5).
pub fn strip_bidi_overrides(input: &str) -> String {
    input.chars().filter(|&c| !is_bidi_override(c)).collect()
}

/// Wraps untrusted repository, whiteboard, or inter-agent text as attributed data so a leading
/// `/guild:`, `!rm`, or fake `control_response` JSON can never be interpreted as a command (G5).
pub fn wrap_attributed_data(source_kind: &str, source_label: &str, raw: &str) -> String {
    let cleaned = strip_bidi_overrides(raw);
    let safe_kind = strip_bidi_overrides(source_kind).replace(['<', '>', '"'], "");
    let safe_label = strip_bidi_overrides(source_label).replace(['<', '>', '"'], "");
    format!(
        "<attributed_data source=\"{safe_kind}\" label=\"{safe_label}\" executable=\"false\">\n{cleaned}\n</attributed_data>"
    )
}

/// Redacts common API key / Bearer token / `ACR_*` credential patterns before persistence or logging (P1-13).
pub fn redact_sensitive_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for token in input.split_inclusive(char::is_whitespace) {
        let trimmed = token.trim_end();
        let trailing = &token[trimmed.len()..];
        if looks_like_secret_token(trimmed) {
            out.push_str("[REDACTED]");
            out.push_str(trailing);
        } else {
            out.push_str(token);
        }
    }
    out
}

/// Returns true when a JSON/object key name indicates secret material that must be redacted.
pub fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("passphrase")
        || lower.contains("api_key")
        || lower.contains("apikey")
        || lower.contains("authorization")
        || lower.contains("credential")
        || lower.contains("private_key")
        || lower.contains("nonce")
}

/// Recursively redacts sensitive keys & token-like string values in a JSON object map.
pub fn redact_json_map(map: &Map<String, Value>) -> Map<String, Value> {
    let mut redacted = Map::with_capacity(map.len());
    for (k, v) in map {
        if is_sensitive_key(k) {
            redacted.insert(k.clone(), Value::String("[REDACTED]".to_string()));
        } else {
            redacted.insert(k.clone(), redact_json_value(v));
        }
    }
    redacted
}

/// Recursively redacts sensitive keys & token-like string values in any JSON value.
pub fn redact_json_value(v: &Value) -> Value {
    match v {
        Value::String(s) => Value::String(redact_sensitive_text(s)),
        Value::Array(arr) => Value::Array(arr.iter().map(redact_json_value).collect()),
        Value::Object(obj) => Value::Object(redact_json_map(obj)),
        other => other.clone(),
    }
}

const TOKEN_EDGE_CHARS: &[char] = &['"', '\'', ',', ';', '(', ')', '{', '}', '[', ']', '<', '>'];

const SECRET_PREFIXES: &[&str] = &[
    "sk-",
    "AIza",
    "ghp_",
    "gho_",
    "ACR_AGENT_TOKEN=",
    "ACR_MCP_BOOTSTRAP_NONCE=",
    "ACR_BOOTSTRAP_NONCE=",
];

/// Returns true when a trailing non-whitespace fragment could still grow into a redacted secret
/// token as more streaming deltas arrive (or was cut short mid-secret).
pub fn could_be_secret_token_prefix(token: &str) -> bool {
    let cleaned = strip_bidi_overrides(token);
    let clean = cleaned.trim_start_matches(TOKEN_EDGE_CHARS);
    if clean.is_empty() {
        return false;
    }
    SECRET_PREFIXES
        .iter()
        .any(|prefix| prefix.starts_with(clean) || clean.starts_with(prefix))
}

fn looks_like_secret_token(token: &str) -> bool {
    let clean = token.trim_matches(TOKEN_EDGE_CHARS);
    if clean.starts_with("sk-") && clean.len() >= 16 {
        return true;
    }
    if clean.starts_with("AIza") && clean.len() >= 20 {
        return true;
    }
    if clean.starts_with("ghp_") || clean.starts_with("gho_") {
        return true;
    }
    if clean.starts_with("ACR_AGENT_TOKEN=")
        || clean.starts_with("ACR_MCP_BOOTSTRAP_NONCE=")
        || clean.starts_with("ACR_BOOTSTRAP_NONCE=")
    {
        return true;
    }
    false
}
