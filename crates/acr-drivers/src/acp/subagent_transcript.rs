//! Antigravity (`agy`) subagent transcript reader & bounded live tailer.
//!
//! Antigravity runs `invoke_subagent` workers in separate background conversations and does not
//! stream their internal messages over the parent session's ACP stdout. Instead, `agy` appends
//! each step to `<appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`.
//!
//! Security & resource bounds:
//! - Only strict UUID conversation IDs are accepted (`uuid::Uuid::parse_str`).
//! - Only `<antigravity_brain_dir>/<uuid>/.system_generated/logs/transcript.jsonl` is opened,
//!   with symlink/reparse ancestor checks via `reject_symlink_or_reparse_ancestors_existing`.
//! - Incremental reads use bounded chunk scanning (never unbounded `read_line`), cap total bytes
//!   per child (4 MiB) and per line (256 KiB), skip oversized records in O(1) memory, redact
//!   secrets through `acr_core::redaction`, and abort/join cleanly on child completion or teardown.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use acr_core::artifact_fs::reject_symlink_or_reparse_ancestors_existing;
use acr_core::redaction::redact_sensitive_text;
use acr_core::runtime::{SessionFence, ThreadScope};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use tokio::sync::{mpsc, watch, Mutex};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::protocol::{DriverEvent, EventOrigin, FencedDriverEvent, MAX_ASSISTANT_TEXT_BYTES};
use crate::trait_def::DriverDeltaSender;
use crate::transport::emit_fenced_event;

use super::wire::{redact_json_value, AcpNormalizerState};

const MAX_TRANSCRIPT_READ_BYTES: u64 = 128 * 1024 * 1024;
const MAX_PARENT_DISCOVERY_BYTES: u64 = 64 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOOL_OUTPUT_BYTES: usize = 64 * 1024;
const MAX_ACTIVE_TAILERS: usize = 64;
#[cfg(test)]
const TAIL_POLL_INTERVAL: Duration = Duration::from_millis(250);
// Allow up to 3 minutes of skew between parent transcript launch timestamps and ACP tool_call
// timestamps so parallel subagent batches (where `agy` writes parent GENERIC lines while later
// siblings are still being dispatched) never miss transcript correlation.
const LAUNCH_FRESHNESS_BACKWARD_SKEW_SECS: i64 = 180;
const LAUNCH_FRESHNESS_FORWARD_SKEW_SECS: i64 = 30;

/// Metadata for an active Antigravity subagent whose transcript should be tailed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgySubagentTranscriptRequest {
    pub child_id: String,
    pub conversation_id: Option<String>,
    pub turn_id: String,
    pub role: Option<String>,
    pub prompt: Option<String>,
    pub spawned_at: DateTime<Utc>,
}

/// One `invoke_subagent` launch record discovered from a parent `transcript.jsonl`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiscoveredParentLaunch {
    pub role: Option<String>,
    pub prompt: Option<String>,
    pub conversation_id: String,
    pub created_at: Option<DateTime<Utc>>,
}

/// Resolves the Antigravity CLI brain root (`~/.gemini/antigravity-cli/brain`).
pub(crate) fn antigravity_brain_dir() -> Option<PathBuf> {
    if let Some(override_dir) = std::env::var_os("ACR_ANTIGRAVITY_BRAIN_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
    {
        return Some(override_dir);
    }
    if let Some(data_dir) = std::env::var_os("ANTIGRAVITY_CLI_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
    {
        return Some(data_dir.join("brain"));
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)?;
    Some(home.join(".gemini").join("antigravity-cli").join("brain"))
}

/// Returns the strictly validated transcript path for a UUID `conversation_id`, rejecting non-UUID
/// identifiers and symlinked ancestors.
pub(crate) fn safe_transcript_path(brain_dir: &Path, conversation_id: &str) -> Option<PathBuf> {
    let trimmed = conversation_id.trim();
    if Uuid::parse_str(trimmed).is_err() {
        return None;
    }
    let path = brain_dir
        .join(trimmed)
        .join(".system_generated")
        .join("logs")
        .join("transcript.jsonl");
    if !path.is_file() {
        return None;
    }
    if reject_symlink_or_reparse_ancestors_existing(&path).is_err() {
        return None;
    }
    Some(path)
}

/// Bounded line read result (never allocates beyond `max_line_bytes`).
enum BoundedLine {
    Eof,
    /// Partial line <= `max_line_bytes` reached EOF without `\n` (retry on next poll).
    Incomplete,
    Line {
        text: String,
        bytes_consumed: u64,
    },
    /// Line exceeded `max_line_bytes`; discarded in O(1) memory with exact byte count consumed.
    Oversized {
        bytes_consumed: u64,
        terminated: bool,
    },
}

/// Reads at most one line from `reader` without ever allocating more than `max_line_bytes`
/// or reading past `budget_bytes`.
fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_line_bytes: usize,
    budget_bytes: u64,
    require_newline: bool,
) -> std::io::Result<BoundedLine> {
    let mut buf: Vec<u8> = Vec::new();
    let mut consumed: u64 = 0;
    let mut oversized = false;

    loop {
        if consumed >= budget_bytes {
            return Ok(if oversized {
                BoundedLine::Oversized {
                    bytes_consumed: consumed,
                    terminated: false,
                }
            } else if consumed == 0 {
                BoundedLine::Eof
            } else if require_newline {
                BoundedLine::Incomplete
            } else {
                BoundedLine::Line {
                    text: String::from_utf8_lossy(&buf).into_owned(),
                    bytes_consumed: consumed,
                }
            });
        }
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(if oversized {
                BoundedLine::Oversized {
                    bytes_consumed: consumed,
                    terminated: false,
                }
            } else if consumed == 0 {
                BoundedLine::Eof
            } else if require_newline {
                BoundedLine::Incomplete
            } else {
                BoundedLine::Line {
                    text: String::from_utf8_lossy(&buf).into_owned(),
                    bytes_consumed: consumed,
                }
            });
        }
        let max_chunk = (budget_bytes - consumed).min(available.len() as u64) as usize;
        let slice = &available[..max_chunk];
        if let Some(nl_pos) = slice.iter().position(|&b| b == b'\n') {
            let take = nl_pos + 1;
            if !oversized && buf.len().saturating_add(take) <= max_line_bytes {
                buf.extend_from_slice(&slice[..take]);
            } else {
                oversized = true;
                buf.clear();
                buf.shrink_to(0);
            }
            reader.consume(take);
            consumed = consumed.saturating_add(take as u64);
            return Ok(if oversized {
                BoundedLine::Oversized {
                    bytes_consumed: consumed,
                    terminated: true,
                }
            } else {
                BoundedLine::Line {
                    text: String::from_utf8_lossy(&buf).into_owned(),
                    bytes_consumed: consumed,
                }
            });
        }
        if !oversized && buf.len().saturating_add(max_chunk) <= max_line_bytes {
            buf.extend_from_slice(slice);
        } else {
            oversized = true;
            buf.clear();
            buf.shrink_to(0);
        }
        reader.consume(max_chunk);
        consumed = consumed.saturating_add(max_chunk as u64);
    }
}

/// Discards bytes in O(1) memory until `\n` or `budget_bytes` / EOF. Returns `(bytes_consumed, terminated)`.
fn discard_until_newline<R: BufRead>(
    reader: &mut R,
    budget_bytes: u64,
) -> std::io::Result<(u64, bool)> {
    let mut consumed: u64 = 0;
    loop {
        if consumed >= budget_bytes {
            return Ok((consumed, false));
        }
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok((consumed, false));
        }
        let max_chunk = (budget_bytes - consumed).min(available.len() as u64) as usize;
        let slice = &available[..max_chunk];
        if let Some(nl_pos) = slice.iter().position(|&b| b == b'\n') {
            let take = nl_pos + 1;
            reader.consume(take);
            return Ok((consumed.saturating_add(take as u64), true));
        }
        reader.consume(max_chunk);
        consumed = consumed.saturating_add(max_chunk as u64);
    }
}

/// Stateful per-child JSONL line parser tracking pending `tool_calls` for 1-to-1 `GENERIC` pairing
/// and oversized-line skip state.
#[derive(Debug, Default)]
pub(crate) struct AgyTranscriptParserState {
    pending_tools: VecDeque<(String, String)>,
    emitted_steps: HashSet<u64>,
    emitted_send_message_reports: HashSet<u64>,
    skipping_oversized_line: bool,
    settled_idle: bool,
}

