//! Per-CLI / per-ACP-vendor tool command and output parsers (`bd19d164`).
//!
//! Each harness driver translates its own native tool invocations into the shared
//! [`ParsedToolCommand`] and [`ParsedToolOutput`] models in `acr-core`, so the frontend
//! renders structured cards directly without guessing CLI schemas.

use acr_core::tool_command::{
    object_to_tool_fields, parse_tool_output_default, sanitize_parsed_tool_command,
    sanitize_parsed_tool_output, FileEditAction, FileReadAction, ParsedToolCommand,
    ParsedToolOutput, SearchScope, SubagentCommandAction, ToolField,
};
use serde_json::{Map, Value};

use crate::acp::AcpVendor;

/// Context supplied by a CLI driver when parsing a single tool invocation.
#[derive(Debug, Clone, Copy)]
pub struct ToolCommandContext<'a> {
    /// Display / wire tool name emitted on `DriverEvent::ToolStarted`.
    pub tool_name: &'a str,
    /// Native tool identifier when the wire protocol separates `name` from `title` (e.g. ACP).
    pub native_name: Option<&'a str>,
    /// Human-readable title when provided by the harness (e.g. ACP `title`).
    pub title: Option<&'a str>,
    /// Harness-reported category (e.g. ACP `kind`: `read`, `edit`, `execute`, `search`, `fetch`).
    pub category: Option<&'a str>,
    /// Redacted JSON input value.
    pub input: &'a Value,
    /// Optional ACP `locations` array (e.g. `[{ "path": "..." }]`) for path fallback.
    pub locations: Option<&'a Value>,
}

/// Abstract parser contract implemented independently by each CLI / ACP vendor driver.
pub trait ToolCommandParser: Send + Sync {
    fn parse_command(&self, ctx: &ToolCommandContext<'_>) -> ParsedToolCommand;

    fn parse_output(
        &self,
        _tool_name: &str,
        raw_output: Option<&Value>,
        output_summary: Option<&str>,
    ) -> Option<ParsedToolOutput> {
        parse_tool_output_default(raw_output, output_summary).map(sanitize_parsed_tool_output)
    }
}

pub struct ClaudeToolCommandParser;
pub struct CodexToolCommandParser;
pub struct AcpAntigravityToolCommandParser;
pub struct AcpGeminiCliToolCommandParser;
pub struct AcpOpenCodeToolCommandParser;

pub static CLAUDE_TOOL_PARSER: ClaudeToolCommandParser = ClaudeToolCommandParser;
pub static CODEX_TOOL_PARSER: CodexToolCommandParser = CodexToolCommandParser;
pub static ACP_ANTIGRAVITY_TOOL_PARSER: AcpAntigravityToolCommandParser =
    AcpAntigravityToolCommandParser;
pub static ACP_GEMINI_CLI_TOOL_PARSER: AcpGeminiCliToolCommandParser = AcpGeminiCliToolCommandParser;
pub static ACP_OPENCODE_TOOL_PARSER: AcpOpenCodeToolCommandParser = AcpOpenCodeToolCommandParser;

/// Selects the vendor-specific [`ToolCommandParser`] for an ACP session.
pub fn acp_tool_parser(vendor: AcpVendor) -> &'static dyn ToolCommandParser {
    match vendor {
        AcpVendor::Antigravity => &ACP_ANTIGRAVITY_TOOL_PARSER,
        AcpVendor::GeminiCli => &ACP_GEMINI_CLI_TOOL_PARSER,
        AcpVendor::OpenCode | AcpVendor::Grok => &ACP_OPENCODE_TOOL_PARSER,
    }
}

const PREFERRED_MCP_ARG_KEYS: &[&str] = &[
    "title",
    "message",
    "text",
    "task_id",
    "status",
    "target",
    "emote",
    "to_seat_id",
    "question",
    "rel_path",
    "artifact_id",
    "query",
    "filename",
    "uri",
];

fn is_world_server(server: &str) -> bool {
    matches!(
        server.trim().to_ascii_lowercase().as_str(),
        "acr_world" | "acr-world" | "world"
    )
}

fn is_world_tool_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower.starts_with("world_") || lower.starts_with("board_")
}

fn obj<'a>(val: &'a Value) -> Option<&'a Map<String, Value>> {
    val.as_object()
}

fn pick_str(map: Option<&Map<String, Value>>, keys: &[&str]) -> Option<String> {
    let map = map?;
    for key in keys {
        if let Some(s) = map.get(*key).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn pick_raw_str(map: Option<&Map<String, Value>>, keys: &[&str]) -> Option<String> {
    let map = map?;
    for key in keys {
        if let Some(s) = map.get(*key).and_then(Value::as_str) {
            return Some(s.to_owned());
        }
    }
    None
}

fn pick_u64(map: Option<&Map<String, Value>>, keys: &[&str]) -> Option<u64> {
    let map = map?;
    for key in keys {
        let Some(v) = map.get(*key) else {
            continue;
        };
        if let Some(n) = v.as_u64() {
            return Some(n);
        }
        if let Some(f) = v.as_f64() {
            if f.is_finite() && f >= 0.0 && f.fract() == 0.0 {
                return Some(f as u64);
            }
        }
        if let Some(s) = v.as_str() {
            if let Ok(n) = s.trim().parse::<u64>() {
                return Some(n);
            }
        }
    }
    None
}

fn pick_bool(map: Option<&Map<String, Value>>, keys: &[&str]) -> Option<bool> {
    let map = map?;
    for key in keys {
        if let Some(b) = map.get(*key).and_then(Value::as_bool) {
            return Some(b);
        }
    }
    None
}

fn pick_str_vec(map: Option<&Map<String, Value>>, keys: &[&str]) -> Vec<String> {
    let Some(map) = map else {
        return Vec::new();
    };
    for key in keys {
        if let Some(arr) = map.get(*key).and_then(Value::as_array) {
            let items: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            if !items.is_empty() {
                return items;
            }
        }
    }
    Vec::new()
}

fn has_any_key(map: Option<&Map<String, Value>>, keys: &[&str]) -> bool {
    let Some(map) = map else {
        return false;
    };
    keys.iter().any(|k| map.contains_key(*k))
}

fn first_location_path(locations: Option<&Value>) -> Option<String> {
    let arr = locations?.as_array()?;
    for loc in arr {
        if let Some(p) = loc
            .get("path")
            .or_else(|| loc.get("uri"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(p.to_owned());
        }
    }
    None
}

fn mcp_fields_from_value(val: &Value) -> Vec<ToolField> {
    match val {
        Value::Object(map) => object_to_tool_fields(map, PREFERRED_MCP_ARG_KEYS, 14),
        Value::String(s) => {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(s.trim()) {
                object_to_tool_fields(&map, PREFERRED_MCP_ARG_KEYS, 14)
            } else {
                Vec::new()
            }
        }
        _ => Vec::new(),
    }
}

/// Parses standard `mcp__<server>__<tool>` or `<server>__<tool>` identifiers.
fn split_double_underscore_mcp(name: &str) -> Option<(String, String)> {
    let trimmed = name.trim();
    if let Some(rest) = trimmed
        .strip_prefix("mcp__")
        .or_else(|| trimmed.strip_prefix("MCP__"))
    {
        let (server, tool) = rest.split_once("__")?;
        if !server.is_empty() && !tool.is_empty() {
            return Some((server.to_owned(), tool.to_owned()));
        }
    }
    if let Some((server, tool)) = trimmed.split_once("__") {
        if is_world_server(server) && !tool.is_empty() {
            return Some((server.to_owned(), tool.to_owned()));
        }
    }
    None
}

/// Strips common ACP title verb prefixes (e.g. `"Run read_file"` -> `"read_file"`,
/// `"Read src/main.rs"` -> `"src/main.rs"`).
fn strip_title_verb<'a>(raw: &'a str, verbs: &[&str]) -> Option<&'a str> {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    for verb in verbs {
        if lower.starts_with(verb) {
            let rest = trimmed[verb.len()..].trim();
            if !rest.is_empty() {
                return Some(rest);
            }
        }
    }
    None
}

