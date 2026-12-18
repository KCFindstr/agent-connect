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

use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use acr_core::domain::{ApprovalMode, ChildAddressHandle, SubagentAction, SubagentInteractionTier};
use acr_core::ids::NativeRequestId;
use acr_core::ledgers::SessionContextMetrics;
use acr_core::redaction::{redact_json_map, redact_sensitive_text};
use acr_core::runtime::{ApprovalChoice, OfferedApprovalChoice, SessionFence, ThreadScope};
use chrono::{DateTime, Utc};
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
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        args: Option<Value>,
        title: Option<String>,
        kind: Option<String>,
        status: Option<String>,
        #[serde(rename = "rawInput")]
        raw_input: Option<Value>,
        #[serde(default)]
        locations: Option<Value>,
        content: Option<Value>,
        #[serde(rename = "rawOutput", default)]
        raw_output: Option<Value>,
    },
    ToolCallUpdate {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        args: Option<Value>,
        status: Option<String>,
        title: Option<String>,
        #[serde(default)]
        kind: Option<String>,
        #[serde(rename = "rawInput", default)]
        raw_input: Option<Value>,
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
    let claims_world = title.starts_with("MCP Tool ")
        || title.starts_with("Run mcp_acr_world_")
        || title.starts_with("Run mcp__acr_world__")
        || title.starts_with("mcp__acr_world__");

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

    if let Some(rest) = title
        .strip_prefix("Run mcp_acr_world_")
        .or_else(|| title.strip_prefix("Run mcp__acr_world__"))
        .or_else(|| title.strip_prefix("mcp__acr_world__"))
    {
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
        .or_else(|| title.strip_prefix("Run mcp__acr_world__"))
        .or_else(|| title.strip_prefix("mcp__acr_world__"))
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
        let rest = title
            .strip_prefix("Run mcp_acr_world_")
            .or_else(|| title.strip_prefix("Run mcp__acr_world__"))
            .or_else(|| title.strip_prefix("mcp__acr_world__"))?;
        (rest.trim_end_matches('?'), params.tool_call.get("rawInput"))
    };
    if !acr_core::ids::is_preapproved_world_tool(tool) {
        return None;
    }
    if !acr_core::ids::validate_world_tool_arguments(tool, arguments) {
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

pub(crate) fn acp_config_effort(options: &[Value]) -> Option<String> {
    let option = options.iter().find(|option| {
        option.get("category").and_then(Value::as_str) == Some("thought_level")
            || option.get("id").and_then(Value::as_str) == Some("thought_level")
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
pub struct ActiveAcpSubagent {
    /// True when `tool_call_update(completed)` is only an async launch acknowledgment
    /// (e.g. Antigravity `invoke_subagent`) and the child runs until stopped or turn end.
    pub is_async_launch: bool,
    /// Antigravity management calls address the conversation, not the launch tool call.
    pub conversation_id: Option<String>,
    /// Authoritative `conversationId` reported directly by `invoke_subagent`'s launch ACK.
    /// Always takes precedence over parent-transcript fallback discovery.
    pub authoritative_conversation_id: Option<String>,
    /// True once the async launch tool call has reported `status: "completed"`.
    pub launch_ack_received: bool,
    /// True while a reusable async child is parked in idle/sleeping standby between lead turns.
    pub is_idle: bool,
}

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

/// What a tool card showed when it started, so a later `tool_call_update` that brings a missing
/// title or input (an ACP agent may start a call with no title or with `rawInput: {}`) can fill
/// the card in instead of leaving it as a blank "Tool".
#[derive(Debug, Clone)]
pub struct StartedAcpToolCard {
    turn_id: String,
    origin: EventOrigin,
    checklist_seq: Option<u64>,
    recognized_checklist: bool,
    provisional_steps: Option<Vec<acr_core::runtime::TaskListItem>>,
    name: Option<String>,
    title: Option<String>,
    kind: Option<String>,
    /// Redacted, as the card holds it.
    input: Value,
    locations: Option<Value>,
}

/// Open tool cards remembered for late titles and inputs.
const MAX_STARTED_TOOL_CARDS: usize = 512;
/// Maximum active suppressed Antigravity `update_steps` calls tracked within a turn.
const MAX_SUPPRESSED_UPDATE_STEPS: usize = 256;
/// Maximum retired Antigravity `update_steps` keys retained across turns to discard delayed frames.
const MAX_RETIRED_SUPPRESSED_KEYS: usize = 512;

/// Fixed-size 128-bit key derived from an ACP `toolCallId` so tracking maps stay strictly
/// O(16 bytes) per entry regardless of raw ID length.
pub type ToolCallKey = [u8; 16];

pub(crate) fn tool_call_key(tool_call_id: &str) -> ToolCallKey {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(tool_call_id.as_bytes());
    let mut key = [0u8; 16];
    key.copy_from_slice(&digest[..16]);
    key
}

/// Classifies an ACP tool status string into `(is_terminal, is_success)`.
fn is_terminal_acp_status(status: Option<&str>) -> (bool, bool) {
    match status {
        Some("completed") => (true, true),
        Some("failed" | "cancelled") => (true, false),
        _ => (false, false),
    }
}

fn content_has_diff(content: Option<&Value>) -> bool {
    content.and_then(Value::as_array).is_some_and(|items| {
        items
            .iter()
            .any(|item| item.get("type").and_then(Value::as_str) == Some("diff"))
    })
}

/// Handles a suppressed Antigravity `update_steps` frame (`ToolCall` or `ToolCallUpdate`),
/// publishing live checklists in monotonic call order while suppressing raw tool rows.
#[allow(clippy::too_many_arguments)]
fn handle_suppressed_update_steps(
    state: &mut AcpNormalizerState,
    fence: &SessionFence,
    session_id: &str,
    origin: EventOrigin,
    now: DateTime<Utc>,
    key: ToolCallKey,
    status: Option<&str>,
    raw_input: Option<&Value>,
    args: Option<&Value>,
    out: &mut AcpNormalizeOutput,
) {
    let (is_terminal, is_success) = is_terminal_acp_status(status);
    let unsuccessful_terminal = is_terminal && !is_success;
    if origin == EventOrigin::AutonomousWake {
        state.ensure_detached_wake_id(session_id);
    }
    if origin != EventOrigin::LiveTurn {
        if is_terminal || origin == EventOrigin::HistoryReplay {
            state.suppressed_update_steps.remove(&key);
            state.retire_suppressed_key(key);
        } else if !state.suppressed_update_steps.contains_key(&key) {
            state.evict_oldest_suppressed_update_steps_if_full();
            // Sequence `0` keeps the non-live call suppressed while ensuring it can never publish
            // into a subsequent live turn.
            state.suppressed_update_steps.insert(key, 0);
        }
        return;
    }
    let seq = state.alloc_suppressed_update_steps_seq(key);
    let resolved_steps = super::antigravity::extract_antigravity_task_list(raw_input)
        .or_else(|| super::antigravity::extract_antigravity_task_list(args));
    if seq > 0 {
        if unsuccessful_terminal {
            if seq == state.last_published_checklist_seq && seq > state.last_confirmed_checklist_seq
            {
                state.last_published_checklist_seq = state.last_confirmed_checklist_seq;
            }
        } else if let Some(items) = resolved_steps {
            if seq >= state.last_published_checklist_seq {
                state.last_published_checklist_seq = seq;
                if is_terminal && is_success {
                    state.last_confirmed_checklist_seq =
                        state.last_confirmed_checklist_seq.max(seq);
                }
                let turn_id = state
                    .active_turn_id
                    .clone()
                    .unwrap_or_else(|| format!("acp-replay-{session_id}"));
                out.events
                    .push(antigravity_task_list_event(fence, origin, now, turn_id, items));
            }
        } else if is_terminal && is_success && seq == state.last_published_checklist_seq {
            state.last_confirmed_checklist_seq = state.last_confirmed_checklist_seq.max(seq);
        }
    }
    if is_terminal {
        state.suppressed_update_steps.remove(&key);
        state.retire_suppressed_key(key);
    }
}

/// When a provisional open tool card (blank/`update_steps` name and blank/`"other"` kind) later
/// receives a live `update_steps` frame with valid steps and no file diff, publishes the checklist
/// in opening-call order without suppressing the frame so the existing card still settles cleanly.
#[allow(clippy::too_many_arguments)]
fn maybe_publish_provisional_card_update_steps(
    state: &mut AcpNormalizerState,
    fence: &SessionFence,
    session_id: &str,
    origin: EventOrigin,
    now: DateTime<Utc>,
    tool_call_id: &str,
    name: Option<&str>,
    title: Option<&str>,
    kind: Option<&str>,
    status: Option<&str>,
    raw_input: Option<&Value>,
    args: Option<&Value>,
    out: &mut AcpNormalizeOutput,
) {
    if origin != EventOrigin::LiveTurn {
        return;
    }
    let Some(card) = state.started_tool_cards.get_mut(tool_call_id) else {
        return;
    };
    if card.origin != EventOrigin::LiveTurn
        || state.active_turn_id.as_deref() != Some(card.turn_id.as_str())
    {
        return;
    }
    let Some(seq) = card.checklist_seq else {
        return;
    };
    let card_is_provisional = card.recognized_checklist
        || (card.name.as_deref().map_or(true, |n| {
            n.trim().is_empty()
                || super::antigravity::is_antigravity_update_steps(Some(n), None, None, false)
        }) && card.kind.as_deref().map_or(true, |k| {
            let k = k.trim();
            k.is_empty()
                || k.eq_ignore_ascii_case("other")
                || super::antigravity::is_antigravity_update_steps(None, None, Some(k), false)
        }));
    if !card_is_provisional {
        return;
    }
    fn non_blank(s: Option<&str>) -> Option<&str> {
        s.filter(|v| !v.trim().is_empty())
    }
    let incoming_conflict = non_blank(name).is_some_and(|n| {
        !super::antigravity::is_antigravity_update_steps(Some(n), None, None, false)
    }) || non_blank(kind).is_some_and(|k| {
        !k.trim().eq_ignore_ascii_case("other")
            && !super::antigravity::is_antigravity_update_steps(None, None, Some(k), false)
    });
    if incoming_conflict {
        card.provisional_steps = None;
        return;
    }
    let frame_steps = super::antigravity::extract_antigravity_task_list(raw_input)
        .or_else(|| super::antigravity::extract_antigravity_task_list(args));
    if !card.recognized_checklist {
        if let Some(ref steps) = frame_steps {
            card.provisional_steps = Some(steps.clone());
        }
    }
    let resolved_steps = frame_steps.or_else(|| {
        (!card.recognized_checklist)
            .then(|| card.provisional_steps.clone())
            .flatten()
    });
    let eff_name = non_blank(name).or_else(|| non_blank(card.name.as_deref()));
    let eff_title = non_blank(title).or_else(|| non_blank(card.title.as_deref()));
    let eff_kind = non_blank(kind).or_else(|| non_blank(card.kind.as_deref()));
    let matched = card.recognized_checklist
        || super::antigravity::is_antigravity_update_steps(
            eff_name,
            eff_title,
            eff_kind,
            resolved_steps.is_some(),
        );
    if !matched {
        return;
    }
    card.recognized_checklist = true;
    let (is_terminal, is_success) = is_terminal_acp_status(status);
    if is_terminal && !is_success {
        card.provisional_steps = None;
        if seq == state.last_published_checklist_seq && seq > state.last_confirmed_checklist_seq {
            state.last_published_checklist_seq = state.last_confirmed_checklist_seq;
        }
        return;
    }
    if let Some(items) = resolved_steps {
        card.provisional_steps = None;
        if seq >= state.last_published_checklist_seq {
            state.last_published_checklist_seq = seq;
            if is_terminal && is_success {
                state.last_confirmed_checklist_seq = state.last_confirmed_checklist_seq.max(seq);
            }
            let turn_id = state
                .active_turn_id
                .clone()
                .unwrap_or_else(|| format!("acp-replay-{session_id}"));
            out.events
                .push(antigravity_task_list_event(fence, origin, now, turn_id, items));
        }
    } else if is_terminal && is_success && seq == state.last_published_checklist_seq {
        state.last_confirmed_checklist_seq = state.last_confirmed_checklist_seq.max(seq);
    }
}

/// Fills in what a started card was missing from a later `tool_call_update`. Returns the card to
/// show again when it gained a name, title, kind, input or locations. Only blanks are filled: agy,
/// for one, repeats the title on its final update with the path in another form (`/C:/...` for
/// `C:\...`), and that must not rename a card that already reads well.
fn refresh_started_tool_card(
    state: &mut AcpNormalizerState,
    tool_call_id: &str,
    name: Option<&str>,
    title: Option<&str>,
    kind: Option<&str>,
    input: Option<&Value>,
    locations: Option<&Value>,
) -> Option<StartedAcpToolCard> {
    let card = state.started_tool_cards.get_mut(tool_call_id)?;
    let has_content = |value: &Value| match value {
        Value::Null => false,
        Value::Object(map) => !map.is_empty(),
        Value::Array(items) => !items.is_empty(),
        _ => true,
    };
    let blank = |text: &Option<String>| text.as_deref().map_or(true, |t| t.trim().is_empty());
    let mut changed = false;
    if let Some(name) = name.filter(|name| !name.trim().is_empty()) {
        if blank(&card.name) {
            card.name = Some(name.to_owned());
            changed = true;
        }
    }
    if let Some(title) = title.filter(|title| !title.trim().is_empty()) {
        if blank(&card.title) {
            card.title = Some(title.to_owned());
            changed = true;
        }
    }
    if let Some(kind) = kind.filter(|kind| !kind.trim().is_empty()) {
        if blank(&card.kind) {
            card.kind = Some(kind.to_owned());
            changed = true;
        }
    }
    if let Some(input) = input.filter(|input| has_content(input)) {
        if !has_content(&card.input) {
            card.input = redact_json_value(input);
            changed = true;
        }
    }
    if let Some(locations) = locations.filter(|locations| has_content(locations)) {
        if !card.locations.as_ref().is_some_and(has_content) {
            card.locations = Some(locations.clone());
            changed = true;
        }
    }
    changed.then(|| card.clone())
}

/// Stateful per-session ACP normalizer shared between live `GenericAcpDriver` and M0 fixtures.
#[derive(Debug, Default)]
pub struct AcpNormalizerState {
    pub started_tool_cards: HashMap<String, StartedAcpToolCard>,
    pub approval_mode: ApprovalMode,
    pub review_plan_supported: bool,
    pub review_plan_active: bool,
    pub supports_stop_control: bool,
    pub supports_model_control: bool,
    pub supports_mode_control: bool,
    pub pending_file_diffs: HashMap<String, Value>,
    pub pending_file_edits: HashMap<String, PendingAcpFileEdit>,
    pub pending_bg_tools: HashMap<String, PendingAcpBgTool>,
    pub active_bg_tasks: HashMap<String, acr_core::runtime::BackgroundTaskKind>,
    /// Active ACP subagent tool calls (`toolCallId` -> lifecycle metadata) so `tool_call_update`
    /// never leaks orphaned `ToolCompleted` cards on launch acknowledgments.
    pub active_subagents: BTreeMap<String, ActiveAcpSubagent>,
    /// Queued Antigravity subagent transcript tailing requests drained by `acp/mod.rs`.
    pub subagent_transcript_requests: Vec<super::subagent_transcript::AgySubagentTranscriptRequest>,
    /// Queued Antigravity async launch ACKs `(child_id, authoritative_conversation_id)` drained
    /// by `acp/mod.rs` so child tailers receive ACKs directly even if `active_subagents` is
    /// immediately cleared by `end_turn` or explicit stop.
    pub subagent_launch_acks: Vec<(String, Option<String>)>,
    /// Queued `(child_id, new_turn_id)` wakes when `send_message` targets an idle async child.
    pub subagent_wake_requests: Vec<(String, String)>,
    /// Management call ID -> launch IDs targeted when the request was issued.
    pub pending_subagent_stops: HashMap<String, Vec<String>>,
    /// Maps ACP `toolCallId` -> emitted `BackgroundTaskStarted.task_id` for active background tools.
    pub bg_tool_call_to_task_id: HashMap<String, String>,
    /// Maps external task IDs (e.g. `rawOutput.taskId` or `<conv>/task-N`) -> emitted `task_id`.
    pub bg_task_aliases: HashMap<String, String>,
    /// Records the `active_turn_id` in which each active background task was started so later
    /// `tool_call_update(completed)` frames can distinguish same-turn registration acks from
    /// actual timer/command completions even when a new turn is already running.
    pub bg_task_started_turn: HashMap<String, Option<String>>,
    /// Background `toolCallId`s started in the current turn that have not emitted `ToolCompleted`
    /// yet; settled as succeeded on `TurnOutcome::Completed` so chat cards do not render active
    /// timers or daemons as failed.
    pub turn_in_progress_bg_tool_calls: std::collections::HashSet<String>,
    /// Background `toolCallId`s whose chat card was already settled at turn end. Their later
    /// terminal `tool_call_update` (timer fired, daemon exited) only ends the background task and
    /// must not emit a second `ToolCompleted`, which would add a nameless card to a later turn.
    pub settled_bg_tool_calls: std::collections::HashSet<String>,
    /// Active suppressed Antigravity `update_steps` calls (`tool_call_key` -> monotonic sequence,
    /// or `0` for non-live calls so they stay suppressed without publishing into a live turn).
    pub suppressed_update_steps: HashMap<ToolCallKey, u64>,
    /// Bounded FIFO set of retired Antigravity `update_steps` keys retained across turns so
    /// delayed updates and completions are silently discarded.
    pub retired_suppressed_keys: std::collections::HashSet<ToolCallKey>,
    pub retired_suppressed_queue: std::collections::VecDeque<ToolCallKey>,
    /// Bounded FIFO set of unrecognized live provisional card keys from finished turns so delayed
    /// orphan `update_steps` updates cannot claim a fresh checklist sequence in a subsequent turn.
    pub retired_provisional_checklist_keys: std::collections::HashSet<ToolCallKey>,
    pub retired_provisional_checklist_queue: std::collections::VecDeque<ToolCallKey>,
    /// Per-turn monotonic checklist sequence counter and highest published / confirmed checklist
    /// barriers (bumped on live `update_steps` calls and live ACP `Plan` snapshots).
    pub next_checklist_seq: u64,
    pub last_published_checklist_seq: u64,
    pub last_confirmed_checklist_seq: u64,
    pub vendor: super::AcpVendor,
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
    pub actual_effort: Arc<std::sync::Mutex<Option<String>>>,
    pub requested_model: String,
    pub bound_worktree_root: Option<PathBuf>,
    pub active_turn_id: Option<String>,
    /// In-flight `session/prompt` RPC IDs belonging to the active lead turn. When a mid-turn
    /// steer `session/prompt` arrives on Antigravity (`agy`), the server immediately resolves
    /// the older `session/prompt` RPC with `stopReason: "end_turn"` and hands execution over to
    /// the newer steer RPC. Keeping all in-flight RPC IDs here ensures only the final settling
    /// RPC clears `active_turn_id` and emits `TurnTerminal`.
    pub in_flight_prompt_rpcs: std::collections::HashSet<AcpRequestId>,
    /// Whether the active lead turn switched native mode to `"plan"` and must restore on final settle.
    pub active_turn_plan: bool,
    /// Whether the active lead turn is an `/compact` run that emits `TurnActivity::Compacted`.
    pub active_turn_compacting: bool,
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
    fn evict_oldest_suppressed_update_steps_if_full(&mut self) {
        if self.suppressed_update_steps.len() < MAX_SUPPRESSED_UPDATE_STEPS {
            return;
        }
        if let Some((&oldest_key, _)) = self
            .suppressed_update_steps
            .iter()
            .min_by_key(|(_, &seq)| seq)
        {
            self.suppressed_update_steps.remove(&oldest_key);
            self.retire_suppressed_key(oldest_key);
        }
    }

    fn alloc_checklist_seq(&mut self) -> u64 {
        self.next_checklist_seq = self.next_checklist_seq.saturating_add(1);
        self.next_checklist_seq
    }

    fn alloc_suppressed_update_steps_seq(&mut self, key: ToolCallKey) -> u64 {
        if let Some(&seq) = self.suppressed_update_steps.get(&key) {
            return seq;
        }
        let seq = self.alloc_checklist_seq();
        self.evict_oldest_suppressed_update_steps_if_full();
        self.suppressed_update_steps.insert(key, seq);
        seq
    }

    /// Retires non-live (`seq == 0`) suppressed `update_steps` keys when a detached wake settles.
    fn retire_detached_wake_update_steps(&mut self) {
        let keys: Vec<ToolCallKey> = self
            .suppressed_update_steps
            .iter()
            .filter_map(|(&k, &seq)| (seq == 0).then_some(k))
            .collect();
        for key in keys {
            self.suppressed_update_steps.remove(&key);
            self.retire_suppressed_key(key);
        }
    }

    /// Advances the checklist barrier when a live ACP `Plan` snapshot is emitted so older
    /// `update_steps` calls completing later cannot overwrite the newer plan.
    fn fence_checklist_for_plan(&mut self) {
        if !self.is_antigravity {
            return;
        }
        self.next_checklist_seq = self.next_checklist_seq.saturating_add(1);
        self.last_published_checklist_seq = self.next_checklist_seq;
        self.last_confirmed_checklist_seq = self.next_checklist_seq;
    }

    /// Records a retired suppressed `update_steps` key across turns so delayed updates and
    /// completions are silently discarded.
    pub(crate) fn retire_suppressed_key(&mut self, key: ToolCallKey) {
        if !self.is_antigravity {
            return;
        }
        if self.retired_suppressed_keys.insert(key) {
            if self.retired_suppressed_queue.len() >= MAX_RETIRED_SUPPRESSED_KEYS {
                if let Some(oldest) = self.retired_suppressed_queue.pop_front() {
                    self.retired_suppressed_keys.remove(&oldest);
                }
            }
            self.retired_suppressed_queue.push_back(key);
        }
    }

    fn retire_provisional_checklist_key(&mut self, key: ToolCallKey) {
        if !self.is_antigravity {
            return;
        }
        if self.retired_provisional_checklist_keys.insert(key) {
            if self.retired_provisional_checklist_queue.len() >= MAX_RETIRED_SUPPRESSED_KEYS {
                if let Some(oldest) = self.retired_provisional_checklist_queue.pop_front() {
                    self.retired_provisional_checklist_keys.remove(&oldest);
                }
            }
            self.retired_provisional_checklist_queue.push_back(key);
        }
    }

    fn remove_started_tool_card(&mut self, tool_call_id: &str) {
        if let Some(removed) = self.started_tool_cards.remove(tool_call_id) {
            if self.is_antigravity {
                let key = tool_call_key(tool_call_id);
                self.retire_provisional_checklist_key(key);
                if removed.recognized_checklist {
                    self.retire_suppressed_key(key);
                }
            }
        }
    }

    fn clear_started_tool_cards_with_retirement(&mut self) {
        if self.is_antigravity {
            let entries: Vec<(ToolCallKey, bool)> = self
                .started_tool_cards
                .iter()
                .map(|(id, card)| (tool_call_key(id), card.recognized_checklist))
                .collect();
            for (key, recognized) in entries {
                self.retire_provisional_checklist_key(key);
                if recognized {
                    self.retire_suppressed_key(key);
                }
            }
        }
        self.started_tool_cards.clear();
    }

    /// Resets per-turn `update_steps` state at turn end while retiring active suppressed keys so
    /// delayed post-turn updates cannot leak or overwrite a subsequent turn's checklist.
    pub fn end_turn_update_steps(&mut self) {
        if self.is_antigravity {
            let mut suppressed_keys: Vec<ToolCallKey> =
                self.suppressed_update_steps.keys().copied().collect();
            let mut provisional_keys = Vec::new();
            for (id, card) in &self.started_tool_cards {
                let key = tool_call_key(id);
                provisional_keys.push(key);
                if card.recognized_checklist {
                    suppressed_keys.push(key);
                }
            }
            for key in suppressed_keys {
                self.retire_suppressed_key(key);
            }
            for key in provisional_keys {
                self.retire_provisional_checklist_key(key);
            }
        }
        self.suppressed_update_steps.clear();
        self.next_checklist_seq = 0;
        self.last_published_checklist_seq = 0;
        self.last_confirmed_checklist_seq = 0;
    }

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

    fn resolve_bg_task_id(&self, raw_id: &str) -> String {
        self.bg_task_aliases
            .get(raw_id)
            .cloned()
            .unwrap_or_else(|| raw_id.to_owned())
    }

    /// Records that the chat card of a still-running background tool was settled at turn end, so
    /// its later terminal update does not emit a second `ToolCompleted`. Bounded: an arbitrary
    /// entry is dropped when full (a dropped entry only risks one duplicate card).
    pub fn note_settled_bg_tool_call(&mut self, tool_call_id: &str) {
        if self.settled_bg_tool_calls.len() >= 64
            && !self.settled_bg_tool_calls.contains(tool_call_id)
        {
            if let Some(evict) = self.settled_bg_tool_calls.iter().next().cloned() {
                self.settled_bg_tool_calls.remove(&evict);
            }
        }
        self.settled_bg_tool_calls.insert(tool_call_id.to_owned());
    }

    fn resolve_kill_bg_task_id(&self, raw_id: &str) -> String {
        let resolved = self.resolve_bg_task_id(raw_id);
        if self.active_bg_tasks.contains_key(&resolved) {
            return resolved;
        }
        // Fall back to the sole tracked task only while its native task ID is still unknown
        // (no explicit ID at start, no alias learned since). A task whose ID we already know
        // cannot be the target of a kill naming a different ID.
        if self.active_bg_tasks.len() == 1 {
            if let Some(sole_id) = self.active_bg_tasks.keys().next() {
                let started_without_native_id = self
                    .bg_tool_call_to_task_id
                    .get(sole_id)
                    .is_some_and(|mapped| mapped == sole_id);
                let has_alias = self
                    .bg_task_aliases
                    .values()
                    .any(|mapped| mapped == sole_id);
                if started_without_native_id && !has_alias {
                    return sole_id.clone();
                }
            }
        }
        tracing::debug!(
            raw_id,
            resolved = %resolved,
            active_count = self.active_bg_tasks.len(),
            "ACP manage_task(kill) did not match a tracked background task id"
        );
        resolved
    }

    fn record_bg_task_alias(&mut self, external_id: String, emitted_id: &str) {
        if !external_id.is_empty()
            && external_id != emitted_id
            && (self.bg_task_aliases.len() < 64 || self.bg_task_aliases.contains_key(&external_id))
        {
            self.bg_task_aliases
                .insert(external_id, emitted_id.to_owned());
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn start_bg_task(
        &mut self,
        tool_call_id: &str,
        emitted_id: String,
        external_alias: Option<String>,
        kind: acr_core::runtime::BackgroundTaskKind,
        title: String,
        schedule: Option<String>,
        mark_turn_in_progress: bool,
    ) -> DriverEvent {
        if self.active_bg_tasks.len() < 64 || self.active_bg_tasks.contains_key(&emitted_id) {
            self.active_bg_tasks.insert(emitted_id.clone(), kind);
        }
        if self.bg_task_started_turn.len() < 64
            || self.bg_task_started_turn.contains_key(&emitted_id)
        {
            self.bg_task_started_turn
                .insert(emitted_id.clone(), self.active_turn_id.clone());
        }
        if self.bg_tool_call_to_task_id.len() < 64
            || self.bg_tool_call_to_task_id.contains_key(tool_call_id)
        {
            self.bg_tool_call_to_task_id
                .insert(tool_call_id.to_owned(), emitted_id.clone());
        }
        if let Some(alias) = external_alias {
            self.record_bg_task_alias(alias, &emitted_id);
        }
        if mark_turn_in_progress && self.turn_in_progress_bg_tool_calls.len() < 64 {
            self.turn_in_progress_bg_tool_calls
                .insert(tool_call_id.to_owned());
        }
        DriverEvent::BackgroundTaskStarted {
            task_id: emitted_id,
            task_kind: kind,
            title,
            detail: None,
            schedule,
        }
    }

    fn remove_active_bg_task(&mut self, emitted_id: &str) -> bool {
        let removed = self.active_bg_tasks.remove(emitted_id).is_some();
        let matched_tool_calls: Vec<String> = self
            .bg_tool_call_to_task_id
            .iter()
            .filter_map(|(tc_id, mapped)| (mapped == emitted_id).then_some(tc_id.clone()))
            .collect();
        for tc_id in matched_tool_calls {
            self.turn_in_progress_bg_tool_calls.remove(&tc_id);
        }
        self.bg_tool_call_to_task_id
            .retain(|_, mapped| mapped != emitted_id);
        self.bg_task_aliases
            .retain(|_, mapped| mapped != emitted_id);
        self.bg_task_started_turn.remove(emitted_id);
        removed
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
                optional: false,
                default_answers: Vec::new(),
                rules: None,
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
                name,
                args,
                title,
                kind,
                raw_input,
                locations,
                status,
                content,
                raw_output,
            } => {
                if state.is_antigravity {
                    let key = tool_call_key(&tool_call_id);
                    if state.retired_suppressed_keys.contains(&key) {
                        return out;
                    }
                    let has_any_diff = content_has_diff(content.as_ref())
                        || state.pending_file_diffs.contains_key(&tool_call_id);
                    if state.retired_provisional_checklist_keys.contains(&key) && !has_any_diff {
                        let has_steps =
                            super::antigravity::extract_antigravity_task_list(raw_input.as_ref())
                                .is_some()
                                || super::antigravity::extract_antigravity_task_list(args.as_ref())
                                    .is_some();
                        if super::antigravity::is_antigravity_update_steps(
                            name.as_deref(),
                            title.as_deref(),
                            kind.as_deref(),
                            has_steps,
                        ) {
                            state.retire_suppressed_key(key);
                            return out;
                        }
                    }
                }
                let effective_input = raw_input.as_ref().or(args.as_ref());
                let turn_id = if let Some(tid) = &state.active_turn_id {
                    tid.clone()
                } else if origin == EventOrigin::AutonomousWake {
                    // P1.10: Open detached wake tracking on tool-only wake work as well!
                    state.ensure_detached_wake_id(&update_params.session_id)
                } else {
                    format!("acp-replay-{}", update_params.session_id)
                };
                if state.is_antigravity {
                    let key = tool_call_key(&tool_call_id);
                    let has_any_diff = content_has_diff(content.as_ref())
                        || state.pending_file_diffs.contains_key(&tool_call_id);
                    if has_any_diff {
                        state.suppressed_update_steps.remove(&key);
                    } else if state.started_tool_cards.contains_key(&tool_call_id) {
                        maybe_publish_provisional_card_update_steps(
                            state,
                            fence,
                            &update_params.session_id,
                            origin,
                            now,
                            &tool_call_id,
                            name.as_deref(),
                            title.as_deref(),
                            kind.as_deref(),
                            status.as_deref(),
                            raw_input.as_ref(),
                            args.as_ref(),
                            &mut out,
                        );
                    } else {
                        let has_steps =
                            super::antigravity::extract_antigravity_task_list(raw_input.as_ref())
                                .is_some()
                                || super::antigravity::extract_antigravity_task_list(args.as_ref())
                                    .is_some();
                        if state.suppressed_update_steps.contains_key(&key)
                            || super::antigravity::is_antigravity_update_steps(
                                name.as_deref(),
                                title.as_deref(),
                                kind.as_deref(),
                                has_steps,
                            )
                        {
                            if state.retired_provisional_checklist_keys.contains(&key) {
                                state.retire_suppressed_key(key);
                                return out;
                            }
                            handle_suppressed_update_steps(
                                state,
                                fence,
                                &update_params.session_id,
                                origin,
                                now,
                                key,
                                status.as_deref(),
                                raw_input.as_ref(),
                                args.as_ref(),
                                &mut out,
                            );
                            return out;
                        }
                    }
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
                    if let Some(diff_content) =
                        content.as_ref().filter(|c| acp_has_diff(c)).cloned()
                    {
                        if state.pending_file_diffs.len() < 16 {
                            state
                                .pending_file_diffs
                                .insert(tool_call_id.clone(), diff_content);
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
                    .or_else(|| name.clone())
                    .or_else(|| kind.clone())
                    .unwrap_or_else(|| "tool".to_string());
                let lower = tool_name.to_ascii_lowercase();
                // `session/load` replays history from a previous process: its timers, schedules
                // and daemons died with that process, so never track them as running.
                if let Some(bg_tool) = detect_acp_bg_tool(&lower, raw_input.as_ref())
                    .filter(|_| origin != EventOrigin::HistoryReplay)
                {
                    let st = status.as_deref();
                    if !matches!(st, Some("failed" | "cancelled")) {
                        match bg_tool.tool_kind {
                            AcpBgToolKind::Schedule {
                                kind: bg_kind,
                                title: bg_title,
                                schedule,
                            } => {
                                if st == Some("pending") {
                                    if state.pending_bg_tools.len() < 32 {
                                        state.pending_bg_tools.insert(
                                            tool_call_id.clone(),
                                            PendingAcpBgTool {
                                                tool_kind: AcpBgToolKind::Schedule {
                                                    kind: bg_kind,
                                                    title: bg_title,
                                                    schedule,
                                                },
                                            },
                                        );
                                    }
                                } else {
                                    let explicit_id =
                                        extract_acp_bg_output_task_id(None, content.as_ref());
                                    let emitted_id =
                                        explicit_id.clone().unwrap_or_else(|| tool_call_id.clone());
                                    let ev = state.start_bg_task(
                                        &tool_call_id,
                                        emitted_id,
                                        explicit_id,
                                        bg_kind,
                                        bg_title,
                                        schedule,
                                        st != Some("completed"),
                                    );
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
                            AcpBgToolKind::Command {
                                title: bg_title,
                                is_daemon,
                            } => {
                                if st == Some("completed") {
                                    let (confirmed, explicit_id) =
                                        command_output_confirms_background(
                                            None,
                                            content.as_ref(),
                                            is_daemon,
                                        );
                                    if confirmed {
                                        let emitted_id = explicit_id
                                            .clone()
                                            .unwrap_or_else(|| tool_call_id.clone());
                                        let ev = state.start_bg_task(
                                            &tool_call_id,
                                            emitted_id,
                                            explicit_id,
                                            acr_core::runtime::BackgroundTaskKind::Command,
                                            bg_title,
                                            None,
                                            false,
                                        );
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
                                } else if st == Some("in_progress") {
                                    let (confirmed, explicit_id) =
                                        command_output_confirms_background(
                                            None,
                                            content.as_ref(),
                                            is_daemon,
                                        );
                                    if confirmed {
                                        let emitted_id = explicit_id
                                            .clone()
                                            .unwrap_or_else(|| tool_call_id.clone());
                                        let ev = state.start_bg_task(
                                            &tool_call_id,
                                            emitted_id,
                                            explicit_id,
                                            acr_core::runtime::BackgroundTaskKind::Command,
                                            bg_title,
                                            None,
                                            true,
                                        );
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
                                    } else if state.pending_bg_tools.len() < 32 {
                                        state.pending_bg_tools.insert(
                                            tool_call_id.clone(),
                                            PendingAcpBgTool {
                                                tool_kind: AcpBgToolKind::Command {
                                                    title: bg_title,
                                                    is_daemon,
                                                },
                                            },
                                        );
                                    }
                                } else if state.pending_bg_tools.len() < 32 {
                                    state.pending_bg_tools.insert(
                                        tool_call_id.clone(),
                                        PendingAcpBgTool {
                                            tool_kind: AcpBgToolKind::Command {
                                                title: bg_title,
                                                is_daemon,
                                            },
                                        },
                                    );
                                }
                            }
                            AcpBgToolKind::Kill { task_id } => {
                                if st == Some("completed") {
                                    let resolved_id = state.resolve_kill_bg_task_id(&task_id);
                                    state.remove_active_bg_task(&resolved_id);
                                    out.events.push((
                                        true,
                                        FencedDriverEvent {
                                            fence: fence.clone(),
                                            thread_scope: ThreadScope::Lead,
                                            origin,
                                            emitted_at: now,
                                            event: DriverEvent::BackgroundTaskEnded {
                                                task_id: resolved_id,
                                                status:
                                                    acr_core::runtime::BackgroundTaskStatus::Stopped,
                                                detail: None,
                                            },
                                        },
                                    ));
                                } else if state.pending_bg_tools.len() < 32 {
                                    state.pending_bg_tools.insert(
                                        tool_call_id.clone(),
                                        PendingAcpBgTool {
                                            tool_kind: AcpBgToolKind::Kill { task_id },
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
                let manages_children = state.is_antigravity
                    && acp_tool_labels(name.as_deref(), title.as_deref(), kind.as_deref())
                        .any(|s| acp_tool_token(s).eq_ignore_ascii_case("manage_subagents"));
                if manages_children && origin != EventOrigin::HistoryReplay {
                    if let Some(targets) = subagent_stop_targets(state, effective_input) {
                        match status.as_deref() {
                            Some("completed") => {
                                let count = content.as_ref().and_then(stopped_subagent_count);
                                for id in retire_stopped_children(state, targets, count) {
                                    out.events
                                        .push(acp_child_completed(fence, origin, now, id, None));
                                }
                            }
                            Some("cancelled" | "failed") => {}
                            _ if state.pending_subagent_stops.len() < 64 => {
                                state
                                    .pending_subagent_stops
                                    .insert(tool_call_id.clone(), targets);
                            }
                            _ => {}
                        }
                    }
                }
                if !manages_children
                    && origin != EventOrigin::HistoryReplay
                    && is_acp_subagent_tool(
                        name.as_deref(),
                        title.as_deref(),
                        kind.as_deref(),
                        effective_input,
                    )
                {
                    let (nickname, role_label) = extract_acp_subagent_metadata(
                        name.as_deref(),
                        title.as_deref(),
                        effective_input,
                    );
                    let is_async_launch = is_acp_async_subagent_launch(
                        name.as_deref(),
                        title.as_deref(),
                        kind.as_deref(),
                        effective_input,
                    );
                    let st = status.as_deref();
                    let spawn_prompt = effective_input.and_then(|v| {
                        v.get("Prompt")
                            .or_else(|| v.get("prompt"))
                            .or_else(|| v.get("task"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    });
                    if !matches!(st, Some("failed" | "cancelled"))
                        && (state.active_subagents.len() < 64
                            || state.active_subagents.contains_key(&tool_call_id))
                    {
                        let ack_received = is_async_launch && st == Some("completed");
                        let conversation_id = if ack_received {
                            content.as_ref().and_then(launch_conversation_id)
                        } else {
                            None
                        };
                        state.active_subagents.insert(
                            tool_call_id.clone(),
                            ActiveAcpSubagent {
                                is_async_launch,
                                conversation_id: conversation_id.clone(),
                                authoritative_conversation_id: conversation_id.clone(),
                                launch_ack_received: ack_received,
                                is_idle: false,
                            },
                        );
                        if state.is_antigravity
                            && is_async_launch
                            && state.subagent_transcript_requests.len() < 64
                        {
                            let role = effective_input.and_then(|v| {
                                v.get("Role")
                                    .or_else(|| v.get("role"))
                                    .and_then(Value::as_str)
                                    .map(str::to_owned)
                            });
                            state.subagent_transcript_requests.push(
                                super::subagent_transcript::AgySubagentTranscriptRequest {
                                    child_id: tool_call_id.clone(),
                                    conversation_id,
                                    turn_id: turn_id.clone(),
                                    role,
                                    prompt: spawn_prompt.clone(),
                                    spawned_at: now,
                                },
                            );
                        }
                    }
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
                                    nickname,
                                    role_label,
                                    native_thread_id: None,
                                    address_handle: ChildAddressHandle::ParentRelayOnly {
                                        tool_use_id: tool_call_id.clone(),
                                    },
                                    interaction_tier: SubagentInteractionTier::SteerViaLead,
                                    supported_actions: vec![
                                        SubagentAction::ApproveOrAnswer,
                                        SubagentAction::SteerViaLead,
                                    ],
                                    depth: 1,
                                },
                            },
                        },
                    ));
                    if let Some(prompt_text) = spawn_prompt {
                        let mut text = String::new();
                        crate::protocol::append_bounded_text(
                            &mut text,
                            &redact_sensitive_text(&prompt_text),
                            crate::protocol::MAX_ASSISTANT_TEXT_BYTES,
                        );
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
                                event: DriverEvent::ChildPrompt {
                                    turn_id: turn_id.clone(),
                                    child_id: tool_call_id.clone(),
                                    item_id: Some("step-0".to_owned()),
                                    text,
                                },
                            },
                        ));
                    }
                    if matches!(st, Some("failed" | "cancelled")) {
                        let summary = extract_acp_tool_output_summary(None, content.as_ref())
                            .or_else(|| st.map(str::to_owned));
                        out.events.push(acp_child_completed(
                            fence,
                            origin,
                            now,
                            tool_call_id,
                            summary,
                        ));
                    } else if st == Some("completed") && !is_async_launch {
                        if let Some(summary) =
                            extract_acp_tool_output_summary(None, content.as_ref())
                        {
                            state.active_subagents.remove(&tool_call_id);
                            out.events.push(acp_child_completed(
                                fence,
                                origin,
                                now,
                                tool_call_id,
                                Some(summary),
                            ));
                        }
                    }
                } else {
                    if state.is_antigravity
                        && origin != EventOrigin::HistoryReplay
                        && acp_tool_labels(name.as_deref(), title.as_deref(), kind.as_deref())
                            .any(|s| acp_tool_token(s).eq_ignore_ascii_case("send_message"))
                    {
                        if let Some(recipient) = effective_input.and_then(|v| {
                            v.get("Recipient")
                                .or_else(|| v.get("recipient"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                        }) {
                            let matched_child_id = state
                                .active_subagents
                                .iter_mut()
                                .find(|(_, child)| {
                                    child.is_async_launch
                                        && child.conversation_id.as_deref() == Some(recipient)
                                })
                                .map(|(cid, child)| {
                                    child.is_idle = false;
                                    cid.clone()
                                });
                            if let Some(woken_child_id) = matched_child_id {
                                if state.subagent_wake_requests.len() < 64 {
                                    state
                                        .subagent_wake_requests
                                        .push((woken_child_id.clone(), turn_id.clone()));
                                }
                                out.events.push(acp_child_updated(
                                    fence,
                                    origin,
                                    now,
                                    woken_child_id,
                                    "Running".to_string(),
                                    None,
                                    Some(acr_core::domain::SubagentLifecycleState::Running),
                                ));
                            }
                        }
                    }
                    let redacted_input = effective_input
                        .map(redact_json_value)
                        .unwrap_or(Value::Null);
                    let parsed_command = Some(
                        crate::tool_parser::acp_tool_parser(state.vendor).parse_command(
                            &crate::tool_parser::ToolCommandContext {
                                tool_name: &tool_name,
                                native_name: name.as_deref(),
                                title: title.as_deref(),
                                category: kind.as_deref(),
                                input: &redacted_input,
                                locations: locations.as_ref(),
                            },
                        ),
                    );
                    let (tc_terminal, tc_succeeded) = is_terminal_acp_status(status.as_deref());
                    if !tc_terminal {
                        // Cards that never closed (a cancelled turn, a replayed history) are stale
                        // by now; drop them rather than stop taking new ones.
                        if state.started_tool_cards.len() >= MAX_STARTED_TOOL_CARDS
                            && !state.started_tool_cards.contains_key(&tool_call_id)
                        {
                            state.clear_started_tool_cards_with_retirement();
                        }
                        let existing = state.started_tool_cards.get(&tool_call_id);
                        let card_origin = existing.map_or(origin, |c| c.origin);
                        let recognized_checklist =
                            existing.is_some_and(|c| c.recognized_checklist);
                        let existing_provisional_steps =
                            existing.and_then(|c| c.provisional_steps.clone());
                        let checklist_seq = match existing {
                            Some(c) => c.checklist_seq,
                            None if state.is_antigravity && origin == EventOrigin::LiveTurn => {
                                Some(state.alloc_checklist_seq())
                            }
                            None => None,
                        };
                        let provisional_steps = if checklist_seq.is_some() && !recognized_checklist
                        {
                            super::antigravity::extract_antigravity_task_list(raw_input.as_ref())
                                .or_else(|| {
                                    super::antigravity::extract_antigravity_task_list(args.as_ref())
                                })
                                .or(existing_provisional_steps)
                        } else {
                            None
                        };
                        state.started_tool_cards.insert(
                            tool_call_id.clone(),
                            StartedAcpToolCard {
                                turn_id: turn_id.clone(),
                                origin: card_origin,
                                checklist_seq,
                                recognized_checklist,
                                provisional_steps,
                                name: name.clone(),
                                title: title.clone(),
                                kind: kind.clone(),
                                input: redacted_input.clone(),
                                locations: locations.clone(),
                            },
                        );
                    } else {
                        state.remove_started_tool_card(&tool_call_id);
                    }
                    out.events.push((
                        false,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::ToolStarted {
                                turn_id: turn_id.clone(),
                                child_id: None,
                                tool_call_id: tool_call_id.clone(),
                                tool_name: tool_name.clone(),
                                input: redacted_input,
                                category: kind.clone(),
                                parsed_command,
                            },
                        },
                    ));
                    // ACP lets the first `tool_call` frame already carry a terminal status (agy
                    // reports finished edits this way). No `tool_call_update` follows, so close the
                    // card here or it reads as failed once the turn ends.
                    if tc_terminal {
                        // A background tool confirmed on this same frame keeps running after its
                        // card closes. Remember that the card is settled, so its later terminal
                        // update ends the task without closing the card a second time.
                        if state.bg_tool_call_to_task_id.contains_key(&tool_call_id) {
                            state.note_settled_bg_tool_call(&tool_call_id);
                        }
                        let redacted_val = raw_output.as_ref().map(redact_json_value);
                        let redacted_out = redacted_val.as_ref().map(|v| v.to_string());
                        let fallback_content_val = if redacted_val.is_none() {
                            content.as_ref().map(redact_json_value)
                        } else {
                            None
                        };
                        let parsed_output = crate::tool_parser::acp_tool_parser(state.vendor)
                            .parse_output(
                                title.as_deref().unwrap_or_default(),
                                redacted_val.as_ref().or(fallback_content_val.as_ref()),
                                redacted_out.as_deref(),
                            );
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
                                    succeeded: tc_succeeded,
                                    output_summary: redacted_out,
                                    parsed_output,
                                },
                            },
                        ));
                    }
                }
            }
            AcpSessionUpdate::ToolCallUpdate {
                tool_call_id,
                name,
                args,
                status,
                title,
                kind,
                raw_input,
                locations,
                raw_output,
                content,
            } => {
                if state.is_antigravity {
                    let key = tool_call_key(&tool_call_id);
                    if state.retired_suppressed_keys.contains(&key) {
                        return out;
                    }
                    let has_any_diff = content_has_diff(content.as_ref())
                        || state.pending_file_diffs.contains_key(&tool_call_id);
                    if has_any_diff {
                        if state.suppressed_update_steps.remove(&key).is_some()
                            && !state.started_tool_cards.contains_key(&tool_call_id)
                        {
                            let turn_id = if let Some(tid) = &state.active_turn_id {
                                tid.clone()
                            } else if origin == EventOrigin::AutonomousWake {
                                state.ensure_detached_wake_id(&update_params.session_id)
                            } else {
                                format!("acp-replay-{}", update_params.session_id)
                            };
                            let tool_name = title
                                .clone()
                                .or_else(|| name.clone())
                                .or_else(|| kind.clone())
                                .unwrap_or_else(|| "tool".to_string());
                            let redacted_input = raw_input
                                .as_ref()
                                .or(args.as_ref())
                                .map(redact_json_value)
                                .unwrap_or(Value::Null);
                            let parsed_command = Some(
                                crate::tool_parser::acp_tool_parser(state.vendor).parse_command(
                                    &crate::tool_parser::ToolCommandContext {
                                        tool_name: &tool_name,
                                        native_name: name.as_deref(),
                                        title: title.as_deref(),
                                        category: kind.as_deref(),
                                        input: &redacted_input,
                                        locations: locations.as_ref(),
                                    },
                                ),
                            );
                            if !matches!(
                                status.as_deref(),
                                Some("completed" | "failed" | "cancelled")
                            ) {
                                if state.started_tool_cards.len() >= MAX_STARTED_TOOL_CARDS {
                                    state.clear_started_tool_cards_with_retirement();
                                }
                                state.started_tool_cards.insert(
                                    tool_call_id.clone(),
                                    StartedAcpToolCard {
                                        turn_id: turn_id.clone(),
                                        origin,
                                        checklist_seq: None,
                                        recognized_checklist: false,
                                        provisional_steps: None,
                                        name: name.clone(),
                                        title: title.clone(),
                                        kind: kind.clone(),
                                        input: redacted_input.clone(),
                                        locations: locations.clone(),
                                    },
                                );
                            }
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
                                        tool_call_id: tool_call_id.clone(),
                                        tool_name,
                                        input: redacted_input,
                                        category: kind.clone(),
                                        parsed_command,
                                    },
                                },
                            ));
                        }
                    } else if state.started_tool_cards.contains_key(&tool_call_id) {
                        maybe_publish_provisional_card_update_steps(
                            state,
                            fence,
                            &update_params.session_id,
                            origin,
                            now,
                            &tool_call_id,
                            name.as_deref(),
                            title.as_deref(),
                            kind.as_deref(),
                            status.as_deref(),
                            raw_input.as_ref(),
                            args.as_ref(),
                            &mut out,
                        );
                    } else {
                        let already_suppressed = state.suppressed_update_steps.contains_key(&key);
                        let has_steps =
                            super::antigravity::extract_antigravity_task_list(raw_input.as_ref())
                                .is_some()
                                || super::antigravity::extract_antigravity_task_list(args.as_ref())
                                    .is_some();
                        let orphan_update_steps = !already_suppressed
                            && super::antigravity::is_antigravity_update_steps(
                                name.as_deref(),
                                title.as_deref(),
                                kind.as_deref(),
                                has_steps,
                            );
                        if already_suppressed || orphan_update_steps {
                            if orphan_update_steps
                                && state.retired_provisional_checklist_keys.contains(&key)
                            {
                                state.retire_suppressed_key(key);
                                return out;
                            }
                            handle_suppressed_update_steps(
                                state,
                                fence,
                                &update_params.session_id,
                                origin,
                                now,
                                key,
                                status.as_deref(),
                                raw_input.as_ref(),
                                args.as_ref(),
                                &mut out,
                            );
                            return out;
                        }
                    }
                }
                if origin != EventOrigin::HistoryReplay
                    && matches!(
                        status.as_deref(),
                        Some("completed" | "failed" | "cancelled")
                    )
                {
                    if let Some(targets) = state.pending_subagent_stops.remove(&tool_call_id) {
                        let count = raw_output
                            .as_ref()
                            .and_then(stopped_subagent_count)
                            .or_else(|| content.as_ref().and_then(stopped_subagent_count));
                        if status.as_deref() == Some("completed") {
                            for id in retire_stopped_children(state, targets, count) {
                                out.events
                                    .push(acp_child_completed(fence, origin, now, id, None));
                            }
                        }
                    }
                }
                if let Some(active_sub) = state.active_subagents.get_mut(&tool_call_id) {
                    let st = status.as_deref();
                    if active_sub.is_async_launch
                        && st == Some("completed")
                        && origin != EventOrigin::HistoryReplay
                    {
                        active_sub.launch_ack_received = true;
                        let ack_conv_id = raw_output
                            .as_ref()
                            .and_then(launch_conversation_id)
                            .or_else(|| content.as_ref().and_then(launch_conversation_id));
                        if let Some(auth_id) = ack_conv_id {
                            active_sub.authoritative_conversation_id = Some(auth_id.clone());
                            active_sub.conversation_id = Some(auth_id);
                        }
                        if state.is_antigravity && state.subagent_launch_acks.len() < 128 {
                            state.subagent_launch_acks.push((
                                tool_call_id.clone(),
                                active_sub.authoritative_conversation_id.clone(),
                            ));
                        }
                    }
                    let summary =
                        extract_acp_tool_output_summary(raw_output.as_ref(), content.as_ref());
                    match st {
                        Some("failed" | "cancelled") => {
                            state.active_subagents.remove(&tool_call_id);
                            out.events.push(acp_child_completed(
                                fence,
                                origin,
                                now,
                                tool_call_id,
                                summary.or_else(|| st.map(str::to_owned)),
                            ));
                        }
                        Some("completed") if !active_sub.is_async_launch && summary.is_some() => {
                            let child_turn_id = state
                                .active_turn_id
                                .clone()
                                .unwrap_or_else(|| format!("acp-child-{tool_call_id}"));
                            if let Some(ref reply_text) = summary {
                                if !reply_text.trim().is_empty() {
                                    out.events.push((
                                        false,
                                        FencedDriverEvent {
                                            fence: fence.clone(),
                                            thread_scope: ThreadScope::Child {
                                                child_id: tool_call_id.clone(),
                                                native_thread_id: None,
                                            },
                                            origin,
                                            emitted_at: now,
                                            event: DriverEvent::AssistantSnapshot {
                                                turn_id: child_turn_id,
                                                item_id: Some(format!("acp-sync-{tool_call_id}")),
                                                text: reply_text.clone(),
                                                truncated: false,
                                            },
                                        },
                                    ));
                                }
                            }
                            state.active_subagents.remove(&tool_call_id);
                            out.events.push(acp_child_completed(
                                fence,
                                origin,
                                now,
                                tool_call_id,
                                summary,
                            ));
                        }
                        _ => {
                            let status_label = match st {
                                Some("pending") => "Pending".to_string(),
                                _ => "Running".to_string(),
                            };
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
                                        event: SubagentEvent::Updated {
                                            child_id: tool_call_id,
                                            status_label,
                                            active_tool: None,
                                            lifecycle_state: Some(
                                                acr_core::domain::SubagentLifecycleState::Running,
                                            ),
                                        },
                                    },
                                },
                            ));
                        }
                    }
                    return out;
                }
                if let Some(card) = refresh_started_tool_card(
                    state,
                    &tool_call_id,
                    name.as_deref(),
                    title.as_deref(),
                    kind.as_deref(),
                    raw_input.as_ref().or(args.as_ref()),
                    locations.as_ref(),
                ) {
                    let tool_name = card
                        .title
                        .clone()
                        .or_else(|| card.name.clone())
                        .or_else(|| card.kind.clone())
                        .unwrap_or_else(|| "tool".to_string());
                    let parsed_command = Some(
                        crate::tool_parser::acp_tool_parser(state.vendor).parse_command(
                            &crate::tool_parser::ToolCommandContext {
                                tool_name: &tool_name,
                                native_name: card.name.as_deref(),
                                title: card.title.as_deref(),
                                category: card.kind.as_deref(),
                                input: &card.input,
                                locations: card.locations.as_ref(),
                            },
                        ),
                    );
                    out.events.push((
                        false,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::ToolStarted {
                                turn_id: card.turn_id,
                                child_id: None,
                                tool_call_id: tool_call_id.clone(),
                                tool_name,
                                input: card.input,
                                category: card.kind,
                                parsed_command,
                            },
                        },
                    ));
                }
                if matches!(
                    status.as_deref(),
                    Some("completed" | "failed" | "cancelled")
                ) {
                    state.remove_started_tool_card(&tool_call_id);
                }
                let raw_content = content;
                let diff_content = raw_content.as_ref().filter(|c| acp_has_diff(c)).cloned();
                let st = status.as_deref();
                let track_bg = origin != EventOrigin::HistoryReplay;
                if matches!(st, Some("completed" | "failed" | "cancelled")) {
                    let st = st.unwrap();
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
                    state.turn_in_progress_bg_tool_calls.remove(&tool_call_id);
                    let card_already_settled = state.settled_bg_tool_calls.remove(&tool_call_id);
                    if let Some(emitted_id) = state
                        .bg_tool_call_to_task_id
                        .get(&tool_call_id)
                        .filter(|_| track_bg)
                        .cloned()
                    {
                        if st == "failed" || st == "cancelled" {
                            state.remove_active_bg_task(&emitted_id);
                            out.events.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Lead,
                                    origin,
                                    emitted_at: now,
                                    event: DriverEvent::BackgroundTaskEnded {
                                        task_id: emitted_id,
                                        status: if st == "failed" {
                                            acr_core::runtime::BackgroundTaskStatus::Failed
                                        } else {
                                            acr_core::runtime::BackgroundTaskStatus::Stopped
                                        },
                                        detail: None,
                                    },
                                },
                            ));
                        } else {
                            let ext_id = extract_acp_bg_output_task_id(
                                raw_output.as_ref(),
                                raw_content.as_ref(),
                            );
                            let is_registration_ack = ext_id.is_some();
                            if let Some(ext_id) = ext_id {
                                state.record_bg_task_alias(ext_id, &emitted_id);
                            }
                            let active_kind = state.active_bg_tasks.get(&emitted_id).copied();
                            let same_turn_as_start = state
                                .bg_task_started_turn
                                .get(&emitted_id)
                                .is_some_and(|started_turn| {
                                    *started_turn == state.active_turn_id
                                        && state.active_turn_id.is_some()
                                });
                            let end_status = match active_kind {
                                Some(acr_core::runtime::BackgroundTaskKind::Command) => {
                                    if let Some(code) =
                                        command_exit_code(raw_output.as_ref(), raw_content.as_ref())
                                    {
                                        Some(if code == 0 {
                                            acr_core::runtime::BackgroundTaskStatus::Completed
                                        } else {
                                            acr_core::runtime::BackgroundTaskStatus::Failed
                                        })
                                    } else if !same_turn_as_start && !is_registration_ack {
                                        Some(acr_core::runtime::BackgroundTaskStatus::Completed)
                                    } else {
                                        None
                                    }
                                }
                                Some(acr_core::runtime::BackgroundTaskKind::Timer) => {
                                    if !same_turn_as_start || !is_registration_ack {
                                        Some(acr_core::runtime::BackgroundTaskStatus::Completed)
                                    } else {
                                        None
                                    }
                                }
                                _ => None,
                            };
                            if let Some(end_status) = end_status {
                                state.remove_active_bg_task(&emitted_id);
                                out.events.push((
                                    true,
                                    FencedDriverEvent {
                                        fence: fence.clone(),
                                        thread_scope: ThreadScope::Lead,
                                        origin,
                                        emitted_at: now,
                                        event: DriverEvent::BackgroundTaskEnded {
                                            task_id: emitted_id,
                                            status: end_status,
                                            detail: None,
                                        },
                                    },
                                ));
                            }
                        }
                    } else if st == "completed" && track_bg {
                        if let Some(bg_tool) = pending_bg {
                            if let Some(ev) = finish_acp_bg_tool(
                                state,
                                &tool_call_id,
                                bg_tool,
                                raw_output.as_ref(),
                                raw_content.as_ref(),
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
                    }
                    if st == "completed" {
                        let emitted = acp_file_edits(
                            fence,
                            &turn_id,
                            origin,
                            now,
                            diff_content.as_ref().or(pending_diff.as_ref()),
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
                    if !card_already_settled {
                        let redacted_val = raw_output.as_ref().map(redact_json_value);
                        let redacted_out = redacted_val.as_ref().map(|v| v.to_string());
                        let fallback_content_val = if redacted_val.is_none() {
                            raw_content.as_ref().map(redact_json_value)
                        } else {
                            None
                        };
                        let parsed_output = crate::tool_parser::acp_tool_parser(state.vendor)
                            .parse_output(
                                title.as_deref().unwrap_or_default(),
                                redacted_val.as_ref().or(fallback_content_val.as_ref()),
                                redacted_out.as_deref(),
                            );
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
                                    parsed_output,
                                },
                            },
                        ));
                    }
                } else {
                    if let Some(emitted_id) = state
                        .bg_tool_call_to_task_id
                        .get(&tool_call_id)
                        .filter(|_| track_bg)
                        .cloned()
                    {
                        if let Some(ext_id) =
                            extract_acp_bg_output_task_id(raw_output.as_ref(), raw_content.as_ref())
                        {
                            state.record_bg_task_alias(ext_id, &emitted_id);
                        }
                    } else if let Some(pending) = state
                        .pending_bg_tools
                        .get(&tool_call_id)
                        .filter(|_| track_bg)
                        .cloned()
                    {
                        match pending.tool_kind {
                            AcpBgToolKind::Schedule {
                                kind: bg_kind,
                                title: bg_title,
                                schedule,
                            } if st == Some("in_progress") => {
                                state.pending_bg_tools.remove(&tool_call_id);
                                let explicit_id = extract_acp_bg_output_task_id(
                                    raw_output.as_ref(),
                                    raw_content.as_ref(),
                                );
                                let emitted_id =
                                    explicit_id.clone().unwrap_or_else(|| tool_call_id.clone());
                                let ev = state.start_bg_task(
                                    &tool_call_id,
                                    emitted_id,
                                    explicit_id,
                                    bg_kind,
                                    bg_title,
                                    schedule,
                                    true,
                                );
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
                            AcpBgToolKind::Command {
                                title: bg_title,
                                is_daemon,
                            } => {
                                let (confirmed, explicit_id) = command_output_confirms_background(
                                    raw_output.as_ref(),
                                    raw_content.as_ref(),
                                    is_daemon && st == Some("in_progress"),
                                );
                                if confirmed {
                                    state.pending_bg_tools.remove(&tool_call_id);
                                    let emitted_id =
                                        explicit_id.clone().unwrap_or_else(|| tool_call_id.clone());
                                    let ev = state.start_bg_task(
                                        &tool_call_id,
                                        emitted_id,
                                        explicit_id,
                                        acr_core::runtime::BackgroundTaskKind::Command,
                                        bg_title,
                                        None,
                                        true,
                                    );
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
                            _ => {}
                        }
                    } else if track_bg && (raw_input.is_some() || title.is_some()) {
                        let lower = title.as_deref().unwrap_or_default().to_ascii_lowercase();
                        if let Some(PendingAcpBgTool {
                            tool_kind:
                                AcpBgToolKind::Schedule {
                                    kind: bg_kind,
                                    title: bg_title,
                                    schedule,
                                },
                        }) = detect_acp_bg_tool(&lower, raw_input.as_ref())
                        {
                            if st != Some("pending") {
                                let explicit_id = extract_acp_bg_output_task_id(
                                    raw_output.as_ref(),
                                    raw_content.as_ref(),
                                );
                                let emitted_id =
                                    explicit_id.clone().unwrap_or_else(|| tool_call_id.clone());
                                let ev = state.start_bg_task(
                                    &tool_call_id,
                                    emitted_id,
                                    explicit_id,
                                    bg_kind,
                                    bg_title,
                                    schedule,
                                    true,
                                );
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
                    }
                    if let Some(content) = diff_content {
                        if state.pending_file_diffs.len() < 16
                            || state.pending_file_diffs.contains_key(&tool_call_id)
                        {
                            state.pending_file_diffs.insert(tool_call_id, content);
                        }
                    }
                }
            }
            AcpSessionUpdate::AvailableCommandsUpdate { available_commands } => {
                let mut entries = Vec::new();
                let mut seen_ids = std::collections::HashSet::new();
                state.native_commands.clear();
                if state.review_plan_supported {
                    let plan =
                        acr_core::command_registry::native_plan_command(!state.is_antigravity);
                    seen_ids.insert(plan.command_id.clone());
                    entries.push(plan);
                }
                for command in available_commands.into_iter().take(500) {
                    if command.user_invocable == Some(false)
                        || matches!(command.name.as_str(), "rewind" | "undo")
                    {
                        continue;
                    }
                    let hint = command
                        .input
                        .as_ref()
                        .and_then(|input| input["hint"].as_str());
                    if let Some(control) =
                        acp_native_control_command(&command.name, Some(&command.description), hint)
                    {
                        if seen_ids.insert(control.command_id.clone()) {
                            entries.push(control);
                        }
                        continue;
                    }
                    if let Some(entry) = acr_core::command_registry::skill_command(
                        &command.name,
                        Some(&command.description),
                        hint,
                        command.name.contains(':') || command.source.as_deref() == Some("plugin"),
                        false,
                    ) {
                        if state.native_commands.insert(entry.command_id.clone())
                            && seen_ids.insert(entry.command_id.clone())
                        {
                            entries.push(entry);
                        }
                    }
                }
                append_supported_acp_controls(
                    &mut entries,
                    state.supports_stop_control,
                    state.supports_model_control,
                    state.supports_mode_control,
                );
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
                        state.retire_detached_wake_update_steps();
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
                            state.remove_active_bg_task(&tid);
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
                        out.events.extend(drain_active_subagent_events(
                            fence,
                            state,
                            EventOrigin::AutonomousWake,
                            &TurnOutcome::Completed,
                            now,
                        ));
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
                if let Some(effort) = acp_config_effort(&config_options) {
                    if let Ok(mut guard) = state.actual_effort.lock() {
                        *guard = Some(effort);
                    }
                }
            }
            AcpSessionUpdate::Plan { entries } if origin == EventOrigin::LiveTurn => {
                if let Some(turn_id) = state.active_turn_id.clone() {
                    state.fence_checklist_for_plan();
                    out.events.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::TaskListUpdated {
                                turn_id,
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

fn clean_acp_subagent_label(raw: &str, max_chars: usize) -> Option<String> {
    let redacted = redact_sensitive_text(raw);
    let collapsed: String = redacted
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect();
    let trimmed = collapsed.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

// ACP titles can include descriptions, commands and file paths. Match only the
// leading tool token (e.g. "Run invoke_subagent" or "Agent: Scout"), never a
// mention inside a wait/status tool or its arguments.
fn acp_tool_token(label: &str) -> &str {
    let mut words = label
        .split([' ', '\t', ':', '('])
        .filter(|word| !word.is_empty());
    let first = words.next().unwrap_or_default();
    if first.eq_ignore_ascii_case("run") {
        words.next().unwrap_or_default()
    } else {
        first
    }
}

fn acp_tool_labels<'a>(
    name: Option<&'a str>,
    title: Option<&'a str>,
    kind: Option<&'a str>,
) -> impl Iterator<Item = &'a str> {
    // A status tool may have a descriptive title like "Subagent status".
    name.filter(|n| !n.trim().is_empty())
        .or(title)
        .into_iter()
        .chain(kind)
}

fn acp_label_matches_subagent(label: &str) -> bool {
    matches!(
        acp_tool_token(label).to_ascii_lowercase().as_str(),
        "agent"
            | "subagent"
            | "invoke_subagent"
            | "spawn_agent"
            | "spawn_subagent"
            | "run_agent"
            | "run_subagent"
    )
}

/// Detects whether an ACP `tool_call` spawns a subagent from its tool `name`, `title`, `kind`,
/// or structured `rawInput`/`args`. Callers must skip this for `EventOrigin::HistoryReplay`.
pub fn is_acp_subagent_tool(
    name: Option<&str>,
    title: Option<&str>,
    kind: Option<&str>,
    raw_input: Option<&Value>,
) -> bool {
    if acp_tool_labels(name, title, kind).any(acp_label_matches_subagent) {
        return true;
    }
    if let Some(obj) = raw_input.and_then(Value::as_object) {
        if obj.contains_key("subagent_type")
            || obj.contains_key("SubagentType")
            || obj.contains_key("agent_type")
            || obj.contains_key("AgentType")
        {
            return true;
        }
        let has_role = obj.contains_key("Role") || obj.contains_key("role");
        let has_type_name = obj.contains_key("TypeName") || obj.contains_key("type_name");
        if has_role && has_type_name {
            return true;
        }
    }
    false
}

fn is_acp_async_subagent_launch(
    name: Option<&str>,
    title: Option<&str>,
    kind: Option<&str>,
    raw_input: Option<&Value>,
) -> bool {
    if acp_tool_labels(name, title, kind)
        .any(|s| acp_tool_token(s).eq_ignore_ascii_case("invoke_subagent"))
    {
        return true;
    }
    raw_input.and_then(Value::as_object).is_some_and(|obj| {
        (obj.contains_key("Role") || obj.contains_key("role"))
            && (obj.contains_key("TypeName") || obj.contains_key("type_name"))
    })
}

fn extract_acp_subagent_metadata(
    name: Option<&str>,
    title: Option<&str>,
    raw_input: Option<&Value>,
) -> (String, String) {
    let obj = raw_input.and_then(Value::as_object);
    let pick = |keys: &[&str]| -> Option<String> {
        let map = obj?;
        for key in keys {
            if let Some(val) = map.get(*key).and_then(Value::as_str) {
                if let Some(cleaned) = clean_acp_subagent_label(val, 120) {
                    return Some(cleaned);
                }
            }
        }
        None
    };

    let nickname = pick(&[
        "Role",
        "role",
        "Name",
        "name",
        "nickname",
        "Description",
        "description",
        "toolSummary",
    ])
    .or_else(|| title.and_then(|t| clean_acp_subagent_label(t, 120)))
    .or_else(|| name.and_then(|n| clean_acp_subagent_label(n, 120)))
    .unwrap_or_else(|| "ACP Subagent".to_string());

    let role_label = pick(&[
        "TypeName",
        "type_name",
        "subagent_type",
        "SubagentType",
        "agent_type",
        "AgentType",
    ])
    .unwrap_or_else(|| "subagent".to_string());

    (nickname, role_label)
}

fn extract_acp_tool_output_summary(
    raw_output: Option<&Value>,
    content: Option<&Value>,
) -> Option<String> {
    const MAX_SUMMARY_BYTES: usize = 4096;
    let mut text = String::new();
    if let Some(out) = raw_output {
        match out {
            Value::Null => {}
            Value::String(s) => {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    crate::protocol::append_bounded_text(
                        &mut text,
                        &redact_sensitive_text(trimmed),
                        MAX_SUMMARY_BYTES,
                    );
                }
            }
            Value::Object(map) if map.is_empty() => {}
            Value::Array(arr) if arr.is_empty() => {}
            other => {
                let rendered = redact_json_value(other).to_string();
                if !rendered.trim().is_empty() {
                    crate::protocol::append_bounded_text(&mut text, &rendered, MAX_SUMMARY_BYTES);
                }
            }
        }
    }
    if text.is_empty() {
        if let Some(content) = content {
            match content {
                Value::String(s) => {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        crate::protocol::append_bounded_text(
                            &mut text,
                            &redact_sensitive_text(trimmed),
                            MAX_SUMMARY_BYTES,
                        );
                    }
                }
                Value::Array(items) => {
                    for item in items {
                        let piece = item
                            .get("text")
                            .and_then(Value::as_str)
                            .or_else(|| item.pointer("/content/text").and_then(Value::as_str));
                        if let Some(piece) = piece.map(str::trim).filter(|s| !s.is_empty()) {
                            if !text.is_empty() {
                                crate::protocol::append_bounded_text(
                                    &mut text,
                                    "\n",
                                    MAX_SUMMARY_BYTES,
                                );
                            }
                            if crate::protocol::append_bounded_text(
                                &mut text,
                                &redact_sensitive_text(piece),
                                MAX_SUMMARY_BYTES,
                            ) {
                                break;
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
    (!text.is_empty()).then_some(text)
}

fn launch_conversation_id(output: &Value) -> Option<String> {
    let id = output
        .get("conversationId")
        .and_then(Value::as_str)
        .or_else(|| {
            let text = extract_text_from_value(output)?;
            let (_, tail) = text.split_once("conversationId")?;
            let value = tail
                .trim_start_matches('"')
                .trim_start()
                .strip_prefix(':')?
                .trim_start();
            value.strip_prefix('"')?.split_once('"').map(|(id, _)| id)
        })?;
    (!id.is_empty() && id.len() <= 256).then(|| id.to_owned())
}

fn subagent_stop_targets(state: &AcpNormalizerState, input: Option<&Value>) -> Option<Vec<String>> {
    let input = input?;
    let children = state
        .active_subagents
        .iter()
        .filter(|(_, child)| child.is_async_launch);
    match input.get("Action")?.as_str()? {
        // Snapshot now: children launched while the stop is pending must survive.
        "kill_all" => Some(children.map(|(id, _)| id.clone()).collect()),
        "kill" => {
            let ids = input.get("ConversationIds")?.as_array()?;
            if ids.is_empty() || ids.len() > 64 {
                return None;
            }
            ids.iter()
                .map(|value| {
                    let target = value.as_str()?;
                    let mut matches = children
                        .clone()
                        .filter(|(_, child)| child.conversation_id.as_deref() == Some(target));
                    let (id, _) = matches.next()?;
                    matches.next().is_none().then(|| id.clone())
                })
                .collect()
        }
        _ => None,
    }
}

fn stopped_subagent_count(output: &Value) -> Option<usize> {
    let text = extract_text_from_value(output)?.trim();
    let (count, rest) = text.strip_prefix("Successfully killed ")?.split_once(' ')?;
    if !rest.starts_with("subagent") {
        return None;
    }
    count.parse().ok()
}

fn retire_stopped_children(
    state: &mut AcpNormalizerState,
    mut targets: Vec<String>,
    count: Option<usize>,
) -> Vec<String> {
    // A partial result does not say which targets were stopped. Leave them
    // for normal turn cleanup rather than dropping an unrelated avatar.
    if count.unwrap_or(0) < targets.len() {
        return Vec::new();
    }
    targets.retain(|id| state.active_subagents.remove(id).is_some());
    targets
}

fn acp_child_updated(
    fence: &SessionFence,
    origin: EventOrigin,
    emitted_at: chrono::DateTime<Utc>,
    child_id: String,
    status_label: String,
    active_tool: Option<String>,
    lifecycle_state: Option<acr_core::domain::SubagentLifecycleState>,
) -> (bool, FencedDriverEvent) {
    (
        true,
        FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Child {
                child_id: child_id.clone(),
                native_thread_id: None,
            },
            origin,
            emitted_at,
            event: DriverEvent::Subagent {
                event: SubagentEvent::Updated {
                    child_id,
                    status_label,
                    active_tool,
                    lifecycle_state,
                },
            },
        },
    )
}

fn acp_child_completed(
    fence: &SessionFence,
    origin: EventOrigin,
    emitted_at: chrono::DateTime<Utc>,
    child_id: String,
    summary: Option<String>,
) -> (bool, FencedDriverEvent) {
    (
        true,
        FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Child {
                child_id: child_id.clone(),
                native_thread_id: None,
            },
            origin,
            emitted_at,
            event: DriverEvent::Subagent {
                event: SubagentEvent::Completed { child_id, summary },
            },
        },
    )
}

/// An Antigravity `update_steps` list as the lead's live task list.
fn antigravity_task_list_event(
    fence: &SessionFence,
    origin: EventOrigin,
    emitted_at: chrono::DateTime<Utc>,
    turn_id: String,
    items: Vec<acr_core::runtime::TaskListItem>,
) -> (bool, FencedDriverEvent) {
    (
        true,
        FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin,
            emitted_at,
            event: DriverEvent::TaskListUpdated {
                turn_id,
                source_label: "Antigravity".into(),
                items,
            },
        },
    )
}

/// Settles active ACP subagents when the lead turn (or detached wake) terminates:
/// - Reusable launched Antigravity async subagents (`is_antigravity && is_async_launch && launch_ack_received`)
///   remain registered and transition to `Idle` (sleeping standby) until explicitly killed via
///   `manage_subagents(kill/kill_all)` or session teardown.
/// - One-shot / unacked / non-Antigravity subagents retire immediately with `SubagentEvent::Completed`
///   so no zombie subagents ever linger.
pub fn drain_active_subagent_events(
    fence: &SessionFence,
    state: &mut AcpNormalizerState,
    origin: EventOrigin,
    outcome: &TurnOutcome,
    emitted_at: chrono::DateTime<Utc>,
) -> Vec<(bool, FencedDriverEvent)> {
    state.pending_subagent_stops.clear();
    if state.active_subagents.is_empty() {
        return Vec::new();
    }
    let summary = match outcome {
        TurnOutcome::Completed => None,
        TurnOutcome::Interrupted => Some("Interrupted".to_string()),
        TurnOutcome::Cancelled => Some("Cancelled".to_string()),
        TurnOutcome::Failed { error_message } => Some(redact_sensitive_text(error_message)),
    };
    let mut events = Vec::new();
    let mut retire_ids = Vec::new();
    for (id, child) in state.active_subagents.iter_mut() {
        let reusable_idle =
            state.is_antigravity && child.is_async_launch && child.launch_ack_received;
        if reusable_idle {
            if !child.is_idle {
                child.is_idle = true;
                events.push(acp_child_updated(
                    fence,
                    origin,
                    emitted_at,
                    id.clone(),
                    "Idle".to_string(),
                    None,
                    Some(acr_core::domain::SubagentLifecycleState::Idle),
                ));
            }
        } else {
            retire_ids.push(id.clone());
        }
    }
    for id in retire_ids {
        state.active_subagents.remove(&id);
        events.push(acp_child_completed(
            fence,
            origin,
            emitted_at,
            id,
            summary.clone(),
        ));
    }
    events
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

    #[test]
    fn config_option_update_refreshes_reported_effort_and_model() {
        let fence = SessionFence {
            connection_id: "acp-connection".into(),
            seat_id: "seat-1".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: Some("session".into()),
        };
        let mut state = AcpNormalizerState {
            bound_session_id: Some("session".into()),
            ..Default::default()
        };
        let frame: AcpInboundFrame = serde_json::from_value(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "session",
                "update": {
                    "sessionUpdate": "config_option_update",
                    "configOptions": [
                        { "id": "model", "category": "model", "currentValue": "gemini-2.5-pro" },
                        { "id": "thought_level", "category": "thought_level", "currentValue": "high" }
                    ]
                }
            }
        }))
        .unwrap();
        normalize_acp_frame(&fence, &mut state, &frame);
        assert_eq!(state.actual_model.as_deref(), Some("gemini-2.5-pro"));
        assert_eq!(state.actual_effort.lock().unwrap().as_deref(), Some("high"));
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
    fn late_update_steps_in_tool_call_update_emits_live_task_list() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        let frame = |update: Value| AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({ "sessionId": "sess-1", "update": update })),
            result: None,
            error: None,
        };
        let task_list = |out: &AcpNormalizeOutput| -> Vec<Vec<TaskListItemStatus>> {
            out.events
                .iter()
                .map(|(_, ev)| match &ev.event {
                    DriverEvent::TaskListUpdated {
                        source_label,
                        items,
                        ..
                    } => {
                        assert_eq!(source_label, "Antigravity");
                        items.iter().map(|item| item.status).collect()
                    }
                    other => panic!("expected only TaskListUpdated, got {other:?}"),
                })
                .collect()
        };

        // The opening frame names the tool but carries no steps yet.
        let start = normalize_acp_frame(
            &fence,
            &mut state,
            &frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-late",
                "title": "update_steps",
                "kind": "other",
                "status": "pending"
            })),
        );
        assert!(start.events.is_empty(), "{:?}", start.events);
        assert!(state
            .suppressed_update_steps
            .contains_key(&tool_call_key("tc-late")));

        // The steps arrive on the update instead.
        let progress = normalize_acp_frame(
            &fence,
            &mut state,
            &frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-late",
                "status": "in_progress",
                "rawInput": {
                    "steps": [
                        { "title": "Read file", "status": "done" },
                        { "title": "Apply fix", "status": "in_progress" }
                    ]
                }
            })),
        );
        assert_eq!(
            task_list(&progress),
            vec![vec![
                TaskListItemStatus::Completed,
                TaskListItemStatus::InProgress
            ]]
        );

        let finish = normalize_acp_frame(
            &fence,
            &mut state,
            &frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-late",
                "status": "completed",
                "rawInput": {
                    "steps": [
                        { "title": "Read file", "status": "done" },
                        { "title": "Apply fix", "status": "failed" }
                    ]
                }
            })),
        );
        assert_eq!(
            task_list(&finish),
            vec![vec![
                TaskListItemStatus::Completed,
                TaskListItemStatus::Failed
            ]]
        );
        assert!(state.suppressed_update_steps.is_empty());

        // An update for a call never seen before that names `update_steps` is a task list too,
        // never a stray `ToolCompleted` row.
        let orphan = normalize_acp_frame(
            &fence,
            &mut state,
            &frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-orphan",
                "title": "update_steps",
                "status": "in_progress",
                "rawInput": { "steps": [{ "title": "Plan", "status": "pending" }] }
            })),
        );
        assert_eq!(task_list(&orphan), vec![vec![TaskListItemStatus::Pending]]);
        assert!(state
            .suppressed_update_steps
            .contains_key(&tool_call_key("tc-orphan")));
        let orphan_done = normalize_acp_frame(
            &fence,
            &mut state,
            &frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-orphan",
                "status": "completed"
            })),
        );
        assert!(orphan_done.events.is_empty(), "{:?}", orphan_done.events);
        assert!(state.suppressed_update_steps.is_empty());
    }

    fn update_frame(update: Value) -> AcpInboundFrame {
        AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({ "sessionId": "sess-1", "update": update })),
            result: None,
            error: None,
        }
    }

    fn task_list_statuses(out: &AcpNormalizeOutput) -> Vec<Vec<TaskListItemStatus>> {
        out.events
            .iter()
            .filter_map(|(_, ev)| match &ev.event {
                DriverEvent::TaskListUpdated { items, .. } => {
                    Some(items.iter().map(|item| item.status).collect())
                }
                _ => None,
            })
            .collect()
    }

    #[test]
    fn update_steps_supports_name_field_and_args_fallback_when_raw_input_lacks_steps() {
        let fence = sample_fence();
        let mut state = sample_state(None);

        // Opening `tool_call` with native `name: "update_steps"`, `rawInput: {}`, and `args.steps`.
        let start = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-args-fallback",
                "name": "update_steps",
                "kind": "other",
                "status": "in_progress",
                "rawInput": {},
                "args": {
                    "steps": [
                        { "title": "Inspect", "status": "done" },
                        { "title": "Verify", "status": "in_progress" }
                    ]
                }
            })),
        );
        assert_eq!(start.events.len(), 1);
        assert_eq!(
            task_list_statuses(&start),
            vec![vec![
                TaskListItemStatus::Completed,
                TaskListItemStatus::InProgress
            ]]
        );

        // `tool_call_update` with `rawInput: {}` and updated `args.steps`.
        let update = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-args-fallback",
                "status": "in_progress",
                "rawInput": {},
                "args": {
                    "steps": [
                        { "title": "Inspect", "status": "done" },
                        { "title": "Verify", "status": "done" }
                    ]
                }
            })),
        );
        assert_eq!(
            task_list_statuses(&update),
            vec![vec![
                TaskListItemStatus::Completed,
                TaskListItemStatus::Completed
            ]]
        );

        // Explicit empty `rawInput.steps: []` remains authoritative over `args.steps`.
        let clear = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-args-fallback",
                "status": "completed",
                "rawInput": { "steps": [] },
                "args": {
                    "steps": [{ "title": "Stale", "status": "pending" }]
                }
            })),
        );
        assert_eq!(
            task_list_statuses(&clear),
            vec![Vec::<TaskListItemStatus>::new()]
        );
        assert!(state.suppressed_update_steps.is_empty());
    }

    #[test]
    fn newer_update_steps_or_plan_prevents_older_update_steps_from_reverting() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        let steps = |status: &str| json!({ "steps": [{ "title": "Deploy", "status": status }] });

        // Call A reports a pending step and stays open.
        let a_start = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-a",
                "title": "update_steps",
                "status": "pending",
                "rawInput": steps("pending")
            })),
        );
        assert_eq!(
            task_list_statuses(&a_start),
            vec![vec![TaskListItemStatus::Pending]]
        );

        // Call B replaces the list with the step done.
        let b_start = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-b",
                "title": "update_steps",
                "status": "pending",
                "rawInput": steps("done")
            })),
        );
        assert_eq!(
            task_list_statuses(&b_start),
            vec![vec![TaskListItemStatus::Completed]]
        );

        // A's terminal update repeats its older input: no task list, no tool row.
        let a_finish = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-a",
                "status": "completed",
                "rawInput": steps("pending")
            })),
        );
        assert!(a_finish.events.is_empty(), "{:?}", a_finish.events);

        // A newer ACP `plan` snapshot advances the barrier above B as well.
        let plan_out = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "plan",
                "entries": [{ "content": "Newer plan item", "status": "in_progress" }]
            })),
        );
        assert_eq!(
            task_list_statuses(&plan_out),
            vec![vec![TaskListItemStatus::InProgress]]
        );

        // B completing after the newer `plan` must not overwrite the plan.
        let b_finish = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-b",
                "status": "completed",
                "rawInput": steps("done")
            })),
        );
        assert!(b_finish.events.is_empty(), "{:?}", b_finish.events);
        assert!(state.suppressed_update_steps.is_empty());

        // A brand-new call C opened after the plan can still publish newer steps.
        let c_start = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-c",
                "title": "update_steps",
                "status": "completed",
                "rawInput": steps("done")
            })),
        );
        assert_eq!(
            task_list_statuses(&c_start),
            vec![vec![TaskListItemStatus::Completed]]
        );
    }

    #[test]
    fn cancelled_or_failed_newer_update_steps_does_not_publish_or_block_earlier_call() {
        let fence = sample_fence();
        let mut state = sample_state(None);

        // Call A opens at seq 1 waiting for its steps payload.
        let a_open = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-wait-a",
                "title": "update_steps",
                "status": "pending"
            })),
        );
        assert!(a_open.events.is_empty(), "{:?}", a_open.events);

        // Newer call B opens at seq 2 and cancels with an empty steps array: must not publish
        // or advance `last_published_checklist_seq`.
        let b_open = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-cancel-b",
                "title": "update_steps",
                "status": "pending"
            })),
        );
        assert!(b_open.events.is_empty(), "{:?}", b_open.events);
        let b_cancel = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-cancel-b",
                "status": "cancelled",
                "rawInput": { "steps": [] }
            })),
        );
        assert!(b_cancel.events.is_empty(), "{:?}", b_cancel.events);
        assert_eq!(state.last_published_checklist_seq, 0);

        // Call A now delivers its steps and publishes cleanly.
        let a_steps = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-wait-a",
                "status": "completed",
                "rawInput": {
                    "steps": [{ "title": "Finish batch", "status": "done" }]
                }
            })),
        );
        assert_eq!(
            task_list_statuses(&a_steps),
            vec![vec![TaskListItemStatus::Completed]]
        );
    }

    #[test]
    fn delayed_prior_turn_and_replay_update_steps_are_discarded_in_new_turn() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        state.quarantining_load_replay = true;
        state.active_turn_id = None;

        // 1) `update_steps` opened during `HistoryReplay` is retired immediately.
        let replay_open = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-replay",
                "title": "update_steps",
                "status": "pending",
                "rawInput": { "steps": [{ "title": "Replay", "status": "pending" }] }
            })),
        );
        assert!(replay_open.events.is_empty(), "{:?}", replay_open.events);
        assert!(state
            .retired_suppressed_keys
            .contains(&tool_call_key("tc-replay")));

        // Turn 1 begins and opens an `update_steps` call that stays open until turn end.
        state.quarantining_load_replay = false;
        state.active_turn_id = Some("turn-1".into());
        let late_replay = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-replay",
                "status": "completed",
                "rawInput": { "steps": [{ "title": "Replay", "status": "done" }] }
            })),
        );
        assert!(late_replay.events.is_empty(), "{:?}", late_replay.events);

        let t1_open = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-turn-1",
                "title": "update_steps",
                "status": "pending",
                "rawInput": { "steps": [{ "title": "Turn 1", "status": "pending" }] }
            })),
        );
        assert_eq!(
            task_list_statuses(&t1_open),
            vec![vec![TaskListItemStatus::Pending]]
        );

        // 2) Turn 1 ends and Turn 2 begins with its own checklist.
        state.end_turn_update_steps();
        state.started_tool_cards.clear();
        state.active_turn_id = Some("turn-2".into());

        let t2_open = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-turn-2",
                "title": "update_steps",
                "status": "in_progress",
                "rawInput": { "steps": [{ "title": "Turn 2", "status": "done" }] }
            })),
        );
        assert_eq!(
            task_list_statuses(&t2_open),
            vec![vec![TaskListItemStatus::Completed]]
        );

        // Delayed unnamed completion for Turn 1's suppressed call produces zero events.
        let delayed = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-turn-1",
                "status": "completed"
            })),
        );
        assert!(delayed.events.is_empty(), "{:?}", delayed.events);
    }

    #[test]
    fn standalone_autonomous_wake_update_steps_registers_wake_and_settles_on_usage_update() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        state.active_turn_id = None;
        state.vendor_uses_usage_for_wake_completion = true;

        let wake_steps = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-wake-only-steps",
                "title": "update_steps",
                "status": "completed",
                "rawInput": { "steps": [{ "title": "Wake step", "status": "done" }] }
            })),
        );
        assert!(wake_steps.events.is_empty(), "{:?}", wake_steps.events);
        assert!(state.active_detached_wake_id.is_some());

        let wake_open = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-wake-steps-in-progress",
                "name": "update_steps",
                "status": "in_progress"
            })),
        );
        assert!(wake_open.events.is_empty(), "{:?}", wake_open.events);
        assert!(state.active_detached_wake_id.is_some());
        assert_eq!(
            state
                .suppressed_update_steps
                .get(&tool_call_key("tc-wake-steps-in-progress")),
            Some(&0)
        );

        let usage_done = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "usage_update",
                "used": 100,
                "size": 1000
            })),
        );
        assert!(usage_done.events.iter().any(|(_, ev)| {
            ev.origin == EventOrigin::AutonomousWake
                && matches!(
                    &ev.event,
                    DriverEvent::TurnTerminal {
                        outcome: TurnOutcome::Completed,
                        ..
                    }
                )
        }));
        assert!(state.active_detached_wake_id.is_none());
        assert!(state.suppressed_update_steps.is_empty());
        assert!(state
            .retired_suppressed_keys
            .contains(&tool_call_key("tc-wake-steps-in-progress")));

        // Delayed duplicate `tool_call` for the retired wake call with no active turn must not open a new wake.
        state.active_turn_id = None;
        let delayed_wake_tool_call = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-wake-steps-in-progress",
                "name": "update_steps",
                "status": "completed"
            })),
        );
        assert!(delayed_wake_tool_call.events.is_empty());
        assert!(state.active_detached_wake_id.is_none());

        // Delayed completion for that wake call during a subsequent live turn stays discarded.
        state.active_turn_id = Some("turn-after-wake".into());
        let delayed_wake_done = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-wake-steps-in-progress",
                "status": "completed",
                "rawInput": { "steps": [{ "title": "Stale wake step", "status": "done" }] }
            })),
        );
        assert!(delayed_wake_done.events.is_empty());
    }

    #[test]
    fn file_edits_and_diffs_ending_in_update_steps_are_never_suppressed() {
        let fence = sample_fence();
        let mut state = sample_state(None);

        let edit = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-edit-update-steps-file",
                "title": "Edit file /repo/update_steps",
                "kind": "edit",
                "status": "completed",
                "rawInput": {
                    "Path": "/repo/update_steps",
                    "Target": "old",
                    "Replacement": "new"
                }
            })),
        );
        assert!(task_list_statuses(&edit).is_empty());
        assert!(edit.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::FileEdited { path, before, after, .. }
                if path == "/repo/update_steps"
                    && before.as_deref() == Some("old")
                    && after.as_deref() == Some("new")
        )));

        let diff_call = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-diff-update-steps",
                "title": "update_steps",
                "status": "completed",
                "content": [{
                    "type": "diff",
                    "path": "src/update_steps",
                    "oldText": "before\n",
                    "newText": "after\n"
                }]
            })),
        );
        assert!(task_list_statuses(&diff_call).is_empty());
        assert!(diff_call.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::FileEdited { path, .. } if path == "src/update_steps"
        )));

        // A suppressed `update_steps` call that later delivers a diff emits ToolStarted + FileEdited + ToolCompleted.
        let suppressed_open = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-suppressed-then-diff",
                "title": "update_steps",
                "status": "in_progress"
            })),
        );
        assert!(suppressed_open.events.is_empty());

        let diff_override = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-suppressed-then-diff",
                "title": "Edit file /repo/update_steps",
                "kind": "edit",
                "status": "completed",
                "content": [{
                    "type": "diff",
                    "path": "src/override.rs",
                    "oldText": "a\n",
                    "newText": "b\n"
                }]
            })),
        );
        assert!(diff_override.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::ToolStarted { tool_call_id, .. } if tool_call_id == "tc-suppressed-then-diff"
        )));
        assert!(diff_override.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::FileEdited { path, .. } if path == "src/override.rs"
        )));
        assert!(diff_override.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::ToolCompleted { tool_call_id, succeeded: true, .. }
                if tool_call_id == "tc-suppressed-then-diff"
        )));
    }

    #[test]
    fn provisional_card_update_steps_publishes_checklist_and_settles_and_cap_evicts_oldest() {
        let fence = sample_fence();
        let mut state = sample_state(None);

        let open = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-provisional-steps",
                "kind": "other",
                "status": "in_progress"
            })),
        );
        assert!(open.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::ToolStarted { tool_call_id, .. } if tool_call_id == "tc-provisional-steps"
        )));

        let done = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-provisional-steps",
                "name": "update_steps",
                "status": "completed",
                "rawInput": {
                    "steps": [{ "title": "Finish check", "status": "done" }]
                }
            })),
        );
        assert_eq!(
            task_list_statuses(&done),
            vec![vec![acr_core::runtime::TaskListItemStatus::Completed]]
        );
        assert!(done.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::ToolCompleted { tool_call_id, succeeded: true, .. }
                if tool_call_id == "tc-provisional-steps"
        )));
        assert!(!state.started_tool_cards.contains_key("tc-provisional-steps"));

        assert!(state
            .retired_suppressed_keys
            .contains(&tool_call_key("tc-provisional-steps")));

        // Delayed named update for the settled provisional checklist card is discarded.
        let delayed_after_settle = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-provisional-steps",
                "name": "update_steps",
                "status": "completed",
                "rawInput": {
                    "steps": [{ "title": "Stale resend", "status": "pending" }]
                }
            })),
        );
        assert!(delayed_after_settle.events.is_empty());

        // Evicts oldest suppressed call into retired_suppressed_keys when reaching 256 cap.
        for i in 0..=MAX_SUPPRESSED_UPDATE_STEPS {
            let key = tool_call_key(&format!("tc-cap-{i}"));
            let _ = state.alloc_suppressed_update_steps_seq(key);
        }
        assert_eq!(state.suppressed_update_steps.len(), MAX_SUPPRESSED_UPDATE_STEPS);
        assert!(!state
            .suppressed_update_steps
            .contains_key(&tool_call_key("tc-cap-0")));
        assert!(state
            .retired_suppressed_keys
            .contains(&tool_call_key("tc-cap-0")));
        assert!(state
            .suppressed_update_steps
            .contains_key(&tool_call_key(&format!("tc-cap-{MAX_SUPPRESSED_UPDATE_STEPS}"))));
    }

    #[test]
    fn failed_newer_pending_update_steps_restores_checklist_barrier_for_earlier_call() {
        let fence = sample_fence();
        let mut state = sample_state(None);

        // Call A opens without steps (seq 1).
        let open_a = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-steps-a",
                "name": "update_steps",
                "status": "in_progress"
            })),
        );
        assert!(task_list_statuses(&open_a).is_empty());

        // Newer call B publishes pending steps while in_progress (seq 2; not yet confirmed).
        let pending_b = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-steps-b",
                "name": "update_steps",
                "status": "in_progress",
                "rawInput": {
                    "steps": [{ "title": "Speculative step B", "status": "in_progress" }]
                }
            })),
        );
        assert_eq!(
            task_list_statuses(&pending_b),
            vec![vec![acr_core::runtime::TaskListItemStatus::InProgress]]
        );
        assert_eq!(state.last_published_checklist_seq, 2);
        assert_eq!(state.last_confirmed_checklist_seq, 0);

        // Call B fails -> barrier rolls back to last_confirmed_checklist_seq (0).
        let failed_b = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-steps-b",
                "name": "update_steps",
                "status": "failed"
            })),
        );
        assert!(task_list_statuses(&failed_b).is_empty());
        assert_eq!(state.last_published_checklist_seq, 0);
        assert_eq!(state.last_confirmed_checklist_seq, 0);

        // Earlier live call A completes with steps -> publishes cleanly and advances both seqs to 1.
        let done_a = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-steps-a",
                "name": "update_steps",
                "status": "completed",
                "rawInput": {
                    "steps": [{ "title": "Completed step A", "status": "done" }]
                }
            })),
        );
        assert_eq!(
            task_list_statuses(&done_a),
            vec![vec![acr_core::runtime::TaskListItemStatus::Completed]]
        );
        assert_eq!(state.last_published_checklist_seq, 1);
        assert_eq!(state.last_confirmed_checklist_seq, 1);
    }

    #[test]
    fn provisional_card_enforces_origin_order_stored_input_recovery_and_turn_end_retirement() {
        let fence = sample_fence();
        let mut state = sample_state(None);

        // 1) Replay provisional card must not publish when updated in a later live turn.
        state.active_turn_id = None;
        state.quarantining_load_replay = true;
        let _ = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-replay-provisional",
                "kind": "other",
                "status": "in_progress"
            })),
        );
        state.quarantining_load_replay = false;
        state.active_turn_id = Some("turn-1".into());
        let replay_update = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-replay-provisional",
                "name": "update_steps",
                "status": "completed",
                "rawInput": { "steps": [{ "title": "Replay step", "status": "done" }] }
            })),
        );
        assert!(task_list_statuses(&replay_update).is_empty());

        // 2) Live provisional card with `rawInput: {}` + `args.steps` recovers `provisional_steps`
        // when name arrives late, and retains `recognized_checklist` on subsequent unnamed step updates.
        let _ = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-recover-input",
                "kind": "other",
                "status": "in_progress",
                "rawInput": {},
                "args": { "steps": [{ "title": "Recovered step", "status": "in_progress" }] }
            })),
        );
        let recovered = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-recover-input",
                "name": "update_steps",
                "status": "in_progress"
            })),
        );
        assert_eq!(
            task_list_statuses(&recovered),
            vec![vec![acr_core::runtime::TaskListItemStatus::InProgress]]
        );
        let unnamed_followup = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-recover-input",
                "status": "in_progress",
                "rawInput": { "steps": [{ "title": "Recovered step", "status": "done" }] }
            })),
        );
        assert_eq!(
            task_list_statuses(&unnamed_followup),
            vec![vec![acr_core::runtime::TaskListItemStatus::Completed]]
        );

        // 2b) Unrecognized provisional card from Turn 1 is fenced at turn end against late orphan `update_steps`.
        let _ = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-unrecognized-provisional",
                "kind": "other",
                "status": "in_progress"
            })),
        );

        // 3) Older provisional card A must not overwrite newer update_steps B.
        let _ = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-older-provisional",
                "kind": "other",
                "status": "in_progress"
            })),
        );
        let newer_b = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-newer-b",
                "name": "update_steps",
                "status": "completed",
                "rawInput": { "steps": [{ "title": "Newer B", "status": "done" }] }
            })),
        );
        assert_eq!(
            task_list_statuses(&newer_b),
            vec![vec![acr_core::runtime::TaskListItemStatus::Completed]]
        );
        let older_a_done = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-older-provisional",
                "name": "update_steps",
                "status": "completed",
                "rawInput": { "steps": [{ "title": "Older A", "status": "pending" }] }
            })),
        );
        assert!(task_list_statuses(&older_a_done).is_empty());
        assert!(older_a_done.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::ToolCompleted { tool_call_id, succeeded: true, .. }
                if tool_call_id == "tc-older-provisional"
        )));

        // 4) Unsettled recognized provisional card (`tc-recover-input`) is retired at turn end.
        state.end_turn_update_steps();
        state.started_tool_cards.clear();
        state.active_turn_id = Some("turn-2".into());
        assert!(state
            .retired_suppressed_keys
            .contains(&tool_call_key("tc-recover-input")));
        let delayed_in_turn2 = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-recover-input",
                "name": "update_steps",
                "status": "completed",
                "rawInput": { "steps": [{ "title": "Stale turn 1", "status": "pending" }] }
            })),
        );
        assert!(delayed_in_turn2.events.is_empty());

        // 5) Unrecognized provisional card from Turn 1 cannot publish as an orphan `update_steps` in Turn 2.
        assert!(state
            .retired_provisional_checklist_keys
            .contains(&tool_call_key("tc-unrecognized-provisional")));
        let delayed_unrecognized_in_turn2 = normalize_acp_frame(
            &fence,
            &mut state,
            &update_frame(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-unrecognized-provisional",
                "name": "update_steps",
                "status": "completed",
                "rawInput": { "steps": [{ "title": "Stale unrecognized turn 1", "status": "pending" }] }
            })),
        );
        assert!(delayed_unrecognized_in_turn2.events.is_empty());
        assert!(state
            .retired_suppressed_keys
            .contains(&tool_call_key("tc-unrecognized-provisional")));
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
        assert!(state.suppressed_update_steps.is_empty());
    }

    #[test]
    fn single_frame_terminal_tool_call_closes_its_card() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        let frame = |id: &str, status: &str| AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": id,
                    "title": "view_file",
                    "kind": "read",
                    "status": status,
                    "rawInput": { "AbsolutePath": "/w/README.md" },
                    "content": [{ "type": "content", "content": { "type": "text", "text": "hello" } }]
                }
            })),
            result: None,
            error: None,
        };
        for (id, status, expected) in [
            ("tc-ok", "completed", true),
            ("tc-bad", "failed", false),
            ("tc-stop", "cancelled", false),
        ] {
            let out = normalize_acp_frame(&fence, &mut state, &frame(id, status));
            let started = out.events.iter().position(|(_, ev)| {
                matches!(&ev.event, DriverEvent::ToolStarted { tool_call_id, .. } if tool_call_id == id)
            });
            let completed = out.events.iter().position(|(_, ev)| {
                matches!(&ev.event, DriverEvent::ToolCompleted { tool_call_id, succeeded, .. }
                    if tool_call_id == id && *succeeded == expected)
            });
            assert!(
                started.is_some() && completed > started,
                "{status}: {:?}",
                out.events
            );
        }
        // A pending first frame still waits for its update.
        let out = normalize_acp_frame(&fence, &mut state, &frame("tc-wait", "pending"));
        assert!(!out
            .events
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::ToolCompleted { .. })));
    }

    #[test]
    fn single_frame_background_tool_closes_its_card_only_once() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        state.active_turn_id = Some("turn-1".into());
        let update = |update: Value| AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({ "sessionId": "sess-1", "update": update })),
            result: None,
            error: None,
        };
        let start = normalize_acp_frame(
            &fence,
            &mut state,
            &update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-timer",
                "title": "schedule",
                "kind": "other",
                "status": "completed",
                "rawInput": { "DurationSeconds": 30, "Prompt": "Check the build" }
            })),
        );
        let closes = |events: &[(bool, FencedDriverEvent)]| {
            events
                .iter()
                .filter(|(_, ev)| {
                    matches!(&ev.event, DriverEvent::ToolCompleted { tool_call_id, .. }
                        if tool_call_id == "tc-timer")
                })
                .count()
        };
        assert!(start
            .events
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::BackgroundTaskStarted { .. })));
        assert_eq!(closes(&start.events), 1);

        // The timer fires in a later turn: the task ends, and the card stays as it was.
        state.active_turn_id = Some("turn-2".into());
        let fired = normalize_acp_frame(
            &fence,
            &mut state,
            &update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-timer",
                "status": "completed"
            })),
        );
        assert!(fired
            .events
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::BackgroundTaskEnded { .. })));
        assert_eq!(closes(&fired.events), 0, "{:?}", fired.events);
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
        state.active_turn_id = Some("turn-1".into());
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
        let started = normalize_acp_frame(&fence, &mut state, &call);
        assert!(started.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskStarted {
                task_id,
                task_kind: acr_core::runtime::BackgroundTaskKind::Schedule,
                schedule: Some(s),
                ..
            } if task_id == "call-sched" && s == "*/5 * * * *"
        )));

        // Synchronous completion returns the external taskId ("sched-7"): keep the schedule active
        // and record an alias so `manage_task(kill)` resolves the emitted task ID.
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
        assert!(!out.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskStarted { .. } | DriverEvent::BackgroundTaskEnded { .. }
        )));
        assert!(state.active_bg_tasks.contains_key("call-sched"));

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
            } if task_id == "call-sched"
        )));
        assert!(state.active_bg_tasks.is_empty());
    }

    #[test]
    fn agy_in_progress_timer_tracks_background_task_aliases_and_settlement() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        state.active_turn_id = Some("turn-1".into());
        // Antigravity starts `schedule` in_progress and keeps it running past end_turn.
        let start = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-timer-15",
                    "title": "schedule",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": {
                        "DurationSeconds": 15,
                        "Prompt": "Wake up after 15s"
                    }
                }
            })),
            result: None,
            error: None,
        };
        let started = normalize_acp_frame(&fence, &mut state, &start);
        assert!(started.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskStarted {
                task_id,
                task_kind: acr_core::runtime::BackgroundTaskKind::Timer,
                schedule: Some(s),
                ..
            } if task_id == "call-timer-15" && s == "15s"
        )));
        assert!(state
            .turn_in_progress_bg_tool_calls
            .contains("call-timer-15"));

        // Plain-text background task output registers the Antigravity task id alias.
        let running_update = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-timer-15",
                    "status": "in_progress",
                    "rawOutput": "Tool is running as a background task with task id: conv-1/task-25\nTask logs are available at: file:///tmp/task-25.log"
                }
            })),
            result: None,
            error: None,
        };
        normalize_acp_frame(&fence, &mut state, &running_update);
        assert_eq!(state.resolve_bg_task_id("conv-1/task-25"), "call-timer-15");

        // When the timer fires after the lead turn ended (`active_turn_id == None`), a completed
        // `tool_call_update` settles the background timer cleanly.
        state.active_turn_id = None;
        let fired = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-timer-15",
                    "status": "completed"
                }
            })),
            result: None,
            error: None,
        };
        let ended = normalize_acp_frame(&fence, &mut state, &fired);
        assert!(ended.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskEnded {
                task_id,
                status: acr_core::runtime::BackgroundTaskStatus::Completed,
                ..
            } if task_id == "call-timer-15"
        )));
        assert!(state.active_bg_tasks.is_empty());

        // If a scheduled timer fails or is rejected mid-turn, clear it immediately.
        state.active_turn_id = Some("turn-2".into());
        let fail_start = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-timer-fail",
                    "title": "schedule",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "DurationSeconds": 10, "Prompt": "Denied" }
                }
            })),
            result: None,
            error: None,
        };
        normalize_acp_frame(&fence, &mut state, &fail_start);
        assert!(state.active_bg_tasks.contains_key("call-timer-fail"));
        let failed = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-timer-fail",
                    "status": "failed"
                }
            })),
            result: None,
            error: None,
        };
        let failed_out = normalize_acp_frame(&fence, &mut state, &failed);
        assert!(failed_out.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskEnded {
                task_id,
                status: acr_core::runtime::BackgroundTaskStatus::Failed,
                ..
            } if task_id == "call-timer-fail"
        )));
        assert!(state.active_bg_tasks.is_empty());
        assert!(!state
            .turn_in_progress_bg_tool_calls
            .contains("call-timer-fail"));
    }

    #[test]
    fn sync_run_command_mentioning_background_task_in_stdout_is_not_tracked() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        state.active_turn_id = Some("turn-1".into());
        let grep_call = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-grep",
                    "title": "run_command",
                    "kind": "execute",
                    "status": "in_progress",
                    "rawInput": {
                        "CommandLine": "git show --stat a801de2",
                        "toolSummary": "Inspect background task commit"
                    }
                }
            })),
            result: None,
            error: None,
        };
        let started = normalize_acp_frame(&fence, &mut state, &grep_call);
        assert!(!started
            .events
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::BackgroundTaskStarted { .. })));

        let grep_done = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-grep",
                    "status": "completed",
                    "rawOutput": "Command exited with code 0.\n\nCommand output:\nfeat: add stay-awake window, background task tracking\nrunning in the background\nTool is running as a background task with task id: fake/stdout"
                }
            })),
            result: None,
            error: None,
        };
        let done_out = normalize_acp_frame(&fence, &mut state, &grep_done);
        assert!(!done_out
            .events
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::BackgroundTaskStarted { .. })));
        assert!(state.active_bg_tasks.is_empty());

        // Real backgrounded `run_command` (without Command exited with code) IS tracked and gets
        // its exact Antigravity task ID.
        let bg_cmd_call = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-dev-server",
                    "title": "run_command",
                    "kind": "execute",
                    "status": "in_progress",
                    "rawInput": {
                        "CommandLine": "pnpm dev",
                        "toolSummary": "Dev server startup"
                    }
                }
            })),
            result: None,
            error: None,
        };
        normalize_acp_frame(&fence, &mut state, &bg_cmd_call);
        let bg_cmd_update = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-dev-server",
                    "status": "in_progress",
                    "rawOutput": "Tool is running as a background task with task id: conv-1/task-99\nTask logs are available at: file:///tmp/task-99.log"
                }
            })),
            result: None,
            error: None,
        };
        let bg_out = normalize_acp_frame(&fence, &mut state, &bg_cmd_update);
        assert!(bg_out.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskStarted {
                task_id,
                task_kind: acr_core::runtime::BackgroundTaskKind::Command,
                title,
                ..
            } if task_id == "conv-1/task-99" && title == "Dev server startup"
        )));

        // Non-zero exit code when the background command terminates marks it Failed, not Completed.
        let bg_cmd_failed = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-dev-server",
                    "status": "completed",
                    "rawOutput": "Command exited with code 1.\n\nCommand output:\naddress already in use"
                }
            })),
            result: None,
            error: None,
        };
        let bg_failed_out = normalize_acp_frame(&fence, &mut state, &bg_cmd_failed);
        assert!(bg_failed_out.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskEnded {
                task_id,
                status: acr_core::runtime::BackgroundTaskStatus::Failed,
                ..
            } if task_id == "conv-1/task-99"
        )));
        assert!(state.active_bg_tasks.is_empty());
    }

    #[test]
    fn timer_completing_during_newer_turn_and_same_turn_kill_cleanup() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        state.active_turn_id = Some("turn-1".into());
        let start = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-timer-cross-turn",
                    "title": "schedule",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "DurationSeconds": 15, "Prompt": "Cross-turn timer" }
                }
            })),
            result: None,
            error: None,
        };
        normalize_acp_frame(&fence, &mut state, &start);
        assert!(state.active_bg_tasks.contains_key("call-timer-cross-turn"));

        // User starts turn-2 before the 15s timer fires; when `completed` arrives during turn-2,
        // the timer must still be settled instead of lingering as a ghost task.
        state.active_turn_id = Some("turn-2".into());
        let fired = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-timer-cross-turn",
                    "status": "completed"
                }
            })),
            result: None,
            error: None,
        };
        let fired_out = normalize_acp_frame(&fence, &mut state, &fired);
        assert!(fired_out.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskEnded {
                task_id,
                status: acr_core::runtime::BackgroundTaskStatus::Completed,
                ..
            } if task_id == "call-timer-cross-turn"
        )));
        assert!(state.active_bg_tasks.is_empty());

        // Same-turn schedule + manage_task(kill) with an unaliased external ID falls back to the
        // sole active task AND removes `call-timer-killed` from `turn_in_progress_bg_tool_calls`
        // so turn settlement never fabricates `ToolCompleted(succeeded: true)`.
        state.active_turn_id = Some("turn-3".into());
        let start_kill = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-timer-killed",
                    "title": "schedule",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "DurationSeconds": 30, "Prompt": "Will be killed" }
                }
            })),
            result: None,
            error: None,
        };
        normalize_acp_frame(&fence, &mut state, &start_kill);
        assert!(state
            .turn_in_progress_bg_tool_calls
            .contains("call-timer-killed"));

        let kill = AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({
                "sessionId": "sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-kill-sole",
                    "title": "manage_task",
                    "kind": "other",
                    "status": "completed",
                    "rawInput": { "Action": "kill", "TaskId": "conv-3/task-99" }
                }
            })),
            result: None,
            error: None,
        };
        let kill_out = normalize_acp_frame(&fence, &mut state, &kill);
        assert!(kill_out.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskEnded {
                task_id,
                status: acr_core::runtime::BackgroundTaskStatus::Stopped,
                ..
            } if task_id == "call-timer-killed"
        )));
        assert!(state.active_bg_tasks.is_empty());
        assert!(!state
            .turn_in_progress_bg_tool_calls
            .contains("call-timer-killed"));
    }

    fn bg_update(update: Value) -> AcpInboundFrame {
        AcpInboundFrame {
            jsonrpc: Some("2.0".into()),
            id: None,
            method: Some("session/update".into()),
            params: Some(json!({ "sessionId": "sess-1", "update": update })),
            result: None,
            error: None,
        }
    }

    fn has_bg_event(out: &AcpNormalizeOutput) -> bool {
        out.events.iter().any(|(_, ev)| {
            matches!(
                ev.event,
                DriverEvent::BackgroundTaskStarted { .. } | DriverEvent::BackgroundTaskEnded { .. }
            )
        })
    }

    #[test]
    fn load_replay_never_tracks_background_tasks_from_the_previous_process() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        state.active_turn_id = None;
        state.quarantining_load_replay = true;
        let start = normalize_acp_frame(
            &fence,
            &mut state,
            &bg_update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call-old-cron",
                "title": "schedule",
                "kind": "other",
                "status": "in_progress",
                "rawInput": { "CronExpression": "*/5 * * * *", "Prompt": "Old schedule" }
            })),
        );
        let untracked_update = normalize_acp_frame(
            &fence,
            &mut state,
            &bg_update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call-old-timer",
                "title": "schedule",
                "status": "in_progress",
                "rawInput": { "DurationSeconds": 15, "Prompt": "Old timer" }
            })),
        );
        let done = normalize_acp_frame(
            &fence,
            &mut state,
            &bg_update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call-old-cron",
                "status": "completed",
                "rawOutput": { "taskId": "sched-old" }
            })),
        );
        assert!(!has_bg_event(&start) && !has_bg_event(&untracked_update) && !has_bg_event(&done));
        assert!(state.active_bg_tasks.is_empty());
        assert!(state.pending_bg_tools.is_empty());
        assert!(state.bg_tool_call_to_task_id.is_empty());
    }

    #[test]
    fn timer_settled_at_turn_end_does_not_emit_a_second_tool_card_when_it_fires() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        normalize_acp_frame(
            &fence,
            &mut state,
            &bg_update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call-timer-settled",
                "title": "schedule",
                "kind": "other",
                "status": "in_progress",
                "rawInput": { "DurationSeconds": 15, "Prompt": "Wake later" }
            })),
        );
        // Mirror the lead-turn settlement in `AcpSession`: the card is closed at end_turn.
        let settled: Vec<String> = state.turn_in_progress_bg_tool_calls.drain().collect();
        assert_eq!(settled, vec!["call-timer-settled".to_owned()]);
        for id in &settled {
            state.note_settled_bg_tool_call(id);
        }
        state.active_turn_id = None;

        let fired = normalize_acp_frame(
            &fence,
            &mut state,
            &bg_update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call-timer-settled",
                "status": "completed",
                "rawOutput": "Timer fired"
            })),
        );
        assert!(fired.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskEnded {
                task_id,
                status: acr_core::runtime::BackgroundTaskStatus::Completed,
                ..
            } if task_id == "call-timer-settled"
        )));
        assert!(!fired
            .events
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::ToolCompleted { .. })));
        assert!(state.settled_bg_tool_calls.is_empty());

        // An ordinary tool call still reports its own completion.
        let plain = normalize_acp_frame(
            &fence,
            &mut state,
            &bg_update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call-plain",
                "status": "completed"
            })),
        );
        assert!(plain.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::ToolCompleted { tool_call_id, .. } if tool_call_id == "call-plain"
        )));
    }

    #[test]
    fn kill_of_an_unknown_id_leaves_a_task_with_a_known_native_id_running() {
        let fence = sample_fence();
        let mut state = sample_state(None);
        normalize_acp_frame(
            &fence,
            &mut state,
            &bg_update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call-timer-known",
                "title": "schedule",
                "kind": "other",
                "status": "in_progress",
                "rawInput": { "DurationSeconds": 60, "Prompt": "Keep running" }
            })),
        );
        normalize_acp_frame(
            &fence,
            &mut state,
            &bg_update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call-timer-known",
                "status": "in_progress",
                "rawOutput": "Tool is running as a background task with task id: conv-1/task-5"
            })),
        );
        let kill = normalize_acp_frame(
            &fence,
            &mut state,
            &bg_update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call-kill-other",
                "title": "manage_task",
                "kind": "other",
                "status": "completed",
                "rawInput": { "Action": "kill", "TaskId": "conv-1/task-77" }
            })),
        );
        assert!(!kill.events.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::BackgroundTaskEnded { task_id, .. } if task_id == "call-timer-known"
        )));
        assert!(state.active_bg_tasks.contains_key("call-timer-known"));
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
    let Some(input) = raw_input else {
        if lower_name == "schedule" || lower_name == "run schedule" {
            return Some(PendingAcpBgTool {
                tool_kind: AcpBgToolKind::Schedule {
                    kind: BackgroundTaskKind::Timer,
                    title: "Scheduled task".to_owned(),
                    schedule: None,
                },
            });
        }
        return None;
    };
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