/// Parses one JSONL line from an Antigravity subagent `transcript.jsonl` into `DriverEvent`s.
pub(crate) fn parse_agy_transcript_line(
    line: &str,
    child_id: &str,
    turn_id: &str,
    state: &mut AgyTranscriptParserState,
) -> (Option<DateTime<Utc>>, Vec<DriverEvent>) {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_LINE_BYTES {
        return (None, Vec::new());
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return (None, Vec::new());
    };
    let Some(obj) = val.as_object() else {
        return (None, Vec::new());
    };
    let step_index = obj.get("step_index").and_then(Value::as_u64);
    if let Some(idx) = step_index {
        if !state.emitted_steps.insert(idx) {
            return (None, Vec::new());
        }
    }
    let step_id = step_index.unwrap_or(0);
    let emitted_at = obj
        .get("created_at")
        .and_then(Value::as_str)
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&Utc));

    let step_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    let mut events = Vec::new();

    match step_type {
        "SYSTEM_MESSAGE" | "USER_INPUT" => {
            state.settled_idle = false;
            if let Some(raw) = obj.get("content").and_then(Value::as_str) {
                if let Some(full_prompt) = extract_subagent_prompt_body(raw) {
                    let mut text = String::new();
                    crate::protocol::append_bounded_text(
                        &mut text,
                        &redact_sensitive_text(&full_prompt),
                        MAX_ASSISTANT_TEXT_BYTES,
                    );
                    events.push(DriverEvent::ChildPrompt {
                        turn_id: turn_id.to_owned(),
                        child_id: child_id.to_owned(),
                        item_id: Some(format!("step-{step_id}")),
                        text,
                    });
                }
                if step_id == 0 {
                    if let Some(brief) = extract_subagent_task_brief(raw) {
                        events.push(DriverEvent::TaskSummary {
                            turn_id: turn_id.to_owned(),
                            text: Some(redact_sensitive_text(&brief)),
                        });
                    }
                }
            }
        }
        "PLANNER_RESPONSE" => {
            let mut has_tool_calls = false;
            if let Some(thinking) = obj
                .get("thinking")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let mut text = String::new();
                crate::protocol::append_bounded_text(
                    &mut text,
                    &redact_sensitive_text(thinking),
                    MAX_ASSISTANT_TEXT_BYTES,
                );
                events.push(DriverEvent::Thinking {
                    turn_id: turn_id.to_owned(),
                    child_id: Some(child_id.to_owned()),
                    item_id: Some(format!("agy-think-{step_id}")),
                    text,
                    snapshot: true,
                });
            }

            let mut send_message_text: Option<String> = None;
            if let Some(calls) = obj.get("tool_calls").and_then(Value::as_array) {
                has_tool_calls = !calls.is_empty();
                for (call_idx, call) in calls.iter().enumerate() {
                    let Some(name) = call
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let decoded_args = call
                        .get("args")
                        .map(decode_transcript_args)
                        .map(|v| redact_json_value(&v))
                        .unwrap_or(Value::Null);
                    let tool_call_id = format!("agy-step-{step_id}-tool-{call_idx}");
                    if name == "send_message" {
                        if let Some(msg) = decoded_args
                            .get("Message")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            send_message_text = Some(msg.to_owned());
                        }
                    }
                    state
                        .pending_tools
                        .push_back((tool_call_id.clone(), name.to_owned()));
                    let category = infer_agy_tool_category(name);
                    let parsed_command = Some(
                        crate::tool_parser::ToolCommandParser::parse_command(
                            &crate::tool_parser::ACP_ANTIGRAVITY_TOOL_PARSER,
                            &crate::tool_parser::ToolCommandContext {
                                tool_name: name,
                                native_name: Some(name),
                                title: None,
                                category: category.as_deref(),
                                input: &decoded_args,
                                locations: None,
                            },
                        ),
                    );
                    events.push(DriverEvent::ToolStarted {
                        turn_id: turn_id.to_owned(),
                        child_id: Some(child_id.to_owned()),
                        tool_call_id,
                        tool_name: name.to_owned(),
                        input: decoded_args,
                        category,
                        parsed_command,
                    });
                }
            }

            if let Some(content) = obj
                .get("content")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let mut text = String::new();
                let truncated = crate::protocol::append_bounded_text(
                    &mut text,
                    &redact_sensitive_text(content),
                    MAX_ASSISTANT_TEXT_BYTES,
                );
                events.push(DriverEvent::AssistantSnapshot {
                    turn_id: turn_id.to_owned(),
                    item_id: Some(format!("agy-msg-{step_id}")),
                    text,
                    truncated,
                });
            } else if let Some(report) = send_message_text {
                if state.emitted_send_message_reports.insert(step_id) {
                    let mut text = String::new();
                    let truncated = crate::protocol::append_bounded_text(
                        &mut text,
                        &redact_sensitive_text(&report),
                        MAX_ASSISTANT_TEXT_BYTES,
                    );
                    events.push(DriverEvent::AssistantSnapshot {
                        turn_id: turn_id.to_owned(),
                        item_id: Some(format!("agy-report-{step_id}")),
                        text,
                        truncated,
                    });
                }
            }
            let step_in_progress = matches!(
                obj.get("status").and_then(Value::as_str),
                Some("RUNNING" | "IN_PROGRESS" | "PENDING")
            );
            let has_reply_content = obj
                .get("content")
                .and_then(Value::as_str)
                .map(str::trim)
                .is_some_and(|s| !s.is_empty());
            state.settled_idle =
                !has_tool_calls && !step_in_progress && state.pending_tools.is_empty() && has_reply_content;
        }
        "GENERIC" => {
            state.settled_idle = false;
            if let Some((tool_call_id, tool_name)) = state.pending_tools.pop_front() {
                let raw = obj.get("content").and_then(Value::as_str).unwrap_or("");
                let cleaned = strip_agy_step_timestamps(raw);
                let mut summary = String::new();
                if !cleaned.is_empty() {
                    crate::protocol::append_bounded_text(
                        &mut summary,
                        &redact_sensitive_text(cleaned),
                        MAX_TOOL_OUTPUT_BYTES,
                    );
                }
                let succeeded = !matches!(
                    obj.get("status").and_then(Value::as_str),
                    Some("ERROR" | "FAILED" | "CANCELLED")
                );
                let output_summary = if summary.is_empty() {
                    None
                } else {
                    Some(summary)
                };
                let parsed_output = crate::tool_parser::ToolCommandParser::parse_output(
                    &crate::tool_parser::ACP_ANTIGRAVITY_TOOL_PARSER,
                    &tool_name,
                    None,
                    output_summary.as_deref(),
                );
                events.push(DriverEvent::ToolCompleted {
                    turn_id: turn_id.to_owned(),
                    child_id: Some(child_id.to_owned()),
                    tool_call_id,
                    succeeded,
                    output_summary,
                    parsed_output,
                });
            }
        }
        _ => {}
    }

    (emitted_at, events)
}

/// Decodes Antigravity transcript tool `args`, where each parameter value is stored as a JSON
/// string (e.g. `{"Path": "\"D:\\\\a.rs\"", "StartLine": "1"}`) back into clean JSON values.
fn decode_transcript_args(raw: &Value) -> Value {
    match raw {
        Value::Object(map) => {
            let mut decoded = Map::with_capacity(map.len());
            for (k, v) in map {
                let parsed = match v {
                    Value::String(s) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| v.clone()),
                    other => other.clone(),
                };
                decoded.insert(k.clone(), parsed);
            }
            Value::Object(decoded)
        }
        Value::String(s) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| raw.clone()),
        other => other.clone(),
    }
}

fn infer_agy_tool_category(name: &str) -> Option<String> {
    match name {
        "read_file" | "read_resource" | "list_resources" => Some("read".to_owned()),
        "edit_file" | "write_file" => Some("edit".to_owned()),
        "run_command" => Some("execute".to_owned()),
        "search_web" => Some("search".to_owned()),
        "call_mcp_tool" => Some("mcp".to_owned()),
        _ => None,
    }
}

fn strip_agy_step_timestamps(raw: &str) -> &str {
    let mut rest = raw;
    for prefix in ["Created At:", "Completed At:"] {
        if let Some(after) = rest.strip_prefix(prefix) {
            if let Some((_, next)) = after.split_once('\n') {
                rest = next;
            }
        }
    }
    rest.trim()
}

