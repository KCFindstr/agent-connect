//! Antigravity (`agy`) derived ACP adapter bridges:
//! - Exact per-model effort discovery from `agy models` (fixing missing effort levels on
//!   non-default models like `gemini-4-hydrogen` when `session/new` only exposes `thought_level`
//!   for the currently selected model).
//! - Live task-list bridge translating Antigravity `update_steps` tool calls into structured
//!   `DriverEvent::TaskListUpdated` events.
//! - File-edit diff bridge capturing pre/post worktree snapshots (or `rawInput` edit payloads)
//!   when Antigravity file edit tools do not include an inline ACP `diff` content block.
//! - Clearer permission titles and risk classification (so `read` / `search` prompts say
//!   `"Read file ..."` with `Low` risk instead of `"File ..."` with `Medium` risk).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use acr_core::redaction::redact_sensitive_text;
use acr_core::review::{FileChangeKind, FILE_DIFF_LIMIT};
use acr_core::runtime::{
    ApprovalRiskClass, SessionFence, TaskListItem, TaskListItemStatus, ThreadScope,
};
use chrono::{DateTime, Utc};
use serde_json::Value;

use crate::discovery::ResolvedBinary;
use crate::protocol::{
    task_content, DriverEvent, EventOrigin, FencedDriverEvent, MAX_TASK_LIST_ITEMS,
};

use super::wire::{
    has_shell_like_input, is_path_contained_in_worktree, strip_windows_uri_leading_slash,
};

const EFFORT_ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const MAX_PENDING_EDIT_TRACKERS: usize = 32;

/// Reads exact per-model supported effort levels from `agy models` stdout.
pub(crate) async fn read_agy_model_efforts(
    binary: &ResolvedBinary,
    cwd: &Path,
) -> Option<BTreeMap<String, Vec<String>>> {
    let bytes =
        crate::health::read_probe_stdout(binary, cwd, &["models"], Duration::from_secs(5)).await?;
    let stdout = String::from_utf8_lossy(&bytes);
    let parsed = parse_agy_models_efforts(&stdout);
    (!parsed.is_empty()).then_some(parsed)
}

/// Parses `agy models` tab-separated lines (`<model-id>\t<Display Name>`) into a map from base
/// model ID (e.g. `gemini-4-hydrogen`) to canonically ordered supported effort levels.
/// Bare models with no effort suffix (e.g. `gemini-pro-orchestrator-neon`) are recorded with an
/// empty vector so we do not fabricate effort options for models that lack them.
pub(crate) fn parse_agy_models_efforts(stdout: &str) -> BTreeMap<String, Vec<String>> {
    let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some(raw_id) = trimmed.split('\t').next().map(str::trim) else {
            continue;
        };
        if raw_id.is_empty()
            || raw_id.chars().count() > 160
            || raw_id.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            continue;
        }
        if let Some((base, effort)) = split_effort_suffix(raw_id) {
            let entry = map.entry(base.to_owned()).or_default();
            if !entry.iter().any(|existing| existing == effort) {
                entry.push(effort.to_owned());
            }
        } else {
            map.entry(raw_id.to_owned()).or_default();
        }
    }
    for efforts in map.values_mut() {
        efforts.sort_by_key(|level| {
            EFFORT_ORDER
                .iter()
                .position(|known| known == level)
                .unwrap_or(EFFORT_ORDER.len())
        });
    }
    map
}

fn split_effort_suffix(model_id: &str) -> Option<(&str, &'static str)> {
    for &effort in EFFORT_ORDER {
        if let Some(base) = model_id
            .strip_suffix(effort)
            .and_then(|prefix| prefix.strip_suffix('-'))
        {
            if !base.is_empty() {
                return Some((base, effort));
            }
        }
    }
    None
}

fn valid_update_steps_ns(prefix: &str) -> bool {
    !prefix.is_empty()
        && prefix
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

fn matches_update_steps_ident(raw: &str, allow_slash_ns: bool) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    let ident = lower.strip_prefix("run ").unwrap_or(&lower).trim();
    if ident.is_empty() || ident.chars().any(char::is_whitespace) {
        return false;
    }
    ident == "update_steps"
        || ident
            .strip_suffix(":update_steps")
            .is_some_and(valid_update_steps_ns)
        || (allow_slash_ns
            && ident
                .strip_suffix("/update_steps")
                .is_some_and(valid_update_steps_ns))
}

