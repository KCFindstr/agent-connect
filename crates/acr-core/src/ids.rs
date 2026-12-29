//! Canonical identifier, epoch, and safe-integer contracts shared across all crates.
//!
//! Integer width contract (P1-14):
//! All public numeric counters (`DaemonEpoch`, `ConnGen`, `PolicyRevision`,
//! `CatalogRevision`, `SafeInt`) are stored as signed 64-bit SQLite `INTEGER`
//! and bounded to `[0, MAX_SAFE_JS_INT]` (`2^53 - 1 = 9_007_199_254_740_991`)
//! so Rust, SQLite, and JavaScript `number` round-trip losslessly.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{CoreError, CoreResult, RejectionCode};

/// Exact frozen `acr_world` MCP tool allowlist shared between daemon manifest & ACP wire verifier (§6.2).
pub const FROZEN_WORLD_TOOL_NAMES: &[&str] = &[
    "world_get_self",
    "world_look",
    "world_list_agents",
    "world_speak",
    "world_emote",
    "world_move_to",
    "world_recent_events",
    "world_message_agent",
    "world_ask_user",
    "world_read_mailbox",
    "world_give_gift",
    "board_read",
    "board_list_tasks",
    "board_post",
    "board_create_task",
    "board_claim_task",
    "board_update_task",
    "board_pin_artifact",
    "board_list_artifacts",
    "board_read_artifact",
];

/// Returns whether `tool_name` is an exact member of the frozen `acr_world` MCP tool manifest.
pub fn is_frozen_world_tool(tool_name: &str) -> bool {
    FROZEN_WORLD_TOOL_NAMES.contains(&tool_name)
}

/// Tools the driver may approve on the verified application server. Server-side scope,
/// autonomy, collaboration and workspace checks still apply.
pub const PREAPPROVED_WORLD_TOOL_NAMES: &[&str] = &[
    "world_get_self",
    "world_look",
    "world_list_agents",
    "world_speak",
    "world_emote",
    "world_move_to",
    "world_recent_events",
    "board_read",
    "board_list_tasks",
    "board_post",
    "board_create_task",
    "board_claim_task",
    "board_update_task",
    "board_pin_artifact",
    "board_list_artifacts",
    "board_read_artifact",
    "world_message_agent",
    "world_ask_user",
    "world_read_mailbox",
    "world_give_gift",
];

/// Returns whether `tool_name` is one of the [`PREAPPROVED_WORLD_TOOL_NAMES`].
pub fn is_preapproved_world_tool(tool_name: &str) -> bool {
    PREAPPROVED_WORLD_TOOL_NAMES.contains(&tool_name)
}

/// Parameter value type contract shared between `acr_world` MCP manifest & ACP preapproval verifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorldToolArgKind {
    String,
    Bool,
    Integer,
    StringArray,
}

