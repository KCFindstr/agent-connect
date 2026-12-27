//! Vendor-independent turn correlation. Driver adapters translate wire events, the daemon
//! commits accepted transitions, and neither must infer ownership from display text.

use acr_core::runtime::{SessionFence, ThreadScope};

use crate::protocol::{DriverEvent, EventOrigin, FencedDriverEvent};

impl FencedDriverEvent {
    /// Native session ids can be bound or rotated during the same connection.
    pub fn belongs_to(&self, fence: &SessionFence) -> bool {
        self.fence.daemon_epoch == fence.daemon_epoch
            && self.fence.conn_gen == fence.conn_gen
            && self.fence.connection_id == fence.connection_id
            && self.fence.seat_id == fence.seat_id
    }

    /// An approval can precede the first chat frame. A child approval routed through
    /// the lead control channel must not open a lead wake.
    pub fn lead_wake_request(&self) -> Option<&str> {
        if self.origin != EventOrigin::AutonomousWake || self.thread_scope != ThreadScope::Lead {
            return None;
        }
        match &self.event {
            DriverEvent::ApprovalRequested { payload } if payload.child_id.is_none() => {
                payload.turn_id.as_deref()
            }
            DriverEvent::UserInputRequested { payload } if payload.child_id.is_none() => {
                payload.turn_id.as_deref()
            }
            _ => None,
        }
        .map(str::trim)
        .filter(|id| !id.is_empty())
    }
}

impl DriverEvent {
    /// Exactly the events consumed by ChatCapture, on either the control or display lanes.
    pub fn chat_turn_id(&self) -> Option<&str> {
        match self {
            Self::AssistantDelta { turn_id, .. }
            | Self::AssistantSnapshot { turn_id, .. }
            | Self::Thinking { turn_id, .. }
            | Self::TurnActivity { turn_id, .. }
            | Self::TaskSummary { turn_id, .. }
            | Self::ChildPrompt { turn_id, .. }
            | Self::ToolStarted { turn_id, .. }
            | Self::ToolCompleted { turn_id, .. }
            | Self::DiffUpdated { turn_id, .. }
            | Self::FileEdited { turn_id, .. }
            | Self::PlanUpdated { turn_id, .. } => Some(turn_id),
            _ => None,
        }
    }

    /// Turn-scoped output which must not overtake the request's acknowledgement.
    /// InterruptSettled belongs to the interrupt RPC, not to this output stream.
    pub(crate) fn output_turn_id(&self) -> Option<&str> {
        match self {
            Self::TurnAcknowledged { turn_id, .. }
            | Self::TurnStarted { turn_id }
            | Self::TurnModelReported { turn_id, .. }
            | Self::TurnTerminal { turn_id, .. }
            | Self::TaskListUpdated { turn_id, .. }
            | Self::CheckpointRecorded { turn_id } => Some(turn_id),
            Self::ApprovalRequested { payload } => payload.turn_id.as_deref(),
            Self::UserInputRequested { payload } => payload.turn_id.as_deref(),
            Self::UsageReported { sample } => Some(&sample.harness_turn_id),
            _ => self.chat_turn_id(),
        }
    }
}

pub fn thread_scope_matches(expected: &ThreadScope, actual: &ThreadScope) -> bool {
    match (expected, actual) {
        (ThreadScope::Lead, ThreadScope::Lead) => true,
        (
            ThreadScope::Child {
                child_id: a,
                native_thread_id: na,
            },
            ThreadScope::Child {
                child_id: b,
                native_thread_id: nb,
            },
        ) => a == b && !matches!((na,nb), (Some(x),Some(y)) if x != y),
        _ => false,
    }
}

/// Admission to one managed operation. A queued ACK binds identity without starting
/// the execution clock. A steer already knows its target before the first ACK.
pub struct ManagedTurn<'a> {
    target: &'a ThreadScope,
    request: &'a str,
    bound: Option<String>,
}

impl<'a> ManagedTurn<'a> {
    pub fn new(target: &'a ThreadScope, request: &'a str, expected: Option<String>) -> Self {
        Self {
            target,
            request,
            bound: expected,
        }
    }

    pub fn id(&self) -> Option<&str> {
        self.bound.as_deref()
    }