/// Recognizes Antigravity's `update_steps` tool call and extracts a normalized live task list.
/// Single-segment slash-namespaced `title` values (`<ns>/update_steps`) require `has_steps` so
/// file paths like `mcp/update_steps` or `src/update_steps` are never suppressed without steps.
pub(crate) fn is_antigravity_update_steps(
    name: Option<&str>,
    title: Option<&str>,
    kind: Option<&str>,
    has_steps: bool,
) -> bool {
    if let Some(raw_kind) = kind.map(str::trim).filter(|k| !k.is_empty()) {
        if !raw_kind.eq_ignore_ascii_case("other") && !matches_update_steps_ident(raw_kind, true) {
            return false;
        }
    }
    if let Some(raw_name) = name.map(str::trim).filter(|n| !n.is_empty()) {
        return matches_update_steps_ident(raw_name, true);
    }
    title.is_some_and(|t| matches_update_steps_ident(t, has_steps))
        || kind.is_some_and(|k| matches_update_steps_ident(k, true))
}

pub(crate) fn extract_antigravity_task_list(
    raw_input: Option<&Value>,
) -> Option<Vec<TaskListItem>> {
    let steps = raw_input?.get("steps")?.as_array()?;
    let items: Vec<TaskListItem> = steps
        .iter()
        .take(MAX_TASK_LIST_ITEMS)
        .filter_map(|step| {
            let raw_title = step
                .get("title")
                .or_else(|| step.get("content"))
                .and_then(Value::as_str)?;
            let raw_status = step.get("status").and_then(Value::as_str)?;
            let status = match raw_status {
                "pending" => TaskListItemStatus::Pending,
                "in_progress" | "inProgress" => TaskListItemStatus::InProgress,
                "done" | "completed" | "skipped" => TaskListItemStatus::Completed,
                "failed" => TaskListItemStatus::Failed,
                _ => return None,
            };
            let content = task_content(raw_title)?;
            Some(TaskListItem { content, status })
        })
        .collect();
    if !steps.is_empty() && items.is_empty() {
        return None;
    }
    Some(items)
}

/// Tracks a pending file-editing tool call so we can emit `DriverEvent::FileEdited` on completion
/// even when the ACP provider omits an inline `content: [{ type: "diff", ... }]` block.
#[derive(Debug, Clone)]
pub struct PendingAcpFileEdit {
    pub(crate) path: String,
    pub(crate) is_delete: bool,
    pub(crate) before_disk: Option<String>,
    /// True only when we inspected the file inside the worktree BEFORE the tool ran and either
    /// read its prior contents or confirmed it did not exist.
    pub(crate) before_known: bool,
    pub(crate) raw_input: Option<Value>,
}

pub(crate) fn is_file_edit_tool(title: Option<&str>, kind: Option<&str>) -> Option<bool> {
    if let Some(kind) = kind {
        let lower = kind.trim().to_ascii_lowercase();
        if lower == "edit" {
            return Some(false);
        }
        if lower == "delete" {
            return Some(true);
        }
    }
    let title = title?.trim().to_ascii_lowercase();
    let stripped = title.strip_prefix("run ").unwrap_or(&title);
    if matches!(
        stripped,
        "write_file"
            | "edit_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "write_to_file"
            | "create_file"
            | "apply_patch"
    ) || stripped.starts_with("edit file ")
        || stripped.starts_with("write file ")
    {
        return Some(false);
    }
    if matches!(stripped, "delete_file" | "remove_file") || stripped.starts_with("delete file ") {
        return Some(true);
    }
    None
}

