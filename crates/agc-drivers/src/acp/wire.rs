//! Standard ACP v1 JSON-RPC 2.0 wire structs & Antigravity (`agy 1.5.15`) hardened
//! normalization engine (`P0.4`, `P0.5`, `P0.6`, `P0.7`, `P1.9`, `P1.10`).
//!
//! Incorporates production invariants from `pingdotgg/t3code` (`AntigravityAcpSupport.ts`,
//! `AntigravityAdapterV2.ts`, `AcpSessionRuntime.ts`) plus Sol R2/R3 security hardening:
//! - Never advertises `clientCapabilities.fs.writeTextFile: true`.
//! - Validates `protocolVersion == 1` and per-field merges camelCase + snake_case capabilities
//!   (failing closed on conflicting explicit booleans).
//! - Rejects `session/update` and `session/request_permission` frames whose `sessionId` does not
//!   match the bound session (`P0.5`).
//! - Enforces canonical worktree containment for `AutoWorkspace` `read`/`edit`/`search` calls,
//!   rejects `CommandLine` of ANY JSON type on `agc_world` MCP checks, and NEVER falls back to
//!   `allow_always` (`P0.5`).
//! - Validates live pending permission entries & offered `optionId` choices (`P0.4`), redacts
//!   tool inputs/outputs (`P0.7`), and assigns unique monotonic detached wake IDs (`P1.10`).

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

use agc_core::commands::{
    CommandArgSchema, CommandAvailability, CommandEntry, CommandExecClass, CommandSchedulingPolicy,
    CommandSource,
};
use agc_core::domain::{ApprovalMode, ChildAddressHandle, SubagentAction, SubagentInteractionTier};
use agc_core::ids::NativeRequestId;
use agc_core::ledgers::SessionContextMetrics;
use agc_core::redaction::{redact_json_map, redact_sensitive_text};
use agc_core::runtime::{
    ApprovalChoice, ApprovalRiskClass, OfferedApprovalChoice, SessionFence, ThreadScope,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::discovery::SemVer;
use crate::protocol::{
    ApprovalRequestPayload, DriverError, DriverEvent, DriverResult, EventOrigin, FencedDriverEvent,
    SubagentEvent, TurnOutcome,
};

/// Lossless JSON-RPC 2.0 ID (`Int` or `Str`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AcpRequestId {
    Int(i64),
    Str(String),
}

impl From<&AcpRequestId> for NativeRequestId {
    fn from(id: &AcpRequestId) -> Self {
        match id {
            AcpRequestId::Int(v) => NativeRequestId::Int { value: *v },
            AcpRequestId::Str(s) => NativeRequestId::Str { value: s.clone() },
        }
    }
}