/// Canonical `(argument_name, type)` specification for every frozen `acr_world` MCP tool.
pub fn world_tool_arg_spec(tool_name: &str) -> &'static [(&'static str, WorldToolArgKind)] {
    use WorldToolArgKind::{Bool, Integer, String, StringArray};
    match tool_name {
        "world_get_self" => &[],
        "world_look" => &[("scope", String), ("radius", Integer)],
        "world_list_agents" => &[("scope", String)],
        "world_speak" => &[("text", String), ("emotion", String)],
        "world_emote" => &[("emote", String)],
        "world_move_to" => &[("target", String)],
        "world_recent_events" => &[
            ("scope", String),
            ("after_seq", Integer),
            ("before_seq", Integer),
            ("kind", String),
            ("seat_id", String),
            ("limit", Integer),
        ],
        "world_message_agent" => &[("to_seat_id", String), ("message", String), ("mode", String)],
        "world_ask_user" => &[
            ("question", String),
            ("options", StringArray),
            ("multi_select", Bool),
            ("allow_freeform", Bool),
        ],
        "world_read_mailbox" => &[
            ("unread_only", Bool),
            ("kind", String),
            ("limit", Integer),
            ("cursor", String),
            ("mark_read", Bool),
        ],
        "world_give_gift" => &[("to_seat_id", String), ("gift", String), ("note", String)],
        "board_read" => &[("cursor", Integer), ("limit", Integer)],
        "board_list_tasks" => &[("status", String), ("include_archived", Bool)],
        "board_post" => &[("message", String), ("mention_seat_ids", StringArray)],
        "board_create_task" => &[
            ("title", String),
            ("description_md", String),
            ("assigned_seat_id", String),
        ],
        "board_claim_task" => &[("task_id", String), ("expected_version", Integer)],
        "board_update_task" => &[
            ("task_id", String),
            ("status", String),
            ("title", String),
            ("description_md", String),
            ("assigned_seat_id", String),
            ("expected_version", Integer),
        ],
        "board_pin_artifact" => &[
            ("title", String),
            ("rel_path", String),
            ("content", String),
            ("content_base64", String),
            ("filename", String),
            ("mime_type", String),
            ("pin", Bool),
            ("artifact_id", String),
        ],
        "board_list_artifacts" => &[("limit", Integer)],
        "board_read_artifact" => &[
            ("artifact_id", String),
            ("version", Integer),
            ("start_line", Integer),
            ("end_line", Integer),
            ("max_bytes", Integer),
        ],
        _ => &[],
    }
}

/// Resolves the expected [`WorldToolArgKind`] for `arg_name` on `tool_name`, including legacy
/// camelCase/compat aliases accepted harmlessly at call time.
pub fn world_tool_accepted_arg_kind(tool_name: &str, arg_name: &str) -> Option<WorldToolArgKind> {
    if let Some((_, kind)) = world_tool_arg_spec(tool_name)
        .iter()
        .find(|(name, _)| *name == arg_name)
    {
        return Some(*kind);
    }
    match (tool_name, arg_name) {
        ("world_ask_user", "multiSelect" | "allowFreeform") => Some(WorldToolArgKind::Bool),
        ("world_look", "include_screenshot") => Some(WorldToolArgKind::Bool),
        ("world_message_agent" | "board_post", "root_id") => Some(WorldToolArgKind::String),
        _ => None,
    }
}

/// Validates a JSON arguments payload against the single-source `acr_world` tool contract.
pub fn validate_world_tool_arguments(tool_name: &str, arguments: Option<&serde_json::Value>) -> bool {
    let is_json_int = |v: &serde_json::Value| {
        v.as_i64().is_some()
            || v.as_f64().is_some_and(|f| {
                f.is_finite() && f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_992.0
            })
    };
    match arguments {
        None | Some(serde_json::Value::Null) => true,
        Some(serde_json::Value::Object(map)) => map.iter().all(|(key, value)| {
            let key = key.as_str();
            if matches!(key, "toolAction" | "toolSummary") {
                return value.is_null() || value.is_string();
            }
            let Some(kind) = world_tool_accepted_arg_kind(tool_name, key) else {
                return false;
            };
            if value.is_null() {
                return true;
            }
            match kind {
                WorldToolArgKind::String => value.is_string(),
                WorldToolArgKind::Bool => value.is_boolean(),
                WorldToolArgKind::Integer => is_json_int(value),
                WorldToolArgKind::StringArray => value
                    .as_array()
                    .is_some_and(|items| items.iter().all(serde_json::Value::is_string)),
            }
        }),
        Some(_) => false,
    }
}

/// Maximum exact integer representable in JavaScript IEEE-754 doubles (`2^53 - 1`).
pub const MAX_SAFE_JS_INT: i64 = 9_007_199_254_740_991;