fn extract_edit_path(raw_input: Option<&Value>, locations: Option<&Value>) -> Option<String> {
    if let Some(raw) = raw_input.and_then(Value::as_object) {
        for key in [
            "Path",
            "path",
            "TargetFile",
            "targetFile",
            "target_file",
            "FilePath",
            "filePath",
            "file_path",
            "AbsolutePath",
        ] {
            if let Some(path) = raw.get(key).and_then(Value::as_str) {
                let trimmed = strip_windows_uri_leading_slash(path.trim());
                if !trimmed.is_empty() && !trimmed.contains('\0') {
                    return Some(trimmed.to_owned());
                }
            }
        }
    }
    if let Some(locs) = locations.and_then(Value::as_array) {
        for loc in locs {
            if let Some(path) = loc.get("path").and_then(Value::as_str) {
                let trimmed = strip_windows_uri_leading_slash(path.trim());
                if !trimmed.is_empty() && !trimmed.contains('\0') {
                    return Some(trimmed.to_owned());
                }
            }
        }
    }
    None
}

fn resolve_worktree_path(root: &Path, raw: &str) -> Option<PathBuf> {
    if !is_path_contained_in_worktree(root, raw) {
        return None;
    }
    let candidate = Path::new(raw);
    Some(if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        root.join(candidate)
    })
}

fn read_text_snapshot(root: &Path, raw_path: &str) -> Option<String> {
    let full = resolve_worktree_path(root, raw_path)?;
    let bytes = acr_core::artifact_fs::read_no_follow_bounded(&full, FILE_DIFF_LIMIT).ok()?;
    if bytes.contains(&0) {
        return None;
    }
    let text = String::from_utf8(bytes).ok()?;
    Some(crate::edit_report::content(&text))
}

fn capture_before_snapshot(root: &Path, raw_path: &str) -> (Option<String>, bool) {
    let Some(full) = resolve_worktree_path(root, raw_path) else {
        return (None, false);
    };
    match std::fs::symlink_metadata(&full) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => (None, true),
        Ok(_) => match read_text_snapshot(root, raw_path) {
            Some(text) => (Some(text), true),
            None => (None, false),
        },
        Err(_) => (None, false),
    }
}

pub(crate) fn build_pending_file_edit(
    title: Option<&str>,
    kind: Option<&str>,
    raw_input: Option<&Value>,
    locations: Option<&Value>,
    worktree_root: Option<&Path>,
    current_tracked: usize,
) -> Option<PendingAcpFileEdit> {
    if current_tracked >= MAX_PENDING_EDIT_TRACKERS {
        return None;
    }
    let is_delete = is_file_edit_tool(title, kind)?;
    let path = extract_edit_path(raw_input, locations)?;
    let (before_disk, before_known) = worktree_root
        .map(|root| capture_before_snapshot(root, &path))
        .unwrap_or((None, false));
    Some(PendingAcpFileEdit {
        path,
        is_delete,
        before_disk,
        before_known,
        raw_input: raw_input.cloned(),
    })
}

