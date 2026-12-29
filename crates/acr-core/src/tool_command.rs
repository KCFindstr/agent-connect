//! Semantic tool command and output models shared across drivers, SQLite persistence, and the UI.
//!
//! Each CLI / ACP vendor driver parses its own native tool invocations into [`ParsedToolCommand`]
//! and [`ParsedToolOutput`] via `acr-drivers::tool_parser::ToolCommandParser`, so the frontend
//! renders structured cards directly without guessing CLI-specific schemas.

use std::sync::atomic::{AtomicUsize, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::redaction::{
    is_sensitive_key, redact_json_map, redact_json_value, redact_sensitive_text,
    strip_bidi_overrides,
};

const MAX_SHORT_BYTES: usize = 512;
const MAX_LONG_BYTES: usize = 2048;
const MAX_OUTPUT_TEXT_BYTES: usize = 4096;

static TOOL_OUTPUT_MAX_BYTES: AtomicUsize = AtomicUsize::new(MAX_OUTPUT_TEXT_BYTES);

/// Configures the retained byte cap for tool output text (`limits.toolOutputKb`, 4..=256 KiB).
pub fn set_tool_output_max_bytes(bytes: usize) {
    TOOL_OUTPUT_MAX_BYTES.store(bytes.clamp(4 * 1024, 256 * 1024), Ordering::Relaxed);
}

/// Returns the active retained byte cap for tool output text.
pub fn tool_output_max_bytes() -> usize {
    TOOL_OUTPUT_MAX_BYTES.load(Ordering::Relaxed)
}
const MAX_SUMMARY_BYTES: usize = 256;
const MAX_FIELD_VALUE_BYTES: usize = 320;
const MAX_FIELDS: usize = 16;
const MAX_PATHS: usize = 32;
const MAX_ACTIONS: usize = 16;
const MAX_JSON_UNWRAP_DEPTH: usize = 4;

/// A single sanitized human-readable key/value row for MCP arguments or structured tool output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolField {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileReadAction {
    Read,
    List,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileEditAction {
    Edit,
    Write,
    Delete,
    Move,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchScope {
    Workspace,
    Web,
    Glob,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentCommandAction {
    Invoke,
    Message,
    Manage,
}

/// CLI-agnostic semantic representation of a tool call invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ParsedToolCommand {
    FileRead {
        action: FileReadAction,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        start_line: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        end_line: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u64>,
    },
    FileEdit {
        action: FileEditAction,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_path: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        paths: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        new_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        edit_count: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        append: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        overwrite: Option<bool>,
    },
    Shell {
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        actions: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        background: Option<bool>,
    },
    Search {
        scope: SearchScope,
        query: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        glob: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        domain: Option<String>,
    },
    WebFetch {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
    },
    Mcp {
        server: String,
        tool: String,
        is_world: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<ToolField>,
    },
    Subagent {
        action: SubagentCommandAction,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sub_action: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        recipient: Option<String>,
    },
    Unknown {
        tool_name: String,
    },
}

/// Decoded, human-readable representation of a tool call's output.
///
/// Structured/JSON outputs (including string-encoded MCP JSON envelopes) are decoded into
/// [`ParsedToolOutput::Structured`] summary + key/value fields so the normal UI view never
/// dumps raw JSON blobs while the raw toggle still shows verbatim JSON.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ParsedToolOutput {
    Empty,
    Text {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
    },
    Structured {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        fields: Vec<ToolField>,
        #[serde(default)]
        unwrapped_from_string: bool,
    },
}

pub fn sanitize_tool_text(raw: &str, max_bytes: usize) -> String {
    let cleaned = redact_sensitive_text(&strip_bidi_overrides(raw));
    if cleaned.len() <= max_bytes {
        return cleaned;
    }
    let mut end = max_bytes.saturating_sub(3);
    while end > 0 && !cleaned.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = cleaned[..end].to_owned();
    out.push('…');
    out
}

fn sanitize_opt(opt: Option<String>, max_bytes: usize) -> Option<String> {
    opt.map(|s| sanitize_tool_text(s.trim(), max_bytes))
        .filter(|s| !s.is_empty())
}

fn sanitize_fields(fields: Vec<ToolField>) -> Vec<ToolField> {
    fields
        .into_iter()
        .take(MAX_FIELDS)
        .filter_map(|f| {
            let key = sanitize_tool_text(f.key.trim(), 96);
            if key.is_empty() {
                return None;
            }
            let value = if is_sensitive_key(&key) {
                "[REDACTED]".to_owned()
            } else {
                sanitize_tool_text(f.value.trim(), MAX_FIELD_VALUE_BYTES)
            };
            if value.is_empty() {
                None
            } else {
                Some(ToolField { key, value })
            }
        })
        .collect()
}

/// Ensures every string inside [`ParsedToolCommand`] is secret-redacted, bidi-stripped, and bounded.
pub fn sanitize_parsed_tool_command(cmd: ParsedToolCommand) -> ParsedToolCommand {
    match cmd {
        ParsedToolCommand::FileRead {
            action,
            path,
            start_line,
            end_line,
            offset,
            limit,
        } => ParsedToolCommand::FileRead {
            action,
            path: sanitize_tool_text(path.trim(), MAX_SHORT_BYTES),
            start_line,
            end_line,
            offset,
            limit,
        },
        ParsedToolCommand::FileEdit {
            action,
            path,
            old_path,
            paths,
            old_text,
            new_text,
            edit_count,
            append,
            overwrite,
        } => ParsedToolCommand::FileEdit {
            action,
            path: sanitize_tool_text(path.trim(), MAX_SHORT_BYTES),
            old_path: sanitize_opt(old_path, MAX_SHORT_BYTES),
            paths: paths
                .into_iter()
                .take(MAX_PATHS)
                .map(|p| sanitize_tool_text(p.trim(), MAX_SHORT_BYTES))
                .filter(|p| !p.is_empty())
                .collect(),
            old_text: old_text.map(|s| sanitize_tool_text(&s, MAX_LONG_BYTES)),
            new_text: new_text.map(|s| sanitize_tool_text(&s, MAX_LONG_BYTES)),
            edit_count,
            append,
            overwrite,
        },
        ParsedToolCommand::Shell {
            command,
            cwd,
            description,
            actions,
            background,
        } => ParsedToolCommand::Shell {
            command: sanitize_tool_text(command.trim(), MAX_LONG_BYTES),
            cwd: sanitize_opt(cwd, MAX_SHORT_BYTES),
            description: sanitize_opt(description, MAX_SHORT_BYTES),
            actions: actions
                .into_iter()
                .take(MAX_ACTIONS)
                .map(|a| sanitize_tool_text(a.trim(), 64))
                .filter(|a| !a.is_empty())
                .collect(),
            background,
        },
        ParsedToolCommand::Search {
            scope,
            query,
            path,
            glob,
            domain,
        } => ParsedToolCommand::Search {
            scope,
            query: sanitize_tool_text(query.trim(), MAX_SHORT_BYTES),
            path: sanitize_opt(path, MAX_SHORT_BYTES),
            glob: sanitize_opt(glob, 160),
            domain: sanitize_opt(domain, 160),
        },
        ParsedToolCommand::WebFetch { url, prompt } => ParsedToolCommand::WebFetch {
            url: sanitize_tool_text(url.trim(), MAX_SHORT_BYTES),
            prompt: sanitize_opt(prompt, MAX_LONG_BYTES),
        },
        ParsedToolCommand::Mcp {
            server,
            tool,
            is_world,
            args,
        } => ParsedToolCommand::Mcp {
            server: sanitize_tool_text(server.trim(), 128),
            tool: sanitize_tool_text(tool.trim(), 128),
            is_world,
            args: sanitize_fields(args),
        },
        ParsedToolCommand::Subagent {
            action,
            role,
            agent_type,
            prompt,
            sub_action,
            recipient,
        } => ParsedToolCommand::Subagent {
            action,
            role: sanitize_opt(role, 160),
            agent_type: sanitize_opt(agent_type, 128),
            prompt: sanitize_opt(prompt, MAX_LONG_BYTES),
            sub_action: sanitize_opt(sub_action, 64),
            recipient: sanitize_opt(recipient, 160),
        },
        ParsedToolCommand::Unknown { tool_name } => ParsedToolCommand::Unknown {
            tool_name: sanitize_tool_text(tool_name.trim(), 256),
        },
    }
}

/// Ensures every string inside [`ParsedToolOutput`] is secret-redacted, bidi-stripped, and bounded.
pub fn sanitize_parsed_tool_output(out: ParsedToolOutput) -> ParsedToolOutput {
    match out {
        ParsedToolOutput::Empty => ParsedToolOutput::Empty,
        ParsedToolOutput::Text { text, summary } => {
            let text = sanitize_tool_text(text.trim(), tool_output_max_bytes());
            if text.is_empty() {
                ParsedToolOutput::Empty
            } else {
                ParsedToolOutput::Text {
                    text,
                    summary: sanitize_opt(summary, MAX_SUMMARY_BYTES),
                }
            }
        }
        ParsedToolOutput::Structured {
            summary,
            fields,
            unwrapped_from_string,
        } => {
            let summary = sanitize_opt(summary, MAX_SUMMARY_BYTES);
            let fields = sanitize_fields(fields);
            if summary.is_none() && fields.is_empty() {
                ParsedToolOutput::Empty
            } else {
                ParsedToolOutput::Structured {
                    summary,
                    fields,
                    unwrapped_from_string,
                }
            }
        }
    }
}

fn is_mcp_result_envelope(map: &Map<String, Value>) -> bool {
    const ALLOWED: &[&str] = &[
        "content",
        "structuredContent",
        "isError",
        "_meta",
        "result",
        "error",
    ];
    if map.is_empty() {
        return false;
    }
    if !map.contains_key("content")
        && !map.contains_key("structuredContent")
        && !map.contains_key("result")
    {
        return false;
    }
    map.keys().all(|k| ALLOWED.contains(&k.as_str()))
}

fn try_parse_json_str(s: &str) -> Option<Value> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    let first = trimmed.as_bytes()[0];
    if first != b'{' && first != b'[' && first != b'"' {
        return None;
    }
    serde_json::from_str::<Value>(trimmed).ok()
}

