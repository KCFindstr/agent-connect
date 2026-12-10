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
//!   rejects `CommandLine` of ANY JSON type on `acr_world` MCP checks, and NEVER falls back to
//!   `allow_always` (`P0.5`).
//! - Validates live pending permission entries & offered `optionId` choices (`P0.4`), redacts
//!   tool inputs/outputs (`P0.7`), and assigns unique monotonic detached wake IDs (`P1.10`).

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

use acr_core::domain::{ApprovalMode, ChildAddressHandle, SubagentAction, SubagentInteractionTier};
use acr_core::ids::NativeRequestId;
use acr_core::ledgers::SessionContextMetrics;
use acr_core::redaction::{redact_json_map, redact_sensitive_text};
use acr_core::runtime::{ApprovalChoice, OfferedApprovalChoice, SessionFence, ThreadScope};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::discovery::SemVer;
use crate::protocol::{
    ApprovalRequestPayload, DriverError, DriverEvent, DriverResult, EventOrigin, FencedDriverEvent,
    SubagentEvent, TurnOutcome,
};

pub use super::antigravity::PendingAcpFileEdit;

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
    pub fork: Option<Value>,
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
            "fork",
            c.and_then(|v| v.fork.as_ref()),
            s.and_then(|v| v.fork.as_ref()),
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
            fork: c
                .and_then(|v| v.fork.clone())
                .or_else(|| s.and_then(|v| v.fork.clone())),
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

    pub fn supports_fork(&self) -> bool {
        let merged = self.agent_capabilities.merged_session_capabilities();
        capability_flag_enabled(merged.fork.as_ref())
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

    pub fn prompt_capability(&self, key: &str) -> bool {
        let caps = &self.agent_capabilities;
        let flags = [
            &caps.prompt_capabilities_camel,
            &caps.prompt_capabilities_snake,
        ]
        .into_iter()
        .filter_map(|entry| entry.as_ref()?.get(key)?.as_bool())
        .collect::<Vec<_>>();
        !flags.is_empty() && flags.into_iter().all(|enabled| enabled)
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
        #[serde(default)]
        locations: Option<Value>,
        content: Option<Value>,
    },
    ToolCallUpdate {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        status: Option<String>,
        title: Option<String>,
        #[serde(default)]
        locations: Option<Value>,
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
    #[serde(default)]
    pub input: Option<Value>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default, rename = "userInvocable")]
    pub user_invocable: Option<bool>,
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

/// Tri-state classification of an ACP `acr_world` MCP permission prompt (`P0.5`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorldMcpClassification {
    /// Strictly verified `acr_world` MCP call with safe structured object input.
    Verified,
    /// Title claims `acr_world` / MCP tool, but payload is malformed or carries command keys;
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

/// Classifies whether a `session/request_permission` targets our own `acr_world` MCP server
/// (`P0.5`, requires object `rawInput`, rejects shell/command keys of ANY JSON type, and
/// prevents rejected world titles from falling through to generic file auto-approval!).
pub fn classify_acr_world_mcp_permission(tool_call: &Value) -> WorldMcpClassification {
    let title = tool_call
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let claims_world = title.starts_with("MCP Tool ") || title.starts_with("Run mcp_acr_world_");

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
        let server_match = obj.get("ServerName").and_then(Value::as_str) == Some("acr_world");
        let tool_match = obj.get("ToolName").and_then(Value::as_str) == Some(tool);
        if server_match && tool_match && acr_core::ids::is_frozen_world_tool(tool) {
            return WorldMcpClassification::Verified;
        }
        return WorldMcpClassification::SpoofOrUnsafe;
    }

    if let Some(rest) = title.strip_prefix("Run mcp_acr_world_") {
        let tool = rest.trim_end_matches('?');
        if raw_obj.is_some() && acr_core::ids::is_frozen_world_tool(tool) {
            return WorldMcpClassification::Verified;
        }
        return WorldMcpClassification::SpoofOrUnsafe;
    }

    WorldMcpClassification::NotWorldMcp
}

/// Checks whether a `session/request_permission` strictly verifies as our `acr_world` MCP server.
pub fn is_acr_world_mcp_permission(tool_call: &Value) -> bool {
    classify_acr_world_mcp_permission(tool_call) == WorldMcpClassification::Verified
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
            "FilePath",
            "SourcePath",
            "DestinationPath",
            "sourcePath",
            "destinationPath",
            "source_path",
            "destination_path",
            "oldPath",
            "newPath",
            "from",
            "to",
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
    // P0.5: NEVER `.trim()` provider path inputs, on POSIX whitespace distinguishes filenames!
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

pub fn acp_permission_is_question(call: &Value) -> bool {
    let question_kind = |kind| {
        matches!(
            kind,
            "question" | "ask_user" | "askUser" | "elicitation" | "AskUserQuestion"
        )
    };
    call.get("kind")
        .and_then(Value::as_str)
        .is_some_and(question_kind)
        || call
            .get("toolName")
            .and_then(Value::as_str)
            .is_some_and(question_kind)
        || (!is_acr_world_mcp_permission(call)
            && (call
                .pointer("/rawInput/questions")
                .and_then(Value::as_array)
                .is_some()
                || call
                    .pointer("/rawInput/question")
                    .and_then(Value::as_str)
                    .is_some()))
}

/// Evaluates Guild per-seat `ApprovalMode` against an incoming ACP `session/request_permission`.
///
/// Security invariants (`P0.5`, `P0.6`):
/// - Rejects duplicate `option_id`s (falls back to `AskUser`).
/// - NEVER falls back to `allow_always` (auto-approval ONLY selects a unique `allow_once` option).
/// - Rejected/spoofed `acr_world` titles NEVER fall through to generic `read`/`edit`/`search`.
fn protected_agent_config(path: &str) -> bool {
    let windows = cfg!(windows);
    let mut parts = Vec::new();
    for segment in path.split(|ch| ch == '/' || (windows && ch == '\\')) {
        let segment = if windows {
            segment
                .split(':')
                .next()
                .unwrap_or_default()
                .trim_end_matches(' ')
        } else {
            segment
        };
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => {
                let name = if windows {
                    segment.trim_end_matches([' ', '.'])
                } else {
                    segment
                };
                if !name.is_empty() {
                    parts.push(name);
                }
            }
        }
    }

    let mut git = false;
    for part in parts {
        let segment = part.to_ascii_lowercase();
        if (git && segment == "hooks")
            || matches!(
                segment.as_str(),
                ".codex" | ".claude" | ".agents" | ".gemini" | ".mcp.json" | "mcp_config.json"
            )
            || windows && is_windows_short_name(&segment)
        {
            return true;
        }
        git = segment == ".git";
    }
    false
}

