use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::redaction::{redact_json_map, redact_sensitive_text, strip_bidi_overrides};
use crate::runtime::{ApprovalChoice, ApprovalRiskClass};

pub const TRANSCRIPT_ITEMS: usize = 500;
pub const TRANSCRIPT_BYTES: usize = 2 * 1024 * 1024;
const FIELD_BYTES: usize = 64 * 1024;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnTranscriptQuery {
    pub op_id: Option<String>,
    pub seat_id: Option<String>,
    pub harness_session_id: Option<String>,
    pub turn_id: Option<String>,
}

pub fn is_native_session_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptSource {
    Codex,
    ClaudeCode,
    Acp,
    App,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnTranscript {
    pub items: Vec<TranscriptItem>,
    pub source: TranscriptSource,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachment_names: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TranscriptItem {
    User {
        text: String,
    },
    AgentMessage {
        text: String,
    },
    ReasoningSummary {
        text: String,
    },
    ToolCall {
        name: String,
        input: Option<String>,
        output: Option<String>,
    },
    FileChange {
        path: Option<String>,
        summary: Option<String>,
        diff: Option<String>,
    },
    Approval {
        title: String,
        risk: Option<ApprovalRiskClass>,
        chosen: Option<ApprovalChoice>,
    },
}

pub fn transcript_value(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(text) => Some(text.clone()),
        Value::Object(map) => serde_json::to_string(&redact_json_map(map)).ok(),
        Value::Array(_) => {
            // The established map redactor also walks arrays and their nested keys.
            let wrapped = serde_json::Map::from_iter([("content".into(), value.clone())]);
            serde_json::to_string(redact_json_map(&wrapped).get("content")?).ok()
        }
        other => Some(other.to_string()),
    }
}

pub struct TranscriptBuilder {
    transcript: TurnTranscript,
    wire_bytes: usize,
}

impl TranscriptBuilder {
    pub fn new(source: TranscriptSource) -> Self {
        Self {
            transcript: TurnTranscript {
                items: Vec::new(),
                source,
                truncated: false,
                attachment_names: Vec::new(),
            },
            wire_bytes: 256,
        }
    }

    pub fn note_truncated(&mut self) {
        self.transcript.truncated = true;
    }

    pub fn push(&mut self, mut item: TranscriptItem) -> Option<usize> {
        item.redact(&mut self.transcript.truncated);
        let size = serde_json::to_vec(&item).ok()?.len() + 1;
        if self.transcript.items.len() == TRANSCRIPT_ITEMS
            || self.wire_bytes + size > TRANSCRIPT_BYTES
        {
            self.note_truncated();
            return None;
        }
        self.wire_bytes += size;
        let index = self.transcript.items.len();
        self.transcript.items.push(item);
        Some(index)
    }

    pub fn tool_output(&mut self, index: usize, mut text: String) {
        redact_field(&mut text, &mut self.transcript.truncated);
        let Some(TranscriptItem::ToolCall { output, .. }) = self.transcript.items.get_mut(index)
        else {
            return;
        };
        let mut next = output.clone().unwrap_or_default();
        if !next.is_empty() {
            next.push('\n');
        }
        next.push_str(&text);
        redact_field(&mut next, &mut self.transcript.truncated);
        let len = |text: &str| serde_json::to_vec(text).map_or(0, |bytes| bytes.len());
        let old = output.as_deref().map_or(4, len);
        let size = self
            .wire_bytes
            .saturating_sub(old)
            .saturating_add(len(&next));
        if size > TRANSCRIPT_BYTES {
            self.note_truncated();
            return;
        }
        self.wire_bytes = size;
        *output = Some(next);
    }

    pub fn finish(self) -> TurnTranscript {
        self.transcript
    }
}

impl TranscriptItem {
    fn redact(&mut self, truncated: &mut bool) {
        let optional = |field: &mut Option<String>, truncated: &mut bool| {
            if let Some(text) = field {
                redact_field(text, truncated);
            }
        };
        match self {
            Self::User { text }
            | Self::AgentMessage { text }
            | Self::ReasoningSummary { text }
            | Self::Approval { title: text, .. } => redact_field(text, truncated),
            Self::ToolCall {
                name,
                input,
                output,
            } => {
                redact_field(name, truncated);
                optional(input, truncated);
                optional(output, truncated);
            }
            Self::FileChange {
                path,
                summary,
                diff,
            } => {
                optional(path, truncated);
                optional(summary, truncated);
                optional(diff, truncated);
            }
        }
    }
}

fn redact_field(field: &mut String, truncated: &mut bool) {
    let mut text = redact_sensitive_text(&strip_bidi_overrides(field));
    if text.len() > FIELD_BYTES {
        let mut end = FIELD_BYTES;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        *truncated = true;
    }
    *field = text;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transcript_transparently_caps_fields_items_and_wire_bytes() {
        let mut bounded = TranscriptBuilder::new(TranscriptSource::App);
        assert!(bounded
            .push(TranscriptItem::User {
                text: "x".repeat(FIELD_BYTES + 1)
            })
            .is_some());
        while bounded
            .push(TranscriptItem::AgentMessage {
                text: "\\\"".repeat(FIELD_BYTES / 2),
            })
            .is_some()
        {}
        let result = bounded.finish();
        assert!(result.truncated);
        assert!(serde_json::to_vec(&result).unwrap().len() <= TRANSCRIPT_BYTES);
        let mut items = TranscriptBuilder::new(TranscriptSource::App);
        for _ in 0..TRANSCRIPT_ITEMS {
            assert!(items
                .push(TranscriptItem::User {
                    text: "ghp_private".into()
                })
                .is_some());
        }
        assert!(items
            .push(TranscriptItem::User {
                text: "overflow".into()
            })
            .is_none());
        let result = items.finish();
        assert_eq!(result.items.len(), TRANSCRIPT_ITEMS);
        assert!(result.truncated);
        assert!(!serde_json::to_string(&result)
            .unwrap()
            .contains("ghp_private"));
    }
}
