//! Live daemon broadcast events pushed to Tauri desktop (`agc://event`) and Companion WS.

use agc_core::ids::{ApprovalId, DaemonEpoch, ProjectId, SeatId};
use agc_core::runtime::DerivedAnimationState;
use serde::{Deserialize, Serialize};

/// Real-time event envelope emitted whenever authoritative daemon state changes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DaemonEvent {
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
