//! Live daemon broadcast events pushed to Tauri desktop (`acr://event`) and Companion WS.

use acr_core::ids::{ApprovalId, DaemonEpoch, ProjectId, SeatId};
use acr_core::runtime::DerivedAnimationState;
use serde::{Deserialize, Serialize};

/// Real-time event envelope emitted whenever authoritative daemon state changes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DaemonEvent {
    ActivityLogged {
        entry: acr_core::activity::ActivityEntry,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        daemon_epoch: Option<DaemonEpoch>,
    },
    CampusUpdated {
        daemon_epoch: DaemonEpoch,
        reason: String,
    },
    SeatRuntimeUpdated {
        seat_id: SeatId,
        derived_animation: DerivedAnimationState,
    },
    SeatSpeechBubble {
        seat_id: SeatId,
        text: String,
        emotion: Option<String>,
    },
    SeatEmote {
        seat_id: SeatId,
        emote: String,
    },
    SeatMoveRequested {
        seat_id: SeatId,
        target: String,
    },
    ApprovalRequested {
        approval_id: ApprovalId,
        seat_id: SeatId,
        title: String,
    },
    ApprovalResolved {
        approval_id: ApprovalId,
        seat_id: SeatId,
    },
    WhiteboardUpdated {
        project_id: ProjectId,
    },
    LedgerUpdated {
        ledger: String,
    },
    DaemonDraining,
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_core::activity::{ActivityEntry, ActivityKind};

    fn sample_entry() -> ActivityEntry {
        ActivityEntry {
            id: "act-1".into(),
            kind: ActivityKind::BuildEdited,
            created_at: serde_json::from_str("\"2026-12-01T12:00:00Z\"").unwrap(),
            project_id: Some("proj-1".into()),
            seat_id: Some("seat-1".into()),
            title: "Applied campus layout edit".into(),
            detail: None,
        }
    }

    #[test]
    fn activity_logged_serializes_optional_daemon_epoch() {
        let with_epoch = DaemonEvent::ActivityLogged {
            entry: sample_entry(),
            daemon_epoch: Some(7),
        };
        let encoded = serde_json::to_value(&with_epoch).unwrap();
        assert_eq!(encoded["kind"], "activity_logged");
        assert_eq!(encoded["daemonEpoch"], 7);

        let without_epoch = DaemonEvent::ActivityLogged {
            entry: sample_entry(),
            daemon_epoch: None,
        };
        let encoded_none = serde_json::to_value(&without_epoch).unwrap();
        assert!(encoded_none.get("daemonEpoch").is_none());

        let decoded: DaemonEvent = serde_json::from_value(encoded_none).unwrap();
        match decoded {
            DaemonEvent::ActivityLogged { daemon_epoch, .. } => assert_eq!(daemon_epoch, None),
            other => panic!("unexpected variant: {other:?}"),
        }
    }
}