pub(crate) fn emit_fallback_file_edit(
    fence: &SessionFence,
    turn_id: &str,
    origin: EventOrigin,
    now: DateTime<Utc>,
    worktree_root: Option<&Path>,
    pending: PendingAcpFileEdit,
    events: &mut Vec<(bool, FencedDriverEvent)>,
) {
    // Prefer exact disk before/after snapshot inside the bound worktree when prior state was captured.
    if pending.before_known {
        if let Some(root) = worktree_root {
            if resolve_worktree_path(root, &pending.path).is_some() {
                let after_disk = read_text_snapshot(root, &pending.path);
                if pending.before_disk != after_disk
                    && (pending.before_disk.is_some() || after_disk.is_some())
                {
                    let change_kind = match (&pending.before_disk, &after_disk) {
                        (None, Some(_)) => Some(FileChangeKind::Added),
                        (Some(_), None) => Some(FileChangeKind::Deleted),
                        _ => Some(FileChangeKind::Modified),
                    };
                    events.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::FileEdited {
                                turn_id: turn_id.into(),
                                path: pending.path,
                                before: pending.before_disk,
                                after: after_disk,
                                patch: None,
                                whole_file: true,
                                change_kind,
                                old_path: None,
                            },
                        },
                    ));
                    return;
                }
            }
        }
    }

    // Fallback when running without a live filesystem snapshot (e.g. duplex tests or single-frame
    // completed ToolCall): synthesize edit deltas directly from Antigravity's `rawInput`.
    if pending.is_delete {
        events.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::FileEdited {
                    turn_id: turn_id.into(),
                    path: pending.path,
                    before: pending.before_disk,
                    after: None,
                    patch: None,
                    whole_file: true,
                    change_kind: Some(FileChangeKind::Deleted),
                    old_path: None,
                },
            },
        ));
        return;
    }

    let Some(raw) = pending.raw_input.as_ref().and_then(Value::as_object) else {
        return;
    };

    // write_file / write_to_file
    if let Some(content) = raw
        .get("Content")
        .or_else(|| raw.get("content"))
        .or_else(|| raw.get("CodeContent"))
        .and_then(Value::as_str)
    {
        let append = raw
            .get("Append")
            .or_else(|| raw.get("append"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let overwrite = raw
            .get("Overwrite")
            .or_else(|| raw.get("overwrite"))
            .and_then(Value::as_bool);
        let confirmed_create = !append
            && ((pending.before_known && pending.before_disk.is_none())
                || overwrite == Some(false));
        // If prior file contents are unknown for a full-content overwrite (e.g. a single-frame
        // completed write_file), avoid fabricating a misleading all-additions diff against "".
        if !append && !confirmed_create && pending.before_disk.is_none() {
            return;
        }
        let whole_file = !append && (pending.before_known || confirmed_create);
        let change_kind = if confirmed_create {
            Some(FileChangeKind::Added)
        } else {
            Some(FileChangeKind::Modified)
        };
        let after = Some(crate::edit_report::content(content));
        events.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::FileEdited {
                    turn_id: turn_id.into(),
                    path: pending.path,
                    before: if append { None } else { pending.before_disk },
                    after,
                    patch: None,
                    whole_file,
                    change_kind,
                    old_path: None,
                },
            },
        ));
        return;
    }

    // edit_file / replace_file_content single target/replacement
    if let (Some(target), Some(replacement)) = (
        raw.get("Target")
            .or_else(|| raw.get("TargetContent"))
            .or_else(|| raw.get("old_string"))
            .and_then(Value::as_str),
        raw.get("Replacement")
            .or_else(|| raw.get("ReplacementContent"))
            .or_else(|| raw.get("new_string"))
            .and_then(Value::as_str),
    ) {
        events.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::FileEdited {
                    turn_id: turn_id.into(),
                    path: pending.path,
                    before: Some(crate::edit_report::content(target)),
                    after: Some(crate::edit_report::content(replacement)),
                    patch: None,
                    whole_file: false,
                    change_kind: Some(FileChangeKind::Modified),
                    old_path: None,
                },
            },
        ));
        return;
    }

    // edit_file Edits / multi_replace_file_content ReplacementChunks
    if let Some(chunks) = raw
        .get("Edits")
        .or_else(|| raw.get("ReplacementChunks"))
        .and_then(Value::as_array)
    {
        for chunk in chunks.iter().take(32) {
            let Some(target) = chunk
                .get("Target")
                .or_else(|| chunk.get("TargetContent"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            let Some(replacement) = chunk
                .get("Replacement")
                .or_else(|| chunk.get("ReplacementContent"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            events.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin,
                    emitted_at: now,
                    event: DriverEvent::FileEdited {
                        turn_id: turn_id.into(),
                        path: pending.path.clone(),
                        before: Some(crate::edit_report::content(target)),
                        after: Some(crate::edit_report::content(replacement)),
                        patch: None,
                        whole_file: false,
                        change_kind: Some(FileChangeKind::Modified),
                        old_path: None,
                    },
                },
            ));
        }
    }
}

