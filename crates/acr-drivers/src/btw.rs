//! Ephemeral read-only `/btw` side-question driver request, session, & event types.

use std::time::Duration;

use acr_core::domain::TrustProfile;
use acr_core::ids::SeatId;
use async_trait::async_trait;
use tokio::sync::{mpsc, watch};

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
    pub fn into_open_and_turn(self, turn_timeout: Duration) -> (BtwSessionOpenRequest, BtwTurnRequest) {
        let turn_key = self.btw_id.clone();
        let prompt = self.prompt;
        let open = BtwSessionOpenRequest {
            btw_id: self.btw_id,
            seat_id: self.seat_id,
            canonical_cwd: self.canonical_cwd,
            model_slug: self.model_slug,
            effort: self.effort,
            trust_profile: self.trust_profile,
            source_session_id: self.source_session_id,
            claude_resume_at: self.claude_resume_at,
            port_base: self.port_base,
            turn_timeout,
        };
        let turn = BtwTurnRequest {
            turn_key,
            turn_number: 1,
            prompt,
            attachments: Vec::new(),
            mentions: Vec::new(),
        };
        (open, turn)
    }
}

/// Configuration for opening a kept-alive, read-only `/btw` side-chat fork session.
#[derive(Debug, Clone)]
pub struct BtwSessionOpenRequest {
    pub btw_id: String,
    pub seat_id: SeatId,
    pub canonical_cwd: String,
    pub model_slug: String,
    pub effort: Option<String>,
    pub trust_profile: TrustProfile,
    pub source_session_id: Option<String>,
    pub claude_resume_at: Option<String>,
    pub port_base: u16,
    pub turn_timeout: Duration,
}

impl BtwSessionOpenRequest {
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

    /// Converts session-level configuration into a compatibility `BtwDriverRequest` (empty prompt).
    pub(crate) fn as_compat_request(&self, prompt: String) -> BtwDriverRequest {
        BtwDriverRequest {
            btw_id: self.btw_id.clone(),
            seat_id: self.seat_id.clone(),
            prompt,
            canonical_cwd: self.canonical_cwd.clone(),
            model_slug: self.model_slug.clone(),
            effort: self.effort.clone(),
            trust_profile: self.trust_profile,
            source_session_id: self.source_session_id.clone(),
            claude_resume_at: self.claude_resume_at.clone(),
            port_base: self.port_base,
        }
    }
}

/// One question turn sent into an already-open `/btw` read-only fork session.
#[derive(Debug, Clone)]
pub struct BtwTurnRequest {
    /// Unique key for this turn (`btw_id` for turn 1, `format!("{btw_id}-t{n}")` for follow-ups).
    pub turn_key: String,
    pub turn_number: u32,
    pub prompt: String,
    pub attachments: Vec<crate::PromptFile>,
    pub mentions: Vec<acr_core::policy::FileMention>,
}

/// Kept-alive, strictly read-only ephemeral `/btw` fork session supporting multi-turn follow-ups.
#[async_trait]
pub trait BtwSession: Send + Sync {
    /// Whether the fork branched from the parent conversation (`true`) or started fresh (`false`).
    fn forked_from_session(&self) -> bool;

    /// Returns true once the underlying fork transport has terminated and can no longer accept
    /// follow-up questions.
    fn is_closed(&self) -> bool {
        false
    }

    /// Runs one read-only question turn on this fork. Cancelling `cancel` stops ONLY the running
    /// turn so the fork stays alive for follow-up questions (unless the underlying process died).
    async fn ask(
        &self,
        turn: BtwTurnRequest,
        events: mpsc::Sender<BtwDriverEvent>,
        cancel: watch::Receiver<bool>,
    ) -> crate::protocol::DriverResult<()>;

    /// Permanently tears down the fork process and cleans up any temporary session state.
    async fn close(&self);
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

/// Formats one `/btw` turn prompt: turn 1 carries the read-only framing, follow-ups pass the
/// question text directly since the fork already carries turn 1's framing and hard CLI restrictions.
pub fn format_btw_turn_prompt(turn_number: u32, question: &str) -> String {
    if turn_number <= 1 {
        format_btw_prompt(question)
    } else {
        question.trim().to_owned()
    }
}
