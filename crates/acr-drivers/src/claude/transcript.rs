use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;

use acr_core::artifact_fs::PinnedContainmentRoot;
use acr_core::transcript::*;
use serde_json::Value;

const MAX_SCAN_BYTES: u64 = 128 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;

// Every lookup takes the Claude config dir from `super::resolve_claude_config_dir` (or a test
// root), never a home dir, so transcripts follow the same `CLAUDE_CONFIG_DIR` the CLI was given.

pub(super) fn read(config_dir: &Path, session_id: &str, turn_id: &str) -> Option<TurnTranscript> {
    parse(
        BufReader::new(open_session(config_dir, session_id)?.take(MAX_SCAN_BYTES + 1)),
        session_id,
        turn_id,
    )
}

pub(crate) fn find_session_path(
    config_dir: &Path,
    session_id: &str,
) -> Option<std::path::PathBuf> {
    if !is_native_session_uuid(session_id) {
        return None;
    }
    let projects_root = config_dir.join("projects");
    let projects = PinnedContainmentRoot::open(&projects_root).ok()?;
    let file_name = format!("{session_id}.jsonl");
    let mut found: Option<std::path::PathBuf> = None;
    for name in projects.child_names_bounded(4096).ok()? {
        let Ok(project) = projects.open_child_dir(&name) else {
            continue;
        };
        match project.has_any_child_entry(&file_name) {
            Ok(false) => continue,
            Ok(true) => {}
            Err(_) => return None,
        }
        let (_file, _) = project
            .open_contained_regular_file(std::slice::from_ref(&file_name))
            .ok()?;
        let path = projects_root.join(&name).join(&file_name);
        if found.replace(path).is_some() {
            return None;
        }
    }
    found
}

fn open_session(config_dir: &Path, session_id: &str) -> Option<std::fs::File> {
    if !is_native_session_uuid(session_id) {
        return None;
    }
    let projects = PinnedContainmentRoot::open(&config_dir.join("projects")).ok()?;
    let file_name = format!("{session_id}.jsonl");
    let mut found = None;
    for name in projects.child_names_bounded(4096).ok()? {
        let Ok(project) = projects.open_child_dir(&name) else {
            continue;
        };
        match project.has_any_child_entry(&file_name) {
            Ok(false) => continue,
            Ok(true) => {}
            Err(_) => return None,
        }
        let (file, _) = project
            .open_contained_regular_file(std::slice::from_ref(&file_name))
            .ok()?;
        if found.replace(file).is_some() {
            return None;
        }
    }
    found
}

/// The to-do list Claude Code saved for a session, oldest task first.
pub(super) fn saved_tasks(
    config_dir: &Path,
    session_id: &str,
) -> Vec<(String, acr_core::runtime::TaskListItem)> {
    const MAX_TASK_BYTES: u64 = 256 * 1024;
    let mut tasks = Vec::new();
    if !is_native_session_uuid(session_id) {
        return tasks;
    }
    let Ok(list) = PinnedContainmentRoot::open(&config_dir.join("tasks"))
        .and_then(|root| root.open_child_dir(session_id))
    else {
        return tasks;
    };
    let mut ids: Vec<u64> = list
        .child_names_bounded(4096)
        .unwrap_or_default()
        .iter()
        .filter_map(|name| name.strip_suffix(".json")?.parse().ok())
        .collect();
    ids.sort_unstable();
    for id in ids {
        let Ok((file, _)) = list.open_contained_regular_file(&[format!("{id}.json")]) else {
            continue;
        };
        let Ok(task) = serde_json::from_reader::<_, Value>(file.take(MAX_TASK_BYTES)) else {
            continue;
        };
        if let (Some(content), Some(status)) = (
            task["subject"]
                .as_str()
                .and_then(crate::protocol::task_content),
            task["status"]
                .as_str()
                .and_then(crate::protocol::task_status),
        ) {
            let item = acr_core::runtime::TaskListItem { content, status };
            super::wire::push_task(&mut tasks, id.to_string(), item);
        }
    }
    tasks
}

/// Match --resume-session-at to the last completed, main-chain conversation record.
pub(super) fn fork_checkpoint(config_dir: &Path, session: &str) -> Option<String> {
    let file = open_session(config_dir, session)?;
    if file.metadata().ok()?.len() > MAX_SCAN_BYTES {
        return None;
    }
    let mut input = BufReader::new(file);
    let mut bytes = Vec::new();
    let mut last = None;
    loop {
        bytes.clear();
        let (read, oversize) = next_line(&mut input, &mut bytes).ok()?;
        if read == 0 {
            return last;
        }
        if oversize {
            return None;
        }
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if value["sessionId"].as_str() == Some(session)
            && value["isSidechain"].as_bool() != Some(true)
            && matches!(value["type"].as_str(), Some("assistant" | "user"))
        {
            if let Some(id) = value["uuid"]
                .as_str()
                .filter(|id| is_native_session_uuid(id))
            {
                last = Some(id.to_owned());
            }
        }
    }
}