pub type ProjectId = String;
pub type SeatId = String;
pub type PresetId = String;
pub type ObjectId = String;
pub type OperationId = String;
pub type ApprovalId = String;
pub type ConnectionId = String;
pub type RootCausalId = String;
pub type DeliveryId = String;
pub type TaskId = String;
pub type ArtifactId = String;
pub type GrantId = String;
pub type DeviceId = String;
pub type ClientRequestId = String;
pub type PrincipalId = String;

const SEAT_ID_ALPHABET: &[u8] = b"23456789abcdefghjkmnpqrstuvwxyz";

/// Generates an eight-character seat ID from uniformly sampled, unambiguous characters.
pub fn generate_short_seat_id() -> SeatId {
    let mut id = String::with_capacity(8);
    id.push_str("s-");
    let alphabet_len = SEAT_ID_ALPHABET.len();
    let sample_limit = 256 - 256 % alphabet_len;
    while id.len() < 8 {
        // The first six UUID bytes are fully random, ahead of the version and variant bits.
        for &byte in &Uuid::new_v4().as_bytes()[..6] {
            let sample = usize::from(byte);
            if sample < sample_limit {
                id.push(char::from(SEAT_ID_ALPHABET[sample % alphabet_len]));
                if id.len() == 8 {
                    break;
                }
            }
        }
    }
    id
}

/// Monotonic daemon boot epoch persisted in SQLite `daemon_meta` (`0..=MAX_SAFE_JS_INT`).
pub type DaemonEpoch = i64;

/// Monotonic transport connection generation per seat (`0..=MAX_SAFE_JS_INT`).
pub type ConnGen = i64;

/// Monotonic project/daemon policy revision checked at tool/command call time.
pub type PolicyRevision = i64;

/// Monotonic command catalog revision per seat session.
pub type CatalogRevision = i64;

/// Losslessly tagged vendor native request ID (preserves Codex int vs string JSON-RPC IDs, P0-3).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum NativeRequestId {
    Int { value: i64 },
    Str { value: String },
}

impl NativeRequestId {
    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::Int { .. } => "int",
            Self::Str { .. } => "str",
        }
    }

    pub fn canonical_value(&self) -> String {
        match self {
            Self::Int { value } => value.to_string(),
            Self::Str { value } => value.clone(),
        }
    }
}

/// Validates that a non-negative integer stays within exact JS/SQLite bounds.
pub fn validate_safe_non_negative(field: &str, value: i64) -> CoreResult<i64> {
    if !(0..=MAX_SAFE_JS_INT).contains(&value) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("{field} ({value}) is outside safe integer range [0, {MAX_SAFE_JS_INT}]"),
        ));
    }
    Ok(value)
}

/// Validates a single safe path-segment identifier (no `/`, `\`, `..`, `:`, or control chars, P1-9).
pub fn validate_single_component_id<'a>(field: &str, value: &'a str) -> CoreResult<&'a str> {
    if value.is_empty() || value.len() > 128 {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("{field} must be 1..=128 characters"),
        ));
    }
    if value == "." || value == ".." {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("{field} cannot be a relative path segment"),
        ));
    }
    let valid = value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if !valid {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("{field} contains disallowed path characters"),
        ));
    }
    Ok(value)
}

/// Redacted wrapper for secret strings (bootstrap nonces, API keys, auth tokens, P1-13).
#[derive(Clone, PartialEq, Eq)]
pub struct RedactedSecret(String);

impl RedactedSecret {
    pub fn new(secret: impl Into<String>) -> Self {
        Self(secret.into())
    }

    pub fn expose_secret(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for RedactedSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[REDACTED]")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_seat_ids_are_typable_and_vary() {
        let mut ids = std::collections::HashSet::new();
        for _ in 0..8 {
            let id = generate_short_seat_id();
            assert_eq!(id.len(), 8);
            let suffix = id.strip_prefix("s-").unwrap();
            assert!(suffix.bytes().all(|byte| SEAT_ID_ALPHABET.contains(&byte)));
            assert!(ids.insert(id));
        }
    }
}