    pub fn owns(&self, scope: &ThreadScope, origin: EventOrigin, id: &str) -> bool {
        origin == EventOrigin::LiveTurn
            && thread_scope_matches(self.target, scope)
            && self.id() == Some(id)
    }

    /// Returns whether this control event admits the operation. A second observation
    /// can confirm the same binding but cannot redirect a live operation to another turn.
    pub fn admit(&mut self, scope: &ThreadScope, origin: EventOrigin, event: &DriverEvent) -> bool {
        match event {
            DriverEvent::TurnAcknowledged {
                client_request_id,
                turn_id,
                ..
            } => {
                if origin != EventOrigin::LiveTurn || !thread_scope_matches(self.target, scope) {
                    return false;
                }
                let matches = match client_request_id {
                    Some(request) => request == self.request,
                    None => self.id() == Some(turn_id.as_str()),
                };
                if !matches || self.id().is_some_and(|bound| bound != turn_id) {
                    return false;
                }
                self.bound.get_or_insert_with(|| turn_id.clone());
                true
            }
            DriverEvent::TurnStarted { turn_id } => self.owns(scope, origin, turn_id),
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use EventOrigin::{AutonomousWake, HistoryReplay, LiveTurn};
    use ThreadScope::Lead;

    fn ack(request: Option<&str>, id: &str) -> DriverEvent {
        DriverEvent::TurnAcknowledged {
            client_request_id: request.map(str::to_owned),
            turn_id: id.into(),
            queued: true,
        }
    }

    #[test]
    fn connection_owns_events_across_native_session_rotation_only() {
        let mut expected = SessionFence {
            seat_id: "seat".into(),
            connection_id: "conn".into(),
            conn_gen: 2,
            daemon_epoch: 1,
            harness_session_id: Some("old".into()),
        };
        let ev = FencedDriverEvent {
            fence: expected.clone(),
            thread_scope: Lead,
            origin: LiveTurn,
            emitted_at: chrono::Utc::now(),
            event: ack(Some("r"), "t"),
        };
        expected.harness_session_id = Some("new".into());
        assert!(ev.belongs_to(&expected));
        for other in [
            SessionFence {
                daemon_epoch: 2,
                ..expected.clone()
            },
            SessionFence {
                conn_gen: 3,
                ..expected.clone()
            },
            SessionFence {
                seat_id: "other".into(),
                ..expected.clone()
            },
            SessionFence {
                connection_id: "reconnected".into(),
                ..expected.clone()
            },
        ] {
            assert!(!ev.belongs_to(&other));
        }
    }

    #[test]
    fn queued_ack_binds_only_the_expected_request_and_cannot_rebind() {
        let mut turn = ManagedTurn::new(&Lead, "request", None);
        let start = DriverEvent::TurnStarted {
            turn_id: "t".into(),
        };
        assert!(!turn.admit(&Lead, LiveTurn, &start));
        assert!(!turn.admit(&Lead, LiveTurn, &ack(None, "t")));
        assert!(!turn.admit(&Lead, LiveTurn, &ack(Some("old"), "t")));
        assert!(!turn.admit(&Lead, HistoryReplay, &ack(Some("request"), "t")));
        assert_eq!(turn.id(), None);
        assert!(turn.admit(&Lead, LiveTurn, &ack(Some("request"), "t")));
        assert!(!turn.admit(&Lead, LiveTurn, &ack(Some("request"), "later")));
        assert!(turn.admit(&Lead, LiveTurn, &start));
        assert!(!turn.owns(&Lead, AutonomousWake, "t"));
        assert!(turn.owns(&Lead, LiveTurn, "t"));
    }

    #[test]
    fn steer_accepts_a_matching_anonymous_ack_but_not_another_child() {
        let child = |native: Option<&str>| ThreadScope::Child {
            child_id: "c".into(),
            native_thread_id: native.map(str::to_owned),
        };
        let target = child(Some("native"));
        let mut turn = ManagedTurn::new(&target, "request", Some("t".into()));
        assert!(!turn.admit(&Lead, LiveTurn, &ack(None, "t")));
        assert!(!turn.admit(&child(Some("other")), LiveTurn, &ack(None, "t")));
        assert!(!turn.admit(&target, LiveTurn, &ack(None, "other")));
        assert!(turn.admit(&child(None), LiveTurn, &ack(None, "t")));
        assert!(turn.owns(&target, LiveTurn, "t"));
    }
}