fn is_windows_short_name(segment: &str) -> bool {
    let (stem, extension) = segment.split_once('.').unwrap_or((segment, ""));
    stem.chars().count() <= 8
        && extension.chars().count() <= 3
        && !extension.contains('.')
        && stem.rsplit_once('~').is_some_and(|(name, number)| {
            !name.is_empty() && !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())
        })
}

pub fn evaluate_acp_permission(
    mode: ApprovalMode,
    bound_worktree_root: Option<&Path>,
    params: &AcpRequestPermissionParams,
) -> AcpPermissionDisposition {
    if acp_permission_is_question(&params.tool_call) {
        return AcpPermissionDisposition::AskUser;
    }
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
            match classify_acr_world_mcp_permission(&params.tool_call) {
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
                && matches!(
                    kind,
                    "read" | "edit" | "search" | "delete" | "move" | "rename"
                )
            {
                let Some(root) = bound_worktree_root else {
                    return AcpPermissionDisposition::AskUser;
                };
                let Some(paths) = extract_tool_call_paths(&params.tool_call) else {
                    return AcpPermissionDisposition::AskUser;
                };
                if matches!(kind, "delete" | "move" | "rename")
                    || kind == "edit" && paths.iter().any(|path| protected_agent_config(path))
                {
                    return AcpPermissionDisposition::AskUser;
                }
                if !paths.is_empty() && paths.iter().all(|p| is_path_contained_in_worktree(root, p))
                {
                    return AcpPermissionDisposition::AutoSelect { option_id: opt_id };
                }
            }
            AcpPermissionDisposition::AskUser
        }
        ApprovalMode::Manual | ApprovalMode::Smart => AcpPermissionDisposition::AskUser,
    }
}

fn targets_preapproved_world_tool(call: &Value) -> bool {
    let title = call
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    title
        .strip_prefix("MCP Tool ")
        .or_else(|| title.strip_prefix("Run mcp_acr_world_"))
        .is_some_and(|name| acr_core::ids::is_preapproved_world_tool(name.trim_end_matches('?')))
}

