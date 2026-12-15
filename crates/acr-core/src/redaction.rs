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

/// Redacts common API key / Bearer token / `KEY=VALUE` / URL-credential / `ACR_*` patterns
/// before persistence or logging (P1-13).
pub fn redact_sensitive_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_was_auth_scheme = false;
    for token in input.split_inclusive(char::is_whitespace) {
        let trimmed = token.trim_end();
        let trailing = &token[trimmed.len()..];
        if trimmed.is_empty() {
            out.push_str(token);
            continue;
        }
        let clean_word = trimmed.trim_matches(TOKEN_EDGE_CHARS);
        if prev_was_auth_scheme && clean_word.len() >= 8 {
            out.push_str("[REDACTED]");
            out.push_str(trailing);
            prev_was_auth_scheme = false;
            continue;
        }
        prev_was_auth_scheme = clean_word.eq_ignore_ascii_case("bearer")
            || clean_word.eq_ignore_ascii_case("basic");
        if let Some(redacted_kv) = redact_kv_or_url_token(trimmed) {
            out.push_str(&redacted_kv);
            out.push_str(trailing);
        } else if looks_like_secret_token(trimmed) {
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
        || lower.contains("x-api-key")
        || lower.contains("authorization")
        || lower.contains("credential")
        || lower.contains("private_key")
        || lower.contains("access_key")
        || lower.contains("secret_key")
        || lower.contains("cookie")
        || lower.contains("bearer")
        || lower.contains("session_id")
        || lower.contains("nonce")
        || lower == "jwt"
        || lower.ends_with("_jwt")
        || lower.starts_with("jwt_")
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
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "AKIA",
    "ASIA",
    "xoxb-",
    "xoxp-",
    "xoxs-",
    "xoxa-",
    "eyJ",
    "acr-usr-",
    "acr-dev-",
    "acr-nonce-",
    "acr_session=",
    "csrf-",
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

fn redact_kv_or_url_token(token: &str) -> Option<String> {
    let trimmed = token.trim_matches(TOKEN_EDGE_CHARS);
    // Redact embedded `scheme://user:pass@host` credentials.
    if let Some(scheme_pos) = trimmed.find("://") {
        let after_scheme = &trimmed[scheme_pos + 3..];
        let authority_end = after_scheme
            .find(['/', '?', '#'])
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];
        if let Some(at_pos) = authority.rfind('@') {
            if authority[..at_pos].contains(':') {
                let prefix_len = token.find(trimmed).unwrap_or(0) + scheme_pos + 3;
                let suffix_start = prefix_len + at_pos;
                let mut rebuilt = String::with_capacity(token.len());
                rebuilt.push_str(&token[..prefix_len]);
                rebuilt.push_str("[REDACTED]");
                rebuilt.push_str(&token[suffix_start..]);
                return Some(rebuilt);
            }
        }
    }
    // Redact `KEY=VALUE` / `Cookie: acr_session=...` assignments.
    if let Some((key, val)) = trimmed.split_once('=') {
        let val_clean = val.trim_matches(TOKEN_EDGE_CHARS);
        if !val_clean.is_empty()
            && val_clean != "[REDACTED]"
            && (is_sensitive_key(key)
                || key.eq_ignore_ascii_case("acr_session")
                || looks_like_secret_token(val_clean))
        {
            if key.starts_with("ACR_") {
                return Some("[REDACTED]".to_string());
            }
            return Some(format!("{key}=[REDACTED]"));
        }
    }
    None
}

fn looks_like_jwt(clean: &str) -> bool {
    if !clean.starts_with("eyJ") || clean.len() < 30 {
        return false;
    }
    let mut parts = clean.split('.');
    let (Some(a), Some(b), Some(c), None) = (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let valid_b64url = |s: &str| {
        s.len() >= 8
            && s.bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_' | b'='))
    };
    valid_b64url(a) && valid_b64url(b) && valid_b64url(c)
}

fn looks_like_secret_token(token: &str) -> bool {
    let clean = token.trim_matches(TOKEN_EDGE_CHARS);
    if clean.starts_with("sk-") && clean.len() >= 16 {
        return true;
    }
    if clean.starts_with("AIza") && clean.len() >= 20 {
        return true;
    }
    if clean.starts_with("ghp_")
        || clean.starts_with("gho_")
        || clean.starts_with("ghu_")
        || clean.starts_with("ghs_")
        || clean.starts_with("ghr_")
        || clean.starts_with("github_pat_")
        || clean.starts_with("xoxb-")
        || clean.starts_with("xoxp-")
        || clean.starts_with("xoxs-")
        || clean.starts_with("xoxa-")
    {
        return true;
    }
    if (clean.starts_with("AKIA") || clean.starts_with("ASIA"))
        && clean.len() >= 16
        && clean.len() <= 24
        && clean.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    {
        return true;
    }
    if (clean.starts_with("acr-usr-")
        || clean.starts_with("acr-dev-")
        || clean.starts_with("acr-nonce-")
        || clean.starts_with("csrf-"))
        && clean.len() >= 12
    {
        return true;
    }
    if clean.starts_with("acr_session=")
        || clean.starts_with("ACR_AGENT_TOKEN=")
        || clean.starts_with("ACR_MCP_BOOTSTRAP_NONCE=")
        || clean.starts_with("ACR_BOOTSTRAP_NONCE=")
    {
        return true;
    }
    if looks_like_jwt(clean) {
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_extended_credentials_kv_bearer_jwt_and_url_passwords() {
        let sample = "Authorization: Bearer abcdef1234567890 OPENAI_API_KEY=my-secret-val \
            https://alice:s3cr3t@git.example.com/repo.git github_pat_1234567890abcdef \
            AKIAIOSFODNN7EXAMPLE xoxb-12345-67890 acr-usr-9988776655 \
            eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature12345";
        let redacted = redact_sensitive_text(sample);
        for leaked in [
            "abcdef1234567890",
            "my-secret-val",
            "s3cr3t",
            "github_pat_1234567890abcdef",
            "AKIAIOSFODNN7EXAMPLE",
            "xoxb-12345-67890",
            "acr-usr-9988776655",
            "signature12345",
        ] {
            assert!(
                !redacted.contains(leaked),
                "expected `{leaked}` to be redacted in: {redacted}"
            );
        }
        assert!(redacted.contains("https://[REDACTED]@git.example.com/repo.git"));
        assert!(redacted.contains("OPENAI_API_KEY=[REDACTED]"));
    }
}