impl From<&NativeRequestId> for AcpRequestId {
    fn from(id: &NativeRequestId) -> Self {
        match id {
            NativeRequestId::Int { value } => AcpRequestId::Int(*value),
            NativeRequestId::Str { value } => AcpRequestId::Str(value.clone()),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct AcpRequest<P: Serialize> {
    pub jsonrpc: &'static str,
    pub id: AcpRequestId,
    pub method: &'static str,
    pub params: P,
}

#[derive(Debug, Serialize)]
pub struct AcpNotification<P: Serialize> {
    pub jsonrpc: &'static str,
    pub method: &'static str,
    pub params: P,
}

#[derive(Debug, Serialize)]
pub struct AcpResponse<R: Serialize> {
    pub jsonrpc: &'static str,
    pub id: AcpRequestId,
    pub result: R,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AcpInboundFrame {
    pub jsonrpc: Option<String>,
    pub id: Option<AcpRequestId>,
    pub method: Option<String>,
    pub params: Option<Value>,
    pub result: Option<Value>,
    pub error: Option<AcpRpcError>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AcpRpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpInitializeResult {
    #[serde(default)]
    pub protocol_version: u32,
    pub agent_info: Option<AcpAgentInfo>,
    #[serde(default)]
    pub agent_capabilities: AcpAgentCapabilities,
    #[serde(default)]
    pub auth_methods: Vec<Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AcpAgentInfo {
    pub name: String,
    pub version: Option<String>,
}

/// Handles BOTH camelCase (`loadSession`, `sessionCapabilities`) and snake_case (`load_session`,
/// `session_capabilities`) appearing simultaneously in the SAME JSON object (`agy acp 1.5.15`, F5).
/// Per-field merging (`P1.9`) ensures a field set only in the snake_case object is never shadowed
/// by an empty camelCase object, and conflicting explicit booleans fail closed.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct AcpAgentCapabilities {
    #[serde(default, rename = "loadSession")]
    pub load_session_camel: Option<bool>,
    #[serde(default, rename = "load_session")]
    pub load_session_snake: Option<bool>,
    #[serde(default, rename = "promptCapabilities")]
    pub prompt_capabilities_camel: Option<Value>,
    #[serde(default, rename = "prompt_capabilities")]
    pub prompt_capabilities_snake: Option<Value>,
    #[serde(default, rename = "sessionCapabilities")]
    pub session_capabilities_camel: Option<AcpSessionCapabilities>,
    #[serde(default, rename = "session_capabilities")]
    pub session_capabilities_snake: Option<AcpSessionCapabilities>,
    #[serde(rename = "_meta")]
    pub meta: Option<Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct AcpSessionCapabilities {
    #[serde(default)]
    pub resume: Option<Value>,
    #[serde(default)]
    pub load: Option<Value>,
    #[serde(default)]
    pub close: Option<Value>,
    #[serde(default)]
    pub list: Option<Value>,
    #[serde(default, rename = "additionalDirectories")]
    pub additional_directories_camel: Option<Value>,
    #[serde(default, rename = "additional_directories")]
    pub additional_directories_snake: Option<Value>,
}

fn validate_typed_cap_flag(name: &str, val: Option<&Value>) -> DriverResult<Option<bool>> {
    match val {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(Value::Object(_)) => Ok(Some(true)),
        Some(other) => Err(DriverError::SchemaDrift {
            cli_version: "acp".to_string(),
            reason: format!(
                "invalid non-boolean/non-object ACP session capability `{name}`: {other}"
            ),
        }),
    }
}

fn check_nested_cap_conflict(
    name: &str,
    camel: Option<&Value>,
    snake: Option<&Value>,
) -> DriverResult<()> {
    let c = validate_typed_cap_flag(name, camel)?;
    let s = validate_typed_cap_flag(name, snake)?;
    if let (Some(cv), Some(sv)) = (c, s) {
        if cv != sv {
            return Err(DriverError::SchemaDrift {
                cli_version: "acp".to_string(),
                reason: format!(
                    "conflicting nested ACP capability `{name}`: camelCase={cv} vs snake_case={sv}"
                ),
            });
        }
    }
    Ok(())
}

impl AcpAgentCapabilities {
    /// Checks for conflicting explicit camelCase vs snake_case booleans AND nested session
    /// capability conflicts / untyped values (`P1.9`).
    pub fn validate_consistency(&self) -> DriverResult<()> {
        if let (Some(c), Some(s)) = (self.load_session_camel, self.load_session_snake) {
            if c != s {
                return Err(DriverError::SchemaDrift {
                    cli_version: "acp".to_string(),
                    reason: format!(
                        "conflicting ACP capabilities: loadSession={c} vs load_session={s}"
                    ),
                });
            }
        }
        let c = self.session_capabilities_camel.as_ref();
        let s = self.session_capabilities_snake.as_ref();
        check_nested_cap_conflict(
            "resume",
            c.and_then(|v| v.resume.as_ref()),
            s.and_then(|v| v.resume.as_ref()),
        )?;
        check_nested_cap_conflict(
            "load",
            c.and_then(|v| v.load.as_ref()),
            s.and_then(|v| v.load.as_ref()),
        )?;
        check_nested_cap_conflict(
            "close",
            c.and_then(|v| v.close.as_ref()),
            s.and_then(|v| v.close.as_ref()),
        )?;
        check_nested_cap_conflict(
            "list",
            c.and_then(|v| v.list.as_ref()),
            s.and_then(|v| v.list.as_ref()),
        )?;
        Ok(())
    }

    pub fn load_session(&self) -> bool {
        self.load_session_camel
            .or(self.load_session_snake)
            .unwrap_or(false)
    }

    /// Merges camelCase and snake_case `sessionCapabilities` objects per-capability (`P1.9`).
    pub fn merged_session_capabilities(&self) -> AcpSessionCapabilities {
        let c = self.session_capabilities_camel.as_ref();
        let s = self.session_capabilities_snake.as_ref();
        AcpSessionCapabilities {
            resume: c
                .and_then(|v| v.resume.clone())
                .or_else(|| s.and_then(|v| v.resume.clone())),
            load: c
                .and_then(|v| v.load.clone())
                .or_else(|| s.and_then(|v| v.load.clone())),
            close: c
                .and_then(|v| v.close.clone())
                .or_else(|| s.and_then(|v| v.close.clone())),
            list: c
                .and_then(|v| v.list.clone())
                .or_else(|| s.and_then(|v| v.list.clone())),
            additional_directories_camel: c
                .and_then(|v| v.additional_directories_camel.clone())
                .or_else(|| s.and_then(|v| v.additional_directories_camel.clone())),
            additional_directories_snake: c
                .and_then(|v| v.additional_directories_snake.clone())
                .or_else(|| s.and_then(|v| v.additional_directories_snake.clone())),
        }
    }
}

fn capability_flag_enabled(val: Option<&Value>) -> bool {
    matches!(val, Some(Value::Bool(true)) | Some(Value::Object(_)))
}

impl AcpInitializeResult {
    /// Validates ACP `protocolVersion == 1` and capability consistency (`P1.9`, `P0.7`).
    pub fn validate(&self) -> DriverResult<()> {
        // P0.7: Sanitize provider-controlled `agentInfo.version` into numeric `{major}.{minor}.{patch}`
        // or static `"unrecognized"` immediately so untrusted prerelease/banner text never leaks!
        let cli_ver = self
            .agent_info
            .as_ref()
            .and_then(|i| i.version.as_deref())
            .and_then(crate::discovery::SemVer::parse_from_banner)
            .map(|v| format!("{}.{}.{}", v.major, v.minor, v.patch))
            .unwrap_or_else(|| "unrecognized".to_string());
        if self.protocol_version != 1 {
            return Err(DriverError::SchemaDrift {
                cli_version: cli_ver,
                reason: format!(
                    "unsupported ACP protocolVersion {} (expected 1)",
                    self.protocol_version
                ),
            });
        }
        self.agent_capabilities.validate_consistency()?;
        Ok(())
    }

    pub fn supports_resume(&self) -> bool {
        let merged = self.agent_capabilities.merged_session_capabilities();
        capability_flag_enabled(merged.resume.as_ref())
    }

    pub fn supports_load(&self) -> bool {
        let merged = self.agent_capabilities.merged_session_capabilities();
        self.agent_capabilities.load_session() || capability_flag_enabled(merged.load.as_ref())
    }

    pub fn supports_close(&self) -> bool {
        let merged = self.agent_capabilities.merged_session_capabilities();
        capability_flag_enabled(merged.close.as_ref())
    }

    pub fn supports_agy_system_prompt_append(&self) -> bool {
        self.agent_capabilities
            .meta
            .as_ref()
            .and_then(|m| m.get("antigravity"))
            .and_then(|a| a.get("systemPrompt"))
            .and_then(|s| s.get("append"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }

    /// `agy acp >= 1.5.0` steers a running turn natively via a second `session/prompt`
    /// (`t3code` `AntigravityAcpSupport.ts:76-84`).
    pub fn supports_agy_prompt_steering(&self) -> bool {
        let Some(info) = &self.agent_info else {
            return false;
        };
        if !info.name.to_ascii_lowercase().contains("antigravity") {
            return false;
        }
        info.version
            .as_deref()
            .and_then(SemVer::parse_from_banner)
            .map(|v| v >= SemVer::new(1, 5, 0))
            .unwrap_or(false)
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionUpdateParams {
    pub session_id: String,
    pub update: AcpSessionUpdate,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "sessionUpdate", rename_all = "snake_case")]
pub enum AcpSessionUpdate {
    AgentMessageChunk {
        content: Value,
    },
    AgentThoughtChunk {
        content: Value,
    },
    ToolCall {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        title: Option<String>,
        kind: Option<String>,
        status: Option<String>,
        #[serde(rename = "rawInput")]
        raw_input: Option<Value>,
    },
    ToolCallUpdate {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        status: Option<String>,
        title: Option<String>,
        content: Option<Value>,
        #[serde(rename = "rawOutput")]
        raw_output: Option<Value>,
    },
    Plan {
        #[serde(default)]
        entries: Vec<Value>,
    },
    AvailableCommandsUpdate {
        #[serde(rename = "availableCommands", default)]
        available_commands: Vec<AcpAvailableCommand>,
    },
    UsageUpdate {
        used: Option<u64>,
        size: Option<u64>,
    },
    CurrentModeUpdate {
        #[serde(rename = "currentModeId")]
        current_mode_id: String,
    },
    ConfigOptionUpdate {
        #[serde(rename = "configOptions", default)]
        config_options: Vec<Value>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AcpAvailableCommand {
    pub name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpRequestPermissionParams {
    pub session_id: String,
    pub tool_call: Value,
    #[serde(default)]
    pub options: Vec<AcpPermissionOption>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

/// Immediate local policy disposition for an incoming `session/request_permission`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcpPermissionDisposition {
    /// Reply automatically with the selected `optionId` without interrupting the user.
    AutoSelect { option_id: String },
    /// Surface to the Guild Master in the unified `ApprovalQueue`.
    AskUser,
}

/// Tri-state classification of an ACP `agc_world` MCP permission prompt (`P0.5`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorldMcpClassification {
    /// Strictly verified `agc_world` MCP call with safe structured object input.
    Verified,
    /// Title claims `agc_world` / MCP tool, but payload is malformed or carries command keys;
    /// MUST NOT fall through to generic `read`/`edit`/`search` auto-approval!
    SpoofOrUnsafe,
    /// Unrelated non-world tool call.
    NotWorldMcp,
}

fn value_contains_shell_like_key(val: &Value, depth: usize) -> bool {
    if depth > 16 {
        return true; // Fail closed on pathologically deep JSON nesting (`P0.5`).
    }
    match val {
        Value::Object(map) => map.iter().any(|(key, v)| {
            matches!(
                key.to_ascii_lowercase().as_str(),
                "commandline"
                    | "command_line"
                    | "command"
                    | "cmd"
                    | "script"
                    | "argv"
                    | "shell"
                    | "exec"
            ) || value_contains_shell_like_key(v, depth + 1)
        }),
        Value::Array(items) => items
            .iter()
            .any(|v| value_contains_shell_like_key(v, depth + 1)),
        _ => false,
    }
}

/// Returns `true` if `tool_call.rawInput` contains ANY shell/command-execution field key at
/// ANY nesting depth (regardless of JSON value type or tool title, `P0.5`).
pub fn has_shell_like_input(tool_call: &Value) -> bool {
    let Some(raw) = tool_call.get("rawInput") else {
        return false;
    };
    value_contains_shell_like_key(raw, 0)
}

/// Classifies whether a `session/request_permission` targets our own `agc_world` MCP server
/// (`P0.5` — requires object `rawInput`, rejects shell/command keys of ANY JSON type, and
/// prevents rejected world titles from falling through to generic file auto-approval!).
pub fn classify_agc_world_mcp_permission(tool_call: &Value) -> WorldMcpClassification {
    let title = tool_call
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let claims_world = title.starts_with("MCP Tool ") || title.starts_with("Run mcp_agc_world_");

    let raw_obj = match tool_call.get("rawInput") {
        Some(Value::Object(obj)) => Some(obj),
        Some(_) => {
            return if claims_world {
                WorldMcpClassification::SpoofOrUnsafe
            } else {
                WorldMcpClassification::NotWorldMcp
            };
        }
        None => None,
    };

    if has_shell_like_input(tool_call) {
        return if claims_world {
            WorldMcpClassification::SpoofOrUnsafe
        } else {
            WorldMcpClassification::NotWorldMcp
        };
    }

    if let Some(rest) = title.strip_prefix("MCP Tool ") {
        let tool = rest.trim_end_matches('?');
        let Some(obj) = raw_obj else {
            return WorldMcpClassification::SpoofOrUnsafe;
        };
        let server_match = obj.get("ServerName").and_then(Value::as_str) == Some("agc_world");
        let tool_match = obj.get("ToolName").and_then(Value::as_str) == Some(tool);
        if server_match
            && tool_match
            && !tool.is_empty()
            && tool
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return WorldMcpClassification::Verified;
        }
        return WorldMcpClassification::SpoofOrUnsafe;
    }

    if let Some(rest) = title.strip_prefix("Run mcp_agc_world_") {
        let tool = rest.trim_end_matches('?');
        if raw_obj.is_some()
            && !tool.is_empty()
            && tool.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return WorldMcpClassification::Verified;
        }
        return WorldMcpClassification::SpoofOrUnsafe;
    }

    WorldMcpClassification::NotWorldMcp
}

/// Checks whether a `session/request_permission` strictly verifies as our `agc_world` MCP server.
pub fn is_agc_world_mcp_permission(tool_call: &Value) -> bool {
    classify_agc_world_mcp_permission(tool_call) == WorldMcpClassification::Verified
}

/// Extracts candidate filesystem paths referenced by an ACP `toolCall` (`P0.5`).
/// Returns `None` (fail closed -> `AskUser`) if ANY path-bearing field is malformed, non-string,
/// empty, or has ambiguous leading/trailing whitespace!
fn extract_tool_call_paths(tool_call: &Value) -> Option<Vec<String>> {
    let mut paths = Vec::new();
    let validate_raw_path = |p: &str| -> bool {
        !p.is_empty() && p == p.trim() && !p.contains('\0') && !p.chars().any(|c| c.is_control())
    };
    if let Some(locs_val) = tool_call.get("locations") {
        let locs = locs_val.as_array()?;
        for loc in locs {
            let p = loc.get("path")?.as_str()?;
            if !validate_raw_path(p) {
                return None;
            }
            paths.push(p.to_string());
        }
    }
    if let Some(raw_val) = tool_call.get("rawInput") {
        let raw = raw_val.as_object()?;
        for key in [
            "path",
            "filePath",
            "file_path",
            "targetFile",
            "target_file",
            "AbsolutePath",
            "TargetFile",
            "SearchPath",
            "DirectoryPath",
            "directory",
            "dir",
            "cwd",
        ] {
            if let Some(val) = raw.get(key) {
                let p = val.as_str()?;
                if !validate_raw_path(p) {
                    return None;
                }
                paths.push(p.to_string());
            }
        }
        for arr_key in ["paths", "files", "targetFiles", "filePaths"] {
            if let Some(val) = raw.get(arr_key) {
                let arr = val.as_array()?;
                for item in arr {
                    let p = item.as_str()?;
                    if !validate_raw_path(p) {
                        return None;
                    }
                    paths.push(p.to_string());
                }
            }
        }
    }
    Some(paths)
}

/// Verifies `candidate_raw` stays strictly inside `bound_worktree_root` with ZERO `..` traversal,
/// ZERO leading/trailing whitespace ambiguity (never `.trim()`s provider input!), ZERO ambiguous
/// Windows drive-relative/current-drive-rooted paths (`\foo`, `C:foo`), and ZERO symlink/reparse-point
/// traversal across EVERY walked component (`P0.5`).
///
/// Uses `symlink_metadata` (never `.exists()`) while walking every component from the canonical
/// worktree root downward so dangling symlinks and permission errors always fail closed!
pub fn is_path_contained_in_worktree(bound_worktree_root: &Path, candidate_raw: &str) -> bool {
    // P0.5: NEVER `.trim()` provider path inputs — on POSIX whitespace distinguishes filenames!
    // Reject empty, leading/trailing whitespace, NUL, or control characters outright.
    if candidate_raw.is_empty()
        || candidate_raw != candidate_raw.trim()
        || candidate_raw.contains('\0')
        || candidate_raw.chars().any(|c| c.is_control())
    {
        return false;
    }
    let Ok(canonical_root) = std::fs::canonicalize(bound_worktree_root) else {
        return false;
    };

    let candidate_path = Path::new(candidate_raw);
    if candidate_path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return false;
    }

    let rel_segments: Vec<std::ffi::OsString> = if candidate_path.is_absolute() {
        let root_stripped = canonical_root
            .to_str()
            .and_then(|s| s.strip_prefix(r"\\?\"))
            .map(PathBuf::from);
        let stripped = candidate_path
            .strip_prefix(&canonical_root)
            .ok()
            .or_else(|| {
                root_stripped
                    .as_ref()
                    .and_then(|rs| candidate_path.strip_prefix(rs).ok())
            });
        if let Some(rel) = stripped {
            rel.components()
                .filter_map(|c| match c {
                    Component::Normal(seg) => Some(seg.to_os_string()),
                    _ => None,
                })
                .collect()
        } else {
            // P0.5: Walk EVERY component of the ORIGINAL absolute path BEFORE canonicalizing
            // so a redirected/symlinked intermediate component on the original path can NEVER
            // slip past containment verification!
            let mut orig_cur = PathBuf::new();
            for comp in candidate_path.components() {
                orig_cur.push(comp);
                if matches!(comp, Component::Prefix(_) | Component::RootDir) {
                    continue;
                }
                let Ok(meta) = std::fs::symlink_metadata(&orig_cur) else {
                    return false;
                };
                if meta.file_type().is_symlink() {
                    return false;
                }
            }
            let Ok(canon_cand) = std::fs::canonicalize(candidate_path) else {
                return false;
            };
            let Ok(rel) = canon_cand.strip_prefix(&canonical_root) else {
                return false;
            };
            rel.components()
                .filter_map(|c| match c {
                    Component::Normal(seg) => Some(seg.to_os_string()),
                    _ => None,
                })
                .collect()
        }
    } else {
        // P0.5: Reject Windows drive-relative (`C:foo`) and current-drive-rooted (`\foo`, `/foo`)
        // paths which `Path::is_absolute()` classifies as non-absolute!
        if candidate_path
            .components()
            .any(|c| matches!(c, Component::Prefix(_) | Component::RootDir))
        {
            return false;
        }
        // Cross-platform defense-in-depth: reject leading slash/backslash or `X:` drive prefix.
        let bytes = candidate_raw.as_bytes();
        if bytes.starts_with(b"\\")
            || bytes.starts_with(b"/")
            || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
        {
            return false;
        }
        candidate_path
            .components()
            .filter_map(|c| match c {
                Component::Normal(seg) => Some(seg.to_os_string()),
                _ => None,
            })
            .collect()
    };

    let mut cur = canonical_root.clone();
    let mut seen_missing = false;
    for seg in rel_segments {
        cur.push(&seg);
        if seen_missing {
            continue;
        }
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return false;
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                seen_missing = true;
            }
            Err(_) => return false,
        }
    }
    cur.starts_with(&canonical_root)
}

/// Evaluates Guild per-seat `ApprovalMode` against an incoming ACP `session/request_permission`.
///
/// Security invariants (`P0.5`, `P0.6`):
/// - Rejects duplicate `option_id`s (falls back to `AskUser`).
/// - NEVER falls back to `allow_always` (auto-approval ONLY selects a unique `allow_once` option).
/// - Rejected/spoofed `agc_world` titles NEVER fall through to generic `read`/`edit`/`search`.
pub fn evaluate_acp_permission(
    mode: ApprovalMode,
    bound_worktree_root: Option<&Path>,
    params: &AcpRequestPermissionParams,
) -> AcpPermissionDisposition {
    let mut seen_opt_ids = std::collections::HashSet::new();
    for opt in &params.options {
        if opt.option_id.is_empty() || !seen_opt_ids.insert(opt.option_id.as_str()) {
            return AcpPermissionDisposition::AskUser;
        }
    }

    let allow_once_matches: Vec<&AcpPermissionOption> = params
        .options
        .iter()
        .filter(|o| o.kind == "allow_once")
        .collect();
    let unique_allow_once = if allow_once_matches.len() == 1 {
        Some(allow_once_matches[0].option_id.clone())
    } else {
        None
    };

    match mode {
        ApprovalMode::FullControl => {
            if let Some(opt_id) = unique_allow_once {
                return AcpPermissionDisposition::AutoSelect { option_id: opt_id };
            }
            AcpPermissionDisposition::AskUser
        }
        ApprovalMode::AutoWorkspace => {
            let Some(opt_id) = unique_allow_once else {
                return AcpPermissionDisposition::AskUser;
            };
            match classify_agc_world_mcp_permission(&params.tool_call) {
                WorldMcpClassification::Verified => {
                    return AcpPermissionDisposition::AutoSelect { option_id: opt_id };
                }
                WorldMcpClassification::SpoofOrUnsafe => {
                    return AcpPermissionDisposition::AskUser;
                }
                WorldMcpClassification::NotWorldMcp => {}
            }
            let kind = params
                .tool_call
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("");
            // P0.5: Never auto-approve ANY tool call carrying shell/command input keys!
            if !has_shell_like_input(&params.tool_call)
                && matches!(kind, "read" | "edit" | "search")
            {
                let Some(root) = bound_worktree_root else {
                    return AcpPermissionDisposition::AskUser;
                };
                let Some(paths) = extract_tool_call_paths(&params.tool_call) else {
                    return AcpPermissionDisposition::AskUser;
                };
                if !paths.is_empty() && paths.iter().all(|p| is_path_contained_in_worktree(root, p))
                {
                    return AcpPermissionDisposition::AutoSelect { option_id: opt_id };
                }
            }
            AcpPermissionDisposition::AskUser
        }
        ApprovalMode::Manual => AcpPermissionDisposition::AskUser,
    }
}

pub fn build_acp_permission_selected_reply(
    id: AcpRequestId,
    option_id: String,
) -> AcpResponse<Value> {
    AcpResponse {
        jsonrpc: "2.0",
        id,
        result: json!({
            "outcome": {
                "outcome": "selected",
                "optionId": option_id,
            }
        }),
    }
}

pub fn build_acp_permission_cancelled_reply(id: AcpRequestId) -> AcpResponse<Value> {
    AcpResponse {
        jsonrpc: "2.0",
        id,
        result: json!({
            "outcome": {
                "outcome": "cancelled",
            }
        }),
    }
}

/// Live tracked pending ACP permission request with expiry & lock-free revocation (`P0.4`).
#[derive(Debug, Clone)]
pub struct PendingAcpPermission {
    pub options: Vec<AcpPermissionOption>,
    pub expires_at: DateTime<Utc>,
    pub revoked: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub claimed: bool,
}

/// Validates and builds the ACP permission response against the live pending options (`P0.4`),
/// enforcing that an explicit `choice_id` agrees with the requested `ApprovalChoice` (including
/// rejecting contradictory or unknown `choice_id` on `Cancel`, `P0.4`, `P2.3`)!
pub fn resolve_acp_permission_option(
    pending: &PendingAcpPermission,
    choice_id: Option<&str>,
    choice: ApprovalChoice,
) -> DriverResult<Option<String>> {
    if choice == ApprovalChoice::Cancel {
        if let Some(explicit_id) = choice_id {
            let opt = pending
                .options
                .iter()
                .find(|o| o.option_id == explicit_id)
                .ok_or_else(|| {
                    DriverError::InvalidApprovalChoice(format!(
                        "choice_id `{explicit_id}` was not offered by ACP permission prompt"
                    ))
                })?;
            if opt.kind == "allow_once" || opt.kind == "allow_always" {
                return Err(DriverError::InvalidApprovalChoice(format!(
                    "choice_id `{explicit_id}` has allow kind `{}`, contradicting Cancel",
                    opt.kind
                )));
            }
        }
        return Ok(None);
    }
    let expected_kind = match choice {
        ApprovalChoice::AllowOnce => "allow_once",
        ApprovalChoice::AllowAlways => "allow_always",
        ApprovalChoice::RejectAlways => "reject_always",
        ApprovalChoice::RejectOnce => "reject_once",
        ApprovalChoice::Cancel => return Ok(None),
    };
    if let Some(explicit_id) = choice_id {
        let opt = pending
            .options
            .iter()
            .find(|o| o.option_id == explicit_id)
            .ok_or_else(|| {
                DriverError::InvalidApprovalChoice(format!(
                    "choice_id `{explicit_id}` was not offered by ACP permission prompt"
                ))
            })?;
        // P0.4: Reject contradictory `(choice_id, choice)` pairs (e.g. allow_once ID + RejectOnce)!
        if opt.kind != expected_kind {
            return Err(DriverError::InvalidApprovalChoice(format!(
                "choice_id `{explicit_id}` has kind `{}`, contradicting requested {:?}",
                opt.kind, choice
            )));
        }
        return Ok(Some(explicit_id.to_string()));
    }
    let matches: Vec<&AcpPermissionOption> = pending
        .options
        .iter()
        .filter(|o| o.kind == expected_kind)
        .collect();
    if matches.len() == 1 {
        Ok(Some(matches[0].option_id.clone()))
    } else if matches.is_empty() {
        Err(DriverError::InvalidApprovalChoice(format!(
            "ACP permission prompt did not offer kind `{expected_kind}`"
        )))
    } else {
        Err(DriverError::InvalidApprovalChoice(format!(
            "ambiguous ACP permission options for kind `{expected_kind}`; specify exact choice_id"
        )))
    }
}

/// Redacts secrets from an arbitrary JSON value before surfacing tool inputs/outputs (`P0.7`).
pub fn redact_json_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(redact_json_map(map)),
        Value::Array(items) => Value::Array(items.iter().map(redact_json_value).collect()),
        Value::String(s) => Value::String(redact_sensitive_text(s)),
        other => other.clone(),
    }
}

const MAX_PENDING_ACP_PERMISSIONS: usize = 256;
const MAX_SEEN_ACP_PERMISSION_IDS: usize = 1024;
const ACP_PERMISSION_TTL_SECS: i64 = 300;

/// Stateful per-session ACP normalizer shared between live `GenericAcpDriver` and M0 fixtures.
#[derive(Debug, Default)]
pub struct AcpNormalizerState {
    pub approval_mode: ApprovalMode,
    /// When `true`, a FullControl downgrade failed to settle old work: all auto-grants AND
    /// new turns remain fenced until a subsequent downgrade succeeds (`P0.6`).
    pub downgrade_fenced: bool,
    /// When `true`, `session/cancel` is actively awaiting lead turn settlement: ANY permission
    /// request arriving mid-cancel is cancelled immediately (never auto-granted, `P0.4`).
    pub cancel_in_progress: bool,
    /// Only Antigravity ACP terminates detached wakes on `usage_update` (`P1.10`).
    pub vendor_uses_usage_for_wake_completion: bool,
    pub bound_session_id: Option<String>,
    pub bound_worktree_root: Option<PathBuf>,
    pub active_turn_id: Option<String>,
    pub last_settled_turn: Option<(String, TurnOutcome)>,
    pub active_detached_wake_id: Option<String>,
    pub detached_wake_seq: u64,
    pub quarantining_load_replay: bool,
    pub last_replay_activity: Option<tokio::time::Instant>,
    pub pending_permissions: HashMap<NativeRequestId, PendingAcpPermission>,
    /// Bounded history of ALL seen permission IDs (including auto-approved IDs, `P0.4`, `P1.4`).
    pub seen_permission_ids: std::collections::VecDeque<NativeRequestId>,
}

impl AcpNormalizerState {
    /// Atomically revokes all pending permissions (flipping their lock-free revocation flags)
    /// and returns their native IDs so the caller can send `cancelled` replies (`P0.4`).
    pub fn revoke_all_pending_permissions(&mut self) -> Vec<NativeRequestId> {
        self.pending_permissions
            .drain()
            .map(|(k, p)| {
                p.revoked.store(true, std::sync::atomic::Ordering::Release);
                k
            })
            .collect()
    }
    fn record_seen_permission_id(&mut self, id: &NativeRequestId) -> bool {
        if self.pending_permissions.contains_key(id)
            || self.seen_permission_ids.iter().any(|s| s == id)
        {
            return false;
        }
        self.seen_permission_ids.push_back(id.clone());
        while self.seen_permission_ids.len() > MAX_SEEN_ACP_PERMISSION_IDS {
            self.seen_permission_ids.pop_front();
        }
        true
    }

    fn ensure_detached_wake_id(&mut self, session_id: &str) -> String {
        if let Some(existing) = &self.active_detached_wake_id {
            return existing.clone();
        }
        self.detached_wake_seq = self.detached_wake_seq.saturating_add(1);
        let id = format!("acp-wake-{session_id}-{}", self.detached_wake_seq);
        self.active_detached_wake_id = Some(id.clone());
        id
    }
}

/// Result of normalizing one inbound ACP notification or server request.
#[derive(Debug)]
pub struct AcpNormalizeOutput {
    pub events: Vec<(bool, FencedDriverEvent)>,
    pub immediate_replies: Vec<AcpResponse<Value>>,
}

pub fn normalize_acp_frame(
    fence: &SessionFence,
    state: &mut AcpNormalizerState,
    frame: &AcpInboundFrame,
) -> AcpNormalizeOutput {
    let mut out = AcpNormalizeOutput {
        events: Vec::new(),
        immediate_replies: Vec::new(),
    };
    let Some(method) = frame.method.as_deref() else {
        return out;
    };
    let params = frame.params.as_ref().unwrap_or(&Value::Null);
    let now = Utc::now();

    if method == "session/request_permission" {
        let Some(req_id) = &frame.id else {
            return out;
        };
        let Ok(parsed) = serde_json::from_value::<AcpRequestPermissionParams>(params.clone())
        else {
            return out;
        };

        // P0.5 + P1.9: Reject unbound, foreign-session, and load-replay permission prompts fail-closed!
        let Some(bound) = state.bound_session_id.as_deref() else {
            out.immediate_replies
                .push(build_acp_permission_cancelled_reply(req_id.clone()));
            return out;
        };
        if parsed.session_id != bound || state.quarantining_load_replay {
            out.immediate_replies
                .push(build_acp_permission_cancelled_reply(req_id.clone()));
            return out;
        }

        let native_id = NativeRequestId::from(req_id);
        // P0.5: Reject malformed or duplicate option IDs BEFORE recording or evaluating!
        let mut seen_opt_ids = std::collections::HashSet::new();
        let has_valid_options = !parsed.options.is_empty()
            && parsed
                .options
                .iter()
                .all(|o| !o.option_id.is_empty() && seen_opt_ids.insert(o.option_id.as_str()));
        if !has_valid_options {
            out.immediate_replies
                .push(build_acp_permission_cancelled_reply(req_id.clone()));
            return out;
        }

        // P0.4: Reject duplicate IDs across BOTH live pending and previously seen (including auto-approved) IDs!
        if !state.record_seen_permission_id(&native_id)
            || state.pending_permissions.len() >= MAX_PENDING_ACP_PERMISSIONS
        {
            out.immediate_replies
                .push(build_acp_permission_cancelled_reply(req_id.clone()));
            return out;
        }

        // P0.4: While `session/cancel` is awaiting lead settlement, cancel ANY arriving permission
        // request immediately so it can NEVER capture the bumped `turn_epoch` and auto-grant!
        if state.cancel_in_progress {
            out.immediate_replies
                .push(build_acp_permission_cancelled_reply(req_id.clone()));
            return out;
        }

        // P0.6: When a FullControl downgrade is fenced (failed to settle), suppress ALL auto-grants!
        let effective_mode = if state.downgrade_fenced {
            ApprovalMode::Manual
        } else {
            state.approval_mode
        };
        match evaluate_acp_permission(
            effective_mode,
            state.bound_worktree_root.as_deref(),
            &parsed,
        ) {
            AcpPermissionDisposition::AutoSelect { option_id } => {
                out.immediate_replies
                    .push(build_acp_permission_selected_reply(
                        req_id.clone(),
                        option_id,
                    ));
                return out;
            }
            AcpPermissionDisposition::AskUser => {}
        }

        let expires_at = now + chrono::Duration::seconds(ACP_PERMISSION_TTL_SECS);
        state.pending_permissions.insert(
            native_id.clone(),
            PendingAcpPermission {
                options: parsed.options.clone(),
                expires_at,
                revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                claimed: false,
            },
        );

        let offered_choices = parsed
            .options
            .iter()
            .map(|o| OfferedApprovalChoice {
                choice_id: o.option_id.clone(),
                normalized_choice: match o.kind.as_str() {
                    "allow_once" => ApprovalChoice::AllowOnce,
                    "allow_always" => ApprovalChoice::AllowAlways,
                    "reject_always" => ApprovalChoice::RejectAlways,
                    _ => ApprovalChoice::RejectOnce,
                },
                label: o.name.clone(),
            })
            .collect();

        let title = redact_sensitive_text(
            parsed
                .tool_call
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Approve ACP action"),
        );
        let redacted_tool_call = redact_json_value(&parsed.tool_call);
        let canonical_payload = serde_json::to_string_pretty(&redacted_tool_call)
            .unwrap_or_else(|_| redacted_tool_call.to_string());
        let item_id = parsed
            .tool_call
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(String::from);
        let (origin, turn_id) = if let Some(tid) = &state.active_turn_id {
            (EventOrigin::LiveTurn, Some(tid.clone()))
        } else {
            let wake_id = state.ensure_detached_wake_id(&parsed.session_id);
            (EventOrigin::AutonomousWake, Some(wake_id))
        };

        out.events.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::ApprovalRequested {
                    payload: ApprovalRequestPayload {
                        native_request_id: native_id,
                        child_id: None,
                        thread_id: Some(parsed.session_id),
                        turn_id,
                        item_id,
                        title,
                        canonical_payload,
                        cwd: state
                            .bound_worktree_root
                            .as_ref()
                            .map(|p| p.to_string_lossy().into_owned()),
                        risk_class: ApprovalRiskClass::Medium,
                        offered_choices,
                        expires_at: Some(expires_at),
                    },
                },
            },
        ));
        return out;
    }

    if method == "session/update" {
        let Ok(update_params) = serde_json::from_value::<AcpSessionUpdateParams>(params.clone())
        else {
            return out;
        };

        // P0.5: Ignore unbound or foreign-session `session/update` notifications!
        let Some(bound) = state.bound_session_id.as_deref() else {
            return out;
        };
        if update_params.session_id != bound {
            return out;
        }

        let origin = if state.quarantining_load_replay {
            EventOrigin::HistoryReplay
        } else if state.active_turn_id.is_some() {
            EventOrigin::LiveTurn
        } else {
            EventOrigin::AutonomousWake
        };

        match update_params.update {
            AcpSessionUpdate::AgentMessageChunk { content } => {
                if let Some(text) = content.get("text").and_then(Value::as_str) {
                    let turn_id = if let Some(tid) = &state.active_turn_id {
                        tid.clone()
                    } else if origin == EventOrigin::AutonomousWake {
                        state.ensure_detached_wake_id(&update_params.session_id)
                    } else {
                        format!("acp-replay-{}", update_params.session_id)
                    };
                    out.events.push((
                        false,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::AssistantDelta {
                                turn_id,
                                child_id: None,
                                text_delta: text.to_string(),
                            },
                        },
                    ));
                }
            }
            AcpSessionUpdate::ToolCall {
                tool_call_id,
                title,
                kind,
                raw_input,
                ..
            } => {
                let turn_id = if let Some(tid) = &state.active_turn_id {
                    tid.clone()
                } else if origin == EventOrigin::AutonomousWake {
                    // P1.10: Open detached wake tracking on tool-only wake work as well!
                    state.ensure_detached_wake_id(&update_params.session_id)
                } else {
                    format!("acp-replay-{}", update_params.session_id)
                };
                let tool_name = title.clone().or(kind).unwrap_or_else(|| "tool".to_string());
                let lower = tool_name.to_ascii_lowercase();
                if lower.contains("invoke_subagent") || lower.contains("subagent") {
                    out.events.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Child {
                                child_id: tool_call_id.clone(),
                                native_thread_id: None,
                            },
                            origin,
                            emitted_at: now,
                            event: DriverEvent::Subagent {
                                event: SubagentEvent::Spawned {
                                    child_id: tool_call_id.clone(),
                                    parent_child_id: None,
                                    nickname: title.unwrap_or_else(|| "ACP Subagent".to_string()),
                                    role_label: "subagent".to_string(),
                                    native_thread_id: None,
                                    address_handle: ChildAddressHandle::ParentRelayOnly {
                                        tool_use_id: tool_call_id.clone(),
                                    },
                                    interaction_tier: SubagentInteractionTier::SteerViaLead,
                                    supported_actions: vec![
                                        SubagentAction::ApproveOrAnswer,
                                        SubagentAction::Cancel,
                                        SubagentAction::SteerViaLead,
                                    ],
                                    depth: 1,
                                },
                            },
                        },
                    ));
                } else {
                    let redacted_input = raw_input
                        .as_ref()
                        .map(redact_json_value)
                        .unwrap_or(Value::Null);
                    out.events.push((
                        false,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::ToolStarted {
                                turn_id,
                                child_id: None,
                                tool_call_id,
                                tool_name,
                                input: redacted_input,
                            },
                        },
                    ));
                }
            }
            AcpSessionUpdate::ToolCallUpdate {
                tool_call_id,
                status,
                raw_output,
                ..
            } => {
                if let Some(st) = status.as_deref() {
                    if matches!(st, "completed" | "failed" | "cancelled") {
                        let turn_id = if let Some(tid) = &state.active_turn_id {
                            tid.clone()
                        } else if origin == EventOrigin::AutonomousWake {
                            state.ensure_detached_wake_id(&update_params.session_id)
                        } else {
                            format!("acp-replay-{}", update_params.session_id)
                        };
                        let redacted_out = raw_output
                            .as_ref()
                            .map(redact_json_value)
                            .map(|v| v.to_string());
                        out.events.push((
                            false,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin,
                                emitted_at: now,
                                event: DriverEvent::ToolCompleted {
                                    turn_id,
                                    child_id: None,
                                    tool_call_id,
                                    succeeded: st == "completed",
                                    output_summary: redacted_out,
                                },
                            },
                        ));
                    }
                }
            }
            AcpSessionUpdate::AvailableCommandsUpdate { available_commands } => {
                let entries = available_commands
                    .into_iter()
                    .map(|c| {
                        let clean = c.name.trim_start_matches('/').to_string();
                        CommandEntry {
                            command_id: format!("acp:{clean}"),
                            display_name: format!("/{clean}"),
                            native_spelling: format!("/{clean}"),
                            description: if c.description.is_empty() {
                                None
                            } else {
                                Some(c.description)
                            },
                            source: CommandSource::Acp,
                            exec_class: CommandExecClass::Passthrough,
                            availability: CommandAvailability::Available,
                            arg_hint: None,
                            arg_schema: CommandArgSchema::None,
                            has_shell_pre_exec: false,
                            unverified: false,
                            scheduling_policy: CommandSchedulingPolicy::QueueOnTurnSlot,
                        }
                    })
                    .collect();
                out.events.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: now,
                        event: DriverEvent::CommandCatalogDiscovered { entries },
                    },
                ));
            }
            AcpSessionUpdate::UsageUpdate { used, size } => {
                if let (Some(u), Some(s)) = (used, size) {
                    if s > 0 {
                        let used_i64 = i64::try_from(u).unwrap_or(i64::MAX);
                        let size_i64 = i64::try_from(s).unwrap_or(i64::MAX);
                        out.events.push((
                            false,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin,
                                emitted_at: now,
                                event: DriverEvent::ContextMetricsUpdated {
                                    metrics: SessionContextMetrics {
                                        seat_id: fence.seat_id.clone(),
                                        harness_session_id: update_params.session_id.clone(),
                                        daemon_epoch: fence.daemon_epoch,
                                        conn_gen: fence.conn_gen,
                                        context_tokens_used: used_i64,
                                        context_window_limit: size_i64,
                                        fill_ratio: (u as f64 / s as f64).clamp(0.0, 1.0),
                                        updated_at: now,
                                    },
                                },
                            },
                        ));
                    }
                }
                // Per t3code AntigravityAdapterV2.ts:249: Antigravity detached background wakes
                // have no open `session/prompt` response and terminate cleanly on `usage_update`.
                // Qualify strictly to providers that use this contract (`P1.10`).
                if state.vendor_uses_usage_for_wake_completion && state.active_turn_id.is_none() {
                    if let Some(wake_id) = state.active_detached_wake_id.take() {
                        out.events.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin: EventOrigin::AutonomousWake,
                                emitted_at: now,
                                event: DriverEvent::TurnTerminal {
                                    turn_id: wake_id,
                                    outcome: TurnOutcome::Completed,
                                },
                            },
                        ));
                    }
                }
            }
            AcpSessionUpdate::AgentThoughtChunk { .. }
            | AcpSessionUpdate::Plan { .. }
            | AcpSessionUpdate::CurrentModeUpdate { .. }
            | AcpSessionUpdate::ConfigOptionUpdate { .. }
            | AcpSessionUpdate::Unknown => {}
        }
    }

    out
}