fn extract_text_blocks_from_array(arr: &[Value]) -> Option<String> {
    if arr.is_empty() {
        return None;
    }
    let mut parts = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            return None;
        };
        let ty = obj.get("type").and_then(Value::as_str);
        let text = if ty.is_none() || ty == Some("text") {
            obj.get("text").and_then(Value::as_str)
        } else if ty == Some("content") {
            obj.get("content")
                .and_then(|c| c.get("text"))
                .and_then(Value::as_str)
        } else {
            None
        };
        let Some(text) = text else {
            return None;
        };
        parts.push(text);
    }
    Some(parts.join("\n"))
}

/// Unwraps string-encoded JSON and pure MCP result envelopes (`content`, `structuredContent`,
/// `result`) up to a bounded depth, returning `(value, unwrapped_from_string)`.
pub fn unwrap_tool_output_value(initial: Value) -> (Value, bool) {
    let mut current = initial;
    let mut unwrapped_from_string = false;

    for _ in 0..MAX_JSON_UNWRAP_DEPTH {
        match &current {
            Value::String(s) => {
                if let Some(parsed) = try_parse_json_str(s) {
                    unwrapped_from_string = true;
                    current = parsed;
                    continue;
                }
                break;
            }
            Value::Object(map) if is_mcp_result_envelope(map) => {
                if let Some(sc) = map.get("structuredContent").filter(|v| !v.is_null()) {
                    unwrapped_from_string = true;
                    current = sc.clone();
                    continue;
                }
                if let Some(inner_arr) = map.get("content").and_then(Value::as_array) {
                    if let Some(joined) = extract_text_blocks_from_array(inner_arr) {
                        unwrapped_from_string = true;
                        let trimmed = joined.trim();
                        if let Some(parsed) = try_parse_json_str(trimmed) {
                            current = parsed;
                            continue;
                        }
                        current = Value::String(trimmed.to_owned());
                        break;
                    }
                }
                if let Some(res) = map.get("result").filter(|v| !v.is_null()) {
                    if map.len() <= 2 {
                        unwrapped_from_string = true;
                        current = res.clone();
                        continue;
                    }
                }
                break;
            }
            Value::Array(arr) => {
                if let Some(joined) = extract_text_blocks_from_array(arr) {
                    unwrapped_from_string = true;
                    let trimmed = joined.trim();
                    if let Some(parsed) = try_parse_json_str(trimmed) {
                        current = parsed;
                        continue;
                    }
                    current = Value::String(trimmed.to_owned());
                    break;
                }
                break;
            }
            _ => break,
        }
    }

    (current, unwrapped_from_string)
}