fn extract_text_from_value(value: &Value) -> Option<&str> {
    if let Some(s) = value.as_str() {
        return Some(s);
    }
    if let Some(obj) = value.as_object() {
        for key in ["text", "output", "content", "message"] {
            if let Some(s) = obj.get(key).and_then(Value::as_str) {
                return Some(s);
            }
        }
    }
    if let Some(items) = value.as_array() {
        for item in items {
            if let Some(s) = item
                .get("content")
                .and_then(|c| c.get("text"))
                .and_then(Value::as_str)
                .or_else(|| item.get("text").and_then(Value::as_str))
            {
                return Some(s);
            }
        }
    }
    None
}

fn first_meaningful_line(text: &str) -> Option<&str> {
    text.lines().map(str::trim).find(|line| {
        if line.is_empty() {
            return false;
        }
        let low = line.to_ascii_lowercase();
        !low.starts_with("created at:") && !low.starts_with("completed at:")
    })
}

fn parse_command_exit_code_text(text: &str) -> Option<i64> {
    const PREFIX: &str = "command exited with code ";
    let line = first_meaningful_line(text)?;
    let low = line.to_ascii_lowercase();
    if !low.starts_with(PREFIX) {
        return None;
    }
    let rest = line[PREFIX.len()..].trim();
    let token = rest
        .split_whitespace()
        .next()?
        .trim_end_matches(|c: char| !c.is_ascii_digit() && c != '-');
    token.parse::<i64>().ok()
}