fn unknown(ctx: &ToolCommandContext<'_>) -> ParsedToolCommand {
    sanitize_parsed_tool_command(ParsedToolCommand::Unknown {
        tool_name: ctx.tool_name.to_owned(),
    })
}

fn extract_first_edit_preview(
    map: Option<&Map<String, Value>>,
    array_keys: &[&str],
    old_keys: &[&str],
    new_keys: &[&str],
) -> (Option<String>, Option<String>, Option<u32>) {
    let Some(map) = map else {
        return (None, None, None);
    };
    for key in array_keys {
        if let Some(arr) = map.get(*key).and_then(Value::as_array) {
            if !arr.is_empty() {
                let first = arr.first().and_then(Value::as_object);
                let old_text = pick_raw_str(first, old_keys);
                let new_text = pick_raw_str(first, new_keys);
                return (old_text, new_text, Some(arr.len() as u32));
            }
        }
    }
    (None, None, None)
}

// ---------------------------------------------------------------------------
// 1. Claude Code CLI parser
// ---------------------------------------------------------------------------

impl ToolCommandParser for ClaudeToolCommandParser {
    fn parse_command(&self, ctx: &ToolCommandContext<'_>) -> ParsedToolCommand {
        let name = ctx.native_name.unwrap_or(ctx.tool_name).trim();
        let lower = name.to_ascii_lowercase();
        let map = obj(ctx.input);

        if let Some((server, tool)) = split_double_underscore_mcp(name) {
            return sanitize_parsed_tool_command(ParsedToolCommand::Mcp {
                is_world: is_world_server(&server) || is_world_tool_name(&tool),
                server,
                tool,
                args: mcp_fields_from_value(ctx.input),
            });
        }

        let parsed = match lower.as_str() {
            "read" => ParsedToolCommand::FileRead {
                action: FileReadAction::Read,
                path: pick_str(map, &["file_path", "path"]).unwrap_or_default(),
                start_line: None,
                end_line: None,
                offset: pick_u64(map, &["offset"]),
                limit: pick_u64(map, &["limit"]),
            },
            "ls" => ParsedToolCommand::FileRead {
                action: FileReadAction::List,
                path: pick_str(map, &["path", "file_path"]).unwrap_or_default(),
                start_line: None,
                end_line: None,
                offset: None,
                limit: None,
            },
            "edit" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Edit,
                path: pick_str(map, &["file_path", "path"]).unwrap_or_default(),
                old_path: None,
                paths: Vec::new(),
                old_text: pick_raw_str(map, &["old_string"]),
                new_text: pick_raw_str(map, &["new_string"]),
                edit_count: None,
                append: None,
                overwrite: None,
            },
            "multiedit" => {
                let (old_text, new_text, edit_count) = extract_first_edit_preview(
                    map,
                    &["edits"],
                    &["old_string"],
                    &["new_string"],
                );
                ParsedToolCommand::FileEdit {
                    action: FileEditAction::Edit,
                    path: pick_str(map, &["file_path", "path"]).unwrap_or_default(),
                    old_path: None,
                    paths: Vec::new(),
                    old_text,
                    new_text,
                    edit_count,
                    append: None,
                    overwrite: None,
                }
            }
            "write" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Write,
                path: pick_str(map, &["file_path", "path"]).unwrap_or_default(),
                old_path: None,
                paths: Vec::new(),
                old_text: None,
                new_text: pick_raw_str(map, &["content"]),
                edit_count: None,
                append: None,
                overwrite: None,
            },
            "notebookedit" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Edit,
                path: pick_str(map, &["notebook_path", "file_path"]).unwrap_or_default(),
                old_path: None,
                paths: Vec::new(),
                old_text: None,
                new_text: pick_raw_str(map, &["new_source"]),
                edit_count: None,
                append: None,
                overwrite: None,
            },
            "bash" => ParsedToolCommand::Shell {
                command: pick_str(map, &["command"]).unwrap_or_default(),
                cwd: pick_str(map, &["cwd"]),
                description: pick_str(map, &["description"]),
                actions: Vec::new(),
                background: pick_bool(map, &["run_in_background"]),
            },
            "grep" => ParsedToolCommand::Search {
                scope: SearchScope::Workspace,
                query: pick_str(map, &["pattern", "query"]).unwrap_or_default(),
                path: pick_str(map, &["path"]),
                glob: pick_str(map, &["glob", "type"]),
                domain: None,
            },
            "glob" => ParsedToolCommand::Search {
                scope: SearchScope::Glob,
                query: pick_str(map, &["pattern"]).unwrap_or_default(),
                path: pick_str(map, &["path"]),
                glob: None,
                domain: None,
            },
            "websearch" => ParsedToolCommand::Search {
                scope: SearchScope::Web,
                query: pick_str(map, &["query"]).unwrap_or_default(),
                path: None,
                glob: None,
                domain: None,
            },
            "webfetch" => {
                let Some(url) = pick_str(map, &["url"]) else {
                    return unknown(ctx);
                };
                ParsedToolCommand::WebFetch {
                    url,
                    prompt: pick_str(map, &["prompt"]),
                }
            }
            "agent" | "task" => ParsedToolCommand::Subagent {
                action: SubagentCommandAction::Invoke,
                role: pick_str(map, &["description", "name"]),
                agent_type: pick_str(map, &["subagent_type"]),
                prompt: pick_str(map, &["prompt"]),
                sub_action: None,
                recipient: None,
            },
            "sendmessage" => ParsedToolCommand::Subagent {
                action: SubagentCommandAction::Message,
                role: None,
                agent_type: None,
                prompt: pick_str(map, &["message", "summary"]),
                sub_action: None,
                recipient: pick_str(map, &["to", "recipient"]),
            },
            _ => return unknown(ctx),
        };

        sanitize_parsed_tool_command(parsed)
    }
}

