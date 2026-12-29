use serde::{Deserialize, Serialize};

use crate::ids::{DaemonEpoch, SeatId};
use crate::policy::{ArtifactMention, FileMention};

/// Lifecycle phase of an ephemeral read-only `/btw` side question.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BtwPhase {
    Starting,
    Streaming,
    Completed,
    Cancelled,
    Failed,
    /// Side chat was closed or expired after idle timeout and accepts no more follow-ups.
    Ended,
}

/// Request to start a `/btw` side chat or ask a follow-up in an existing one (`btw_id`).
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BtwStartRequest {
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub btw_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachment_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<FileMention>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifact_mentions: Vec<ArtifactMention>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_daemon_epoch: Option<DaemonEpoch>,
}

/// Immediate acknowledgment returned when an ephemeral `/btw` side question starts.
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
            "btwId": "btw-1",
            "attachmentIds": ["att-1"],
            "mentions": [{ "path": "src/lib.rs" }],
            "artifactMentions": [{ "artifactId": "art-1" }],
            "expectedDaemonEpoch": 7
        }))
        .unwrap();
        assert_eq!(req.artifact_mentions.len(), 1);
        assert_eq!(req.artifact_mentions[0].artifact_id, "art-1");
        assert_eq!(req.expected_daemon_epoch, Some(7));
    }
}