pub(super) fn rewind_parent(
    config_dir: &Path,
    session_id: &str,
    turn_id: &str,
) -> Option<crate::protocol::ClaudeRewindParent> {
    use crate::protocol::ClaudeRewindParent;
    let mut reader = BufReader::new(open_session(config_dir, session_id)?.take(MAX_SCAN_BYTES));
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        let (read, oversize) = next_line(&mut reader, &mut bytes).ok()?;
        if read == 0 {
            return None;
        }
        if oversize {
            continue;
        }
        let Ok(record) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if record["type"] == "user"
            && record["uuid"].as_str() == Some(turn_id)
            && record["isSidechain"].as_bool() != Some(true)
            && record["sessionId"].as_str() == Some(session_id)
        {
            return match record.get("parentUuid") {
                Some(Value::Null) => Some(ClaudeRewindParent::SessionStart),
                Some(Value::String(parent)) if is_native_session_uuid(parent) => {
                    Some(ClaudeRewindParent::Message(parent.clone()))
                }
                _ => None,
            };
        }
    }
}

fn next_line(reader: &mut impl BufRead, output: &mut Vec<u8>) -> std::io::Result<(usize, bool)> {
    let mut read = 0;
    let mut oversize = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok((read, oversize));
        }
        let newline = available.iter().position(|&byte| byte == b'\n');
        let count = newline.map_or(available.len(), |index| index + 1);
        read += count;
        oversize |= read > MAX_LINE_BYTES;
        if !oversize {
            output.extend_from_slice(&available[..count]);
        }
        reader.consume(count);
        if newline.is_some() {
            return Ok((read, oversize));
        }
    }
}