/// The one-time option for an exact, verified application tool call.
pub fn preapproved_world_option(params: &AcpRequestPermissionParams) -> Option<String> {
    let mut ids = std::collections::HashSet::new();
    if params
        .options
        .iter()
        .any(|option| option.option_id.is_empty() || !ids.insert(option.option_id.as_str()))
        || !is_acr_world_mcp_permission(&params.tool_call)
    {
        return None;
    }
    let title = params
        .tool_call
        .get("title")
        .and_then(Value::as_str)?
        .trim();
    let raw = params
        .tool_call
        .get("rawInput")
        .and_then(Value::as_object)?;
    let (tool, arguments) = if let Some(rest) = title.strip_prefix("MCP Tool ") {
        if raw.keys().any(|key| {
            !matches!(
                key.as_str(),
                "ServerName" | "ToolName" | "Arguments" | "toolAction" | "toolSummary"
            )
        }) {
            return None;
        }
        (rest.trim_end_matches('?'), raw.get("Arguments"))
    } else {
        let rest = title.strip_prefix("Run mcp_acr_world_")?;
        (rest.trim_end_matches('?'), params.tool_call.get("rawInput"))
    };
    if !acr_core::ids::is_preapproved_world_tool(tool) {
        return None;
    }
    let known: &[&str] = match tool {
        "world_speak" => &["text", "emotion"],
        "world_emote" => &["emote"],
        "world_move_to" => &["target"],
        "world_look" => &["include_screenshot", "scope"],
        "world_list_agents" => &["scope"],
        "world_recent_events" => &["scope", "after_seq", "limit"],
        "board_read" => &["cursor"],
        "board_list_tasks" => &["status", "include_archived"],
        "board_post" => &["message", "mention_seat_ids", "root_id"],
        "board_create_task" => &["title", "description_md", "assigned_seat_id"],
        "board_claim_task" => &["task_id", "expected_version"],
        "board_update_task" => &[
            "task_id",
            "status",
            "title",
            "description_md",
            "assigned_seat_id",
            "expected_version",
        ],
        "board_pin_artifact" => &["title", "rel_path", "content", "filename", "mime_type"],
        "board_list_artifacts" => &["limit"],
        "board_read_artifact" => &["artifact_id", "start_line", "end_line", "max_bytes"],
        "world_message_agent" => &["to_seat_id", "message", "mode", "root_id"],
        "world_ask_user" => &["question", "options", "multiSelect", "allowFreeform"],
        _ => &[],
    };
    let fits = match arguments {
        None | Some(Value::Null) => true,
        Some(Value::Object(arguments)) => arguments.iter().all(|(key, value)| {
            let key = key.as_str();
            match key {
                "toolAction" | "toolSummary" => value.is_string(),
                _ if !known.contains(&key) => false,
                "include_screenshot" | "include_archived" | "multiSelect" | "allowFreeform" => {
                    value.is_boolean()
                }
                "cursor" | "expected_version" | "after_seq" | "limit" | "start_line"
                | "end_line" | "max_bytes" => value.as_i64().is_some(),
                "mention_seat_ids" | "options" => value
                    .as_array()
                    .is_some_and(|items| items.iter().all(Value::is_string)),
                _ => value.is_string(),
            }
        }),
        Some(_) => false,
    };
    if !fits {
        return None;
    }
    let mut once = params
        .options
        .iter()
        .filter(|option| option.kind == "allow_once");
    match (once.next(), once.next()) {
        (Some(option), None) => Some(option.option_id.clone()),
        _ => None,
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

/// Live tracked pending ACP permission request with lock-free revocation (`P0.4`).
#[derive(Debug, Clone)]
pub struct PendingAcpPermission {
    pub options: Vec<AcpPermissionOption>,
    pub is_question: bool,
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

pub(crate) fn acp_config_model(options: &[Value]) -> Option<String> {
    let option = options.iter().find(|option| {
        option.get("category").and_then(Value::as_str) == Some("model")
            || option.get("id").and_then(Value::as_str) == Some("model")
    })?;
    crate::health::model_field(option.get("currentValue"), 160)
}

pub(crate) fn acp_reported_model(result: &Value) -> Option<String> {
    crate::health::model_field(
        result
            .get("currentModelId")
            .or_else(|| result.get("models")?.get("currentModelId")),
        160,
    )
    .or_else(|| acp_config_model(result.get("configOptions")?.as_array()?))
}

pub(crate) fn acp_prompt_usage(
    fence: &SessionFence,
    turn_id: &str,
    rpc_id: &AcpRequestId,
    requested_model: String,
    actual_model: Option<String>,
    result: &Value,
    observed_at: chrono::DateTime<Utc>,
) -> Option<acr_core::ledgers::UsageSample> {
    let usage = result.get("usage")?.as_object()?;
    let tokens = |field| usage.get(field).and_then(Value::as_i64).unwrap_or(0).max(0);
    let source_frame_id = format!("acp-prompt-g{}-{rpc_id:?}", fence.conn_gen);
    Some(acr_core::ledgers::UsageSample {
        id: format!("{}:{source_frame_id}", fence.seat_id),
        seat_id: fence.seat_id.clone(),
        harness: acr_core::domain::HarnessKind::Acp,
        model_slug: requested_model,
        actual_model,
        harness_turn_id: turn_id.to_owned(),
        child_id: None,
        child_key: String::new(),
        source_frame_id,
        accounting_mode: acr_core::ledgers::UsageAccountingMode::Delta,
        input_tokens: tokens("inputTokens"),
        output_tokens: tokens("outputTokens"),
        cache_read_tokens: tokens("cachedReadTokens"),
        cache_write_tokens: tokens("cachedWriteTokens"),
        estimated_cost_usd: None,
        cost_source: acr_core::ledgers::UsageCostSource::None,
        is_cumulative: false,
        observed_at,
    })
}

const MAX_PENDING_ACP_PERMISSIONS: usize = 256;
const MAX_SEEN_ACP_PERMISSION_IDS: usize = 1024;

#[derive(Debug, Clone)]
pub struct PendingAcpBgTool {
    pub tool_kind: AcpBgToolKind,
}

#[derive(Debug, Clone)]
pub enum AcpBgToolKind {
    Schedule {
        kind: acr_core::runtime::BackgroundTaskKind,
        title: String,
        schedule: Option<String>,
    },
    Command {
        title: String,
        is_daemon: bool,
    },
    Kill {
        task_id: String,
    },
}

/// Stateful per-session ACP normalizer shared between live `GenericAcpDriver` and M0 fixtures.
#[derive(Debug, Default)]
pub struct AcpNormalizerState {
    pub approval_mode: ApprovalMode,
    pub review_plan_supported: bool,
    pub review_plan_active: bool,
    pub pending_file_diffs: HashMap<String, Value>,
    pub pending_file_edits: HashMap<String, PendingAcpFileEdit>,
    pub pending_bg_tools: HashMap<String, PendingAcpBgTool>,
    pub active_bg_tasks: HashMap<String, acr_core::runtime::BackgroundTaskKind>,
    pub suppressed_tool_call_ids: std::collections::HashSet<String>,
    pub is_antigravity: bool,
    pub trusted_commands: bool,
    pub native_commands: std::collections::HashSet<String>,
    /// When `true`, a FullControl downgrade failed to settle old work: all auto-grants AND
    /// new turns remain fenced until a subsequent downgrade succeeds (`P0.6`).
    pub downgrade_fenced: bool,
    /// When `true`, `session/cancel` is actively awaiting lead turn settlement: ANY permission
    /// request arriving mid-cancel is cancelled immediately (never auto-granted, `P0.4`).
    pub cancel_in_progress: bool,
    /// Only Antigravity ACP terminates detached wakes on `usage_update` (`P1.10`).
    pub vendor_uses_usage_for_wake_completion: bool,
    pub bound_session_id: Option<String>,
    pub actual_model: Option<String>,
    pub requested_model: String,
    pub bound_worktree_root: Option<PathBuf>,
    pub active_turn_id: Option<String>,
    pub last_settled_turn: Option<(String, TurnOutcome)>,
    pub active_detached_wake_id: Option<String>,
    pub detached_wake_seq: u64,
    pub quarantining_load_replay: bool,
    pub last_replay_activity: Option<tokio::time::Instant>,
    /// Set when this session was opened with the app's own, verified `acr_world` server.
    pub world_server_offered: bool,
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

    if method == "$/cancelRequest" && frame.id.is_none() {
        if let Some(id) = params
            .get("id")
            .and_then(|id| serde_json::from_value::<AcpRequestId>(id.clone()).ok())
        {
            let native_request_id = NativeRequestId::from(&id);
            if let Some(pending) = state.pending_permissions.remove(&native_request_id) {
                pending
                    .revoked
                    .store(true, std::sync::atomic::Ordering::Release);
                out.events.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: now,
                        event: DriverEvent::ApprovalResolvedExternally { native_request_id },
                    },
                ));
            }
        }
        return out;
    }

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
        let is_question = acp_permission_is_question(&parsed.tool_call);
        let disposition = if state.downgrade_fenced || state.review_plan_active || is_question {
            AcpPermissionDisposition::AskUser
        } else {
            match preapproved_world_option(&parsed) {
                Some(option_id) if state.world_server_offered => {
                    AcpPermissionDisposition::AutoSelect { option_id }
                }
                _ if targets_preapproved_world_tool(&parsed.tool_call) => {
                    AcpPermissionDisposition::AskUser
                }
                _ => evaluate_acp_permission(
                    state.approval_mode,
                    state.bound_worktree_root.as_deref(),
                    &parsed,
                ),
            }
        };
        match disposition {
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

        state.pending_permissions.insert(
            native_id.clone(),
            PendingAcpPermission {
                options: parsed.options.clone(),
                is_question,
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

        let title = if is_question {
            redact_sensitive_text(
                parsed
                    .tool_call
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("Approve ACP action"),
            )
        } else {
            super::antigravity::format_acp_permission_title(&parsed.tool_call)
        };
        let risk_class = super::antigravity::classify_acp_permission_risk(&parsed.tool_call);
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

        if is_question {
            let question = acr_core::runtime::InteractiveQuestion {
                question_id: "question".into(),
                prompt: title.clone(),
                options: parsed
                    .options
                    .iter()
                    .map(|option| acr_core::runtime::InteractiveQuestionOption {
                        id: option.option_id.clone(),
                        label: redact_sensitive_text(&option.name),
                        description: None,
                    })
                    .collect(),
                multi_select: false,
                allow_freeform: false,
                is_secret: false,
            };
            out.events.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin,
                    emitted_at: now,
                    event: DriverEvent::UserInputRequested {
                        payload: crate::protocol::UserInputRequestPayload {
                            native_request_id: native_id,
                            child_id: None,
                            thread_id: Some(parsed.session_id),
                            turn_id,
                            title,
                            questions: vec![question],
                            deadline_at: None,
                        },
                    },
                },
            ));
            return out;
        }

        out.events.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::ApprovalRequested {
                    payload: ApprovalRequestPayload {
                        plan: None,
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
                        risk_class,
                        offered_choices,
                        expires_at: None,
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
                                item_id: None,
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
                locations,
                status,
                content,
            } => {
                let turn_id = if let Some(tid) = &state.active_turn_id {
                    tid.clone()
                } else if origin == EventOrigin::AutonomousWake {
                    // P1.10: Open detached wake tracking on tool-only wake work as well!
                    state.ensure_detached_wake_id(&update_params.session_id)
                } else {
                    format!("acp-replay-{}", update_params.session_id)
                };
                if state.is_antigravity
                    && super::antigravity::is_antigravity_update_steps(
                        title.as_deref(),
                        kind.as_deref(),
                    )
                {
                    if origin == EventOrigin::LiveTurn {
                        if let Some(items) =
                            super::antigravity::extract_antigravity_task_list(raw_input.as_ref())
                        {
                            out.events.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Lead,
                                    origin,
                                    emitted_at: now,
                                    event: DriverEvent::TaskListUpdated {
                                        turn_id,
                                        source_label: "Antigravity".into(),
                                        items,
                                    },
                                },
                            ));
                        }
                    }
                    if status.as_deref() != Some("completed")
                        && state.suppressed_tool_call_ids.len() < 256
                    {
                        state.suppressed_tool_call_ids.insert(tool_call_id);
                    }
                    return out;
                }
                if status.as_deref() == Some("completed") {
                    let emitted = acp_file_edits(
                        fence,
                        &turn_id,
                        origin,
                        now,
                        content.as_ref(),
                        &mut out.events,
                    );
                    if emitted == 0 && state.is_antigravity {
                        if let Some(pending_edit) = super::antigravity::build_pending_file_edit(
                            title.as_deref(),
                            kind.as_deref(),
                            raw_input.as_ref(),
                            locations.as_ref(),
                            None,
                            0,
                        ) {
                            super::antigravity::emit_fallback_file_edit(
                                fence,
                                &turn_id,
                                origin,
                                now,
                                None,
                                pending_edit,
                                &mut out.events,
                            );
                        }
                    }
                } else {
                    if let Some(content) = content.filter(acp_has_diff) {
                        if state.pending_file_diffs.len() < 16 {
                            state
                                .pending_file_diffs
                                .insert(tool_call_id.clone(), content);
                        }
                    }
                    if state.is_antigravity {
                        if let Some(pending_edit) = super::antigravity::build_pending_file_edit(
                            title.as_deref(),
                            kind.as_deref(),
                            raw_input.as_ref(),
                            locations.as_ref(),
                            state.bound_worktree_root.as_deref(),
                            state.pending_file_edits.len(),
                        ) {
                            state
                                .pending_file_edits
                                .insert(tool_call_id.clone(), pending_edit);
                        }
                    }
                }
                let tool_name = title
                    .clone()
                    .or_else(|| kind.clone())
                    .unwrap_or_else(|| "tool".to_string());
                let lower = tool_name.to_ascii_lowercase();
                if let Some(bg_tool) = detect_acp_bg_tool(&lower, raw_input.as_ref()) {
                    if status.as_deref() == Some("completed") {
                        if let Some(ev) = finish_acp_bg_tool(
                            &mut state.active_bg_tasks,
                            &tool_call_id,
                            bg_tool,
                            None,
                        ) {
                            out.events.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Lead,
                                    origin,
                                    emitted_at: now,
                                    event: ev,
                                },
                            ));
                        }
                    } else if state.pending_bg_tools.len() < 32 {
                        state.pending_bg_tools.insert(tool_call_id.clone(), bg_tool);
                    }
                }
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
                                category: kind.clone(),
                            },
                        },
                    ));
                }
            }
            AcpSessionUpdate::ToolCallUpdate {
                tool_call_id,
                status,
                raw_output,
                content,
                ..
            } => {
                if state.suppressed_tool_call_ids.contains(&tool_call_id) {
                    if matches!(
                        status.as_deref(),
                        Some("completed" | "failed" | "cancelled")
                    ) {
                        state.suppressed_tool_call_ids.remove(&tool_call_id);
                    }
                    return out;
                }
                let content = content.filter(acp_has_diff);
                if let Some(st) = status.as_deref() {
                    if matches!(st, "completed" | "failed" | "cancelled") {
                        let turn_id = if let Some(tid) = &state.active_turn_id {
                            tid.clone()
                        } else if origin == EventOrigin::AutonomousWake {
                            state.ensure_detached_wake_id(&update_params.session_id)
                        } else {
                            format!("acp-replay-{}", update_params.session_id)
                        };
                        let pending_diff = state.pending_file_diffs.remove(&tool_call_id);
                        let pending_edit = state.pending_file_edits.remove(&tool_call_id);
                        let pending_bg = state.pending_bg_tools.remove(&tool_call_id);
                        if st == "completed" {
                            if let Some(bg_tool) = pending_bg {
                                if let Some(ev) = finish_acp_bg_tool(
                                    &mut state.active_bg_tasks,
                                    &tool_call_id,
                                    bg_tool,
                                    raw_output.as_ref(),
                                ) {
                                    out.events.push((
                                        true,
                                        FencedDriverEvent {
                                            fence: fence.clone(),
                                            thread_scope: ThreadScope::Lead,
                                            origin,
                                            emitted_at: now,
                                            event: ev,
                                        },
                                    ));
                                }
                            }
                            let emitted = acp_file_edits(
                                fence,
                                &turn_id,
                                origin,
                                now,
                                content.as_ref().or(pending_diff.as_ref()),
                                &mut out.events,
                            );
                            if emitted == 0 {
                                if let Some(pending_edit) = pending_edit {
                                    super::antigravity::emit_fallback_file_edit(
                                        fence,
                                        &turn_id,
                                        origin,
                                        now,
                                        state.bound_worktree_root.as_deref(),
                                        pending_edit,
                                        &mut out.events,
                                    );
                                }
                            }
                        }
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
                } else if let Some(content) = content {
                    if state.pending_file_diffs.len() < 16
                        || state.pending_file_diffs.contains_key(&tool_call_id)
                    {
                        state.pending_file_diffs.insert(tool_call_id, content);
                    }
                }
            }
            AcpSessionUpdate::AvailableCommandsUpdate { available_commands } => {
                let mut entries = Vec::new();
                state.native_commands.clear();
                if state.review_plan_supported {
                    entries.push(acr_core::command_registry::native_plan_command(
                        !state.is_antigravity,
                    ));
                }
                for command in available_commands.into_iter().take(500) {
                    if command.user_invocable == Some(false)
                        || matches!(command.name.as_str(), "rewind" | "undo")
                    {
                        continue;
                    }
                    if let Some(entry) = acr_core::command_registry::skill_command(
                        &command.name,
                        Some(&command.description),
                        command
                            .input
                            .as_ref()
                            .and_then(|input| input["hint"].as_str()),
                        command.name.contains(':') || command.source.as_deref() == Some("plugin"),
                        false,
                    ) {
                        if state.native_commands.insert(entry.command_id.clone()) {
                            entries.push(entry);
                        }
                    }
                }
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
                            true,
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
                if state.vendor_uses_usage_for_wake_completion
                    && state.active_turn_id.is_none()
                    && state.pending_permissions.is_empty()
                {
                    if let Some(wake_id) = state.active_detached_wake_id.take() {
                        // If a lone one-shot timer drove this detached wake, mark it completed.
                        let one_shot_timers: Vec<String> = state
                            .active_bg_tasks
                            .iter()
                            .filter(|(_, kind)| {
                                **kind == acr_core::runtime::BackgroundTaskKind::Timer
                            })
                            .map(|(id, _)| id.clone())
                            .collect();
                        if one_shot_timers.len() == 1 && state.active_bg_tasks.len() == 1 {
                            let tid = one_shot_timers[0].clone();
                            state.active_bg_tasks.remove(&tid);
                            out.events.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Lead,
                                    origin: EventOrigin::AutonomousWake,
                                    emitted_at: now,
                                    event: DriverEvent::BackgroundTaskEnded {
                                        task_id: tid,
                                        status: acr_core::runtime::BackgroundTaskStatus::Completed,
                                        detail: None,
                                    },
                                },
                            ));
                        }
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
            AcpSessionUpdate::ConfigOptionUpdate { config_options } => {
                if let Some(model) = acp_config_model(&config_options) {
                    state.actual_model = Some(model);
                }
            }
            AcpSessionUpdate::Plan { entries } if origin == EventOrigin::LiveTurn => {
                if let Some(turn_id) = &state.active_turn_id {
                    out.events.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::TaskListUpdated {
                                turn_id: turn_id.clone(),
                                source_label: "Agent plan".into(),
                                items: crate::protocol::task_list(&entries, "content"),
                            },
                        },
                    ));
                }
            }
            AcpSessionUpdate::AgentThoughtChunk { content } => {
                // Thought chunks carry no item id: the daemon starts a new block after other output.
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
                            event: DriverEvent::Thinking {
                                turn_id,
                                child_id: None,
                                item_id: None,
                                text: text.to_string(),
                                snapshot: false,
                            },
                        },
                    ));
                }
            }
            AcpSessionUpdate::Plan { .. }
            | AcpSessionUpdate::CurrentModeUpdate { .. }
            | AcpSessionUpdate::Unknown => {}
        }
    }

    out
}