fn is_command_exited_text(text: &str) -> bool {
    parse_command_exit_code_text(text).is_some()
        || first_meaningful_line(text).is_some_and(|line| {
            line.to_ascii_lowercase()
                .starts_with("command exited with code ")
        })
}

fn command_exit_code(raw_output: Option<&Value>, content: Option<&Value>) -> Option<i64> {
    if let Some(out) = raw_output {
        if let Some(code) = out
            .get("exitCode")
            .or_else(|| out.get("exit_code"))
            .and_then(Value::as_i64)
        {
            return Some(code);
        }
        if let Some(code) = extract_text_from_value(out).and_then(parse_command_exit_code_text) {
            return Some(code);
        }
    }
    content
        .and_then(extract_text_from_value)
        .and_then(parse_command_exit_code_text)
}

fn output_indicates_command_exited(raw_output: Option<&Value>, content: Option<&Value>) -> bool {
    if command_exit_code(raw_output, content).is_some() {
        return true;
    }
    raw_output
        .and_then(extract_text_from_value)
        .is_some_and(is_command_exited_text)
        || content
            .and_then(extract_text_from_value)
            .is_some_and(is_command_exited_text)
}

fn extract_bg_task_id_from_text(text: &str) -> Option<String> {
    if is_command_exited_text(text) {
        return None;
    }
    const PREFIX: &str = "tool is running as a background task with task id:";
    for line in text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(4)
    {
        let low = line.to_ascii_lowercase();
        if low.starts_with(PREFIX) {
            let id = line[PREFIX.len()..].trim();
            if !id.is_empty()
                && id.len() <= 128
                && !id.chars().any(|c| c.is_whitespace() || c.is_control())
            {
                return Some(id.to_owned());
            }
        }
    }
    None
}