// ---------------------------------------------------------------------------
// 2. Codex CLI parser
// ---------------------------------------------------------------------------

impl CodexToolCommandParser {
    /// Parses a Codex `mcpToolCall` item directly with its native `(server, tool, arguments)`.
    pub fn parse_mcp_tool_call(
        &self,
        server: &str,
        tool: &str,
        arguments: &Value,
    ) -> ParsedToolCommand {
        sanitize_parsed_tool_command(ParsedToolCommand::Mcp {
            is_world: is_world_server(server) || is_world_tool_name(tool),
            server: server.to_owned(),
            tool: tool.to_owned(),
            args: mcp_fields_from_value(arguments),
        })
    }

    /// Parses a Codex `fileChange` item from its raw `changes` array (`kind` + `path`).
    pub fn parse_file_change_item(&self, item: &Value, paths: &[String]) -> ParsedToolCommand {
        let mut action = FileEditAction::Edit;
        let mut old_path = None;
        let mut moved_to = None;
        if let Some(first) = item
            .get("changes")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
        {
            let kind_str = first
                .get("kind")
                .and_then(|k| {
                    k.as_str()
                        .or_else(|| k.get("type").and_then(Value::as_str))
                })
                .unwrap_or_default()
                .to_ascii_lowercase();
            action = match kind_str.as_str() {
                "add" | "create" => FileEditAction::Write,
                "delete" | "remove" => FileEditAction::Delete,
                "move" | "rename" => FileEditAction::Move,
                _ => FileEditAction::Edit,
            };
            let text = |v: Option<&Value>| {
                v.and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            };
            // Codex reports a rename as `kind: {type: "update", move_path: <new path>}` on the
            // change whose `path` is the old one.
            let kind = first.get("kind");
            // Older shapes put `move_path` on the change itself.
            moved_to = text(
                kind.and_then(|k| k.get("move_path"))
                    .or_else(|| kind.and_then(|k| k.get("movePath")))
                    .or_else(|| first.get("move_path"))
                    .or_else(|| first.get("movePath")),
            );
            if moved_to.is_some() {
                action = FileEditAction::Move;
                old_path = text(first.get("path"));
            } else {
                old_path = text(first.get("oldPath"));
            }
        }
        let primary = moved_to
            .clone()
            .or_else(|| paths.first().cloned())
            .unwrap_or_default();
        sanitize_parsed_tool_command(ParsedToolCommand::FileEdit {
            action,
            path: primary,
            old_path,
            paths: if paths.len() > 1 {
                paths.to_vec()
            } else {
                Vec::new()
            },
            old_text: None,
            new_text: None,
            edit_count: None,
            append: None,
            overwrite: None,
        })
    }
}

impl ToolCommandParser for CodexToolCommandParser {
    fn parse_command(&self, ctx: &ToolCommandContext<'_>) -> ParsedToolCommand {
        let name = ctx.native_name.unwrap_or(ctx.tool_name).trim();
        let lower = name.to_ascii_lowercase();
        let map = obj(ctx.input);

        if ctx.category == Some("mcp") || lower == "mcptoolcall" {
            if let Some((server, tool)) = name.split_once('.') {
                return self.parse_mcp_tool_call(server, tool, ctx.input);
            }
            if let (Some(server), Some(tool)) = (
                pick_str(map, &["server"]),
                pick_str(map, &["tool"]),
            ) {
                let args = map.and_then(|m| m.get("arguments")).unwrap_or(&Value::Null);
                return self.parse_mcp_tool_call(&server, &tool, args);
            }
        }
        if let Some((server, tool)) = split_double_underscore_mcp(name) {
            return self.parse_mcp_tool_call(&server, &tool, ctx.input);
        }

        let parsed = match lower.as_str() {
            "commandexecution" | "exec_command" => ParsedToolCommand::Shell {
                command: pick_str(map, &["command", "cmd"]).unwrap_or_default(),
                cwd: pick_str(map, &["cwd", "workdir"]),
                description: pick_str(map, &["description"]),
                actions: pick_str_vec(map, &["actions"]),
                background: pick_bool(map, &["isBackground", "background"]),
            },
            "filechange" | "apply_patch" => {
                let paths = pick_str_vec(map, &["paths"]);
                let path = pick_str(map, &["path"])
                    .or_else(|| paths.first().cloned())
                    .unwrap_or_default();
                ParsedToolCommand::FileEdit {
                    action: FileEditAction::Edit,
                    path,
                    old_path: None,
                    paths: if paths.len() > 1 { paths } else { Vec::new() },
                    old_text: None,
                    new_text: None,
                    edit_count: None,
                    append: None,
                    overwrite: None,
                }
            }
            "websearch" | "web_search" => ParsedToolCommand::Search {
                scope: SearchScope::Web,
                query: pick_str(map, &["query"]).unwrap_or_default(),
                path: None,
                glob: None,
                domain: None,
            },
            "spawn_agent" | "collabagenttoolcall" => ParsedToolCommand::Subagent {
                action: SubagentCommandAction::Invoke,
                role: pick_str(map, &["role", "agent_type"]),
                agent_type: pick_str(map, &["agent_type"]),
                prompt: pick_str(map, &["prompt", "message"]),
                sub_action: pick_str(map, &["tool"]),
                recipient: None,
            },
            "send_input" => ParsedToolCommand::Subagent {
                action: SubagentCommandAction::Message,
                role: None,
                agent_type: None,
                prompt: pick_str(map, &["message", "input"]),
                sub_action: None,
                recipient: pick_str(map, &["id", "agent_id", "receiver_thread_id"]),
            },
            "close_agent" | "wait" => ParsedToolCommand::Subagent {
                action: SubagentCommandAction::Manage,
                role: None,
                agent_type: None,
                prompt: None,
                sub_action: Some(lower),
                recipient: pick_str(map, &["id", "agent_id"]),
            },
            _ => return unknown(ctx),
        };

        sanitize_parsed_tool_command(parsed)
    }
}

// ---------------------------------------------------------------------------
// Shared ACP fallback helper (category / generic title disambiguation)
// ---------------------------------------------------------------------------