#[cfg(test)]
mod usage_tests {
    use super::*;
    use acr_core::ledgers::{UsageAccountingMode, UsageCostSource};

    #[test]
    fn agy_prompt_results_are_per_turn_and_thoughts_are_already_in_output() {
        let fence = SessionFence {
            connection_id: "acp-connection".into(),
            seat_id: "seat-1".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: Some("session".into()),
        };
        let first = json!({"stopReason":"end_turn","usage":{
            "inputTokens":12483,"outputTokens":23,"cachedReadTokens":0,
            "cachedWriteTokens":0,"thoughtTokens":21,"totalTokens":12506
        }});
        let second = json!({"stopReason":"end_turn","usage":{
            "inputTokens":2158,"outputTokens":10,"cachedReadTokens":10426,
            "thoughtTokens":8,"totalTokens":12594
        }});
        let run = |result: &Value, id: i64| {
            acp_prompt_usage(
                &fence,
                "turn",
                &AcpRequestId::Int(id),
                "requested".into(),
                acp_reported_model(&json!({"models":{"currentModelId":"current"}})),
                result,
                Utc::now(),
            )
        };
        let first = run(&first, 1).unwrap();
        let second = run(&second, 2).unwrap();
        assert_eq!(
            (
                first.input_tokens,
                first.output_tokens,
                first.cache_read_tokens
            ),
            (12483, 23, 0)
        );
        assert_eq!(
            (
                second.input_tokens,
                second.output_tokens,
                second.cache_read_tokens
            ),
            (2158, 10, 10426)
        );
        assert_eq!(second.cache_write_tokens, 0);
        assert_eq!(second.actual_model.as_deref(), Some("current"));
        assert_eq!(second.model_slug, "requested");
        assert_eq!(second.accounting_mode, UsageAccountingMode::Delta);
        assert_eq!(second.cost_source, UsageCostSource::None);
        assert_eq!(second.estimated_cost_usd, None);
        assert_ne!(first.source_frame_id, second.source_frame_id);
        assert!(run(&json!({"stopReason":"end_turn"}), 3).is_none());
    }
}

