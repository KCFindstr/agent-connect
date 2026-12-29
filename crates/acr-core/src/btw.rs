use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::ids::{DaemonEpoch, SeatId};
use crate::policy::{ArtifactMention, FileMention};
use crate::redaction::{redact_sensitive_text, strip_bidi_overrides};

const MAX_BTW_TITLE_CHARS: usize = 80;

fn is_false(v: &bool) -> bool {
    !*v
}

/// Lifecycle phase of a `/btw` side chat.
/// `Ended` is emitted only when the user explicitly closes the side chat or its seat/project ends.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BtwPhase {
    Starting,
    Streaming,
    Completed,
    Cancelled,
    Failed,
    /// Side chat was closed by the user (or its agent/project was removed) and is gone everywhere.
    Ended,
}

/// Summary of an open `/btw` side chat. Persists until closed by the user (including across restarts).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BtwSummary {
    pub btw_id: String,
    pub seat_id: SeatId,
    /// The first question, shortened; empty when it had only attachments.
    pub title: String,
    /// Phase of the newest question (never `Ended`).
    pub phase: BtwPhase,
    /// How many questions were asked, which is also the number of the newest one.
    pub turn: u32,
    pub forked_from_session: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Full open `/btw` side chat with every question (`kind: "user"`) and answer, oldest first.
#[cfg(feature = "sqlite")]
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BtwChat {
    #[serde(flatten)]
    pub summary: BtwSummary,
    pub entries: Vec<crate::sqlite::chat::ChatEntry>,
    /// Why the newest question failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Request to start a `/btw` side chat (`create: true` or no `btw_id`) or ask a follow-up in an
/// existing one (`btw_id`).
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BtwStartRequest {
    pub prompt: String,
    /// With `create: true`, the id the new side chat gets (`btw-` plus a UUID).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub btw_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub create: bool,
    /// Follow-ups only: replaces the newest question when it failed or was stopped.
    #[serde(default, skip_serializing_if = "is_false")]
    pub replace_newest: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachment_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<FileMention>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifact_mentions: Vec<ArtifactMention>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_daemon_epoch: Option<DaemonEpoch>,
}

/// Immediate acknowledgment returned when a `/btw` side question starts.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BtwStartResult {
    pub btw_id: String,
    pub seat_id: SeatId,
    pub forked_from_session: bool,
    /// Which question of the side chat this is, counted from 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<u32>,
}

/// Result returned when cancelling an active `/btw` side question.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BtwCancelResult {
    pub cancelled: bool,
}

/// Validates a client-supplied `btw_id` used with `create: true`: must be `btw-` followed by a
/// standard hyphenated (36-char) or simple hex (32-char) UUID.
pub fn is_valid_client_btw_id(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix("btw-") else {
        return false;
    };
    if rest.len() != 36 && rest.len() != 32 {
        return false;
    }
    if !rest.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return false;
    }
    Uuid::parse_str(rest).is_ok()
}

/// Derives the shortened single-line title of a `/btw` side chat from the user's raw prompt text.
/// Returns an empty string when the prompt has only whitespace (e.g. attachment-only questions).
pub fn btw_title_from_prompt(raw_prompt: &str) -> String {
    let cleaned = redact_sensitive_text(&strip_bidi_overrides(raw_prompt));
    let single_line = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if single_line.is_empty() {
        return String::new();
    }
    let count = single_line.chars().count();
    if count <= MAX_BTW_TITLE_CHARS {
        return single_line;
    }
    let prefix: String = single_line
        .chars()
        .take(MAX_BTW_TITLE_CHARS.saturating_sub(1))
        .collect();
    format!("{prefix}…")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn btw_wire_types_serialize_camel_case_and_snake_case_phases() {
        let start = BtwStartResult {
            btw_id: "btw-1".into(),
            seat_id: "seat-1".into(),
            forked_from_session: true,
            turn: Some(1),
        };
        assert_eq!(
            serde_json::to_value(&start).unwrap(),
            serde_json::json!({
                "btwId": "btw-1",
                "seatId": "seat-1",
                "forkedFromSession": true,
                "turn": 1,
            })
        );
        assert_eq!(
            serde_json::to_value(BtwCancelResult { cancelled: true }).unwrap(),
            serde_json::json!({ "cancelled": true })
        );
        for (phase, wire) in [
            (BtwPhase::Starting, "starting"),
            (BtwPhase::Streaming, "streaming"),
            (BtwPhase::Completed, "completed"),
            (BtwPhase::Cancelled, "cancelled"),
            (BtwPhase::Failed, "failed"),
            (BtwPhase::Ended, "ended"),
        ] {
            assert_eq!(serde_json::to_value(phase).unwrap(), wire);
        }

        let req: BtwStartRequest = serde_json::from_value(serde_json::json!({
            "prompt": "explain this artifact",
            "btwId": "btw-550e8400-e29b-41d4-a716-446655440000",
            "create": true,
            "replaceNewest": false,
            "attachmentIds": ["att-1"],
            "mentions": [{ "path": "src/lib.rs" }],
            "artifactMentions": [{ "artifactId": "art-1" }],
            "expectedDaemonEpoch": 7
        }))
        .unwrap();
        assert!(req.create);
        assert!(!req.replace_newest);
        assert_eq!(req.artifact_mentions.len(), 1);
        assert_eq!(req.artifact_mentions[0].artifact_id, "art-1");
        assert_eq!(req.expected_daemon_epoch, Some(7));

        let ts = DateTime::parse_from_rfc3339("2026-12-28T10:00:00Z")
            .unwrap()
            .to_utc();
        let summary = BtwSummary {
            btw_id: "btw-550e8400-e29b-41d4-a716-446655440000".into(),
            seat_id: "seat-1".into(),
            title: "Explain this".into(),
            phase: BtwPhase::Completed,
            turn: 2,
            forked_from_session: true,
            created_at: ts,
            updated_at: ts,
        };
        assert_eq!(
            serde_json::to_value(&summary).unwrap(),
            serde_json::json!({
                "btwId": "btw-550e8400-e29b-41d4-a716-446655440000",
                "seatId": "seat-1",
                "title": "Explain this",
                "phase": "completed",
                "turn": 2,
                "forkedFromSession": true,
                "createdAt": "2026-12-28T10:00:00Z",
                "updatedAt": "2026-12-28T10:00:00Z",
            })
        );
    }

    #[test]
    fn client_btw_id_validation_and_title_shortening() {
        assert!(is_valid_client_btw_id(
            "btw-550e8400-e29b-41d4-a716-446655440000"
        ));
        assert!(is_valid_client_btw_id(
            "btw-550e8400e29b41d4a716446655440000"
        ));
        for bad in [
            "",
            "btw-",
            "btw-not-a-uuid",
            "550e8400-e29b-41d4-a716-446655440000",
            "btw-{550e8400-e29b-41d4-a716-446655440000}",
            "btw-urn:uuid:550e8400-e29b-41d4-a716-446655440000",
            "btw-../550e8400-e29b-41d4-a716-446655440000",
        ] {
            assert!(!is_valid_client_btw_id(bad), "expected reject for `{bad}`");
        }

        assert_eq!(btw_title_from_prompt("   \n\t  "), "");
        assert_eq!(btw_title_from_prompt("  Hello \n  world  "), "Hello world");
        let long = "a".repeat(100);
        let shortened = btw_title_from_prompt(&long);
        assert_eq!(shortened.chars().count(), MAX_BTW_TITLE_CHARS);
        assert!(shortened.ends_with('…'));
    }
}
