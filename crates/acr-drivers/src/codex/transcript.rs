use acr_core::transcript::*;
use serde_json::Value;

pub(super) fn parse(response: &Value, session_id: &str, turn_id: &str) -> Option<TurnTranscript> {
    let thread = response.get("thread")?;
    if thread.get("id").and_then(Value::as_str)? != session_id {
        return None;
    }
    let turn = thread
        .get("turns")?
        .as_array()?
        .iter()
        .find(|turn| turn.get("id").and_then(Value::as_str) == Some(turn_id))?;
    let items = turn.get("items")?.as_array()?;
    let mut log = TranscriptBuilder::new(TranscriptSource::Codex);
    for item in items {
        let text = |field| item.get(field).and_then(Value::as_str).map(str::to_owned);
        let json = |field| item.get(field).and_then(transcript_value);
        let entry = match item.get("type").and_then(Value::as_str).unwrap_or_default() {
            "userMessage" => {
                for block in item
                    .get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                        if log
                            .push(TranscriptItem::User { text: text.into() })
                            .is_none()
                        {
                            return Some(log.finish());
                        }
                    }
                }
                continue;
            }
            "agentMessage" => text("text").map(|text| TranscriptItem::AgentMessage { text }),
            "exitedReviewMode" => text("review").map(|text| TranscriptItem::AgentMessage { text }),
            "reasoning" => {
                for part in item
                    .get("summary")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    if let Some(text) = part
                        .as_str()
                        .or_else(|| part.get("text").and_then(Value::as_str))
                    {
                        if log
                            .push(TranscriptItem::ReasoningSummary { text: text.into() })
                            .is_none()
                        {
                            return Some(log.finish());
                        }
                    }
                }
                continue;
            }
            "commandExecution" => Some(TranscriptItem::ToolCall {
                name: "command_execution".into(),
                input: json("command"),
                output: json("aggregatedOutput").or_else(|| json("output")),
            }),
            "subAgentActivity" => {
                let kind = text("kind").unwrap_or_else(|| "activity".into());
                Some(TranscriptItem::ToolCall {
                    name: format!("subagent:{kind}"),
                    input: text("agentPath").or_else(|| text("agentThreadId")),
                    output: text("model"),
                })
            }
            "mcpToolCall" | "dynamicToolCall" | "webSearch" | "collabAgentToolCall" => {
                Some(TranscriptItem::ToolCall {
                    name: text("tool")
                        .or_else(|| text("name"))
                        .unwrap_or_else(|| text("type").unwrap_or_default()),
                    input: json("arguments")
                        .or_else(|| json("query"))
                        .or_else(|| json("input")),
                    output: json("result")
                        .or_else(|| json("contentItems"))
                        .or_else(|| json("error")),
                })
            }
            "fileChange" => {
                for change in item
                    .get("changes")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let part = |field| change.get(field).and_then(transcript_value);
                    let entry = TranscriptItem::FileChange {
                        path: part("path"),
                        summary: part("kind"),
                        diff: part("diff"),
                    };
                    if log.push(entry).is_none() {
                        return Some(log.finish());
                    }
                }
                continue;
            }
            "approval" => text("title").map(|title| TranscriptItem::Approval {
                title,
                risk: None,
                chosen: None,
            }),
            _ => None,
        };
        if let Some(entry) = entry {
            if log.push(entry).is_none() {
                break;
            }
        }
    }
    Some(log.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codex_read_accepts_only_the_requested_thread_and_turn_and_uses_explicit_summary() {
        let response = json!({"thread":{"id":"thread","turns":[
            {"id":"wrong","items":[{"type":"agentMessage","text":"outside turn"}]},
            {"id":"turn","items":[{"type":"reasoning","summary":["summary"],"content":["private reasoning"]},
                {"type":"commandExecution","command":"git status","aggregatedOutput":"stdout"},
                {"type":"agentMessage","text":"answer"}]}
        ]}});
        assert!(parse(&response, "other", "turn").is_none());
        let turn = parse(&response, "thread", "turn").unwrap();
        assert_eq!(turn.items.len(), 3);
        let wire = serde_json::to_string(&turn).unwrap();
        assert!(wire.contains("summary") && wire.contains("stdout"));
        assert!(!wire.contains("private reasoning") && !wire.contains("outside turn"));
    }
}