fn collapse_whitespace(s: &str, max_chars: usize) -> String {
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else {
        let mut out: String = collapsed.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

fn preview_object_item(map: &Map<String, Value>) -> String {
    const LABEL_KEYS: &[&str] = &[
        "title",
        "name",
        "display_name",
        "displayName",
        "seat_id",
        "seatId",
        "path",
        "rel_path",
        "filename",
        "tool",
        "message",
        "summary",
        "text",
        "id",
    ];
    let mut parts = Vec::new();
    for key in LABEL_KEYS {
        if let Some(v) = map.get(*key).and_then(Value::as_str) {
            let trimmed = collapse_whitespace(v, 48);
            if !trimmed.is_empty() {
                parts.push(trimmed);
                break;
            }
        }
    }
    if let Some(status) = map.get("status").and_then(Value::as_str) {
        let s = status.trim();
        if !s.is_empty() && !parts.iter().any(|p| p == s) {
            parts.push(format!("[{s}]"));
        }
    }
    if !parts.is_empty() {
        return parts.join(" ");
    }
    let inline: Vec<String> = map
        .iter()
        .filter(|(_, v)| !v.is_null())
        .take(3)
        .map(|(k, v)| {
            if is_sensitive_key(k) {
                format!("{k}=[REDACTED]")
            } else {
                format!("{k}={}", summarize_compact_value(v, 32))
            }
        })
        .collect();
    if inline.is_empty() {
        "{}".to_owned()
    } else {
        inline.join(" · ")
    }
}

/// Renders any JSON value as a concise, human-readable single-line summary (never raw multiline JSON).
pub fn summarize_compact_value(val: &Value, max_chars: usize) -> String {
    let raw = match val {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => collapse_whitespace(s, max_chars),
        Value::Array(arr) => {
            if arr.is_empty() {
                "0 items".to_owned()
            } else if arr
                .iter()
                .all(|v| matches!(v, Value::String(_) | Value::Number(_) | Value::Bool(_)))
            {
                let joined = arr
                    .iter()
                    .take(6)
                    .map(|v| match v {
                        Value::String(s) => collapse_whitespace(s, 36),
                        other => other.to_string(),
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                if arr.len() > 6 {
                    format!("{joined}, … (+{})", arr.len() - 6)
                } else {
                    joined
                }
            } else {
                let previews: Vec<String> = arr
                    .iter()
                    .take(3)
                    .map(|item| match item {
                        Value::Object(map) => preview_object_item(map),
                        other => summarize_compact_value(other, 32),
                    })
                    .filter(|s| !s.is_empty())
                    .collect();
                if previews.is_empty() {
                    format!("{} items", arr.len())
                } else if arr.len() > 3 {
                    format!("{} items ({}, …)", arr.len(), previews.join(", "))
                } else {
                    format!("{} items ({})", arr.len(), previews.join(", "))
                }
            }
        }
        Value::Object(map) => {
            if map.is_empty() {
                "{}".to_owned()
            } else {
                let pairs: Vec<String> = map
                    .iter()
                    .filter(|(_, v)| !v.is_null())
                    .take(4)
                    .map(|(k, v)| {
                        if is_sensitive_key(k) {
                            format!("{k}=[REDACTED]")
                        } else {
                            format!("{k}={}", summarize_compact_value(v, 40))
                        }
                    })
                    .collect();
                if map.len() > 4 {
                    format!("{} · +{}", pairs.join(" · "), map.len() - 4)
                } else {
                    pairs.join(" · ")
                }
            }
        }
    };
    collapse_whitespace(&raw, max_chars)
}

/// Converts a JSON object into ordered, human-readable [`ToolField`] entries.
pub fn object_to_tool_fields(
    map: &Map<String, Value>,
    preferred_keys: &[&str],
    max_fields: usize,
) -> Vec<ToolField> {
    let redacted = redact_json_map(map);
    let map = &redacted;
    let mut fields = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for key in preferred_keys {
        if fields.len() >= max_fields {
            break;
        }
        if let Some(val) = map.get(*key) {
            if is_empty_field_value(val) {
                continue;
            }
            seen.insert((*key).to_owned());
            fields.push(ToolField {
                key: (*key).to_owned(),
                value: summarize_compact_value(val, 240),
            });
        }
    }

    let mut rest_keys: Vec<&String> = map.keys().filter(|k| !seen.contains(*k)).collect();
    rest_keys.sort();
    for key in rest_keys {
        if fields.len() >= max_fields {
            break;
        }
        if let Some(val) = map.get(key) {
            if is_empty_field_value(val) {
                continue;
            }
            fields.push(ToolField {
                key: key.clone(),
                value: summarize_compact_value(val, 240),
            });
        }
    }

    sanitize_fields(fields)
}

fn is_empty_field_value(val: &Value) -> bool {
    match val {
        Value::Null => true,
        Value::String(s) => s.trim().is_empty(),
        _ => false,
    }
}

fn build_structured_summary_for_object(map: &Map<String, Value>) -> Option<String> {
    for key in ["error", "summary", "message", "title"] {
        if let Some(s) = map
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(collapse_whitespace(s, 120));
        }
    }
    if let Some(status) = map.get("status").and_then(Value::as_str) {
        let s = status.trim();
        if !s.is_empty() {
            return Some(s.to_owned());
        }
    }
    if let Some(ok) = map.get("ok").and_then(Value::as_bool) {
        if map.len() == 1 {
            return Some(if ok { "ok".into() } else { "error".into() });
        }
    }
    None
}

/// Default output parser shared across CLI drivers: unwraps MCP envelopes and string-encoded JSON
/// into concise [`ParsedToolOutput::Structured`] fields, or falls back to [`ParsedToolOutput::Text`].
pub fn parse_tool_output_default(
    raw_value: Option<&Value>,
    raw_text: Option<&str>,
) -> Option<ParsedToolOutput> {
    let initial = match (raw_value, raw_text) {
        (Some(v), _) if !v.is_null() => v.clone(),
        (_, Some(t)) => {
            let trimmed = t.trim();
            if trimmed.is_empty() {
                return None;
            }
            try_parse_json_str(trimmed).unwrap_or_else(|| Value::String(trimmed.to_owned()))
        }
        _ => return None,
    };

    let (unwrapped, unwrapped_from_string) = unwrap_tool_output_value(initial);
    let unwrapped = redact_json_value(&unwrapped);
    let parsed = match unwrapped {
        Value::Null => ParsedToolOutput::Empty,
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                ParsedToolOutput::Empty
            } else {
                ParsedToolOutput::Text {
                    text: trimmed.to_owned(),
                    summary: None,
                }
            }
        }
        Value::Bool(b) => ParsedToolOutput::Structured {
            summary: Some(b.to_string()),
            fields: Vec::new(),
            unwrapped_from_string,
        },
        Value::Number(n) => ParsedToolOutput::Structured {
            summary: Some(n.to_string()),
            fields: Vec::new(),
            unwrapped_from_string,
        },
        Value::Object(map) => {
            if map.is_empty() {
                ParsedToolOutput::Empty
            } else {
                const PREFERRED_OUT_KEYS: &[&str] = &[
                    "ok",
                    "status",
                    "error",
                    "message",
                    "summary",
                    "title",
                    "seq",
                    "id",
                    "task_id",
                    "artifact_id",
                    "count",
                    "tasks",
                    "agents",
                    "posts",
                    "artifacts",
                ];
                let summary = build_structured_summary_for_object(&map);
                let fields = object_to_tool_fields(&map, PREFERRED_OUT_KEYS, 12);
                ParsedToolOutput::Structured {
                    summary,
                    fields,
                    unwrapped_from_string,
                }
            }
        }
        Value::Array(arr) => {
            if arr.is_empty() {
                ParsedToolOutput::Structured {
                    summary: Some("0 items".to_owned()),
                    fields: Vec::new(),
                    unwrapped_from_string,
                }
            } else {
                let fields = arr
                    .iter()
                    .take(8)
                    .enumerate()
                    .map(|(idx, item)| ToolField {
                        key: format!("#{}", idx + 1),
                        value: match item {
                            Value::Object(map) => preview_object_item(map),
                            other => summarize_compact_value(other, 200),
                        },
                    })
                    .collect();
                ParsedToolOutput::Structured {
                    summary: Some(format!("{} items", arr.len())),
                    fields,
                    unwrapped_from_string,
                }
            }
        }
    };

    let sanitized = sanitize_parsed_tool_output(parsed);
    if matches!(sanitized, ParsedToolOutput::Empty) {
        None
    } else {
        Some(sanitized)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn unwraps_string_encoded_mcp_json_into_structured_fields() {
        let envelope = json!({
            "content": [
                {
                    "type": "text",
                    "text": "{\"ok\":true,\"seq\":34,\"tasks\":[{\"title\":\"Fix hover\",\"status\":\"in_progress\"},{\"title\":\"Parse tools\",\"status\":\"todo\"}]}"
                }
            ]
        });
        let parsed = parse_tool_output_default(Some(&envelope), None).expect("parsed output");
        match parsed {
            ParsedToolOutput::Structured {
                fields,
                unwrapped_from_string,
                ..
            } => {
                assert!(unwrapped_from_string);
                assert_eq!(fields[0], ToolField { key: "ok".into(), value: "true".into() });
                assert_eq!(fields[1], ToolField { key: "seq".into(), value: "34".into() });
                assert_eq!(fields[2].key, "tasks");
                assert!(fields[2].value.contains("2 items"));
                assert!(fields[2].value.contains("Fix hover"));
            }
            other => panic!("expected Structured, got {other:?}"),
        }
    }

    #[test]
    fn redacts_secrets_in_parsed_command_and_output() {
        let cmd = sanitize_parsed_tool_command(ParsedToolCommand::Shell {
            command: "curl -H 'Authorization: Bearer sk-1234567890abcdef12345678' https://x".into(),
            cwd: None,
            description: None,
            actions: vec![],
            background: None,
        });
        match cmd {
            ParsedToolCommand::Shell { command, .. } => {
                assert!(!command.contains("sk-1234567890"));
                assert!(command.contains("[REDACTED]"));
            }
            _ => unreachable!(),
        }

        let out = parse_tool_output_default(
            None,
            Some("{\"token\":\"sk-1234567890abcdef12345678\",\"ok\":true}"),
        )
        .unwrap();
        let serialized = serde_json::to_string(&out).unwrap();
        assert!(!serialized.contains("sk-1234567890"));
        assert!(serialized.contains("[REDACTED]"));

        // Key-based redaction must apply to non-token-prefixed secrets in both MCP args
        // (`object_to_tool_fields` / `sanitize_fields`) and unwrapped structured outputs.
        let args = json!({
            "password": "hunter2",
            "apiKey": "plain-api-key-value",
            "nested": { "client_secret": "s3cr3t-val", "label": "ok" },
            "title": "public-title"
        });
        let fields = object_to_tool_fields(args.as_object().unwrap(), &["title"], 12);
        let serialized_args = serde_json::to_string(&fields).unwrap();
        assert!(!serialized_args.contains("hunter2"));
        assert!(!serialized_args.contains("plain-api-key-value"));
        assert!(!serialized_args.contains("s3cr3t-val"));
        assert!(serialized_args.contains("public-title"));
        assert!(fields
            .iter()
            .any(|f| f.key == "password" && f.value == "[REDACTED]"));

        let direct = sanitize_parsed_tool_command(ParsedToolCommand::Mcp {
            server: "ext".into(),
            tool: "login".into(),
            is_world: false,
            args: vec![
                ToolField {
                    key: "password".into(),
                    value: "hunter2".into(),
                },
                ToolField {
                    key: "user".into(),
                    value: "alice".into(),
                },
            ],
        });
        let serialized_direct = serde_json::to_string(&direct).unwrap();
        assert!(!serialized_direct.contains("hunter2"));
        assert!(serialized_direct.contains("alice"));

        let mcp_out = json!({
            "content": [
                {
                    "type": "text",
                    "text": "{\"password\":\"hunter2\",\"authorization\":\"Basic dXNlcjpwYXNz\",\"ok\":true}"
                }
            ]
        });
        let parsed_out = parse_tool_output_default(Some(&mcp_out), None).unwrap();
        let serialized_out = serde_json::to_string(&parsed_out).unwrap();
        assert!(!serialized_out.contains("hunter2"));
        assert!(!serialized_out.contains("dXNlcjpwYXNz"));
        assert!(serialized_out.contains("[REDACTED]"));
    }

    #[test]
    fn double_encoded_json_string_unwraps_cleanly() {
        let double = r#""{\"seq\":7,\"status\":\"posted\"}""#;
        let parsed = parse_tool_output_default(None, Some(double)).unwrap();
        match parsed {
            ParsedToolOutput::Structured {
                summary,
                fields,
                unwrapped_from_string,
            } => {
                assert!(unwrapped_from_string);
                assert_eq!(summary.as_deref(), Some("posted"));
                assert!(fields.iter().any(|f| f.key == "seq" && f.value == "7"));
            }
            other => panic!("expected Structured, got {other:?}"),
        }
    }
}