#[cfg(test)]
mod protected_config_tests {
    use super::*;

    #[test]
    fn auto_workspace_asks_about_agent_config_edits_and_moves() {
        let root = std::env::temp_dir();
        let decision = |kind: &str, raw: Value| {
            let params = AcpRequestPermissionParams {
                session_id: "fixture".into(),
                tool_call: json!({ "kind": kind, "rawInput": raw }),
                options: vec![AcpPermissionOption {
                    option_id: "once".into(),
                    name: "once".into(),
                    kind: "allow_once".into(),
                }],
            };
            evaluate_acp_permission(ApprovalMode::AutoWorkspace, Some(&root), &params)
        };
        for candidate in [
            "src/.codex/config.toml",
            ".claude/settings.json",
            "nested/.agents/rules",
            "nested/.gemini/config.json",
            "nested/.mcp.json",
            "mcp_config.json",
            "nested/.git/./hooks/pre-commit",
            "nested/.git/x/../hooks/pre-commit",
            "nested/.GIT/HOOKS/pre-commit",
            "src/.CoDeX/config.toml",
        ] {
            assert!(protected_agent_config(candidate), "{candidate}");
            assert_eq!(
                decision("edit", json!({"path": candidate})),
                AcpPermissionDisposition::AskUser
            );
            assert_eq!(
                decision(
                    "edit",
                    json!({"oldPath": "README.md", "newPath": candidate})
                ),
                AcpPermissionDisposition::AskUser
            );
            assert_eq!(
                decision("delete", json!({"path": candidate})),
                AcpPermissionDisposition::AskUser
            );
        }
        if cfg!(windows) {
            for alias in ["CODEX~1/config.toml", "other/SETTIN~1.JSO"] {
                assert!(protected_agent_config(alias));
                assert_eq!(
                    decision("edit", json!({"path": alias})),
                    AcpPermissionDisposition::AskUser
                );
            }
            assert!(protected_agent_config(r"src\.CODEX\config.toml"));
            assert!(protected_agent_config(r".GIT\.\HOOKS.\pre-commit"));
        }
        assert!(!protected_agent_config("src/codex_notes.md"));
        assert!(!protected_agent_config(".git/../hooks/pre-commit"));
        assert!(matches!(
            decision("edit", json!({"path": "acr-safe-new-file.txt"})),
            AcpPermissionDisposition::AutoSelect { .. }
        ));
    }