fn extract_acp_bg_output_task_id(
    raw_output: Option<&Value>,
    content: Option<&Value>,
) -> Option<String> {
    if let Some(out) = raw_output {
        for key in ["taskId", "task_id", "scheduleId", "jobId", "id"] {
            if let Some(id) = out.get(key).and_then(Value::as_str) {
                let trimmed = id.trim();
                if !trimmed.is_empty()
                    && trimmed.len() <= 128
                    && !trimmed.chars().any(char::is_control)
                {
                    return Some(trimmed.to_owned());
                }
            }
        }
        if let Some(id) = extract_text_from_value(out).and_then(extract_bg_task_id_from_text) {
            return Some(id);
        }
    }
    content
        .and_then(extract_text_from_value)
        .and_then(extract_bg_task_id_from_text)
}

fn command_output_confirms_background(
    raw_output: Option<&Value>,
    content: Option<&Value>,
    is_daemon: bool,
) -> (bool, Option<String>) {
    if output_indicates_command_exited(raw_output, content) {
        return (false, None);
    }
    if let Some(out) = raw_output {
        let structured_bg = out.get("background").and_then(Value::as_bool) == Some(true)
            || out.get("taskId").and_then(Value::as_str).is_some()
            || out.get("task_id").and_then(Value::as_str).is_some();
        if structured_bg {
            return (true, extract_acp_bg_output_task_id(raw_output, content));
        }
    }
    if let Some(id) = extract_acp_bg_output_task_id(raw_output, content) {
        return (true, Some(id));
    }
    if is_daemon {
        return (true, None);
    }
    (false, None)
}