/// Produces a clear, action-explicit approval card title (e.g. `"Read file D:/..."` instead of
/// `"File D:/..."` when `kind == "read"`).
pub(crate) fn format_acp_permission_title(tool_call: &Value) -> String {
    let raw_title = tool_call
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let kind = tool_call
        .get("kind")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());

    let clarified = match (kind.as_deref(), raw_title) {
        (Some("read"), Some(title)) => prefix_bare_file_title(title, "Read file"),
        (Some("search"), Some(title)) => prefix_bare_file_title(title, "Search"),
        (Some("edit"), Some(title)) => prefix_bare_file_title(title, "Edit file"),
        (Some("delete"), Some(title)) => prefix_bare_file_title(title, "Delete file"),
        (Some("move" | "rename"), Some(title)) => prefix_bare_file_title(title, "Move file"),
        (Some("read"), None) => "Read file".to_owned(),
        (Some("search"), None) => "Search files".to_owned(),
        (Some("edit"), None) => "Edit file".to_owned(),
        (Some("delete"), None) => "Delete file".to_owned(),
        (Some("execute" | "shell"), None) => "Run command".to_owned(),
        (_, Some(title)) => title.to_owned(),
        (_, None) => "Approve ACP action".to_owned(),
    };
    redact_sensitive_text(&clarified)
}

fn prefix_bare_file_title(title: &str, verb: &str) -> String {
    let lower = title.to_ascii_lowercase();
    if let Some(rest) = title
        .strip_prefix("File ")
        .or_else(|| title.strip_prefix("file "))
    {
        return format!("{verb} {}", strip_windows_uri_leading_slash(rest.trim()));
    }
    if lower.starts_with(&verb.to_ascii_lowercase())
        || lower.starts_with("read ")
        || lower.starts_with("search ")
        || lower.starts_with("edit ")
        || lower.starts_with("write ")
        || lower.starts_with("delete ")
        || lower.starts_with("move ")
        || lower.starts_with("run ")
    {
        return title.to_owned();
    }
    // If title is a bare path (e.g. `D:/foo/bar.txt` or `/tmp/a.txt`), prepend the verb.
    if title.contains('/') || title.contains('\\') {
        return format!("{verb} {title}");
    }
    title.to_owned()
}