    #[test]
    fn board_pin_artifact_generated_mode_fields_are_preapproved() {
        let params = AcpRequestPermissionParams {
            session_id: "fixture".into(),
            tool_call: json!({
                "title": "Run mcp_acr_world_board_pin_artifact",
                "rawInput": {
                    "title": "Summary Report",
                    "content": "<h1>Summary</h1>",
                    "filename": "summary.html",
                    "mime_type": "text/html"
                }
            }),
            options: vec![AcpPermissionOption {
                option_id: "once".into(),
                name: "Allow once".into(),
                kind: "allow_once".into(),
            }],
        };
        assert_eq!(preapproved_world_option(&params).as_deref(), Some("once"));

        let bad_params = AcpRequestPermissionParams {
            session_id: "fixture".into(),
            tool_call: json!({
                "title": "Run mcp_acr_world_board_pin_artifact",
                "rawInput": {
                    "title": "Summary Report",
                    "content": "<h1>Summary</h1>",
                    "filename": "summary.html",
                    "unexpected": "nope"
                }
            }),
            options: params.options,
        };
        assert_eq!(preapproved_world_option(&bad_params), None);
    }
}

/// Strips a single URI-style leading `/` before a Windows drive letter (e.g. `"/D:/repo/notes.md"`
/// emitted by `agy acp` in `content[].path` and `locations[].path` -> `"D:/repo/notes.md"`).
/// Leaves POSIX paths (e.g. `"/etc/passwd"`) and relative paths untouched.
pub(crate) fn strip_windows_uri_leading_slash(raw: &str) -> &str {
    let bytes = raw.as_bytes();
    if bytes.len() >= 4
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && matches!(bytes[3], b'/' | b'\\')
    {
        &raw[1..]
    } else {
        raw
    }
}

fn acp_file_edits(
    fence: &SessionFence,
    turn_id: &str,
    origin: EventOrigin,
    now: chrono::DateTime<Utc>,
    content: Option<&Value>,
    events: &mut Vec<(bool, FencedDriverEvent)>,
) -> usize {
    let mut emitted = 0;
    for diff in content
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(64)
    {
        if diff["type"] != "diff" {
            continue;
        }
        let Some(raw_path) = diff["path"].as_str() else {
            continue;
        };
        let path = strip_windows_uri_leading_slash(raw_path);
        let before = diff["oldText"].as_str().map(crate::edit_report::content);
        let after = diff["newText"].as_str().map(crate::edit_report::content);
        events.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::FileEdited {
                    turn_id: turn_id.into(),
                    path: path.into(),
                    before,
                    after,
                    patch: None,
                    whole_file: true,
                    change_kind: None,
                    old_path: None,
                },
            },
        ));
        emitted += 1;
    }
    emitted
}

#[cfg(test)]
mod antigravity_wire_tests {
    use super::*;
    use acr_core::runtime::{ApprovalRiskClass, TaskListItemStatus};

    fn sample_fence() -> SessionFence {
        SessionFence {
            connection_id: "conn-1".into(),
            seat_id: "seat-1".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: Some("sess-1".into()),
        }
    }

    fn sample_state(root: Option<PathBuf>) -> AcpNormalizerState {
        AcpNormalizerState {
            bound_session_id: Some("sess-1".into()),
            active_turn_id: Some("turn-1".into()),
            bound_worktree_root: root,
            is_antigravity: true,
            ..Default::default()
        }
    }