fn parse(mut input: impl BufRead, session_id: &str, turn_id: &str) -> Option<TurnTranscript> {
    let mut log = TranscriptBuilder::new(TranscriptSource::ClaudeCode);
    let mut bytes = Vec::new();
    let mut scanned = 0u64;
    let mut current = false;
    let mut tools = HashMap::<String, usize>::new();
    loop {
        bytes.clear();
        let (read, oversize) = match next_line(&mut input, &mut bytes) {
            Ok(line) => line,
            Err(_) if current => {
                log.note_truncated();
                break;
            }
            Err(_) => return None,
        };
        if read == 0 {
            break;
        }
        scanned += read as u64;
        if scanned > MAX_SCAN_BYTES {
            log.note_truncated();
            break;
        }
        if oversize {
            if current {
                log.note_truncated();
            }
            continue;
        }
        let Ok(record) = serde_json::from_slice::<Value>(&bytes) else {
            if current {
                log.note_truncated();
            }
            continue;
        };
        if record
            .get("sessionId")
            .and_then(Value::as_str)
            .is_some_and(|id| id != session_id)
            || record.get("isSidechain").and_then(Value::as_bool) == Some(true)
            || record.get("isMeta").and_then(Value::as_bool) == Some(true)
            || record.get("isCompactSummary").and_then(Value::as_bool) == Some(true)
            || record
                .get("isVisibleInTranscriptOnly")
                .and_then(Value::as_bool)
                == Some(true)
        {
            continue;
        }
        let kind = record
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let content = record.pointer("/message/content");
        let human_text = content.is_some_and(|content| {
            content.is_string()
                || content.as_array().is_some_and(|parts| {
                    parts
                        .iter()
                        .any(|part| part.get("type").and_then(Value::as_str) == Some("text"))
                })
        });
        let tool_result = content.and_then(Value::as_array).is_some_and(|parts| {
            parts
                .iter()
                .any(|part| part.get("type").and_then(Value::as_str) == Some("tool_result"))
        });
        if kind == "user" && human_text && !tool_result {
            if current {
                break;
            }
            current = record.get("uuid").and_then(Value::as_str) == Some(turn_id);
        }
        if !current {
            continue;
        }
        if kind == "attachment" {
            if record.pointer("/attachment/type").and_then(Value::as_str) == Some("queued_command")
            {
                if let Some(prompt) = record.pointer("/attachment/prompt") {
                    let text = |part: &Value| {
                        (part.get("type").and_then(Value::as_str) == Some("text"))
                            .then(|| part.get("text").and_then(Value::as_str).map(str::to_owned))
                            .flatten()
                    };
                    let messages = prompt
                        .as_str()
                        .map(str::to_owned)
                        .into_iter()
                        .chain(prompt.as_array().into_iter().flatten().filter_map(text));
                    for text in messages {
                        if log.push(TranscriptItem::User { text }).is_none() {
                            return Some(log.finish());
                        }
                    }
                }
            }
            continue;
        }
        if let Some(text) = content.and_then(Value::as_str) {
            let item = if kind == "user" {
                TranscriptItem::User { text: text.into() }
            } else {
                TranscriptItem::AgentMessage { text: text.into() }
            };
            if log.push(item).is_none() {
                break;
            }
        }
        for part in content.and_then(Value::as_array).into_iter().flatten() {
            let text = |field| part.get(field).and_then(Value::as_str).map(str::to_owned);
            let json = |field| part.get(field).and_then(transcript_value);
            match part.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(text) = text("text") {
                        let item = if kind == "user" {
                            TranscriptItem::User { text }
                        } else {
                            TranscriptItem::AgentMessage { text }
                        };
                        if log.push(item).is_none() {
                            return Some(log.finish());
                        }
                    }
                }
                Some("thinking_summary" | "reasoning_summary") => {
                    if let Some(text) = text("summary").or_else(|| text("text")) {
                        if log
                            .push(TranscriptItem::ReasoningSummary { text })
                            .is_none()
                        {
                            return Some(log.finish());
                        }
                    }
                }
                Some("tool_use" | "server_tool_use") => {
                    let Some(name) = text("name") else {
                        continue;
                    };
                    let index = log.push(TranscriptItem::ToolCall {
                        name,
                        input: json("input"),
                        output: None,
                    });
                    let Some(index) = index else {
                        return Some(log.finish());
                    };
                    if let Some(id) = text("id").filter(|id| id.len() <= 256) {
                        tools.insert(id, index);
                    }
                }
                Some("tool_result") => {
                    if let Some(index) = text("tool_use_id").and_then(|id| tools.get(&id).copied())
                    {
                        if let Some(output) = json("content") {
                            log.tool_output(index, output);
                        }
                    }
                }
                _ => {}
            }
        }
        if let Some(result) = record.get("toolUseResult") {
            let path = result
                .get("filePath")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let diff = result.get("structuredPatch").and_then(transcript_value);
            if path.is_some()
                && diff.is_some()
                && log
                    .push(TranscriptItem::FileChange {
                        path,
                        summary: None,
                        diff,
                    })
                    .is_none()
            {
                break;
            }
        }
    }
    current.then(|| log.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_session_read_stays_with_the_requested_turn_and_links_tool_results() {
        let session = "12345678-0000-0000-0000-000000000000";
        let records = [
            json!({"type":"user","uuid":"other","message":{"content":"another user"}}),
            json!({"type":"user","uuid":"wanted","message":{"content":"hello"}}),
            json!({"type":"assistant","message":{"content":[{"type":"thinking","thinking":"hidden"},
                {"type":"tool_use","id":"tool","name":"Read","input":{"apiKey":"literal-secret","path":"README.md"}}]}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tool","content":"output ghp_hidden"}]}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"answer"}]}}),
            json!({"type":"user","uuid":"next","message":{"content":"outside turn"}}),
        ];
        let file = records
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        let transcript = parse(file.as_bytes(), session, "wanted").unwrap();
        let encoded = serde_json::to_string(&transcript).unwrap();
        assert!(encoded.contains("answer") && encoded.contains("output [REDACTED]"));
        for excluded in [
            "literal-secret",
            "ghp_hidden",
            "outside turn",
            "hidden",
            "another user",
        ] {
            assert!(!encoded.contains(excluded), "{excluded}");
        }
        assert_eq!(transcript.items.len(), 3);
    }

    #[test]
    fn saved_tasks_are_read_in_order_for_the_session_only() {
        use acr_core::runtime::TaskListItemStatus::{Completed, InProgress};
        let session = "12345678-0000-0000-0000-000000000000";
        let config = std::env::temp_dir().join(format!("acr-tasks-{}", uuid::Uuid::new_v4()));
        let dir = config.join("tasks").join(session);
        std::fs::create_dir_all(&dir).unwrap();
        for (id, subject, status) in [(10, "Ship", "in_progress"), (9, "Test", "completed")] {
            let task = json!({"id": id.to_string(), "subject": subject, "status": status});
            std::fs::write(dir.join(format!("{id}.json")), task.to_string()).unwrap();
        }
        std::fs::write(dir.join("11.json"), "{ broken").unwrap();
        std::fs::write(dir.join(".lock"), "").unwrap();
        let tasks: Vec<_> = saved_tasks(&config, session)
            .into_iter()
            .map(|(id, item)| (id, item.content, item.status))
            .collect();
        let other = saved_tasks(&config, "12345678-0000-0000-0000-000000000001");
        let outside = saved_tasks(&config, "../tasks");
        std::fs::remove_dir_all(&config).unwrap();
        assert_eq!(
            tasks,
            [
                ("9".into(), "Test".into(), Completed),
                ("10".into(), "Ship".into(), InProgress),
            ]
        );
        assert!(other.is_empty() && outside.is_empty());
    }

    fn parse_with_intervening_record(record: Value) -> TurnTranscript {
        let records = [
            json!({"type":"user","uuid":"wanted","message":{"content":"hello"}}),
            json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"tool","name":"Read","input":{}}]}}),
            record,
            json!({"type":"assistant","message":{"content":"still this turn"}}),
            json!({"type":"user","uuid":"next","message":{"content":"new turn"}}),
        ];
        let file = records
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        let result = parse(file.as_bytes(), "session", "wanted").unwrap();
        assert!(
            matches!(result.items.last(), Some(TranscriptItem::AgentMessage { text }) if text == "still this turn")
        );
        result
    }

    #[test]
    fn a_tool_result_with_a_text_reminder_does_not_end_the_turn() {
        let transcript = parse_with_intervening_record(json!({"type":"user","message":{"content":[
            {"type":"text","text":"reminder"},
            {"type":"tool_result","tool_use_id":"tool","content":"output"}
        ]}}));
        assert!(transcript.items.iter().any(|item| matches!(
            item, TranscriptItem::ToolCall { output: Some(output), .. } if output == "output"
        )));
    }

    #[test]
    fn compaction_and_transcript_only_user_records_are_skipped() {
        for flag in ["isCompactSummary", "isVisibleInTranscriptOnly"] {
            let mut record = json!({"type":"user","message":{"content":"internal summary"}});
            record[flag] = json!(true);
            let transcript = parse_with_intervening_record(record);
            assert_eq!(transcript.items.len(), 3);
        }
    }

    #[test]
    fn a_queued_command_attachment_is_a_user_item_in_the_current_turn() {
        let transcript = parse_with_intervening_record(json!({"type":"attachment","attachment":{
            "type":"queued_command","prompt":"keep going"
        }}));
        assert!(
            matches!(&transcript.items[2], TranscriptItem::User { text } if text == "keep going")
        );
    }

    #[test]
    fn claude_session_file_must_be_a_direct_contained_child() {
        let home = std::env::temp_dir().join(format!("acr-transcript-{}", uuid::Uuid::new_v4()));
        let project = home.join(".claude/projects/project");
        std::fs::create_dir_all(&project).unwrap();
        let session = "12345678-0000-0000-0000-000000000000";
        let file = project.join(format!("{session}.jsonl"));
        std::fs::write(
            &file,
            r#"{"type":"user","uuid":"wanted","message":{"content":"hello"}}"#,
        )
        .unwrap();
        let config_dir = home.join(".claude");
        assert!(read(&config_dir, session, "wanted").is_some());
        assert!(read(&config_dir, "../../escape", "wanted").is_none());
        let duplicate = project.with_file_name("other-project");
        std::fs::create_dir(&duplicate).unwrap();
        std::fs::copy(&file, duplicate.join(file.file_name().unwrap())).unwrap();
        assert!(read(&config_dir, session, "wanted").is_none());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn fork_checkpoint_preserves_last_valid_uuid_past_synthetic_records() {
        let home = std::env::temp_dir().join(format!("acr-checkpoint-{}", uuid::Uuid::new_v4()));
        let project = home.join(".claude/projects/project");
        std::fs::create_dir_all(&project).unwrap();
        let session = "12345678-0000-0000-0000-000000000000";
        let valid_uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let file = project.join(format!("{session}.jsonl"));
        std::fs::write(
            &file,
            format!(
                concat!(
                    "{{\"sessionId\":\"{0}\",\"type\":\"assistant\",\"uuid\":\"{1}\"}}\n",
                    "{{\"sessionId\":\"{0}\",\"type\":\"user\",\"uuid\":\"synthetic-meta\"}}\n",
                    "{{\"sessionId\":\"{0}\",\"type\":\"assistant\"}}\n"
                ),
                session, valid_uuid
            ),
        )
        .unwrap();
        assert_eq!(
            fork_checkpoint(&home.join(".claude"), session).as_deref(),
            Some(valid_uuid)
        );
        std::fs::remove_dir_all(home).unwrap();
    }
}