fn extract_subagent_prompt_body(raw: &str) -> Option<String> {
    let body = if let Some((_, after)) = raw.split_once("content=") {
        after
            .split_once("</SYSTEM_MESSAGE>")
            .map(|(head, _)| head)
            .unwrap_or(after)
    } else {
        raw
    };
    let trimmed = body.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn extract_subagent_task_brief(raw: &str) -> Option<String> {
    let body = extract_subagent_prompt_body(raw)?;
    let first_line = body
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    Some(first_line.to_owned())
}

/// Parses parent `transcript.jsonl` with strictly bounded line buffering to discover subagent
/// `invoke_subagent` launches (used as fallback ONLY after launch ACK omits `conversationId`).
pub(crate) fn discover_subagent_launches_in_parent(
    parent_transcript: &Path,
) -> Vec<DiscoveredParentLaunch> {
    if reject_symlink_or_reparse_ancestors_existing(parent_transcript).is_err() {
        return Vec::new();
    }
    let Ok(file) = File::open(parent_transcript) else {
        return Vec::new();
    };
    let Ok(meta) = file.metadata() else {
        return Vec::new();
    };
    let mut reader = BufReader::new(file);
    let mut remaining_budget = MAX_PARENT_DISCOVERY_BYTES;
    if meta.len() > MAX_PARENT_DISCOVERY_BYTES {
        let _ = reader.seek(SeekFrom::End(-(MAX_PARENT_DISCOVERY_BYTES as i64)));
        if let Ok((skipped, _)) = discard_until_newline(&mut reader, remaining_budget) {
            remaining_budget = remaining_budget.saturating_sub(skipped);
        }
    }

    let mut pending: VecDeque<(Option<String>, Option<String>)> = VecDeque::new();
    let mut discovered = Vec::new();
    while remaining_budget > 0 {
        let Ok(item) = read_bounded_line(&mut reader, MAX_LINE_BYTES, remaining_budget, false)
        else {
            break;
        };
        match item {
            BoundedLine::Eof | BoundedLine::Incomplete => break,
            BoundedLine::Oversized { bytes_consumed, .. } => {
                remaining_budget = remaining_budget.saturating_sub(bytes_consumed);
            }
            BoundedLine::Line {
                text,
                bytes_consumed,
            } => {
                remaining_budget = remaining_budget.saturating_sub(bytes_consumed);
                if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(text.trim()) {
                    match obj.get("type").and_then(Value::as_str) {
                        Some("PLANNER_RESPONSE") => {
                            if let Some(calls) = obj.get("tool_calls").and_then(Value::as_array) {
                                for call in calls {
                                    let name =
                                        call.get("name").and_then(Value::as_str).unwrap_or("");
                                    if name == "invoke_subagent" {
                                        let args = call
                                            .get("args")
                                            .map(decode_transcript_args)
                                            .unwrap_or(Value::Null);
                                        let role = args
                                            .get("Role")
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                            .filter(|s| !s.is_empty())
                                            .map(str::to_owned);
                                        let prompt = args
                                            .get("Prompt")
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                            .filter(|s| !s.is_empty())
                                            .map(str::to_owned);
                                        pending.push_back((role, prompt));
                                    } else {
                                        pending.push_back((None, None));
                                    }
                                }
                            }
                        }
                        Some("GENERIC") => {
                            let matched = pending.pop_front();
                            if let Some(content) = obj.get("content").and_then(Value::as_str) {
                                if content.contains("Created the following subagent:") {
                                    if let Some(conv_id) = extract_uuid_conversation_id(content) {
                                        let (role, prompt) = matched.unwrap_or((None, None));
                                        let created_at = obj
                                            .get("created_at")
                                            .and_then(Value::as_str)
                                            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                                            .map(|dt| dt.with_timezone(&Utc));
                                        discovered.push(DiscoveredParentLaunch {
                                            role,
                                            prompt,
                                            conversation_id: conv_id,
                                            created_at,
                                        });
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    discovered
}

/// Metadata tracked for each live or recently-finished unresolved child tailer so competing
/// same-role / same-prompt siblings in the same turn never steal one another's parent-transcript
/// launch records, while never blocking fresh launches in later turns.
#[derive(Debug, Clone)]
pub(crate) struct PendingChildRequest {
    pub turn_id: String,
    pub role: Option<String>,
    pub prompt: Option<String>,
    pub spawned_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
    pub resolved: bool,
}

fn launch_matches_request(
    launch: &DiscoveredParentLaunch,
    req_role: Option<&str>,
    req_prompt: Option<&str>,
    req_spawned_at: DateTime<Utc>,
    req_finished_at: Option<DateTime<Utc>>,
) -> bool {
    if req_role.is_none() && req_prompt.is_none() {
        return false;
    }
    let Some(created_at) = launch.created_at else {
        return false;
    };
    let min_created_at =
        req_spawned_at - chrono::Duration::seconds(LAUNCH_FRESHNESS_BACKWARD_SKEW_SECS);
    if created_at < min_created_at {
        return false;
    }
    if let Some(finished_at) = req_finished_at {
        let max_created_at =
            finished_at + chrono::Duration::seconds(LAUNCH_FRESHNESS_FORWARD_SKEW_SECS);
        if created_at > max_created_at {
            return false;
        }
    }
    let norm_launch_prompt = launch.prompt.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let norm_launch_role = launch.role.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let norm_req_prompt = req_prompt.map(str::trim).filter(|s| !s.is_empty());
    let norm_req_role = req_role.map(str::trim).filter(|s| !s.is_empty());
    if let Some(p) = norm_req_prompt {
        if norm_launch_prompt != Some(p) {
            return false;
        }
        if let Some(r) = norm_req_role {
            if norm_launch_role != Some(r) {
                return false;
            }
        }
        true
    } else if let Some(r) = norm_req_role {
        norm_launch_role == Some(r)
    } else {
        false
    }
}

/// Correlates a child launch request against parent-transcript launches ONLY when:
/// 1. The launch has a valid fresh `created_at` timestamp (`>= spawned_at - 5s`).
/// 2. The launch is neither claimed nor quarantined in `ambiguous_fallback_ids`.
/// 3. Exactly one eligible launch matches `(role, prompt)`.
/// 4. No competing unresolved sibling child request in the same turn (within its live/cleanup
///    window) also matches that launch.
///
/// Any candidate UUID that participates in an ambiguous match is quarantined into
/// `ambiguous_fallback_ids` so subsequent sequential `finish_child` calls cannot claim it
/// via fallback (only an authoritative ACK UUID may claim it).
#[allow(clippy::too_many_arguments)]
pub(crate) fn match_unambiguous_parent_launch(
    launches: &[DiscoveredParentLaunch],
    claimed: &HashSet<String>,
    ambiguous_fallback_ids: &mut HashSet<String>,
    req_child_id: &str,
    req_turn_id: &str,
    req_role: Option<&str>,
    req_prompt: Option<&str>,
    spawned_at: DateTime<Utc>,
    pending_requests: &HashMap<String, PendingChildRequest>,
) -> Option<String> {
    let matches: Vec<&DiscoveredParentLaunch> = launches
        .iter()
        .filter(|launch| {
            !claimed.contains(&launch.conversation_id)
                && !ambiguous_fallback_ids.contains(&launch.conversation_id)
                && launch_matches_request(launch, req_role, req_prompt, spawned_at, None)
        })
        .collect();
    if matches.is_empty() {
        return None;
    }
    if matches.len() > 1 {
        for m in &matches {
            if ambiguous_fallback_ids.len() < 256 {
                ambiguous_fallback_ids.insert(m.conversation_id.clone());
            }
        }
        return None;
    }
    let candidate = matches[0];
    let competing_other = pending_requests.iter().any(|(cid, other)| {
        cid != req_child_id
            && !other.resolved
            && other.turn_id == req_turn_id
            && launch_matches_request(
                candidate,
                other.role.as_deref(),
                other.prompt.as_deref(),
                other.spawned_at,
                other.finished_at,
            )
    });
    if competing_other {
        if ambiguous_fallback_ids.len() < 256 {
            ambiguous_fallback_ids.insert(candidate.conversation_id.clone());
        }
        return None;
    }
    Some(candidate.conversation_id.clone())
}

fn extract_uuid_conversation_id(text: &str) -> Option<String> {
    let (_, tail) = text.split_once("conversationId")?;
    let value = tail
        .trim_start_matches('"')
        .trim_start()
        .strip_prefix(':')?
        .trim_start();
    let id = value.strip_prefix('"')?.split_once('"').map(|(id, _)| id)?;
    Uuid::parse_str(id).ok().map(|u| u.to_string())
}

/// Reads newly appended lines from `path` starting at `offset`, updating `offset` and returning
/// parsed `(emitted_at, DriverEvent)` items while keeping line memory strictly bounded (`MAX_LINE_BYTES`)
/// and skipping oversized lines without retrying them on subsequent polls.
pub(crate) fn read_new_transcript_events(
    path: &Path,
    offset: &mut u64,
    child_id: &str,
    turn_id: &str,
    parser: &mut AgyTranscriptParserState,
) -> Vec<(DateTime<Utc>, DriverEvent)> {
    if *offset >= MAX_TRANSCRIPT_READ_BYTES {
        return Vec::new();
    }
    if reject_symlink_or_reparse_ancestors_existing(path).is_err() {
        return Vec::new();
    }
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let Ok(len) = file.metadata().map(|m| m.len()) else {
        return Vec::new();
    };
    if len <= *offset {
        return Vec::new();
    }
    if file.seek(SeekFrom::Start(*offset)).is_err() {
        return Vec::new();
    }

    let mut reader = BufReader::new(file);
    let mut out = Vec::new();

    if parser.skipping_oversized_line {
        let budget = MAX_TRANSCRIPT_READ_BYTES.saturating_sub(*offset);
        let Ok((skipped, terminated)) = discard_until_newline(&mut reader, budget) else {
            return out;
        };
        *offset = offset.saturating_add(skipped);
        if !terminated {
            return out;
        }
        parser.skipping_oversized_line = false;
    }

    while *offset < MAX_TRANSCRIPT_READ_BYTES {
        let budget = MAX_TRANSCRIPT_READ_BYTES.saturating_sub(*offset);
        let Ok(item) = read_bounded_line(&mut reader, MAX_LINE_BYTES, budget, true) else {
            break;
        };
        match item {
            BoundedLine::Eof | BoundedLine::Incomplete => break,
            BoundedLine::Oversized {
                bytes_consumed,
                terminated,
            } => {
                *offset = offset.saturating_add(bytes_consumed);
                if !terminated {
                    parser.skipping_oversized_line = true;
                    break;
                }
            }
            BoundedLine::Line {
                text,
                bytes_consumed,
            } => {
                *offset = offset.saturating_add(bytes_consumed);
                let (ts, evs) = parse_agy_transcript_line(&text, child_id, turn_id, parser);
                let at = ts.unwrap_or_else(Utc::now);
                for ev in evs {
                    out.push((at, ev));
                }
            }
        }
    }
    out
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct ChildLaunchAck {
    ack_received: bool,
    authoritative_conversation_id: Option<String>,
}

struct RunningChildTailer {
    stop_tx: watch::Sender<bool>,
    ack_tx: watch::Sender<ChildLaunchAck>,
    turn_tx: watch::Sender<String>,
    handle: JoinHandle<()>,
}

/// Manages active Antigravity subagent transcript tailers for a single ACP session.
pub(crate) struct AgySubagentTailerManager {
    brain_dir: Option<PathBuf>,
    poll_interval: Duration,
    tailers: Mutex<HashMap<String, RunningChildTailer>>,
    claimed_conv_ids: Arc<Mutex<HashSet<String>>>,
    /// Candidate UUIDs that participated in an ambiguous parent-log correlation and are
    /// quarantined from fallback matching (only an authoritative ACK may claim them).
    ambiguous_fallback_ids: Arc<Mutex<HashSet<String>>>,
    /// Unresolved child requests preserved across sequential `finish_child` calls so retiring
    /// one ambiguous competitor never makes another competitor falsely appear unique.
    pending_requests: Arc<Mutex<HashMap<String, PendingChildRequest>>>,
}

impl AgySubagentTailerManager {
    #[cfg(test)]
    pub(crate) fn with_brain_dir(brain_dir: Option<PathBuf>) -> Self {
        Self::with_options(brain_dir, TAIL_POLL_INTERVAL)
    }

    pub(crate) fn with_options(brain_dir: Option<PathBuf>, poll_interval: Duration) -> Self {
        let clamped = poll_interval.clamp(Duration::from_millis(100), Duration::from_secs(5));
        Self {
            brain_dir,
            poll_interval: clamped,
            tailers: Mutex::new(HashMap::new()),
            claimed_conv_ids: Arc::new(Mutex::new(HashSet::new())),
            ambiguous_fallback_ids: Arc::new(Mutex::new(HashSet::new())),
            pending_requests: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Delivers a launch ACK (and optional authoritative `conversationId`) directly to a child's
    /// tailer so it survives `active_subagents` removal on immediate `end_turn` or explicit stop.
    pub(crate) async fn notify_launch_ack(
        &self,
        child_id: &str,
        conversation_id: Option<String>,
    ) {
        let valid_id = conversation_id
            .as_deref()
            .and_then(|id| Uuid::parse_str(id.trim()).ok())
            .map(|u| u.to_string());
        let guard = self.tailers.lock().await;
        if let Some(tailer) = guard.get(child_id) {
            tailer.ack_tx.send_modify(|ack| {
                ack.ack_received = true;
                if valid_id.is_some() {
                    ack.authoritative_conversation_id = valid_id.clone();
                }
            });
        }
    }

    /// Updates an idle child tailer's active `turn_id` and nudges an immediate poll when
    /// `send_message` wakes the child on a subsequent lead turn.
    pub(crate) async fn wake_child(&self, child_id: &str, turn_id: &str) {
        let guard = self.tailers.lock().await;
        if let Some(tailer) = guard.get(child_id) {
            let _ = tailer.turn_tx.send(turn_id.to_owned());
        }
    }

    /// Pre-seeds all historical subagent conversation IDs already present in a resumed parent's
    /// `transcript.jsonl` so future subagents can never mis-correlate to old history.
    pub(crate) async fn seed_existing_parent_launches(&self, parent_session_id: &str) {
        let Some(brain_dir) = self.brain_dir.clone() else {
            return;
        };
        let Some(parent_path) = safe_transcript_path(&brain_dir, parent_session_id) else {
            return;
        };
        let launches =
            tokio::task::spawn_blocking(move || discover_subagent_launches_in_parent(&parent_path))
                .await
                .unwrap_or_default();
        if launches.is_empty() {
            return;
        }
        let mut claimed = self.claimed_conv_ids.lock().await;
        for launch in launches {
            claimed.insert(launch.conversation_id);
        }
    }

    /// Starts a bounded background tailer for one spawned Antigravity subagent.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn ensure_tailing(
        &self,
        req: AgySubagentTranscriptRequest,
        parent_session_id: Option<String>,
        fence: SessionFence,
        normalizer: Arc<Mutex<AcpNormalizerState>>,
        control_tx: mpsc::Sender<FencedDriverEvent>,
        delta_tx: DriverDeltaSender,
    ) {
        let Some(brain_dir) = self.brain_dir.clone() else {
            return;
        };
        let mut guard = self.tailers.lock().await;
        if guard.contains_key(&req.child_id) || guard.len() >= MAX_ACTIVE_TAILERS {
            return;
        }
        let initial_conv_id = req
            .conversation_id
            .as_deref()
            .and_then(|id| Uuid::parse_str(id.trim()).ok())
            .map(|u| u.to_string());
        let (stop_tx, mut stop_rx) = watch::channel(false);
        let (ack_tx, mut ack_rx) = watch::channel(ChildLaunchAck {
            ack_received: initial_conv_id.is_some(),
            authoritative_conversation_id: initial_conv_id.clone(),
        });
        let (turn_tx, mut turn_rx) = watch::channel(req.turn_id.clone());
        let claimed = Arc::clone(&self.claimed_conv_ids);
        let ambiguous_fallback_ids = Arc::clone(&self.ambiguous_fallback_ids);
        let pending_requests = Arc::clone(&self.pending_requests);
        {
            let mut pending_guard = pending_requests.lock().await;
            if pending_guard.len() >= 256 {
                pending_guard.retain(|_, v| !v.resolved && v.finished_at.is_none());
            }
            while pending_guard.len() >= 256 {
                let oldest_key = pending_guard
                    .iter()
                    .min_by_key(|(_, v)| v.spawned_at)
                    .map(|(k, _)| k.clone());
                match oldest_key {
                    Some(k) => {
                        pending_guard.remove(&k);
                    }
                    None => break,
                }
            }
            pending_guard.insert(
                req.child_id.clone(),
                PendingChildRequest {
                    turn_id: req.turn_id.clone(),
                    role: req.role.clone(),
                    prompt: req.prompt.clone(),
                    spawned_at: req.spawned_at,
                    finished_at: None,
                    resolved: initial_conv_id.is_some(),
                },
            );
        }
        let child_key = req.child_id.clone();
        let poll_interval = self.poll_interval;
        let handle = tokio::spawn(async move {
            let mut conv_id = initial_conv_id;
            let mut conv_is_authoritative = conv_id.is_some();
            if let Some(ref id) = conv_id {
                claimed.lock().await.insert(id.clone());
            }
            let mut offset: u64 = 0;
            let mut parser = AgyTranscriptParserState::default();
            let mut interval = tokio::time::interval(poll_interval);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            loop {
                let stopping = *stop_rx.borrow();

                // Read latest directly-delivered ACK (retained even after active_subagents is cleared)
                // and merge with live normalizer state when still present.
                if !conv_is_authoritative {
                    let mut ack_state = ack_rx.borrow().clone();
                    if ack_state.authoritative_conversation_id.is_none() {
                        let norm = normalizer.lock().await;
                        if let Some(active) = norm.active_subagents.get(&req.child_id) {
                            ack_state.ack_received |= active.launch_ack_received;
                            if let Some(ref id) = active.authoritative_conversation_id {
                                ack_state.authoritative_conversation_id = Uuid::parse_str(id.trim())
                                    .ok()
                                    .map(|u| u.to_string());
                            }
                        }
                    }

                    if let Some(auth_id) = ack_state.authoritative_conversation_id {
                        if conv_id.as_deref() != Some(auth_id.as_str()) {
                            let mut claimed_guard = claimed.lock().await;
                            if let Some(old_id) = conv_id.take() {
                                claimed_guard.remove(&old_id);
                            }
                            claimed_guard.insert(auth_id.clone());
                            offset = 0;
                            parser = AgyTranscriptParserState::default();
                            conv_id = Some(auth_id);
                        }
                        if let Some(entry) = pending_requests.lock().await.get_mut(&req.child_id) {
                            entry.resolved = true;
                        }
                        conv_is_authoritative = true;
                    } else if conv_id.is_none() && ack_state.ack_received {
                        if let Some(ref parent_sid) = parent_session_id {
                            if let Some(parent_path) = safe_transcript_path(&brain_dir, parent_sid)
                            {
                                let launches = tokio::task::spawn_blocking(move || {
                                    discover_subagent_launches_in_parent(&parent_path)
                                })
                                .await
                                .unwrap_or_default();

                                // Recheck authoritative ACK & live ownership under lock before
                                // accepting any parent-transcript fallback.
                                let latest_ack = ack_rx.borrow().clone();
                                let mut norm = normalizer.lock().await;
                                let norm_auth = norm
                                    .active_subagents
                                    .get(&req.child_id)
                                    .and_then(|a| a.authoritative_conversation_id.as_deref())
                                    .and_then(|s| Uuid::parse_str(s.trim()).ok())
                                    .map(|u| u.to_string());
                                if let Some(auth_id) =
                                    latest_ack.authoritative_conversation_id.or(norm_auth)
                                {
                                    drop(norm);
                                    claimed.lock().await.insert(auth_id.clone());
                                    if let Some(entry) =
                                        pending_requests.lock().await.get_mut(&req.child_id)
                                    {
                                        entry.resolved = true;
                                    }
                                    conv_id = Some(auth_id);
                                    conv_is_authoritative = true;
                                } else if norm.active_subagents.contains_key(&req.child_id)
                                    || stopping
                                {
                                    let mut claimed_guard = claimed.lock().await;
                                    let mut ambiguous_guard = ambiguous_fallback_ids.lock().await;
                                    let mut pending_guard = pending_requests.lock().await;
                                    if let Some(found_id) = match_unambiguous_parent_launch(
                                        &launches,
                                        &claimed_guard,
                                        &mut ambiguous_guard,
                                        &req.child_id,
                                        &req.turn_id,
                                        req.role.as_deref(),
                                        req.prompt.as_deref(),
                                        req.spawned_at,
                                        &pending_guard,
                                    ) {
                                        claimed_guard.insert(found_id.clone());
                                        if let Some(entry) = pending_guard.get_mut(&req.child_id) {
                                            entry.resolved = true;
                                        }
                                        conv_id = Some(found_id.clone());
                                        if let Some(active) =
                                            norm.active_subagents.get_mut(&req.child_id)
                                        {
                                            if active.authoritative_conversation_id.is_none()
                                                && active.conversation_id.is_none()
                                            {
                                                active.conversation_id = Some(found_id);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if let Some(ref cid) = conv_id {
                    if let Some(path) = safe_transcript_path(&brain_dir, cid) {
                        let read_child = req.child_id.clone();
                        let read_turn = turn_rx.borrow().clone();
                        let mut parser_taken = std::mem::take(&mut parser);
                        let mut cur_offset = offset;
                        let res = tokio::task::spawn_blocking(move || {
                            let evs = read_new_transcript_events(
                                &path,
                                &mut cur_offset,
                                &read_child,
                                &read_turn,
                                &mut parser_taken,
                            );
                            (cur_offset, parser_taken, evs)
                        })
                        .await;
                        if let Ok((next_offset, next_parser, events)) = res {
                            // Verify identity against any authoritative ACK that arrived during the
                            // blocking read before emitting events!
                            if !conv_is_authoritative {
                                let post_ack = ack_rx.borrow().clone();
                                if let Some(auth_id) = post_ack.authoritative_conversation_id {
                                    if auth_id != *cid {
                                        let mut claimed_guard = claimed.lock().await;
                                        claimed_guard.remove(cid);
                                        claimed_guard.insert(auth_id.clone());
                                        conv_id = Some(auth_id);
                                        conv_is_authoritative = true;
                                        offset = 0;
                                        parser = AgyTranscriptParserState::default();
                                        continue;
                                    }
                                    conv_is_authoritative = true;
                                }
                            }
                            offset = next_offset;
                            parser = next_parser;
                            let settled_idle_after_batch = !events.is_empty() && parser.settled_idle;
                            if !events.is_empty() && !stopping && !settled_idle_after_batch {
                                let woke_from_idle = {
                                    let mut norm = normalizer.lock().await;
                                    match norm.active_subagents.get_mut(&req.child_id) {
                                        Some(active) if active.is_idle => {
                                            active.is_idle = false;
                                            true
                                        }
                                        _ => false,
                                    }
                                };
                                if woke_from_idle {
                                    let wake_ev = FencedDriverEvent {
                                        fence: fence.clone(),
                                        thread_scope: ThreadScope::Child {
                                            child_id: req.child_id.clone(),
                                            native_thread_id: Some(cid.clone()),
                                        },
                                        origin: EventOrigin::LiveTurn,
                                        emitted_at: Utc::now(),
                                        event: DriverEvent::Subagent {
                                            event: crate::protocol::SubagentEvent::Updated {
                                                child_id: req.child_id.clone(),
                                                status_label: "Running".to_owned(),
                                                active_tool: None,
                                                lifecycle_state: Some(
                                                    acr_core::domain::SubagentLifecycleState::Running,
                                                ),
                                            },
                                        },
                                    };
                                    let _ = emit_fenced_event(&control_tx, &delta_tx, true, wake_ev)
                                        .await;
                                }
                            }
                            for (emitted_at, event) in events {
                                let is_control = matches!(
                                    event,
                                    DriverEvent::AssistantSnapshot { .. }
                                        | DriverEvent::TaskSummary { .. }
                                        | DriverEvent::ChildPrompt { .. }
                                );
                                let envelope = FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Child {
                                        child_id: req.child_id.clone(),
                                        native_thread_id: Some(cid.clone()),
                                    },
                                    origin: EventOrigin::LiveTurn,
                                    emitted_at,
                                    event,
                                };
                                if emit_fenced_event(&control_tx, &delta_tx, is_control, envelope)
                                    .await
                                    .is_err()
                                {
                                    let mut pg = pending_requests.lock().await;
                                    if pg.get(&req.child_id).is_some_and(|e| e.resolved) {
                                        pg.remove(&req.child_id);
                                    }
                                    return;
                                }
                            }
                            if settled_idle_after_batch && !stopping {
                                let transitioned_to_idle = {
                                    let mut norm = normalizer.lock().await;
                                    match norm.active_subagents.get_mut(&req.child_id) {
                                        Some(active) if active.is_async_launch => {
                                            active.is_idle = true;
                                            true
                                        }
                                        _ => false,
                                    }
                                };
                                if transitioned_to_idle {
                                    let idle_ev = FencedDriverEvent {
                                        fence: fence.clone(),
                                        thread_scope: ThreadScope::Child {
                                            child_id: req.child_id.clone(),
                                            native_thread_id: Some(cid.clone()),
                                        },
                                        origin: EventOrigin::LiveTurn,
                                        emitted_at: Utc::now(),
                                        event: DriverEvent::Subagent {
                                            event: crate::protocol::SubagentEvent::Updated {
                                                child_id: req.child_id.clone(),
                                                status_label: "Idle".to_owned(),
                                                active_tool: None,
                                                lifecycle_state: Some(
                                                    acr_core::domain::SubagentLifecycleState::Idle,
                                                ),
                                            },
                                        },
                                    };
                                    let _ = emit_fenced_event(&control_tx, &delta_tx, true, idle_ev)
                                        .await;
                                }
                            }
                        }
                    }
                }

                if stopping {
                    break;
                }
                tokio::select! {
                    _ = interval.tick() => {}
                    changed = ack_rx.changed() => {
                        if changed.is_err() {
                            break;
                        }
                    }
                    changed = turn_rx.changed() => {
                        if changed.is_err() {
                            break;
                        }
                    }
                    changed = stop_rx.changed() => {
                        if changed.is_err() {
                            break;
                        }
                    }
                }
            }
            // Only remove resolved entries on exit; stamp `finished_at` on unresolved entries so
            // they guard same-turn sequential cleanup without blocking later turns.
            let mut pg = pending_requests.lock().await;
            if let Some(entry) = pg.get_mut(&req.child_id) {
                if entry.resolved {
                    pg.remove(&req.child_id);
                } else if entry.finished_at.is_none() {
                    entry.finished_at = Some(Utc::now());
                }
            }
        });
        guard.insert(
            child_key,
            RunningChildTailer {
                stop_tx,
                ack_tx,
                turn_tx,
                handle,
            },
        );
    }

    /// Signals a child tailer to perform one final tail flush and stop; aborts and joins on
    /// timeout so late emitters can never outlive `SubagentEvent::Completed`.
    pub(crate) async fn finish_child(&self, child_id: &str) {
        let running = self.tailers.lock().await.remove(child_id);
        if let Some(tailer) = running {
            let _ = tailer.stop_tx.send(true);
            let mut handle = tailer.handle;
            if tokio::time::timeout(Duration::from_millis(600), &mut handle)
                .await
                .is_err()
            {
                handle.abort();
                let _ = handle.await;
            }
        }
        // Only prune resolved entries; stamp `finished_at` on unresolved entries so they remain
        // visible during same-turn sibling cleanup and expire at the turn boundary.
        let mut pg = self.pending_requests.lock().await;
        if let Some(entry) = pg.get_mut(child_id) {
            if entry.resolved {
                pg.remove(child_id);
            } else if entry.finished_at.is_none() {
                entry.finished_at = Some(Utc::now());
            }
        }
    }

    /// Expires retired child competitor entries at the end of a turn while preserving
    /// `ambiguous_fallback_ids` quarantine for old ambiguous UUIDs.
    pub(crate) async fn finish_turn(&self, turn_id: &str) {
        let mut pg = self.pending_requests.lock().await;
        pg.retain(|_, entry| entry.turn_id != turn_id || entry.finished_at.is_none());
    }

    /// Stops all active child tailers cleanly on session close/teardown.
    pub(crate) async fn stop_all(&self) {
        let all: Vec<RunningChildTailer> = self
            .tailers
            .lock()
            .await
            .drain()
            .map(|(_, t)| t)
            .collect();
        for tailer in all {
            let _ = tailer.stop_tx.send(true);
            tailer.handle.abort();
            let _ = tailer.handle.await;
        }
        self.pending_requests.lock().await.clear();
        self.ambiguous_fallback_ids.lock().await.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_agy_subagent_transcript_steps_and_unwraps_double_encoded_args() {
        let mut state = AgyTranscriptParserState::default();
        let line0 = r#"{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","created_at":"2026-12-13T19:22:59Z","content":"<SYSTEM_MESSAGE>\n[Message] sender=parent content=Inspect attachment flow across clients.\nLine two with details.\n</SYSTEM_MESSAGE>"}"#;
        let (_, ev0) = parse_agy_transcript_line(line0, "child-1", "turn-1", &mut state);
        assert!(matches!(
            &ev0[..],
            [
                DriverEvent::ChildPrompt { child_id, item_id: Some(id), text, .. },
                DriverEvent::TaskSummary { text: Some(brief), .. },
            ] if child_id == "child-1"
                && id == "step-0"
                && text == "Inspect attachment flow across clients.\nLine two with details."
                && brief == "Inspect attachment flow across clients."
        ));
        assert!(!state.settled_idle);

        let line1 = r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-13T19:23:00Z","thinking":"Checking tauriBridge first.","tool_calls":[{"name":"read_file","args":{"Path":"\"D:\\\\Project\\\\a.ts\"","StartLine":"1"}}]}"#;
        let (_, ev1) = parse_agy_transcript_line(line1, "child-1", "turn-1", &mut state);
        assert_eq!(ev1.len(), 2);
        assert!(matches!(
            &ev1[0],
            DriverEvent::Thinking { text, snapshot: true, .. } if text == "Checking tauriBridge first."
        ));
        assert!(matches!(
            &ev1[1],
            DriverEvent::ToolStarted { tool_name, input, category: Some(cat), .. }
                if tool_name == "read_file"
                && cat == "read"
                && input["Path"] == "D:\\Project\\a.ts"
                && input["StartLine"] == 1
        ));

        let line2 = r#"{"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-12-13T19:23:01Z","content":"Created At: 2026-12-13T11:23:00-08:00\nCompleted At: 2026-12-13T11:23:01-08:00\nShowing lines 1-10 of 10"}"#;
        let (_, ev2) = parse_agy_transcript_line(line2, "child-1", "turn-1", &mut state);
        assert!(matches!(
            &ev2[..],
            [DriverEvent::ToolCompleted { succeeded: true, output_summary: Some(out), .. }]
                if out == "Showing lines 1-10 of 10"
        ));

        // Subagent delivers its report via `send_message` -> surfaces as AssistantSnapshot too!
        let line3 = r#"{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-13T19:23:05Z","tool_calls":[{"name":"send_message","args":{"Message":"\"All three transports verified.\"","Recipient":"\"parent-id\""}}]}"#;
        let (_, ev3) = parse_agy_transcript_line(line3, "child-1", "turn-1", &mut state);
        assert!(ev3.iter().any(|e| matches!(
            e,
            DriverEvent::AssistantSnapshot { text, .. } if text == "All three transports verified."
        )));
        assert!(!state.settled_idle);

        // Generic result for send_message + final text-only PLANNER_RESPONSE -> settled_idle = true.
        let line4 = r#"{"step_index":4,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-12-13T19:23:06Z","content":"Message sent."}"#;
        let _ = parse_agy_transcript_line(line4, "child-1", "turn-1", &mut state);
        let line5 = r#"{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-13T19:23:07Z","content":"Report sent to parent."}"#;
        let _ = parse_agy_transcript_line(line5, "child-1", "turn-1", &mut state);
        assert!(state.settled_idle);

        // Follow-up wake message at step_index > 0 also emits a visible ChildPrompt and clears idle.
        let line6 = r#"{"step_index":6,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","created_at":"2026-12-13T19:24:00Z","content":"<SYSTEM_MESSAGE>\n[Message] sender=parent content=Check one more file please.\n</SYSTEM_MESSAGE>"}"#;
        let (_, ev6) = parse_agy_transcript_line(line6, "child-1", "turn-2", &mut state);
        assert!(matches!(
            &ev6[..],
            [DriverEvent::ChildPrompt { child_id, item_id: Some(id), text, .. }]
                if child_id == "child-1" && id == "step-6" && text == "Check one more file please."
        ));
        assert!(!state.settled_idle);
    }

    #[test]
    fn rejects_non_uuid_conversation_ids_and_discovers_parent_launches() {
        let dir = std::env::temp_dir().join(format!("acr-agy-transcript-{}", Uuid::new_v4()));
        let parent_id = Uuid::new_v4().to_string();
        let child_id = Uuid::new_v4().to_string();
        let parent_log = dir
            .join(&parent_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        std::fs::create_dir_all(parent_log.parent().unwrap()).unwrap();
        let parent_content = format!(
            "{}\n{}\n",
            serde_json::json!({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "tool_calls": [{
                    "name": "invoke_subagent",
                    "args": { "Role": "\"Scout\"", "Prompt": "\"Read foo.rs\"" }
                }]
            }),
            serde_json::json!({
                "step_index": 2,
                "type": "GENERIC",
                "created_at": "2026-12-13T20:00:00Z",
                "content": format!("Created At: x\nCompleted At: y\nCreated the following subagent:\n{{\n  \"conversationId\":  \"{child_id}\"\n}}")
            })
        );
        std::fs::write(&parent_log, parent_content).unwrap();

        assert!(safe_transcript_path(&dir, "../escape").is_none());
        assert!(safe_transcript_path(&dir, "not-a-uuid").is_none());
        assert_eq!(safe_transcript_path(&dir, &parent_id), Some(parent_log.clone()));

        let launches = discover_subagent_launches_in_parent(&parent_log);
        assert_eq!(launches.len(), 1);
        assert_eq!(launches[0].role.as_deref(), Some("Scout"));
        assert_eq!(launches[0].prompt.as_deref(), Some("Read foo.rs"));
        assert_eq!(launches[0].conversation_id, child_id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resumed_parent_old_launches_and_ambiguous_same_role_children_are_never_misrouted() {
        let now = Utc::now();
        let old_id = Uuid::new_v4().to_string();
        let undated_id = Uuid::new_v4().to_string();
        let fresh_a = Uuid::new_v4().to_string();
        let fresh_b = Uuid::new_v4().to_string();
        let claimed = HashSet::new();
        let mut quarantined = HashSet::new();
        let empty_pending: HashMap<String, PendingChildRequest> = HashMap::new();

        // 1. Old unclaimed launch from resumed parent history (10 minutes ago) must NEVER match.
        let old_launches = vec![DiscoveredParentLaunch {
            role: Some("Scout".into()),
            prompt: Some("Inspect repo".into()),
            conversation_id: old_id,
            created_at: Some(now - chrono::Duration::minutes(10)),
        }];
        assert_eq!(
            match_unambiguous_parent_launch(
                &old_launches,
                &claimed,
                &mut quarantined,
                "child-1",
                "turn-1",
                Some("Scout"),
                Some("Inspect repo"),
                now,
                &empty_pending,
            ),
            None,
            "stale historical launch from resumed parent must not be claimed"
        );

        // 2. Undated launch (missing created_at) must NEVER match.
        let undated = vec![DiscoveredParentLaunch {
            role: Some("Scout".into()),
            prompt: Some("Inspect repo".into()),
            conversation_id: undated_id,
            created_at: None,
        }];
        assert_eq!(
            match_unambiguous_parent_launch(
                &undated,
                &claimed,
                &mut quarantined,
                "child-1",
                "turn-1",
                Some("Scout"),
                Some("Inspect repo"),
                now,
                &empty_pending,
            ),
            None,
            "launch missing created_at timestamp must be rejected"
        );

        // 3. Competing same-role + same-prompt pending children in the same turn with only ONE
        //    visible GENERIC record must refuse to steal one another's UUID — EVEN AFTER child-1
        //    is retired — while a fresh launch in a later turn MUST succeed!
        let single_visible = vec![DiscoveredParentLaunch {
            role: Some("Scout".into()),
            prompt: Some("Check A".into()),
            conversation_id: fresh_a.clone(),
            created_at: Some(now),
        }];
        let mut competing_pending = HashMap::new();
        competing_pending.insert(
            "child-1".to_owned(),
            PendingChildRequest {
                turn_id: "turn-1".into(),
                role: Some("Scout".into()),
                prompt: Some("Check A".into()),
                spawned_at: now,
                finished_at: None,
                resolved: false,
            },
        );
        competing_pending.insert(
            "child-2".to_owned(),
            PendingChildRequest {
                turn_id: "turn-1".into(),
                role: Some("Scout".into()),
                prompt: Some("Check A".into()),
                spawned_at: now,
                finished_at: None,
                resolved: false,
            },
        );
        assert_eq!(
            match_unambiguous_parent_launch(
                &single_visible,
                &claimed,
                &mut quarantined,
                "child-1",
                "turn-1",
                Some("Scout"),
                Some("Check A"),
                now,
                &competing_pending,
            ),
            None,
            "competing identical pending child requests must not steal a single visible launch"
        );
        assert!(
            quarantined.contains(&fresh_a),
            "ambiguous candidate UUID must be quarantined for fallback"
        );
        // Even if child-1 is retired/removed from competing_pending, child-2 STILL must NOT claim fresh_a!
        competing_pending.get_mut("child-1").unwrap().finished_at = Some(now);
        assert_eq!(
            match_unambiguous_parent_launch(
                &single_visible,
                &claimed,
                &mut quarantined,
                "child-2",
                "turn-1",
                Some("Scout"),
                Some("Check A"),
                now,
                &competing_pending,
            ),
            None,
            "retiring a competitor must not allow child-2 to steal quarantined fresh_a"
        );
        competing_pending.get_mut("child-2").unwrap().finished_at = Some(now);

        // Ten minutes later, a fresh turn-2 child-3 with the exact same role/prompt and ONE new
        // launch UUID MUST resolve cleanly even if turn-1 retired competitors are still present,
        // while old fresh_a stays quarantined!
        let later = now + chrono::Duration::minutes(10);
        let fresh_later_id = Uuid::new_v4().to_string();
        let later_launches = vec![
            single_visible[0].clone(),
            DiscoveredParentLaunch {
                role: Some("Scout".into()),
                prompt: Some("Check A".into()),
                conversation_id: fresh_later_id.clone(),
                created_at: Some(later),
            },
        ];
        assert_eq!(
            match_unambiguous_parent_launch(
                &later_launches,
                &claimed,
                &mut quarantined,
                "child-3",
                "turn-2",
                Some("Scout"),
                Some("Check A"),
                later,
                &competing_pending,
            ),
            Some(fresh_later_id),
            "later turn with single fresh launch must succeed while old ambiguous UUID stays quarantined"
        );
        assert!(quarantined.contains(&fresh_a));

        // 4. Concurrent same-role children without distinguishing prompt -> ambiguous -> None.
        let mut quarantined2 = HashSet::new();
        let concurrent = vec![
            DiscoveredParentLaunch {
                role: Some("Scout".into()),
                prompt: Some("Check A".into()),
                conversation_id: fresh_a.clone(),
                created_at: Some(now),
            },
            DiscoveredParentLaunch {
                role: Some("Scout".into()),
                prompt: Some("Check B".into()),
                conversation_id: fresh_b.clone(),
                created_at: Some(now),
            },
        ];
        assert_eq!(
            match_unambiguous_parent_launch(
                &concurrent,
                &claimed,
                &mut quarantined2,
                "child-1",
                "turn-1",
                Some("Scout"),
                None,
                now,
                &empty_pending,
            ),
            None,
            "ambiguous same-role launches without distinct prompt must return None"
        );

        // 5. With distinct prompts (fresh quarantine set), each concurrent same-role child resolves cleanly!
        let mut quarantined3 = HashSet::new();
        assert_eq!(
            match_unambiguous_parent_launch(
                &concurrent,
                &claimed,
                &mut quarantined3,
                "child-1",
                "turn-1",
                Some("Scout"),
                Some("Check A"),
                now,
                &empty_pending,
            ),
            Some(fresh_a)
        );
        assert_eq!(
            match_unambiguous_parent_launch(
                &concurrent,
                &claimed,
                &mut quarantined3,
                "child-2",
                "turn-1",
                Some("Scout"),
                Some("Check B"),
                now,
                &empty_pending,
            ),
            Some(fresh_b)
        );
    }

    #[tokio::test]
    async fn ambiguous_same_role_same_prompt_children_never_steal_single_launch_in_either_finish_order()
    {
        for finish_order in [["child-1", "child-2"], ["child-2", "child-1"]] {
            let dir = std::env::temp_dir().join(format!(
                "acr-agy-ambig-seq-{}-{}",
                finish_order[0],
                Uuid::new_v4()
            ));
            let parent_uuid = Uuid::new_v4().to_string();
            let child1_uuid = Uuid::new_v4().to_string();
            let now = Utc::now();

            // Parent transcript has ONLY ONE visible launch record (belonging to child-1).
            let parent_log = dir
                .join(&parent_uuid)
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            std::fs::create_dir_all(parent_log.parent().unwrap()).unwrap();
            let parent_content = format!(
                "{}\n{}\n",
                serde_json::json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "tool_calls": [{
                        "name": "invoke_subagent",
                        "args": { "Role": "\"Scout\"", "Prompt": "\"Audit module\"" }
                    }]
                }),
                serde_json::json!({
                    "step_index": 2,
                    "type": "GENERIC",
                    "created_at": now.to_rfc3339(),
                    "content": format!(
                        "Created the following subagent:\n{{\n  \"conversationId\": \"{child1_uuid}\"\n}}"
                    )
                })
            );
            std::fs::write(&parent_log, &parent_content).unwrap();

            // Child-1's transcript has real output that must NEVER be misrouted to child-2.
            let child1_log = dir
                .join(&child1_uuid)
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            std::fs::create_dir_all(child1_log.parent().unwrap()).unwrap();
            std::fs::write(
                &child1_log,
                format!(
                    "{}\n",
                    serde_json::json!({
                        "step_index": 1,
                        "type": "PLANNER_RESPONSE",
                        "created_at": now.to_rfc3339(),
                        "content": "Private output from child-1"
                    })
                ),
            )
            .unwrap();

            let manager = AgySubagentTailerManager::with_brain_dir(Some(dir.clone()));
            let normalizer = Arc::new(Mutex::new(AcpNormalizerState::default()));
            let (control_tx, mut control_rx) = mpsc::channel(32);
            let (delta_tx, mut display) = DriverDeltaSender::channel(32);
            let fence = SessionFence {
                connection_id: "conn-ambig".into(),
                seat_id: "seat-1".into(),
                daemon_epoch: 1,
                conn_gen: 1,
                harness_session_id: Some(parent_uuid.clone()),
            };

            for cid in ["child-1", "child-2"] {
                manager
                    .ensure_tailing(
                        AgySubagentTranscriptRequest {
                            child_id: cid.into(),
                            conversation_id: None,
                            turn_id: "turn-1".into(),
                            role: Some("Scout".into()),
                            prompt: Some("Audit module".into()),
                            spawned_at: now,
                        },
                        Some(parent_uuid.clone()),
                        fence.clone(),
                        Arc::clone(&normalizer),
                        control_tx.clone(),
                        delta_tx.clone(),
                    )
                    .await;
                // Both ACKs arrive WITHOUT authoritative UUIDs.
                manager.notify_launch_ack(cid, None).await;
            }

            // Finish both children sequentially in the specified order, then close turn-1.
            for cid in finish_order {
                manager.finish_child(cid).await;
            }
            manager.finish_turn("turn-1").await;

            let mut any_emitted = Vec::new();
            while let Ok(ev) = control_rx.try_recv() {
                any_emitted.push(ev);
            }
            while let Ok(ev) = display.snapshots.try_recv() {
                any_emitted.push(ev);
            }
            assert!(
                any_emitted.is_empty(),
                "ambiguous concurrent children must never misroute single visible launch during sequential teardown (order {finish_order:?}): {any_emitted:?}"
            );

            // Phase 2: Later turn ("turn-2") launches ONE fresh child-3 with the exact same
            // role & prompt and a brand-new UUID. It MUST resolve cleanly to child-3's transcript
            // while turn-1's quarantined child1_uuid remains untouched!
            let later = now + chrono::Duration::minutes(10);
            let child3_uuid = Uuid::new_v4().to_string();
            let turn2_append = format!(
                "{parent_content}{}\n{}\n",
                serde_json::json!({
                    "step_index": 3,
                    "type": "PLANNER_RESPONSE",
                    "tool_calls": [{
                        "name": "invoke_subagent",
                        "args": { "Role": "\"Scout\"", "Prompt": "\"Audit module\"" }
                    }]
                }),
                serde_json::json!({
                    "step_index": 4,
                    "type": "GENERIC",
                    "created_at": later.to_rfc3339(),
                    "content": format!(
                        "Created the following subagent:\n{{\n  \"conversationId\": \"{child3_uuid}\"\n}}"
                    )
                })
            );
            std::fs::write(&parent_log, turn2_append).unwrap();

            let child3_log = dir
                .join(&child3_uuid)
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            std::fs::create_dir_all(child3_log.parent().unwrap()).unwrap();
            std::fs::write(
                &child3_log,
                format!(
                    "{}\n",
                    serde_json::json!({
                        "step_index": 1,
                        "type": "PLANNER_RESPONSE",
                        "created_at": later.to_rfc3339(),
                        "content": "Fresh turn-2 child-3 output!"
                    })
                ),
            )
            .unwrap();

            manager
                .ensure_tailing(
                    AgySubagentTranscriptRequest {
                        child_id: "child-3".into(),
                        conversation_id: None,
                        turn_id: "turn-2".into(),
                        role: Some("Scout".into()),
                        prompt: Some("Audit module".into()),
                        spawned_at: later,
                    },
                    Some(parent_uuid.clone()),
                    fence.clone(),
                    Arc::clone(&normalizer),
                    control_tx.clone(),
                    delta_tx.clone(),
                )
                .await;
            manager.notify_launch_ack("child-3", None).await;
            manager.finish_child("child-3").await;
            manager.finish_turn("turn-2").await;

            let mut turn2_snaps = Vec::new();
            while let Ok(ev) = display.snapshots.try_recv() {
                turn2_snaps.push(ev);
            }
            assert_eq!(
                turn2_snaps.len(),
                1,
                "later turn child-3 must emit exactly one fresh transcript snapshot (order {finish_order:?}): {turn2_snaps:?}"
            );
            assert!(matches!(
                (&turn2_snaps[0].thread_scope, &turn2_snaps[0].event),
                (
                    ThreadScope::Child { child_id, native_thread_id },
                    DriverEvent::AssistantSnapshot { text, .. }
                ) if child_id == "child-3"
                    && native_thread_id.as_deref() == Some(child3_uuid.as_str())
                    && text == "Fresh turn-2 child-3 output!"
            ));
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[tokio::test]
    async fn immediate_finish_after_ack_flushes_child_transcript_even_after_active_subagents_cleared()
    {
        let dir = std::env::temp_dir().join(format!("acr-agy-imm-flush-{}", Uuid::new_v4()));
        let child_uuid = Uuid::new_v4().to_string();
        let child_log = dir
            .join(&child_uuid)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        std::fs::create_dir_all(child_log.parent().unwrap()).unwrap();
        let content = format!(
            "{}\n{}\n",
            serde_json::json!({
                "step_index": 0,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-13T21:00:00Z",
                "content": "<SYSTEM_MESSAGE>\n[Message] sender=parent content=Fast subagent brief.\n</SYSTEM_MESSAGE>"
            }),
            serde_json::json!({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-13T21:00:01Z",
                "content": "Immediate flush succeeded!"
            })
        );
        std::fs::write(&child_log, content).unwrap();

        let manager = AgySubagentTailerManager::with_brain_dir(Some(dir.clone()));
        let normalizer = Arc::new(Mutex::new(AcpNormalizerState::default()));
        let (control_tx, mut control_rx) = mpsc::channel(32);
        let (delta_tx, mut display) = DriverDeltaSender::channel(32);
        let fence = SessionFence {
            connection_id: "conn-imm".into(),
            seat_id: "seat-1".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: Some("sess-parent".into()),
        };

        // Start tailer BEFORE ACK arrives (conversation_id: None).
        manager
            .ensure_tailing(
                AgySubagentTranscriptRequest {
                    child_id: "tool-child-1".into(),
                    conversation_id: None,
                    turn_id: "turn-1".into(),
                    role: Some("Scout".into()),
                    prompt: Some("Fast subagent brief.".into()),
                    spawned_at: Utc::now(),
                },
                None,
                fence,
                Arc::clone(&normalizer),
                control_tx,
                delta_tx,
            )
            .await;

        // Immediately clear `active_subagents` (simulating end_turn/explicit stop before the 250ms poll),
        // deliver ACK directly, and call finish_child!
        normalizer.lock().await.active_subagents.clear();
        manager
            .notify_launch_ack("tool-child-1", Some(child_uuid.clone()))
            .await;
        manager.finish_child("tool-child-1").await;

        let mut control_events = Vec::new();
        while let Ok(ev) = control_rx.try_recv() {
            control_events.push(ev);
        }
        let mut snapshot_events = Vec::new();
        while let Ok(ev) = display.snapshots.try_recv() {
            snapshot_events.push(ev);
        }
        assert!(
            control_events.iter().any(|ev| matches!(
                (&ev.thread_scope, &ev.event),
                (
                    ThreadScope::Child { child_id, native_thread_id },
                    DriverEvent::TaskSummary { text: Some(t), .. }
                ) if child_id == "tool-child-1"
                    && native_thread_id.as_deref() == Some(child_uuid.as_str())
                    && t == "Fast subagent brief."
            )),
            "immediate finish_child after ACK must flush TaskSummary: {control_events:?}"
        );
        assert!(
            snapshot_events.iter().any(|ev| matches!(
                (&ev.thread_scope, &ev.event),
                (
                    ThreadScope::Child { child_id, native_thread_id },
                    DriverEvent::AssistantSnapshot { text, .. }
                ) if child_id == "tool-child-1"
                    && native_thread_id.as_deref() == Some(child_uuid.as_str())
                    && text == "Immediate flush succeeded!"
            )),
            "immediate finish_child after ACK must flush child AssistantSnapshot even after active_subagents is cleared: {snapshot_events:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn skips_oversized_unterminated_and_terminated_lines_without_retrying() {
        let dir = std::env::temp_dir().join(format!("acr-agy-oversized-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let log_path = dir.join("transcript.jsonl");

        // Write an oversized UNTERMINATED line (> MAX_LINE_BYTES without '\n').
        let huge_prefix = "x".repeat(MAX_LINE_BYTES + 4096);
        std::fs::write(&log_path, &huge_prefix).unwrap();

        let mut offset = 0u64;
        let mut parser = AgyTranscriptParserState::default();
        let evs1 = read_new_transcript_events(&log_path, &mut offset, "c1", "t1", &mut parser);
        assert!(evs1.is_empty());
        assert_eq!(
            offset,
            huge_prefix.len() as u64,
            "oversized unterminated line must advance offset immediately instead of retrying"
        );
        assert!(parser.skipping_oversized_line);

        // Polling again with no new bytes stays at the same offset (zero re-read).
        let evs2 = read_new_transcript_events(&log_path, &mut offset, "c1", "t1", &mut parser);
        assert!(evs2.is_empty());
        assert_eq!(offset, huge_prefix.len() as u64);

        // Now finish the oversized line with a newline + append a normal valid step!
        let valid_line = serde_json::json!({
            "step_index": 5,
            "type": "PLANNER_RESPONSE",
            "content": "Recovered cleanly after oversized line."
        });
        let tail = format!("tail\n{}\n", valid_line);
        let mut existing = std::fs::read(&log_path).unwrap();
        existing.extend_from_slice(tail.as_bytes());
        std::fs::write(&log_path, existing).unwrap();

        let evs3 = read_new_transcript_events(&log_path, &mut offset, "c1", "t1", &mut parser);
        assert!(!parser.skipping_oversized_line);
        assert!(evs3.iter().any(|(_, ev)| matches!(
            ev,
            DriverEvent::AssistantSnapshot { text, .. } if text == "Recovered cleanly after oversized line."
        )));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parallel_subagent_batch_correlates_beyond_five_second_dispatch_skew_and_trims_prompt() {
        let now = Utc::now();
        let spawned_at = now + chrono::Duration::seconds(22);
        let ids: Vec<String> = (0..5).map(|_| Uuid::new_v4().to_string()).collect();
        let launches: Vec<DiscoveredParentLaunch> = ids
            .iter()
            .enumerate()
            .map(|(idx, id)| DiscoveredParentLaunch {
                role: Some(format!("Auditor {}", idx + 1)),
                prompt: Some(format!("  Audit slice #{idx} thoroughly  \n")),
                conversation_id: id.clone(),
                created_at: Some(now + chrono::Duration::seconds(idx as i64)),
            })
            .collect();
        let mut claimed = HashSet::new();
        let mut ambiguous = HashSet::new();
        let mut pending = HashMap::new();
        for idx in 0..5 {
            pending.insert(
                format!("child-{idx}"),
                PendingChildRequest {
                    turn_id: "turn-parallel".into(),
                    role: Some(format!("Auditor {}", idx + 1)),
                    prompt: Some(format!("Audit slice #{idx} thoroughly")),
                    spawned_at,
                    finished_at: None,
                    resolved: false,
                },
            );
        }
        for idx in 0..5 {
            let cid = format!("child-{idx}");
            let matched = match_unambiguous_parent_launch(
                &launches,
                &claimed,
                &mut ambiguous,
                &cid,
                "turn-parallel",
                Some(&format!("Auditor {}", idx + 1)),
                Some(&format!("Audit slice #{idx} thoroughly")),
                spawned_at,
                &pending,
            );
            assert_eq!(
                matched.as_deref(),
                Some(ids[idx].as_str()),
                "parallel child #{idx} with 22s dispatch skew must still correlate cleanly"
            );
            claimed.insert(ids[idx].clone());
        }
    }
}