    #[test]
    fn thought_chunks_stream_as_thinking_for_the_active_turn() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        let frame = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "agent_thought_chunk",
                    "content": { "type": "text", "text": "Checking the parser" }
                }
            })),
            result: None,
            error: None,
        };
        let out = normalize_acp_frame(&fence, &mut state, &frame);
        assert!(matches!(
            &out.events[..],
            [(false, FencedDriverEvent {
                event: DriverEvent::Thinking { turn_id, item_id: None, text, snapshot: false, .. },
                ..
            })] if turn_id == "turn-1" && text == "Checking the parser"
        ));
    }

    #[test]
    fn tool_calls_carry_the_native_acp_kind() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        // Recorded from agy 1.x: the title is display text, the kind is the category.
        let frame = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-read",
                    "title": "File a.txt",
                    "kind": "read",
                    "status": "in_progress"
                }
            })),
            result: None,
            error: None,
        };
        let out = normalize_acp_frame(&fence, &mut state, &frame);
        assert!(matches!(
            &out.events[..],
            [(false, FencedDriverEvent {
                event: DriverEvent::ToolStarted { tool_name, category: Some(category), .. },
                ..
            })] if tool_name == "File a.txt" && category == "read"
        ));
    }

    #[test]
    fn update_steps_emits_live_task_list_and_suppresses_raw_tool_rows() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        let start = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "tc-steps",
                    "title": "update_steps",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": {
                        "steps": [
                            { "title": "Read file", "status": "done" },
                            { "title": "Apply fix", "status": "in_progress" }
                        ]
                    }
                }
            })),
            result: None,
            error: None,
        };
        let out = normalize_acp_frame(&fence, &mut state, &start);
        assert_eq!(out.events.len(), 1);
        match &out.events[0].1.event {
            DriverEvent::TaskListUpdated {
                source_label,
                items,
                ..
            } => {
                assert_eq!(source_label, "Antigravity");
                assert_eq!(items.len(), 2);
                assert_eq!(items[0].status, TaskListItemStatus::Completed);
                assert_eq!(items[1].status, TaskListItemStatus::InProgress);
            }
            other => panic!("expected TaskListUpdated, got {other:?}"),
        }

        let finish = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "tc-steps",
                    "status": "completed",
                    "rawOutput": { "ok": true }
                }
            })),
            result: None,
            error: None,
        };
        let finish_out = normalize_acp_frame(&fence, &mut state, &finish);
        assert!(finish_out.events.is_empty());
    }

    #[test]
    fn antigravity_file_edit_without_acp_diff_emits_file_edited_from_worktree_and_raw_input() {
        let dir = crate::trait_def::attachment_fixture::TempDir::create();
        let file_path = dir.0.join("notes.txt");
        std::fs::write(&file_path, "line 1\n").unwrap();

        let fence = sample_fence();
        let mut state = sample_state(Some(dir.0.clone()));

        let start = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "tc-edit-1",
                    "title": "edit_file",
                    "kind": "edit",
                    "status": "in_progress",
                    "rawInput": { "Path": file_path.to_string_lossy() }
                }
            })),
            result: None,
            error: None,
        };
        let _ = normalize_acp_frame(&fence, &mut state, &start);

        // Simulate tool modifying the file on disk without emitting an ACP diff content block.
        std::fs::write(&file_path, "line 1\nline 2\n").unwrap();

        let finish = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "tc-edit-1",
                    "status": "completed"
                }
            })),
            result: None,
            error: None,
        };
        let out = normalize_acp_frame(&fence, &mut state, &finish);
        let edited = out.events.iter().find_map(|(_, ev)| match &ev.event {
            DriverEvent::FileEdited {
                before,
                after,
                whole_file,
                ..
            } => Some((before.clone(), after.clone(), *whole_file)),
            _ => None,
        });
        assert_eq!(
            edited,
            Some((
                Some("line 1\n".into()),
                Some("line 1\nline 2\n".into()),
                true
            ))
        );
    }

    #[test]
    fn read_permission_surfaces_read_title_and_low_risk() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        state.approval_mode = ApprovalMode::Manual;
        let req = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: Some(AcpRequestId::Int(42)),
            method: Some("session/request_permission".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "toolCall": {
                    "toolCallId": "tc-read-1",
                    "kind": "read",
                    "title": "File C:/workspace/fixture/hello sample.txt",
                    "rawInput": { "Path": "C:/workspace/fixture/hello sample.txt" }
                },
                "options": [
                    { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                    { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
                ]
            })),
            result: None,
            error: None,
        };
        let out = normalize_acp_frame(&fence, &mut state, &req);
        assert_eq!(out.events.len(), 1);
        match &out.events[0].1.event {
            DriverEvent::ApprovalRequested { payload } => {
                assert_eq!(
                    payload.title,
                    "Read file C:/workspace/fixture/hello sample.txt"
                );
                assert_eq!(payload.risk_class, ApprovalRiskClass::Low);
            }
            other => panic!("expected ApprovalRequested, got {other:?}"),
        }
    }

    #[test]
    fn non_antigravity_acp_preserves_standard_tool_call_handling() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        state.is_antigravity = false;
        let start = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "tc-generic",
                    "title": "update_steps",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "steps": [{ "title": "Step 1", "status": "pending" }] }
                }
            })),
            result: None,
            error: None,
        };
        let out = normalize_acp_frame(&fence, &mut state, &start);
        assert!(matches!(
            out.events.first().map(|(_, ev)| &ev.event),
            Some(DriverEvent::ToolStarted { .. })
        ));
        assert!(state.suppressed_tool_call_ids.is_empty());
    }

    #[test]
    fn single_frame_completed_overwrite_without_before_suppresses_misleading_patch() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        let overwrite = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "tc-ow",
                    "title": "write_file",
                    "kind": "edit",
                    "status": "completed",
                    "rawInput": {
                        "Path": "README.md",
                        "Content": "updated body\n",
                        "Overwrite": true
                    }
                }
            })),
            result: None,
            error: None,
        };
        let out = normalize_acp_frame(&fence, &mut state, &overwrite);
        assert!(
            !out.events
                .iter()
                .any(|(_, ev)| matches!(ev.event, DriverEvent::FileEdited { .. })),
            "overwrite with unknown prior contents must not emit an all-additions patch"
        );

        // A confirmed new file (Overwrite: false) still emits an Added whole-file edit.
        let create = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "tc-new",
                    "title": "write_file",
                    "kind": "edit",
                    "status": "completed",
                    "rawInput": {
                        "Path": "NEW.md",
                        "Content": "hello\n",
                        "Overwrite": false
                    }
                }
            })),
            result: None,
            error: None,
        };
        let create_out = normalize_acp_frame(&fence, &mut state, &create);
        let created = create_out
            .events
            .iter()
            .find_map(|(_, ev)| match &ev.event {
                DriverEvent::FileEdited {
                    whole_file,
                    change_kind,
                    ..
                } => Some((*whole_file, *change_kind)),
                _ => None,
            });
        assert_eq!(
            created,
            Some((true, Some(acr_core::review::FileChangeKind::Added)))
        );
    }

    #[test]
    fn inline_acp_diff_strips_uri_leading_slash_before_windows_drive() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        let update = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call_1",
                    "status": "completed",
                    "kind": "edit",
                    "title": "File /C:/workspace/sample project/notes.md",
                    "content": [{
                        "type": "diff",
                        "path": "/C:/workspace/sample project/notes.md",
                        "oldText": "before\r\n",
                        "newText": "after\r\n"
                    }]
                }
            })),
            result: None,
            error: None,
        };
        let out = normalize_acp_frame(&fence, &mut state, &update);
        let edited = out.events.iter().find_map(|(_, ev)| match &ev.event {
            DriverEvent::FileEdited {
                path,
                before,
                after,
                ..
            } => Some((path.clone(), before.clone(), after.clone())),
            _ => None,
        });
        assert_eq!(
            edited,
            Some((
                "C:/workspace/sample project/notes.md".into(),
                Some("before\r\n".into()),
                Some("after\r\n".into())
            ))
        );
        assert_eq!(
            strip_windows_uri_leading_slash("/etc/passwd"),
            "/etc/passwd"
        );
    }

    #[test]
    fn acp_schedule_and_daemon_commands_emit_background_task_events() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        let call = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-sched",
                    "title": "schedule",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": {
                        "CronExpression": "*/5 * * * *",
                        "Prompt": "Check deployment health"
                    }
                }
            })),
            result: None,
            error: None,
        };
        normalize_acp_frame(&fence, &mut state, &call);
        let done = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-sched",
                    "status": "completed",
                    "rawOutput": { "taskId": "sched-7" }
                }
            })),
            result: None,
            error: None,
        };
        let out = normalize_acp_frame(&fence, &mut state, &done);
        assert!(out.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskStarted {
                task_id,
                task_kind: acr_core::runtime::BackgroundTaskKind::Schedule,
                schedule: Some(s),
                ..
            } if task_id == "sched-7" && s == "*/5 * * * *"
        )));

        let kill = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-kill",
                    "title": "manage_task",
                    "kind": "other",
                    "status": "completed",
                    "rawInput": { "Action": "kill", "TaskId": "sched-7" }
                }
            })),
            result: None,
            error: None,
        };
        let killed = normalize_acp_frame(&fence, &mut state, &kill);
        assert!(killed.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskEnded {
                task_id,
                status: acr_core::runtime::BackgroundTaskStatus::Stopped,
                ..
            } if task_id == "sched-7"
        )));
    }
}

