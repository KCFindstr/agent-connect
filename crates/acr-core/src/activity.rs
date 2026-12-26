use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::ids::{ProjectId, SeatId};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    TurnStarted,
    TurnCompleted,
    AgentWakeStarted,
    AgentWakeWaiting,
    ScheduledWakeStarted,
    ScheduledWakeSkipped,
    SeatNotice,
    ApprovalRequested,
    ApprovalResolved,
    SubagentSpawned,
    SubagentFinished,
    WhiteboardUpdated,
    TreatGiven,
    ArcadeRecord,
    BuildEdited,
    RoomSpoke,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    pub id: String,
    pub kind: ActivityKind,
    pub created_at: DateTime<Utc>,
    pub project_id: Option<ProjectId>,
    pub seat_id: Option<SeatId>,
    pub title: String,
    pub detail: Option<String>,
}