fn parse_acp_category_fallback(ctx: &ToolCommandContext<'_>) -> Option<ParsedToolCommand> {
    let map = obj(ctx.input);
    let cat = ctx.category.map(|c| c.trim().to_ascii_lowercase());
    let title = ctx.title.unwrap_or(ctx.tool_name).trim();

    match cat.as_deref() {
        Some("read") => {
            let is_list = title.to_ascii_lowercase().starts_with("list ")
                || has_any_key(map, &["DirectoryPath", "dir_path"]);
            let path = pick_str(
                map,
                &[
                    "Path",
                    "path",
                    "file_path",
                    "filePath",
                    "AbsolutePath",
                    "DirectoryPath",
                    "dir_path",
                ],
            )
            .or_else(|| first_location_path(ctx.locations))
            .or_else(|| strip_title_verb(title, &["read file ", "read ", "view ", "list ", "file "]).map(str::to_owned))
            .unwrap_or_default();
            Some(ParsedToolCommand::FileRead {
                action: if is_list {
                    FileReadAction::List
                } else {
                    FileReadAction::Read
                },
                path,
                start_line: pick_u64(map, &["StartLine", "start_line", "startLine"]),
                end_line: pick_u64(map, &["EndLine", "end_line", "endLine"]),
                offset: pick_u64(map, &["offset", "Offset"]),
                limit: pick_u64(map, &["limit", "Limit"]),
            })
        }
        Some("edit") => {
            let is_write = has_any_key(map, &["Content", "content", "CodeContent", "Overwrite", "overwrite"])
                && !has_any_key(map, &["Target", "Replacement", "Edits", "old_string", "oldString"]);
            let (old_from_arr, new_from_arr, edit_count) = extract_first_edit_preview(
                map,
                &["Edits", "edits", "ReplacementChunks"],
                &["Target", "TargetContent", "old_string", "oldString"],
                &["Replacement", "ReplacementContent", "new_string", "newString"],
            );
            let path = pick_str(
                map,
                &["Path", "path", "file_path", "filePath", "TargetFile"],
            )
            .or_else(|| first_location_path(ctx.locations))
            .or_else(|| strip_title_verb(title, &["edit file ", "write file ", "edit ", "write ", "update ", "file "]).map(str::to_owned))
            .unwrap_or_default();
            Some(ParsedToolCommand::FileEdit {
                action: if is_write {
                    FileEditAction::Write
                } else {
                    FileEditAction::Edit
                },
                path,
                old_path: None,
                paths: Vec::new(),
                old_text: pick_raw_str(map, &["Target", "TargetContent", "old_string", "oldString"])
                    .or(old_from_arr),
                new_text: pick_raw_str(
                    map,
                    &[
                        "Replacement",
                        "ReplacementContent",
                        "new_string",
                        "newString",
                        "Content",
                        "content",
                        "CodeContent",
                    ],
                )
                .or(new_from_arr),
                edit_count,
                append: pick_bool(map, &["Append", "append"]),
                overwrite: pick_bool(map, &["Overwrite", "overwrite"]),
            })
        }
        Some("delete") => {
            let path = pick_str(map, &["Path", "path", "file_path", "filePath", "TargetFile"])
                .or_else(|| first_location_path(ctx.locations))
                .or_else(|| strip_title_verb(title, &["delete ", "remove "]).map(str::to_owned))
                .unwrap_or_default();
            Some(ParsedToolCommand::FileEdit {
                action: FileEditAction::Delete,
                path,
                old_path: None,
                paths: Vec::new(),
                old_text: None,
                new_text: None,
                edit_count: None,
                append: None,
                overwrite: None,
            })
        }
        Some("move") => {
            let path = pick_str(
                map,
                &["NewPath", "DestinationPath", "destination", "to", "Path", "path"],
            )
            .or_else(|| first_location_path(ctx.locations))
            .unwrap_or_default();
            Some(ParsedToolCommand::FileEdit {
                action: FileEditAction::Move,
                path,
                old_path: pick_str(map, &["OldPath", "SourcePath", "source", "from"]),
                paths: Vec::new(),
                old_text: None,
                new_text: None,
                edit_count: None,
                append: None,
                overwrite: None,
            })
        }
        Some("execute") => {
            let command = pick_str(map, &["CommandLine", "command", "cmd", "script"])
                .or_else(|| strip_title_verb(title, &["run ", "execute ", "exec "]).map(str::to_owned))
                .unwrap_or_else(|| title.to_owned());
            Some(ParsedToolCommand::Shell {
                command,
                cwd: pick_str(map, &["Cwd", "cwd", "workdir", "directory"]),
                description: pick_str(map, &["toolSummary", "description", "Description"]),
                actions: Vec::new(),
                background: pick_bool(map, &["IsDaemon", "background", "run_in_background"]),
            })
        }
        Some("search") => Some(ParsedToolCommand::Search {
            scope: SearchScope::Workspace,
            query: pick_str(map, &["Query", "query", "Pattern", "pattern"])
                .or_else(|| strip_title_verb(title, &["search ", "grep ", "find "]).map(str::to_owned))
                .unwrap_or_default(),
            path: pick_str(map, &["SearchPath", "SearchDirectory", "Path", "path"]),
            glob: pick_str(map, &["Includes", "include", "glob"]),
            domain: pick_str(map, &["domain", "Domain"]),
        }),
        Some("fetch") => {
            let url = pick_str(map, &["Url", "url", "URL"])?;
            Some(ParsedToolCommand::WebFetch {
                url,
                prompt: pick_str(map, &["prompt", "Prompt"]),
            })
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// 3. ACP — Antigravity (`agy`) parser
// ---------------------------------------------------------------------------

impl AcpAntigravityToolCommandParser {
    fn parse_mcp(&self, raw_name: &str, input: &Value) -> Option<ParsedToolCommand> {
        let map = obj(input);
        let stripped = strip_title_verb(raw_name, &["run ", "call "]).unwrap_or(raw_name);
        let lower = stripped.to_ascii_lowercase();

        if lower == "call_mcp_tool" {
            let server = pick_str(map, &["ServerName", "serverName", "server"])
                .unwrap_or_else(|| "mcp".to_owned());
            let tool = pick_str(map, &["ToolName", "toolName", "tool"])
                .unwrap_or_else(|| "call".to_owned());
            let args_val = map
                .and_then(|m| {
                    m.get("Arguments")
                        .or_else(|| m.get("arguments"))
                        .or_else(|| m.get("args"))
                })
                .unwrap_or(&Value::Null);
            return Some(ParsedToolCommand::Mcp {
                is_world: is_world_server(&server) || is_world_tool_name(&tool),
                server,
                tool,
                args: mcp_fields_from_value(args_val),
            });
        }
        if lower == "list_resources" || lower == "read_resource" {
            let server = pick_str(map, &["ServerName", "serverName", "server"])
                .unwrap_or_else(|| "mcp".to_owned());
            return Some(ParsedToolCommand::Mcp {
                is_world: is_world_server(&server),
                server,
                tool: lower,
                args: mcp_fields_from_value(input),
            });
        }
        if let Some((server, tool)) = split_double_underscore_mcp(stripped) {
            return Some(ParsedToolCommand::Mcp {
                is_world: is_world_server(&server) || is_world_tool_name(&tool),
                server,
                tool,
                args: mcp_fields_from_value(input),
            });
        }
        if let Some(rest) = lower.strip_prefix("mcp_acr_world_") {
            return Some(ParsedToolCommand::Mcp {
                server: "acr_world".to_owned(),
                tool: rest.to_owned(),
                is_world: true,
                args: mcp_fields_from_value(input),
            });
        }
        if let Some(rest) = lower.strip_prefix("acr_world_") {
            return Some(ParsedToolCommand::Mcp {
                server: "acr_world".to_owned(),
                tool: rest.to_owned(),
                is_world: true,
                args: mcp_fields_from_value(input),
            });
        }
        if let Some(rest) = stripped.strip_prefix("mcp_") {
            if let Some((server, tool)) = rest.split_once('_') {
                if !server.is_empty() && !tool.is_empty() {
                    return Some(ParsedToolCommand::Mcp {
                        is_world: is_world_server(server) || is_world_tool_name(tool),
                        server: server.to_owned(),
                        tool: tool.to_owned(),
                        args: mcp_fields_from_value(input),
                    });
                }
            }
        }
        if is_world_tool_name(stripped) {
            return Some(ParsedToolCommand::Mcp {
                server: "acr_world".to_owned(),
                tool: lower,
                is_world: true,
                args: mcp_fields_from_value(input),
            });
        }
        None
    }
}

impl ToolCommandParser for AcpAntigravityToolCommandParser {
    fn parse_command(&self, ctx: &ToolCommandContext<'_>) -> ParsedToolCommand {
        let primary = ctx.native_name.unwrap_or(ctx.tool_name).trim();
        let title = ctx.title.unwrap_or(ctx.tool_name).trim();
        let map = obj(ctx.input);

        if let Some(mcp) = self
            .parse_mcp(primary, ctx.input)
            .or_else(|| self.parse_mcp(title, ctx.input))
        {
            return sanitize_parsed_tool_command(mcp);
        }

        let normalized = strip_title_verb(primary, &["run ", "call "])
            .unwrap_or(primary)
            .to_ascii_lowercase();

        let parsed = match normalized.as_str() {
            "read_file" | "view_file" | "view_file_outline" | "view_code_item" => {
                ParsedToolCommand::FileRead {
                    action: FileReadAction::Read,
                    path: pick_str(map, &["Path", "AbsolutePath", "path", "file_path"])
                        .or_else(|| first_location_path(ctx.locations))
                        .unwrap_or_default(),
                    start_line: pick_u64(map, &["StartLine", "start_line"]),
                    end_line: pick_u64(map, &["EndLine", "end_line"]),
                    offset: pick_u64(map, &["Offset", "offset"]),
                    limit: pick_u64(map, &["Limit", "limit"]),
                }
            }
            "list_dir" => ParsedToolCommand::FileRead {
                action: FileReadAction::List,
                path: pick_str(map, &["DirectoryPath", "Path", "path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                start_line: None,
                end_line: None,
                offset: None,
                limit: None,
            },
            "edit_file" | "replace_file_content" | "multi_replace_file_content" => {
                let (arr_old, arr_new, edit_count) = extract_first_edit_preview(
                    map,
                    &["Edits", "ReplacementChunks", "edits"],
                    &["Target", "TargetContent", "old_string"],
                    &["Replacement", "ReplacementContent", "new_string"],
                );
                ParsedToolCommand::FileEdit {
                    action: FileEditAction::Edit,
                    path: pick_str(map, &["Path", "TargetFile", "path", "file_path"])
                        .or_else(|| first_location_path(ctx.locations))
                        .unwrap_or_default(),
                    old_path: None,
                    paths: Vec::new(),
                    old_text: pick_raw_str(map, &["Target", "TargetContent", "old_string"])
                        .or(arr_old),
                    new_text: pick_raw_str(map, &["Replacement", "ReplacementContent", "new_string"])
                        .or(arr_new),
                    edit_count,
                    append: None,
                    overwrite: None,
                }
            }
            "write_file" | "write_to_file" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Write,
                path: pick_str(map, &["Path", "TargetFile", "path", "file_path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                old_path: None,
                paths: Vec::new(),
                old_text: None,
                new_text: pick_raw_str(map, &["Content", "CodeContent", "content"]),
                edit_count: None,
                append: pick_bool(map, &["Append", "append"]),
                overwrite: pick_bool(map, &["Overwrite", "overwrite"]),
            },
            "delete_file" | "remove_file" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Delete,
                path: pick_str(map, &["Path", "TargetFile", "path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                old_path: None,
                paths: Vec::new(),
                old_text: None,
                new_text: None,
                edit_count: None,
                append: None,
                overwrite: None,
            },
            "move_file" | "rename_file" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Move,
                path: pick_str(map, &["NewPath", "DestinationPath", "Path", "destination"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                old_path: pick_str(map, &["OldPath", "SourcePath", "source"]),
                paths: Vec::new(),
                old_text: None,
                new_text: None,
                edit_count: None,
                append: None,
                overwrite: None,
            },
            "run_command" => ParsedToolCommand::Shell {
                command: pick_str(map, &["CommandLine", "command"]).unwrap_or_default(),
                cwd: pick_str(map, &["Cwd", "cwd"]),
                description: pick_str(map, &["toolSummary", "Description", "description"]),
                actions: Vec::new(),
                background: pick_bool(map, &["IsDaemon", "background"]),
            },
            "grep_search" => ParsedToolCommand::Search {
                scope: SearchScope::Workspace,
                query: pick_str(map, &["Query", "Pattern", "query", "pattern"]).unwrap_or_default(),
                path: pick_str(map, &["SearchPath", "Path", "path"]),
                glob: pick_str(map, &["Includes", "glob"]),
                domain: None,
            },
            "find_by_name" => ParsedToolCommand::Search {
                scope: SearchScope::Glob,
                query: pick_str(map, &["Pattern", "Query", "pattern"]).unwrap_or_default(),
                path: pick_str(map, &["SearchDirectory", "Path", "path"]),
                glob: None,
                domain: None,
            },
            "search_web" => ParsedToolCommand::Search {
                scope: SearchScope::Web,
                query: pick_str(map, &["query", "Query"]).unwrap_or_default(),
                path: None,
                glob: None,
                domain: pick_str(map, &["domain", "Domain"]),
            },
            "read_url_content" | "fetch_url" => {
                let Some(url) = pick_str(map, &["Url", "url", "URL"]) else {
                    return unknown(ctx);
                };
                ParsedToolCommand::WebFetch {
                    url,
                    prompt: pick_str(map, &["Prompt", "prompt"]),
                }
            }
            "invoke_subagent" => ParsedToolCommand::Subagent {
                action: SubagentCommandAction::Invoke,
                role: pick_str(map, &["Role", "role"]),
                agent_type: pick_str(map, &["TypeName", "type_name"]),
                prompt: pick_str(map, &["Prompt", "prompt"]),
                sub_action: None,
                recipient: None,
            },
            "send_message" => ParsedToolCommand::Subagent {
                action: SubagentCommandAction::Message,
                role: None,
                agent_type: None,
                prompt: pick_str(map, &["Message", "message"]),
                sub_action: None,
                recipient: pick_str(map, &["Recipient", "recipient"]),
            },
            "manage_subagents" => ParsedToolCommand::Subagent {
                action: SubagentCommandAction::Manage,
                role: None,
                agent_type: None,
                prompt: None,
                sub_action: pick_str(map, &["Action", "action"]),
                recipient: None,
            },
            _ => {
                // Handle Antigravity ACP descriptive titles such as `File path`, `Read path`,
                // `Edit path`, `Write path`, `Run <cmd>` plus ACP `kind` category disambiguation.
                if let Some(cat_parsed) = parse_acp_category_fallback(ctx) {
                    cat_parsed
                } else if title.to_ascii_lowercase().starts_with("file ") {
                    let is_write = has_any_key(map, &["Content", "Overwrite", "Append"]);
                    let is_edit = has_any_key(map, &["Target", "Replacement", "Edits"]);
                    let path = pick_str(map, &["Path", "path", "TargetFile"])
                        .or_else(|| first_location_path(ctx.locations))
                        .or_else(|| strip_title_verb(title, &["file "]).map(str::to_owned))
                        .unwrap_or_default();
                    if is_write || is_edit {
                        let (arr_old, arr_new, edit_count) = extract_first_edit_preview(
                            map,
                            &["Edits"],
                            &["Target"],
                            &["Replacement"],
                        );
                        ParsedToolCommand::FileEdit {
                            action: if is_write && !is_edit {
                                FileEditAction::Write
                            } else {
                                FileEditAction::Edit
                            },
                            path,
                            old_path: None,
                            paths: Vec::new(),
                            old_text: pick_raw_str(map, &["Target"]).or(arr_old),
                            new_text: pick_raw_str(map, &["Replacement", "Content"]).or(arr_new),
                            edit_count,
                            append: pick_bool(map, &["Append"]),
                            overwrite: pick_bool(map, &["Overwrite"]),
                        }
                    } else {
                        ParsedToolCommand::FileRead {
                            action: FileReadAction::Read,
                            path,
                            start_line: pick_u64(map, &["StartLine"]),
                            end_line: pick_u64(map, &["EndLine"]),
                            offset: pick_u64(map, &["offset"]),
                            limit: pick_u64(map, &["limit"]),
                        }
                    }
                } else {
                    return unknown(ctx);
                }
            }
        };

        sanitize_parsed_tool_command(parsed)
    }
}

// ---------------------------------------------------------------------------
// 4. ACP — Gemini CLI (`gemini`) parser
// ---------------------------------------------------------------------------

impl ToolCommandParser for AcpGeminiCliToolCommandParser {
    fn parse_command(&self, ctx: &ToolCommandContext<'_>) -> ParsedToolCommand {
        let name = ctx.native_name.unwrap_or(ctx.tool_name).trim();
        let lower = name.to_ascii_lowercase();
        let map = obj(ctx.input);

        if let Some((server, tool)) = split_double_underscore_mcp(name) {
            return sanitize_parsed_tool_command(ParsedToolCommand::Mcp {
                is_world: is_world_server(&server) || is_world_tool_name(&tool),
                server,
                tool,
                args: mcp_fields_from_value(ctx.input),
            });
        }
        if is_world_tool_name(name) {
            return sanitize_parsed_tool_command(ParsedToolCommand::Mcp {
                server: "acr_world".to_owned(),
                tool: lower,
                is_world: true,
                args: mcp_fields_from_value(ctx.input),
            });
        }

        let parsed = match lower.as_str() {
            "read_file" | "read_many_files" => {
                let paths = pick_str_vec(map, &["paths"]);
                let path = pick_str(map, &["file_path", "absolute_path", "path"])
                    .or_else(|| paths.first().cloned())
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default();
                ParsedToolCommand::FileRead {
                    action: FileReadAction::Read,
                    path,
                    start_line: pick_u64(map, &["start_line"]),
                    end_line: pick_u64(map, &["end_line"]),
                    offset: pick_u64(map, &["offset"]),
                    limit: pick_u64(map, &["limit"]),
                }
            }
            "list_directory" => ParsedToolCommand::FileRead {
                action: FileReadAction::List,
                path: pick_str(map, &["dir_path", "path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                start_line: None,
                end_line: None,
                offset: None,
                limit: None,
            },
            "replace" | "edit" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Edit,
                path: pick_str(map, &["file_path", "path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                old_path: None,
                paths: Vec::new(),
                old_text: pick_raw_str(map, &["old_string"]),
                new_text: pick_raw_str(map, &["new_string"]),
                edit_count: None,
                append: None,
                overwrite: None,
            },
            "write_file" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Write,
                path: pick_str(map, &["file_path", "path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                old_path: None,
                paths: Vec::new(),
                old_text: None,
                new_text: pick_raw_str(map, &["content"]),
                edit_count: None,
                append: None,
                overwrite: None,
            },
            "run_shell_command" => ParsedToolCommand::Shell {
                command: pick_str(map, &["command"]).unwrap_or_default(),
                cwd: pick_str(map, &["directory", "dir_path", "cwd"]),
                description: pick_str(map, &["description"]),
                actions: Vec::new(),
                background: None,
            },
            "grep_search" | "search_file_content" => ParsedToolCommand::Search {
                scope: SearchScope::Workspace,
                query: pick_str(map, &["pattern", "query"]).unwrap_or_default(),
                path: pick_str(map, &["dir_path", "path"]),
                glob: pick_str(map, &["include", "glob"]),
                domain: None,
            },
            "glob" => ParsedToolCommand::Search {
                scope: SearchScope::Glob,
                query: pick_str(map, &["pattern"]).unwrap_or_default(),
                path: pick_str(map, &["dir_path", "path"]),
                glob: None,
                domain: None,
            },
            "google_web_search" | "web_search" => ParsedToolCommand::Search {
                scope: SearchScope::Web,
                query: pick_str(map, &["query"]).unwrap_or_default(),
                path: None,
                glob: None,
                domain: None,
            },
            "web_fetch" => {
                let url = pick_str(map, &["url"])
                    .or_else(|| pick_str(map, &["prompt"]).filter(|p| p.starts_with("http")));
                let Some(url) = url else {
                    return unknown(ctx);
                };
                ParsedToolCommand::WebFetch {
                    url,
                    prompt: pick_str(map, &["prompt"]),
                }
            }
            _ => match parse_acp_category_fallback(ctx) {
                Some(p) => p,
                None => return unknown(ctx),
            },
        };

        sanitize_parsed_tool_command(parsed)
    }
}

// ---------------------------------------------------------------------------
// 5. ACP — OpenCode (`opencode`) parser
// ---------------------------------------------------------------------------

impl ToolCommandParser for AcpOpenCodeToolCommandParser {
    fn parse_command(&self, ctx: &ToolCommandContext<'_>) -> ParsedToolCommand {
        let name = ctx.native_name.unwrap_or(ctx.tool_name).trim();
        let lower = name.to_ascii_lowercase();
        let map = obj(ctx.input);

        if let Some((server, tool)) = split_double_underscore_mcp(name) {
            return sanitize_parsed_tool_command(ParsedToolCommand::Mcp {
                is_world: is_world_server(&server) || is_world_tool_name(&tool),
                server,
                tool,
                args: mcp_fields_from_value(ctx.input),
            });
        }
        if let Some(rest) = lower.strip_prefix("acr_world_") {
            return sanitize_parsed_tool_command(ParsedToolCommand::Mcp {
                server: "acr_world".to_owned(),
                tool: rest.to_owned(),
                is_world: true,
                args: mcp_fields_from_value(ctx.input),
            });
        }
        if is_world_tool_name(name) {
            return sanitize_parsed_tool_command(ParsedToolCommand::Mcp {
                server: "acr_world".to_owned(),
                tool: lower,
                is_world: true,
                args: mcp_fields_from_value(ctx.input),
            });
        }

        let parsed = match lower.as_str() {
            "read" => ParsedToolCommand::FileRead {
                action: FileReadAction::Read,
                path: pick_str(map, &["filePath", "path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                start_line: None,
                end_line: None,
                offset: pick_u64(map, &["offset"]),
                limit: pick_u64(map, &["limit"]),
            },
            "list" => ParsedToolCommand::FileRead {
                action: FileReadAction::List,
                path: pick_str(map, &["path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                start_line: None,
                end_line: None,
                offset: None,
                limit: None,
            },
            "edit" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Edit,
                path: pick_str(map, &["filePath", "path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                old_path: None,
                paths: Vec::new(),
                old_text: pick_raw_str(map, &["oldString"]),
                new_text: pick_raw_str(map, &["newString"]),
                edit_count: None,
                append: None,
                overwrite: None,
            },
            "write" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Write,
                path: pick_str(map, &["filePath", "path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                old_path: None,
                paths: Vec::new(),
                old_text: None,
                new_text: pick_raw_str(map, &["content"]),
                edit_count: None,
                append: None,
                overwrite: None,
            },
            "patch" | "apply_patch" => ParsedToolCommand::FileEdit {
                action: FileEditAction::Edit,
                path: pick_str(map, &["filePath", "path"])
                    .or_else(|| first_location_path(ctx.locations))
                    .unwrap_or_default(),
                old_path: None,
                paths: Vec::new(),
                old_text: None,
                new_text: pick_raw_str(map, &["patchText"]),
                edit_count: None,
                append: None,
                overwrite: None,
            },
            "bash" => ParsedToolCommand::Shell {
                command: pick_str(map, &["command"]).unwrap_or_default(),
                cwd: pick_str(map, &["workdir", "cwd"]),
                description: pick_str(map, &["description"]),
                actions: Vec::new(),
                background: None,
            },
            "grep" => ParsedToolCommand::Search {
                scope: SearchScope::Workspace,
                query: pick_str(map, &["pattern"]).unwrap_or_default(),
                path: pick_str(map, &["path"]),
                glob: pick_str(map, &["include"]),
                domain: None,
            },
            "glob" => ParsedToolCommand::Search {
                scope: SearchScope::Glob,
                query: pick_str(map, &["pattern"]).unwrap_or_default(),
                path: pick_str(map, &["path"]),
                glob: None,
                domain: None,
            },
            "webfetch" => {
                let Some(url) = pick_str(map, &["url"]) else {
                    return unknown(ctx);
                };
                ParsedToolCommand::WebFetch {
                    url,
                    prompt: pick_str(map, &["prompt"]),
                }
            }
            "task" => ParsedToolCommand::Subagent {
                action: SubagentCommandAction::Invoke,
                role: pick_str(map, &["description"]),
                agent_type: pick_str(map, &["subagent_type"]),
                prompt: pick_str(map, &["prompt"]),
                sub_action: None,
                recipient: None,
            },
            _ => match parse_acp_category_fallback(ctx) {
                Some(p) => p,
                None => return unknown(ctx),
            },
        };

        sanitize_parsed_tool_command(parsed)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn ctx<'a>(
        tool_name: &'a str,
        native_name: Option<&'a str>,
        title: Option<&'a str>,
        category: Option<&'a str>,
        input: &'a Value,
    ) -> ToolCommandContext<'a> {
        ToolCommandContext {
            tool_name,
            native_name,
            title,
            category,
            input,
            locations: None,
        }
    }

    #[test]
    fn claude_parser_handles_native_tools_and_mcp() {
        let input = json!({ "file_path": "src/app.tsx", "offset": 10, "limit": 50 });
        assert_eq!(
            CLAUDE_TOOL_PARSER.parse_command(&ctx("Read", None, None, None, &input)),
            ParsedToolCommand::FileRead {
                action: FileReadAction::Read,
                path: "src/app.tsx".into(),
                start_line: None,
                end_line: None,
                offset: Some(10),
                limit: Some(50),
            }
        );

        let multi = json!({
            "file_path": "src/app.tsx",
            "edits": [
                { "old_string": "a", "new_string": "b" },
                { "old_string": "c", "new_string": "d" }
            ]
        });
        assert!(matches!(
            CLAUDE_TOOL_PARSER.parse_command(&ctx("MultiEdit", None, None, None, &multi)),
            ParsedToolCommand::FileEdit {
                action: FileEditAction::Edit,
                edit_count: Some(2),
                old_text: Some(ref o),
                new_text: Some(ref n),
                ..
            } if o == "a" && n == "b"
        ));

        let mcp_in = json!({ "text": "Hello guild!", "mention_seat_ids": ["seat-claude-lead"] });
        assert!(matches!(
            CLAUDE_TOOL_PARSER.parse_command(&ctx("mcp__acr_world__board_post", None, None, None, &mcp_in)),
            ParsedToolCommand::Mcp {
                ref server,
                ref tool,
                is_world: true,
                ref args,
            } if server == "acr_world" && tool == "board_post" && args.iter().any(|f| f.key == "text")
        ));
    }

    #[test]
    fn codex_parser_handles_shell_file_change_mcp_and_collab() {
        let cmd_in = json!({ "command": "cargo test -p acr-core", "actions": ["unknown"] });
        assert!(matches!(
            CODEX_TOOL_PARSER.parse_command(&ctx("commandExecution", None, None, None, &cmd_in)),
            ParsedToolCommand::Shell { ref command, ref actions, .. }
                if command == "cargo test -p acr-core" && actions == &["unknown"]
        ));

        let item = json!({
            "changes": [
                { "path": "crates/acr-core/src/new.rs", "kind": "add" }
            ]
        });
        assert_eq!(
            CODEX_TOOL_PARSER.parse_file_change_item(&item, &["crates/acr-core/src/new.rs".into()]),
            ParsedToolCommand::FileEdit {
                action: FileEditAction::Write,
                path: "crates/acr-core/src/new.rs".into(),
                old_path: None,
                paths: vec![],
                old_text: None,
                new_text: None,
                edit_count: None,
                append: None,
                overwrite: None,
            }
        );

        let renamed = json!({
            "changes": [{
                "path": "src/old.rs",
                "kind": { "type": "update", "move_path": "src/new.rs" },
                "diff": ""
            }]
        });
        let renamed_flat = json!({
            "changes": [{
                "path": "src/old.rs",
                "kind": "update",
                "move_path": "src/new.rs"
            }]
        });
        assert!(matches!(
            CODEX_TOOL_PARSER.parse_file_change_item(&renamed_flat, &["src/old.rs".into()]),
            ParsedToolCommand::FileEdit {
                action: FileEditAction::Move,
                ref path,
                old_path: Some(ref old),
                ..
            } if path == "src/new.rs" && old == "src/old.rs"
        ));
        assert!(matches!(
            CODEX_TOOL_PARSER.parse_file_change_item(&renamed, &["src/old.rs".into()]),
            ParsedToolCommand::FileEdit {
                action: FileEditAction::Move,
                ref path,
                old_path: Some(ref old),
                ..
            } if path == "src/new.rs" && old == "src/old.rs"
        ));

        let mcp = CODEX_TOOL_PARSER.parse_mcp_tool_call(
            "acr_world",
            "world_speak",
            &json!({ "text": "Ready!" }),
        );
        assert!(matches!(
            mcp,
            ParsedToolCommand::Mcp {
                ref server,
                ref tool,
                is_world: true,
                ..
            } if server == "acr_world" && tool == "world_speak"
        ));
    }

    #[test]
    fn acp_antigravity_disambiguates_file_read_vs_edit_and_mcp_call() {
        let read_in = json!({ "Path": "D:\\repo\\main.rs", "StartLine": 1, "EndLine": 40 });
        assert!(matches!(
            acp_tool_parser(AcpVendor::Antigravity).parse_command(&ctx(
                "File D:\\repo\\main.rs",
                None,
                Some("File D:\\repo\\main.rs"),
                Some("read"),
                &read_in
            )),
            ParsedToolCommand::FileRead {
                action: FileReadAction::Read,
                start_line: Some(1),
                end_line: Some(40),
                ..
            }
        ));

        let edit_in = json!({
            "Path": "D:\\repo\\main.rs",
            "Target": "old()",
            "Replacement": "new()"
        });
        assert!(matches!(
            acp_tool_parser(AcpVendor::Antigravity).parse_command(&ctx(
                "File D:\\repo\\main.rs",
                None,
                Some("File D:\\repo\\main.rs"),
                Some("edit"),
                &edit_in
            )),
            ParsedToolCommand::FileEdit {
                action: FileEditAction::Edit,
                old_text: Some(ref o),
                new_text: Some(ref n),
                ..
            } if o == "old()" && n == "new()"
        ));

        let mcp_in = json!({
            "ServerName": "acr_world",
            "ToolName": "board_list_tasks",
            "Arguments": { "status": "in_progress" }
        });
        assert!(matches!(
            acp_tool_parser(AcpVendor::Antigravity).parse_command(&ctx(
                "Run call_mcp_tool",
                Some("call_mcp_tool"),
                Some("Run call_mcp_tool"),
                None,
                &mcp_in
            )),
            ParsedToolCommand::Mcp {
                ref server,
                ref tool,
                is_world: true,
                ref args,
            } if server == "acr_world" && tool == "board_list_tasks" && args.len() == 1
        ));
    }

    #[test]
    fn acp_gemini_cli_and_opencode_parsers_handle_vendor_specific_schemas() {
        let gemini_shell = json!({ "command": "git status", "directory": "/repo" });
        assert!(matches!(
            acp_tool_parser(AcpVendor::GeminiCli).parse_command(&ctx(
                "run_shell_command",
                Some("run_shell_command"),
                None,
                Some("execute"),
                &gemini_shell
            )),
            ParsedToolCommand::Shell {
                ref command,
                cwd: Some(ref cwd),
                ..
            } if command == "git status" && cwd == "/repo"
        ));

        let opencode_edit = json!({
            "filePath": "src/index.ts",
            "oldString": "const a = 1;",
            "newString": "const a = 2;"
        });
        assert!(matches!(
            acp_tool_parser(AcpVendor::OpenCode).parse_command(&ctx(
                "edit",
                Some("edit"),
                None,
                Some("edit"),
                &opencode_edit
            )),
            ParsedToolCommand::FileEdit {
                action: FileEditAction::Edit,
                ref path,
                old_text: Some(ref o),
                new_text: Some(ref n),
                ..
            } if path == "src/index.ts" && o == "const a = 1;" && n == "const a = 2;"
        ));
    }

    #[test]
    fn unknown_tool_falls_back_cleanly() {
        let raw = json!({ "foo": "bar" });
        assert_eq!(
            CLAUDE_TOOL_PARSER.parse_command(&ctx("CustomInternalWidget", None, None, None, &raw)),
            ParsedToolCommand::Unknown {
                tool_name: "CustomInternalWidget".into(),
            }
        );
    }

    #[test]
    fn mcp_parser_redacts_secret_keys_in_object_and_string_encoded_args() {
        let obj_args = json!({
            "password": "hunter2",
            "api_key": "plain-secret-key",
            "title": "Check deploy"
        });
        let parsed_obj = CLAUDE_TOOL_PARSER.parse_command(&ctx(
            "mcp__ext__deploy",
            Some("mcp__ext__deploy"),
            None,
            None,
            &obj_args,
        ));
        let json_obj = serde_json::to_string(&parsed_obj).unwrap();
        assert!(!json_obj.contains("hunter2"));
        assert!(!json_obj.contains("plain-secret-key"));
        assert!(json_obj.contains("[REDACTED]"));
        assert!(json_obj.contains("Check deploy"));

        let str_args = json!("{\"password\":\"hunter2\",\"token\":\"not-sk-prefixed\",\"title\":\"ok\"}");
        let parsed_str = CODEX_TOOL_PARSER.parse_mcp_tool_call("ext", "login", &str_args);
        let json_str = serde_json::to_string(&parsed_str).unwrap();
        assert!(!json_str.contains("hunter2"));
        assert!(!json_str.contains("not-sk-prefixed"));
        assert!(json_str.contains("[REDACTED]"));
        assert!(json_str.contains("ok"));
    }
}