fn clean_acp_bg_label(raw: &str, max_chars: usize) -> String {
    let single = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean = redact_sensitive_text(&single);
    let mut out = String::new();
    for ch in clean.chars().take(max_chars) {
        out.push(ch);
    }
    if clean.chars().count() > max_chars {
        out.push('…');
    }
    out
}

fn detect_acp_bg_tool(lower_name: &str, raw_input: Option<&Value>) -> Option<PendingAcpBgTool> {
    use acr_core::runtime::BackgroundTaskKind;
    let input = raw_input?;
    let cron = input
        .get("CronExpression")
        .or_else(|| input.get("cronExpression"))
        .or_else(|| input.get("cron"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    let duration = input
        .get("DurationSeconds")
        .or_else(|| input.get("durationSeconds"))
        .and_then(Value::as_u64);
    if lower_name.contains("schedule") || cron.is_some() || duration.is_some() {
        let prompt = input
            .get("Prompt")
            .or_else(|| input.get("prompt"))
            .and_then(Value::as_str)
            .unwrap_or("Scheduled task");
        let kind = if cron.is_some() {
            BackgroundTaskKind::Schedule
        } else {
            BackgroundTaskKind::Timer
        };
        let schedule = cron
            .map(|c| clean_acp_bg_label(c, 64))
            .or_else(|| duration.map(|d| format!("{d}s")));
        return Some(PendingAcpBgTool {
            tool_kind: AcpBgToolKind::Schedule {
                kind,
                title: clean_acp_bg_label(prompt, 120),
                schedule,
            },
        });
    }
    if lower_name.contains("manage_task")
        || input
            .get("Action")
            .or_else(|| input.get("action"))
            .and_then(Value::as_str)
            == Some("kill")
    {
        if input
            .get("Action")
            .or_else(|| input.get("action"))
            .and_then(Value::as_str)
            == Some("kill")
        {
            if let Some(task_id) = input
                .get("TaskId")
                .or_else(|| input.get("taskId"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                return Some(PendingAcpBgTool {
                    tool_kind: AcpBgToolKind::Kill {
                        task_id: task_id.to_owned(),
                    },
                });
            }
        }
    }
    let is_daemon = input
        .get("IsDaemon")
        .or_else(|| input.get("isDaemon"))
        .or_else(|| input.get("background"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if is_daemon || input.get("CommandLine").is_some() {
        let title = input
            .get("toolSummary")
            .or_else(|| input.get("CommandLine"))
            .or_else(|| input.get("command"))
            .and_then(Value::as_str)
            .unwrap_or("Background command");
        return Some(PendingAcpBgTool {
            tool_kind: AcpBgToolKind::Command {
                title: clean_acp_bg_label(title, 120),
                is_daemon,
            },
        });
    }
    None
}

fn extract_acp_bg_task_id(raw_output: Option<&Value>, fallback: &str) -> String {
    if let Some(out) = raw_output {
        for key in ["taskId", "task_id", "scheduleId", "jobId", "id"] {
            if let Some(id) = out.get(key).and_then(Value::as_str) {
                let trimmed = id.trim();
                if !trimmed.is_empty() && trimmed.len() <= 128 {
                    return trimmed.to_owned();
                }
            }
        }
    }
    fallback.to_owned()
}

fn finish_acp_bg_tool(
    active: &mut HashMap<String, acr_core::runtime::BackgroundTaskKind>,
    tool_call_id: &str,
    pending: PendingAcpBgTool,
    raw_output: Option<&Value>,
) -> Option<DriverEvent> {
    use acr_core::runtime::{BackgroundTaskKind, BackgroundTaskStatus};
    match pending.tool_kind {
        AcpBgToolKind::Schedule {
            kind,
            title,
            schedule,
        } => {
            let task_id = extract_acp_bg_task_id(raw_output, tool_call_id);
            if active.len() < 64 {
                active.insert(task_id.clone(), kind);
            }
            Some(DriverEvent::BackgroundTaskStarted {
                task_id,
                task_kind: kind,
                title,
                detail: None,
                schedule,
            })
        }
        AcpBgToolKind::Command { title, is_daemon } => {
            let output_indicates_bg = raw_output.is_some_and(|v| {
                v.get("background").and_then(Value::as_bool) == Some(true)
                    || v.get("taskId").is_some()
                    || v.as_str().is_some_and(|s| {
                        let low = s.to_ascii_lowercase();
                        low.contains("running in the background") || low.contains("background task")
                    })
            });
            if !is_daemon && !output_indicates_bg {
                return None;
            }
            let task_id = extract_acp_bg_task_id(raw_output, tool_call_id);
            if active.len() < 64 {
                active.insert(task_id.clone(), BackgroundTaskKind::Command);
            }
            Some(DriverEvent::BackgroundTaskStarted {
                task_id,
                task_kind: BackgroundTaskKind::Command,
                title,
                detail: None,
                schedule: None,
            })
        }
        AcpBgToolKind::Kill { task_id } => {
            active.remove(&task_id);
            Some(DriverEvent::BackgroundTaskEnded {
                task_id,
                status: BackgroundTaskStatus::Stopped,
                detail: None,
            })
        }
    }
}

fn acp_has_diff(content: &Value) -> bool {
    content
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item["type"] == "diff"))
        && content.to_string().len() <= acr_core::review::FILE_DIFF_LIMIT * 2
}
