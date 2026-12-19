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

/// Incremental driver events emitted while an ephemeral `/btw` side question runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BtwDriverEvent {
    /// Emitted once the ephemeral session is bound (reporting whether native fork succeeded).
    Started { forked_from_session: bool },
    /// Streaming assistant text chunk.
    Delta { text: String },
    /// Human-readable label for a read-only inspection tool call (e.g. `Read src/config.ts`).
    ToolActivity { label: String },
    /// Final authoritative text (optional if already delivered via deltas).
    Completed { final_text: Option<String> },
}

/// Concise user-turn framing for `/btw` side questions. Placed in the user prompt rather than
/// mutating system prompts so prompt caches stay intact across forked sessions.
pub fn format_btw_prompt(question: &str) -> String {
    let trimmed = question.trim();
    format!(
        "[Side question (/btw) — read-only ephemeral fork]\n\
         Answer this quick side question directly and concisely. \
         You may inspect files read-only if needed, but do NOT modify files, run commands, or alter workspace state.\n\n\
         {trimmed}"
    )
}
