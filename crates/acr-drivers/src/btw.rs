//! Ephemeral read-only `/btw` side-question driver request & event types.

use acr_core::domain::TrustProfile;
use acr_core::ids::SeatId;

/// Driver-level request for a single-turn, read-only ephemeral `/btw` side question.
#[derive(Debug, Clone)]
pub struct BtwDriverRequest {
    pub btw_id: String,
    pub seat_id: SeatId,
    pub prompt: String,
    pub canonical_cwd: String,
    pub model_slug: String,
    pub effort: Option<String>,
    pub trust_profile: TrustProfile,
    pub source_session_id: Option<String>,
    pub claude_resume_at: Option<String>,
    pub port_base: u16,
}

impl BtwDriverRequest {
    /// Private to this fork's normalizer. Never admitted to the live seat event bus.
    pub(crate) fn display_fence(
        &self,
        session_id: Option<String>,
    ) -> acr_core::runtime::SessionFence {
        acr_core::runtime::SessionFence {
            connection_id: self.btw_id.clone(),
            seat_id: self.seat_id.clone(),
            daemon_epoch: 0,
            conn_gen: 0,
            harness_session_id: session_id,
        }
    }
}

/// Incremental driver events emitted while an ephemeral `/btw` side question runs.
#[derive(Debug, Clone, PartialEq)]
pub enum BtwDriverEvent {
    /// Emitted once the ephemeral session is bound (reporting whether native fork succeeded).
    Started {
        forked_from_session: bool,
    },
    /// Lead-thread display event from the same normalizer as a regular conversation.
    Chat(Box<crate::protocol::DriverEvent>),
    Completed,
}

impl BtwDriverEvent {
    /// Keep the fork display-only: never forward controls, approvals, child or runtime events.
    pub(crate) fn from_display(frame: crate::protocol::FencedDriverEvent) -> Option<Self> {
        use crate::protocol::DriverEvent;
        if frame.thread_scope != acr_core::runtime::ThreadScope::Lead {
            return None;
        }
        match frame.event {
            DriverEvent::AssistantDelta { .. }
            | DriverEvent::AssistantSnapshot { .. }
            | DriverEvent::Thinking { .. }
            | DriverEvent::ToolStarted { .. }
            | DriverEvent::ToolCompleted { .. } => Some(Self::Chat(Box::new(frame.event))),
            _ => None,
        }
    }
}

/// Concise user-turn framing for `/btw` side questions. Placed in the user prompt rather than
/// mutating system prompts so prompt caches stay intact across forked sessions.
pub fn format_btw_prompt(question: &str) -> String {
    let trimmed = question.trim();
    format!(
        "[Side question (/btw): read-only ephemeral fork]\n\
         Answer this quick side question directly and concisely. \
         You may inspect files read-only if needed, but do NOT modify files, run commands, or alter workspace state.\n\n\
         {trimmed}"
    )
}