/// Classifies ACP permission risk accurately so read-only prompts are `Low` risk, file edits and
/// fetches are `Medium` risk, and destructive/shell actions are `High` risk.
pub(crate) fn classify_acp_permission_risk(tool_call: &Value) -> ApprovalRiskClass {
    if has_shell_like_input(tool_call) {
        return ApprovalRiskClass::High;
    }
    let kind = tool_call
        .get("kind")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());
    match kind.as_deref() {
        Some("read" | "search") => ApprovalRiskClass::Low,
        Some("delete" | "move" | "rename" | "execute" | "shell") => ApprovalRiskClass::High,
        Some("edit" | "fetch") => ApprovalRiskClass::Medium,
        _ => {
            let title = tool_call
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            if title.starts_with("read ")
                || title.starts_with("search ")
                || title == "read_file"
                || title == "view_file"
                || title == "list_dir"
            {
                ApprovalRiskClass::Low
            } else if title.starts_with("delete ")
                || title.starts_with("remove ")
                || title.starts_with("run command")
            {
                ApprovalRiskClass::High
            } else {
                ApprovalRiskClass::Medium
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_agy_models_efforts_per_model_without_fabricating_orchestrators() {
        let sample = "\
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-4-carbon-medium\tGemini 4 Carbon (Medium)
gemini-4-carbon-high\tGemini 4 Carbon (High)
gemini-4-carbon-low\tGemini 4 Carbon (Low)
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)
gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)
gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
";
        let parsed = parse_agy_models_efforts(sample);
        assert_eq!(
            parsed.get("gemini-4-hydrogen").unwrap(),
            &vec!["low", "medium", "high", "xhigh"]
        );
        assert_eq!(
            parsed.get("gemini-4-carbon").unwrap(),
            &vec!["low", "medium", "high"]
        );
        assert_eq!(
            parsed.get("gemini-pro-orchestrator-neon").unwrap(),
            &Vec::<String>::new()
        );
        assert_eq!(parsed.get("claude-opus-5-5").unwrap(), &vec!["low", "high"]);
    }

    #[test]
    fn extracts_antigravity_update_steps_into_task_list() {
        assert!(is_antigravity_update_steps(
            None,
            Some("update_steps"),
            None,
            false
        ));
        assert!(is_antigravity_update_steps(
            None,
            Some("Run update_steps"),
            None,
            false
        ));
        assert!(is_antigravity_update_steps(
            Some("update_steps"),
            None,
            Some("other"),
            false
        ));
        assert!(is_antigravity_update_steps(
            Some("default_api:update_steps"),
            None,
            None,
            false
        ));
        assert!(is_antigravity_update_steps(
            Some("mcp/update_steps"),
            None,
            None,
            false
        ));
        assert!(is_antigravity_update_steps(
            None,
            Some("mcp/update_steps"),
            Some("other"),
            true
        ));
        assert!(!is_antigravity_update_steps(
            None,
            Some("mcp/update_steps"),
            Some("other"),
            false
        ));
        assert!(is_antigravity_update_steps(
            None,
            Some("custom/update_steps"),
            Some("other"),
            true
        ));
        assert!(!is_antigravity_update_steps(
            None,
            Some("read_file"),
            None,
            false
        ));
        assert!(!is_antigravity_update_steps(
            None,
            Some("Edit file /repo/update_steps"),
            Some("edit"),
            false
        ));
        assert!(!is_antigravity_update_steps(
            None,
            Some("/repo/update_steps"),
            None,
            true
        ));
        assert!(!is_antigravity_update_steps(
            Some("update_steps"),
            None,
            Some("edit"),
            true
        ));
        assert!(!is_antigravity_update_steps(
            Some("edit_file"),
            Some("src/update_steps"),
            None,
            true
        ));
        assert!(!is_antigravity_update_steps(
            Some("edit_file"),
            Some("update_steps"),
            None,
            true
        ));
        assert!(!is_antigravity_update_steps(
            None,
            Some("src/update_steps"),
            None,
            false
        ));
        assert!(!is_antigravity_update_steps(
            None,
            Some("./update_steps"),
            None,
            true
        ));

        let input = json!({
            "steps": [
                { "title": "Inspect README", "status": "done" },
                { "title": "Edit notes file", "status": "in_progress" },
                { "title": "Run checks", "status": "pending" },
                { "title": "Deploy", "status": "failed" }
            ]
        });
        let items = extract_antigravity_task_list(Some(&input)).unwrap();
        assert_eq!(items.len(), 4);
        assert_eq!(items[0].status, TaskListItemStatus::Completed);
        assert_eq!(items[0].content, "Inspect README");
        assert_eq!(items[1].status, TaskListItemStatus::InProgress);
        assert_eq!(items[2].status, TaskListItemStatus::Pending);
        assert_eq!(items[3].status, TaskListItemStatus::Failed);
        assert_eq!(items[3].content, "Deploy");

        assert_eq!(
            extract_antigravity_task_list(Some(&json!({ "steps": [] }))),
            Some(Vec::new())
        );
        assert!(extract_antigravity_task_list(Some(&json!({ "steps": [{}] }))).is_none());
    }

    #[test]
    fn formats_read_permission_title_and_low_risk_clearly() {
        let read_call = json!({
            "kind": "read",
            "title": "File C:/workspace/fixture/scratch area/hello sample.txt",
            "rawInput": { "Path": "C:/workspace/fixture/scratch area/hello sample.txt" }
        });
        assert_eq!(
            format_acp_permission_title(&read_call),
            "Read file C:/workspace/fixture/scratch area/hello sample.txt"
        );
        assert_eq!(
            classify_acp_permission_risk(&read_call),
            ApprovalRiskClass::Low
        );

        let edit_call = json!({
            "kind": "edit",
            "title": "File C:/workspace/fixture/notes.md",
            "rawInput": { "Path": "C:/workspace/fixture/notes.md" }
        });
        assert_eq!(
            format_acp_permission_title(&edit_call),
            "Edit file C:/workspace/fixture/notes.md"
        );
        assert_eq!(
            classify_acp_permission_risk(&edit_call),
            ApprovalRiskClass::Medium
        );

        let shell_call = json!({
            "kind": "read",
            "title": "Run command",
            "rawInput": { "command": "rm -rf /tmp/x" }
        });
        assert_eq!(
            classify_acp_permission_risk(&shell_call),
            ApprovalRiskClass::High
        );
    }
}