fn finish_acp_bg_tool(
    state: &mut AcpNormalizerState,
    tool_call_id: &str,
    pending: PendingAcpBgTool,
    raw_output: Option<&Value>,
    content: Option<&Value>,
) -> Option<DriverEvent> {
    use acr_core::runtime::{BackgroundTaskKind, BackgroundTaskStatus};
    match pending.tool_kind {
        AcpBgToolKind::Schedule {
            kind,
            title,
            schedule,
        } => {
            let explicit_id = extract_acp_bg_output_task_id(raw_output, content);
            let emitted_id = explicit_id
                .clone()
                .unwrap_or_else(|| tool_call_id.to_owned());
            Some(state.start_bg_task(
                tool_call_id,
                emitted_id,
                explicit_id,
                kind,
                title,
                schedule,
                false,
            ))
        }
        AcpBgToolKind::Command { title, is_daemon } => {
            let (confirmed, explicit_id) =
                command_output_confirms_background(raw_output, content, is_daemon);
            if !confirmed {
                return None;
            }
            let emitted_id = explicit_id
                .clone()
                .unwrap_or_else(|| tool_call_id.to_owned());
            Some(state.start_bg_task(
                tool_call_id,
                emitted_id,
                explicit_id,
                BackgroundTaskKind::Command,
                title,
                None,
                false,
            ))
        }
        AcpBgToolKind::Kill { task_id } => {
            let resolved_id = state.resolve_kill_bg_task_id(&task_id);
            state.remove_active_bg_task(&resolved_id);
            Some(DriverEvent::BackgroundTaskEnded {
                task_id: resolved_id,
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

pub(crate) fn acp_native_control_command(
    name: &str,
    description: Option<&str>,
    hint: Option<&str>,
) -> Option<acr_core::commands::CommandEntry> {
    let normalized = name.trim().trim_start_matches('/');
    let (default_desc, default_hint) = match normalized {
        "stop" => ("Interrupt the active turn", None),
        "model" => ("Switch the active model", Some("model")),
        "mode" => (
            "Switch the approval mode",
            Some("manual | auto_workspace | smart | full"),
        ),
        _ => return None,
    };
    let clean = |text: &str| {
        redact_sensitive_text(&acr_core::redaction::strip_bidi_overrides(text))
            .chars()
            .take(300)
            .collect::<String>()
    };
    let description = description
        .map(clean)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| default_desc.to_owned());
    let arg_hint = if normalized == "stop" {
        None
    } else {
        hint.map(clean)
            .filter(|value| !value.is_empty())
            .or_else(|| default_hint.map(str::to_owned))
    };
    let arg_schema = arg_hint
        .clone()
        .map_or(acr_core::commands::CommandArgSchema::None, |hint| {
            acr_core::commands::CommandArgSchema::Freeform { hint }
        });
    Some(acr_core::commands::CommandEntry {
        command_id: format!("acp:{normalized}"),
        display_name: format!("/{normalized}"),
        native_spelling: format!("/{normalized}"),
        description: Some(description),
        source: acr_core::commands::CommandSource::Acp,
        exec_class: acr_core::commands::CommandExecClass::MappedRpc,
        availability: acr_core::commands::CommandAvailability::Available,
        arg_hint,
        arg_schema,
        has_shell_pre_exec: false,
        unverified: false,
        scheduling_policy: acr_core::commands::CommandSchedulingPolicy::ImmediateControl,
    })
}

pub(crate) fn append_supported_acp_controls(
    entries: &mut Vec<acr_core::commands::CommandEntry>,
    stop: bool,
    model: bool,
    mode: bool,
) {
    for (enabled, name) in [(stop, "stop"), (model, "model"), (mode, "mode")] {
        if !enabled {
            continue;
        }
        let command_id = format!("acp:{name}");
        if entries.iter().any(|entry| entry.command_id == command_id) {
            continue;
        }
        if let Some(entry) = acp_native_control_command(name, None, None) {
            entries.push(entry);
        }
    }
}

#[cfg(test)]
mod acp_command_discovery_tests {
    use super::*;
    use acr_core::commands::{CommandExecClass, CommandSchedulingPolicy, CommandSource};

    fn test_fence() -> SessionFence {
        SessionFence {
            connection_id: "acp-connection".into(),
            daemon_epoch: 1,
            seat_id: "seat-agy".into(),
            harness_session_id: Some("session".into()),
            conn_gen: 1,
        }
    }

    #[test]
    fn available_commands_distinguishes_acp_controls_from_skills() {
        let mut state = AcpNormalizerState {
            bound_session_id: Some("session".into()),
            is_antigravity: true,
            review_plan_supported: true,
            ..Default::default()
        };
        let frame: AcpInboundFrame = serde_json::from_value(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "session",
                "update": {
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [
                        {"name": "stop", "description": "Stop active work"},
                        {"name": "model", "description": "Choose model", "input": {"hint": "model-id"}},
                        {"name": "mode", "description": "Change approval mode"},
                        {"name": "goal", "description": "Run until goal is done"},
                        {"name": "compact", "description": "Compact conversation"}
                    ]
                }
            }
        }))
        .unwrap();
        let out = normalize_acp_frame(&test_fence(), &mut state, &frame);
        let entries = out
            .events
            .iter()
            .find_map(|(_, ev)| match &ev.event {
                DriverEvent::CommandCatalogDiscovered { entries } => Some(entries),
                _ => None,
            })
            .expect("should emit CommandCatalogDiscovered");

        for id in ["acp:stop", "acp:model", "acp:mode"] {
            let entry = entries
                .iter()
                .find(|entry| entry.command_id == id)
                .unwrap_or_else(|| panic!("missing {id}"));
            assert_eq!(entry.source, CommandSource::Acp);
            assert_eq!(entry.exec_class, CommandExecClass::MappedRpc);
            assert_eq!(
                entry.scheduling_policy,
                CommandSchedulingPolicy::ImmediateControl
            );
        }
        assert!(!entries.iter().any(|e| matches!(
            e.command_id.as_str(),
            "skill:stop" | "skill:model" | "skill:mode"
        )));
        assert!(entries.iter().any(|e| e.command_id == "skill:goal"));
        assert!(entries.iter().any(|e| e.command_id == "skill:compact"));
    }

    #[test]
    fn agy_skill_only_catalog_includes_handshake_supported_controls() {
        let mut state = AcpNormalizerState {
            bound_session_id: Some("session".into()),
            is_antigravity: true,
            review_plan_supported: true,
            supports_stop_control: true,
            supports_model_control: true,
            supports_mode_control: true,
            ..Default::default()
        };
        let frame: AcpInboundFrame = serde_json::from_value(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "session",
                "update": {
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [
                        {"name": "goal", "description": "Run until goal is done"},
                        {"name": "compact", "description": "Compact conversation"},
                        {"name": "schedule", "description": "Schedule work"}
                    ]
                }
            }
        }))
        .unwrap();
        let out = normalize_acp_frame(&test_fence(), &mut state, &frame);
        let entries = out
            .events
            .iter()
            .find_map(|(_, ev)| match &ev.event {
                DriverEvent::CommandCatalogDiscovered { entries } => Some(entries),
                _ => None,
            })
            .expect("should emit CommandCatalogDiscovered");

        assert!(entries.iter().any(|e| e.command_id == "plan"));
        assert!(entries.iter().any(|e| e.command_id == "acp:stop"));
        assert!(entries.iter().any(|e| e.command_id == "acp:model"));
        assert!(entries.iter().any(|e| e.command_id == "acp:mode"));
        assert!(entries.iter().any(|e| e.command_id == "skill:goal"));
        assert!(entries.iter().any(|e| e.command_id == "skill:compact"));
        assert!(entries.iter().any(|e| e.command_id == "skill:schedule"));
    }
}
