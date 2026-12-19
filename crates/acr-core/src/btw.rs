use serde::{Deserialize, Serialize};

use crate::ids::SeatId;

/// Lifecycle phase of an ephemeral read-only `/btw` side question.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BtwPhase {
    Starting,
    Streaming,
    Completed,
    Cancelled,
    Failed,
}

/// Immediate acknowledgment returned when an ephemeral `/btw` side question starts.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BtwStartResult {
    pub btw_id: String,
    pub seat_id: SeatId,
    pub forked_from_session: bool,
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
        };
        assert_eq!(
            serde_json::to_value(&start).unwrap(),
            serde_json::json!({
                "btwId": "btw-1",
                "seatId": "seat-1",
                "forkedFromSession": true,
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
        ] {
            assert_eq!(serde_json::to_value(phase).unwrap(), wire);
        }
    }
}
