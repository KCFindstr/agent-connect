//! Durable multi-session read-only `/btw` side-chat runner.
//!
//! Runs completely out-of-band from the seat's main turn slot without acquiring a
//! `WorkspaceWriterLease` or writing to `operations` / main `chat_entries`:
//! - Persists open side chats, their entries, and attachment pins in SQLite (`btw_chats`,
//!   `btw_entries`, `btw_attachments`) ONLY at question start and turn end (never during streaming).
//! - One seat may hold multiple concurrent side chats that answer independently; only a follow-up
//!   to the same side chat while it is actively answering is rejected with `Conflict`.
//! - Only `close_btw` or seat retirement ends a side chat (deletes its
//!   rows and emits `BtwPhase::Ended`). Idle timeout, CLI exit, session reset/rewind, trust or
//!   directory change, and app shutdown only close the fork process while keeping the side chat
//!   persisted (reopening a fresh fork lazily with prior Q&A background on the next follow-up).

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use acr_core::btw::{
    btw_title_from_prompt, is_valid_client_btw_id, BtwCancelResult, BtwChat, BtwPhase,
    BtwStartRequest, BtwStartResult, BtwSummary,
};
use acr_core::domain::{HarnessKind, SeatInstance};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{DaemonEpoch, ProjectId, SeatId};
use acr_core::policy::Principal;
use acr_core::sqlite::btw::{FinishBtwTurnRecord, FollowupBtwTurnRecord, NewBtwChatRecord};
use acr_core::sqlite::chat::{
    bounded_chat_text, ChatContent, ChatEntry, ChatMessageRefs, ChatTurnStatus, ChatUserDelivery,
    CHAT_TEXT_BYTES,
};
use acr_core::sqlite::seats::SeatWorkspaceLookup;
use acr_drivers::btw::{BtwDriverEvent, BtwSession, BtwSessionOpenRequest, BtwTurnRequest};
use chrono::Utc;
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

use super::*;

const DEFAULT_BTW_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_BTW_PROMPT_CHARS: usize = 32_768;
/// Byte cap for prior Q&A background injected when lazily reopening a detached `/btw` fork.
const MAX_BTW_REOPEN_HISTORY_BYTES: usize = 16 * 1024;

struct ActiveBtwTurn {
    turn_number: u32,
    cancel_tx: watch::Sender<bool>,
}

struct BtwTurnRuntime {
    turn_counter: u32,
    active_turn: Option<ActiveBtwTurn>,
    idle_timer: Option<tokio::task::JoinHandle<()>>,
    ephemeral_run_keys: Vec<String>,
    /// True when the fork process was torn down without ending the persisted side chat.
    fork_detached: bool,
    /// True ONLY when the side chat was permanently closed/ended (`close_btw` / seat retirement).
    closed: bool,
}

/// Live in-memory view of the newest turn so `read_btw` and `btwMentions` can include
/// in-progress streaming entries without writing to SQLite mid-stream.
struct BtwTurnView {
    turn: u32,
    phase: BtwPhase,
    entries: Vec<ChatEntry>,
    error: Option<String>,
}

pub(super) struct ActiveBtw {
    pub(super) btw_id: String,
    pub(super) seat_id: SeatId,
    pub(super) project_id: ProjectId,
    pub(super) canonical_cwd: String,
    pub(super) daemon_epoch: DaemonEpoch,
    pub(super) turn_timeout: Duration,
    pub(super) attachment_support: acr_core::attachments::AttachmentSupport,
    pub(super) forked_from_session: AtomicBool,
    pub(super) seq_offset: AtomicI64,
    pub(super) driver_session: Arc<dyn BtwSession>,
    turn_done_notify: Arc<Notify>,
    state: Mutex<BtwTurnRuntime>,
    view: std::sync::Mutex<BtwTurnView>,
}

impl ActiveBtw {
    fn forked(&self) -> bool {
        self.forked_from_session.load(Ordering::Acquire)
    }

    /// Records one published update for `turn`; `entries` holds new or changed entries.
    fn record(&self, turn: u32, phase: BtwPhase, entries: &[ChatEntry], error: Option<&String>) {
        let mut view = self.view.lock().unwrap_or_else(|e| e.into_inner());
        if view.turn != turn {
            view.entries.clear();
        }
        view.turn = turn;
        view.phase = phase;
        view.error = error.cloned();
        for entry in entries {
            match view.entries.iter_mut().find(|known| known.id == entry.id) {
                Some(known) => known.clone_from(entry),
                None => view.entries.push(entry.clone()),
            }
        }
    }

    fn snapshot_view(&self) -> (u32, BtwPhase, Vec<ChatEntry>, Option<String>, bool) {
        let view = self.view.lock().unwrap_or_else(|e| e.into_inner());
        (
            view.turn,
            view.phase,
            view.entries.clone(),
            view.error.clone(),
            self.forked(),
        )
    }
}

/// RAII guard serializing concurrent create / follow-up / reopen transitions for a single `btw_id`.
struct BtwOpeningGuard {
    btw_id: String,
    set: Arc<std::sync::Mutex<HashSet<String>>>,
}

impl BtwOpeningGuard {
    fn try_acquire(set: &Arc<std::sync::Mutex<HashSet<String>>>, btw_id: &str) -> CoreResult<Self> {
        let mut guard = set.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.insert(btw_id.to_owned()) {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "A side question is already starting in this side chat",
            ));
        }
        Ok(Self {
            btw_id: btw_id.to_owned(),
            set: Arc::clone(set),
        })
    }
}

impl Drop for BtwOpeningGuard {
    fn drop(&mut self) {
        let mut guard = self.set.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&self.btw_id);
    }
}

pub(crate) fn authorize_btw_resource_scope(
    principal: &Principal,
    project_id: &str,
    seat_id: &str,
) -> CoreResult<()> {
    if let Principal::RemoteDevice { .. } = principal {
        let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(principal);
        if let Some(allowed) = proj_allow {
            if !allowed.iter().any(|p| p == project_id) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "Companion device grant does not include target seat's project",
                ));
            }
        }
        if let Some(allowed) = seat_allow {
            if !allowed.iter().any(|s| s == seat_id) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "Companion device grant does not include target seat",
                ));
            }
        }
    }
    Ok(())
}

fn turn_key_for(btw_id: &str, turn_number: u32) -> String {
    if turn_number == 1 {
        btw_id.to_owned()
    } else {
        format!("{btw_id}-t{turn_number}")
    }
}

/// The files and artifacts a question names, for its chat entry.
fn btw_message_refs(
    mentions: &[acr_core::policy::FileMention],
    artifact_blocks_json: Option<&str>,
) -> ChatMessageRefs {
    let blocks: Vec<acr_core::commands::AttributedContextBlock> = artifact_blocks_json
        .and_then(|json| serde_json::from_str(json).ok())
        .unwrap_or_default();
    ChatMessageRefs::new(mentions, &blocks)
}

#[allow(clippy::too_many_arguments)]
fn build_btw_user_entry(
    btw_id: &str,
    seat: &SeatInstance,
    turn_number: u32,
    seq: i64,
    raw_trimmed_prompt: &str,
    attachments: Vec<acr_core::policy::PromptAttachment>,
    refs: ChatMessageRefs,
    now: chrono::DateTime<Utc>,
) -> ChatEntry {
    let (text, truncated) = bounded_chat_text(raw_trimmed_prompt, CHAT_TEXT_BYTES);
    let turn_id = turn_key_for(btw_id, turn_number);
    ChatEntry {
        id: format!("{btw_id}-t{turn_number}-user"),
        seq,
        seat_id: seat.seat_id.clone(),
        project_id: seat.project_id.clone(),
        thread_key: turn_id.clone(),
        turn_id,
        created_at: now,
        updated_at: now,
        rewound_at: None,
        turn_status: ChatTurnStatus::Streaming,
        truncated,
        attachments,
        content: ChatContent::User {
            text,
            client_request_id: None,
            delivery: Some(ChatUserDelivery::Delivered),
            refs,
        },
    }
}

/// Formats the Q&A text (excluding thinking and tool calls/output) of a `/btw` side chat into a
/// compact text block strictly within `max_bytes` UTF-8 bytes.
///
/// - Drops oldest turns first when exceeding `max_bytes`, prepending an omission notice that
///   states how many earlier turns / bytes were omitted.
/// - When `include_in_progress_note` is true and the newest turn is still running (`Starting` or
///   `Streaming`), explicitly notes that the newest question has not finished answering yet.
pub(crate) fn format_btw_qa_context(
    entries_with_turns: &[(u32, ChatEntry)],
    phase: BtwPhase,
    newest_turn: u32,
    max_bytes: usize,
    exclude_turn: Option<u32>,
    include_in_progress_note: bool,
) -> String {
    if max_bytes == 0 {
        return String::new();
    }

    let mut per_turn: BTreeMap<u32, (Option<String>, Vec<String>)> = BTreeMap::new();
    for (turn, entry) in entries_with_turns {
        if exclude_turn == Some(*turn) {
            continue;
        }
        let slot = per_turn.entry(*turn).or_default();
        match &entry.content {
            ChatContent::User { text, .. } => {
                let mut q = text.trim().to_owned();
                if !entry.attachments.is_empty() {
                    let names = entry
                        .attachments
                        .iter()
                        .map(|a| a.name.as_str())
                        .collect::<Vec<_>>()
                        .join(", ");
                    if q.is_empty() {
                        q = format!("[attachments: {names}]");
                    } else {
                        q.push_str(&format!(" [attachments: {names}]"));
                    }
                }
                if !q.is_empty() {
                    slot.0 = Some(q);
                }
            }
            ChatContent::Assistant { text, .. } => {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    slot.1.push(trimmed.to_owned());
                }
            }
            _ => {
                // Deliberately omit Thinking, ToolCall, Diff, Plan, Status, Activity, etc.
            }
        }
    }

    let in_progress = include_in_progress_note
        && matches!(phase, BtwPhase::Starting | BtwPhase::Streaming)
        && exclude_turn != Some(newest_turn);
    let in_progress_note = if in_progress {
        Some(format!(
            "[Note: The newest question (turn {newest_turn}) is still being answered; its reply may be incomplete.]"
        ))
    } else {
        None
    };

    let mut blocks: Vec<String> = Vec::with_capacity(per_turn.len());
    for (turn, (user_q, answers)) in per_turn {
        let mut lines = Vec::new();
        if let Some(q) = user_q {
            lines.push(format!("User: {q}"));
        }
        let is_newest = turn == newest_turn;
        let combined_answer = answers.join("\n\n");
        if !combined_answer.is_empty() {
            if is_newest && in_progress {
                lines.push(format!("Assistant (in progress): {combined_answer}"));
            } else {
                lines.push(format!("Assistant: {combined_answer}"));
            }
        } else if is_newest && in_progress {
            lines.push("Assistant: (still answering...)".to_owned());
        } else if is_newest && phase == BtwPhase::Cancelled {
            lines.push("Assistant: (stopped before answering)".to_owned());
        } else if is_newest && phase == BtwPhase::Failed {
            lines.push("Assistant: (failed to answer)".to_owned());
        }
        if !lines.is_empty() {
            blocks.push(lines.join("\n"));
        }
    }

    if blocks.is_empty() {
        return in_progress_note
            .map(|note| truncate_utf8_prefix(&note, max_bytes))
            .unwrap_or_default();
    }

    let full_body = blocks.join("\n\n");
    let full = match &in_progress_note {
        Some(note) => format!("{full_body}\n\n{note}"),
        None => full_body.clone(),
    };
    if full.len() <= max_bytes {
        return full;
    }

    let footer = match &in_progress_note {
        Some(note) => format!("\n\n{note}"),
        None => String::new(),
    };

    // Try keeping as many newest complete turns as possible alongside an omission notice.
    let total_turns = blocks.len();
    for drop_count in 1..total_turns {
        let kept = blocks[drop_count..].join("\n\n");
        let omitted_bytes: usize = blocks[..drop_count].iter().map(String::len).sum();
        let header = format!(
            "[Omitted {drop_count} earlier question(s) (~{omitted_bytes} bytes); showing the latest {kept_count} of {total_turns}.]\n\n",
            kept_count = total_turns - drop_count
        );
        if header.len() + kept.len() + footer.len() <= max_bytes {
            return format!("{header}{kept}{footer}");
        }
    }

    // Even the single newest turn alone exceeds `max_bytes`: keep its tail (newest text)
    // alongside an explicit omission header and optional in-progress footer.
    let newest_block = blocks.last().map(String::as_str).unwrap_or("");
    let earlier_turns = total_turns.saturating_sub(1);
    let earlier_bytes: usize = blocks[..earlier_turns].iter().map(String::len).sum();
    let base_header = if earlier_turns > 0 {
        format!(
            "[Omitted {earlier_turns} earlier question(s) and earlier text (~{total} bytes); showing newest tail.]\n",
            total = earlier_bytes + newest_block.len()
        )
    } else {
        format!(
            "[Omitted earlier text from this side chat (~{} bytes); showing newest tail.]\n",
            newest_block.len()
        )
    };

    if base_header.len() + footer.len() >= max_bytes {
        // Extremely tight remaining budget: fit footer (or header) cleanly within `max_bytes`.
        let fallback = if !footer.is_empty() {
            footer.trim_start()
        } else {
            base_header.trim_end()
        };
        return truncate_utf8_prefix(fallback, max_bytes);
    }

    let tail_budget = max_bytes - base_header.len() - footer.len();
    let kept_tail = take_utf8_tail(newest_block, tail_budget);
    let omitted_total = earlier_bytes + newest_block.len().saturating_sub(kept_tail.len());
    let final_header = if earlier_turns > 0 {
        format!(
            "[Omitted {earlier_turns} earlier question(s) and earlier text ({omitted_total} bytes); showing newest tail.]\n"
        )
    } else {
        format!("[Omitted earlier text ({omitted_total} bytes); showing newest tail.]\n")
    };
    let final_tail_budget = max_bytes.saturating_sub(final_header.len() + footer.len());
    let final_tail = take_utf8_tail(newest_block, final_tail_budget);
    let candidate = format!("{final_header}{final_tail}{footer}");
    if candidate.len() <= max_bytes {
        candidate
    } else {
        truncate_utf8_prefix(&candidate, max_bytes)
    }
}

fn truncate_utf8_prefix(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_owned()
}

fn take_utf8_tail(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut start = text.len().saturating_sub(max_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

fn build_driver_prompt(
    reopen_background: Option<&str>,
    display_prompt: &str,
    artifact_blocks_json: Option<&str>,
) -> String {
    let with_background = match reopen_background.filter(|bg| !bg.trim().is_empty()) {
        Some(bg) if display_prompt.is_empty() => format!(
            "Previous questions and answers from this side chat (continue from here):\n\n{bg}\n\nFollow-up question (see attached files)."
        ),
        Some(bg) => format!(
            "Previous questions and answers from this side chat (continue from here):\n\n{bg}\n\nFollow-up question:\n{display_prompt}"
        ),
        None => display_prompt.to_owned(),
    };
    match artifact_blocks_json {
        Some(json) => acr_drivers::ndjson::compose_literal_prompt(&with_background, Some(json)),
        None => with_background,
    }
}

fn normalize_persisted_phase_without_live_turn(phase: BtwPhase) -> BtwPhase {
    match phase {
        BtwPhase::Starting | BtwPhase::Streaming => BtwPhase::Cancelled,
        other => other,
    }
}

/// Ends what storage still has as streaming, apart from the answer in progress (`live_turn`).
fn settle_unfinished_entries(entries: &mut [(u32, ChatEntry)], live_turn: Option<u32>) {
    for (turn, entry) in entries {
        if Some(*turn) != live_turn && entry.turn_status == ChatTurnStatus::Streaming {
            entry.turn_status = ChatTurnStatus::Interrupted;
        }
    }
}

struct PreparedBtwFork {
    canonical_cwd: String,
    turn_timeout: Duration,
    attachment_support: acr_core::attachments::AttachmentSupport,
    source_session_id: Option<String>,
    claude_resume_at: Option<String>,
    model_slug: String,
    effort: Option<String>,
    trust_profile: acr_core::domain::TrustProfile,
    driver: Arc<dyn acr_drivers::AgentDriver>,
}

impl RuntimeManager {
    #[cfg(test)]
    pub(crate) fn set_test_btw_idle_timeout(&self, timeout: Duration) {
        *self
            .btw_idle_timeout
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = timeout;
    }

    #[cfg(test)]
    pub(crate) fn set_test_btw_turn_timeout(&self, timeout: Option<Duration>) {
        *self
            .btw_turn_timeout_override
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = timeout;
    }

    #[cfg(test)]
    pub(crate) fn set_test_btw_timeout_settle_grace(&self, grace: Duration) {
        *self
            .btw_timeout_settle_grace
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = grace;
    }

    fn effective_btw_idle_timeout(&self) -> Duration {
        *self
            .btw_idle_timeout
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn effective_btw_timeout_settle_grace(&self) -> Duration {
        *self
            .btw_timeout_settle_grace
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    async fn btw_attachment_support(
        &self,
        seat: &SeatInstance,
        model_slug: &str,
        use_live_main_session: bool,
    ) -> acr_core::attachments::AttachmentSupport {
        if use_live_main_session {
            if let Some(live) = self.live_sessions.read().await.get(&seat.seat_id) {
                if let Some(support) = live.session.prompt_attachment_support() {
                    return support;
                }
            }
        }
        let providers = self.provider_smart_health.read().await;
        crate::prompt_attachments::provider_attachment_support(
            providers.get(&seat.harness),
            seat.harness,
            model_slug,
        )
    }

    /// Resolves driver, trust, current workspace cwd, attachment cap/support, and fork source
    /// session under the caller's project policy lock.
    async fn prepare_btw_fork_context(
        &self,
        seat: &SeatInstance,
        mentions: &[acr_core::policy::FileMention],
        attachment_count: usize,
    ) -> CoreResult<PreparedBtwFork> {
        let driver = self.drivers.read().await.get(seat.harness).ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "Harness driver is unavailable",
            )
        })?;

        let seat = self.store.get_seat(&seat.seat_id).await?;
        if seat.lifecycle_state != acr_core::domain::SeatLifecycleState::Active {
            return Err(CoreError::rejected(
                RejectionCode::SeatNotFound,
                "seat is retired",
            ));
        }

        let project = self.verified_side_project(&seat).await?;
        let trust_profile = launch_trust(seat.trust_profile, project.repo_trust_hash.as_deref());
        let canonical_cwd = self.resolve_side_workspace_cwd(&seat, &project).await?;

        if !mentions.is_empty() {
            crate::file_mentions::validate_paths(std::path::Path::new(&canonical_cwd), mentions)?;
        }

        let path_matches = |a: &str, b: &str| {
            a == b
                || acr_core::sqlite::world::repo_paths_equal(
                    std::path::Path::new(a),
                    std::path::Path::new(b),
                )
        };

        let (mut source_session_id, mut claude_resume_at) = if seat.trust_profile == trust_profile {
            if let Some((conn_id, session, prev_cwd, prev_trust)) = self
                .store
                .load_latest_resume_tuple_with_connection(&seat.seat_id)
                .await?
            {
                let is_invalidated = self
                    .invalidated_resume_connections
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(&conn_id);
                if !is_invalidated
                    && path_matches(&prev_cwd, &canonical_cwd)
                    && prev_trust == trust_profile
                {
                    (Some(session), None)
                } else {
                    (None, None)
                }
            } else if let Some(previous) = self.store.load_seat_fork_origin(&seat.seat_id).await? {
                let mut origin_matches_workspace =
                    path_matches(&previous.canonical_cwd, &canonical_cwd)
                        || project
                            .repo_path
                            .as_deref()
                            .is_some_and(|root| path_matches(&previous.canonical_cwd, root));
                if !origin_matches_workspace {
                    if let Some(repo_root) = project.repo_path.as_deref() {
                        origin_matches_workspace = self
                            .store
                            .project_managed_worktree_matches_repo(
                                &seat.project_id,
                                repo_root,
                                &previous.canonical_cwd,
                            )
                            .await?;
                    }
                }
                if previous.trust_profile == trust_profile && origin_matches_workspace {
                    let session = if previous.resume_at.is_some() {
                        previous.source_session
                    } else {
                        previous.fork_id
                    };
                    (Some(session), previous.resume_at)
                } else {
                    (None, None)
                }
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };

        if source_session_id.is_none() && seat.trust_profile == trust_profile {
            if let Some(live) = self.live_sessions.read().await.get(&seat.seat_id) {
                let is_invalidated = self
                    .invalidated_resume_connections
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(&live.fence.connection_id);
                if !is_invalidated
                    && live.trust_profile == trust_profile
                    && path_matches(&live.canonical_cwd, &canonical_cwd)
                {
                    if let Some(sid) = live.fence.harness_session_id.clone() {
                        if !sid.trim().is_empty() {
                            source_session_id = Some(sid);
                        }
                    }
                }
            }
        }

        if seat.harness == HarnessKind::ClaudeCode {
            if let Some(ref sid) = source_session_id.clone() {
                if let Some(rewind) = self.store.pending_claude_rewind(&seat.seat_id).await? {
                    if &rewind.source_session == sid {
                        match rewind.resume_at {
                            Some(anchor) => claude_resume_at = Some(anchor),
                            None => {
                                source_session_id = None;
                                claude_resume_at = None;
                            }
                        }
                    }
                }
                if source_session_id.is_some() && claude_resume_at.is_none() {
                    claude_resume_at = driver.fork_checkpoint(sid).await;
                }
            }
        }

        let settings = self.store.load_guild_settings().await.ok();
        let max_attachments = settings
            .as_ref()
            .map(|s| {
                s.effective_u32("limits.attachmentsPerMessage", None)
                    .clamp(5, 100) as usize
            })
            .unwrap_or(acr_core::attachments::PROMPT_FILE_LIMIT);
        if attachment_count > max_attachments {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("at most {max_attachments} attachments may be sent in one message"),
            ));
        }

        let btw_model_override = settings
            .as_ref()
            .and_then(|s| s.effective_btw_model(seat.harness));
        let model_slug = btw_model_override
            .clone()
            .unwrap_or_else(|| seat.model_slug.clone());
        let effort = settings
            .as_ref()
            .and_then(|s| s.effective_btw_effort(seat.harness))
            .or_else(|| seat.effort.clone());
        #[cfg(test)]
        let test_timeout_override = *self
            .btw_turn_timeout_override
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        #[cfg(not(test))]
        let test_timeout_override: Option<Duration> = None;
        let turn_timeout = test_timeout_override.unwrap_or_else(|| {
            settings
                .as_ref()
                .map(|s| {
                    Duration::from_secs(s.effective_btw_timeout_secs(seat.harness).clamp(30, 600))
                })
                .unwrap_or(DEFAULT_BTW_TIMEOUT)
        });
        let attachment_support = self
            .btw_attachment_support(&seat, &model_slug, btw_model_override.is_none())
            .await;

        Ok(PreparedBtwFork {
            canonical_cwd,
            turn_timeout,
            attachment_support,
            source_session_id,
            claude_resume_at,
            model_slug,
            effort,
            trust_profile,
            driver,
        })
    }

    /// Starts a new `/btw` side chat (`request.create == true` or `request.btw_id` absent) or asks
    /// a follow-up in an existing open side chat (`request.btw_id`).
    ///
    /// `artifact_blocks_json` carries optional pre-resolved `artifactMentions` context injected
    /// only into the driver prompt (never stored in the user question entry or title).
    pub(crate) async fn start_btw_question(
        &self,
        principal: &Principal,
        seat: &SeatInstance,
        request: BtwStartRequest,
        artifact_blocks_json: Option<String>,
    ) -> CoreResult<BtwStartResult> {
        let display_prompt = request.prompt.trim().to_owned();
        if display_prompt.is_empty() && request.attachment_ids.is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Side question prompt or attachments cannot both be empty",
            ));
        }
        if display_prompt.chars().count() > MAX_BTW_PROMPT_CHARS {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Side question prompt is too long",
            ));
        }
        if seat.harness == HarnessKind::Byok {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Side questions are not supported for BYOK seats",
            ));
        }

        let supplied_id = request
            .btw_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);

        let is_create = request.create || supplied_id.is_none();
        if is_create {
            if request.replace_newest {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "replaceNewest is only allowed for follow-up questions",
                ));
            }
            let btw_id = match supplied_id {
                Some(id) => {
                    if !is_valid_client_btw_id(&id) {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            "btwId must be `btw-` followed by a valid UUID",
                        ));
                    }
                    id
                }
                None => format!("btw-{}", Uuid::new_v4()),
            };
            return self
                .create_new_btw(
                    principal,
                    seat,
                    btw_id,
                    display_prompt,
                    request.attachment_ids,
                    request.mentions,
                    artifact_blocks_json,
                )
                .await;
        }

        let existing_id = supplied_id.expect("non-create path always has btw_id");
        acr_core::ids::validate_single_component_id("btwId", &existing_id)?;
        self.ask_followup_btw(
            principal,
            seat,
            &existing_id,
            display_prompt,
            request.replace_newest,
            request.attachment_ids,
            request.mentions,
            artifact_blocks_json,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn create_new_btw(
        &self,
        principal: &Principal,
        seat: &SeatInstance,
        btw_id: String,
        display_prompt: String,
        attachment_ids: Vec<String>,
        mentions: Vec<acr_core::policy::FileMention>,
        artifact_blocks_json: Option<String>,
    ) -> CoreResult<BtwStartResult> {
        let _opening = BtwOpeningGuard::try_acquire(&self.opening_btws, &btw_id)?;
        let refs = btw_message_refs(&mentions, artifact_blocks_json.as_deref());

        // Reject duplicate client-supplied btwId before touching driver or storage.
        if self.active_btws.lock().await.contains_key(&btw_id)
            || self.store.get_btw_meta(&btw_id).await?.is_some()
        {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!("Side chat `{btw_id}` already exists"),
            ));
        }

        let _policy_guard = self.lock_project_policy(&seat.project_id).await;
        let prep = self
            .prepare_btw_fork_context(seat, &mentions, attachment_ids.len())
            .await?;

        let run_key = format!("{btw_id}-t1");
        let staged_attachments = if attachment_ids.is_empty() {
            Vec::new()
        } else {
            let Some(store) = &self.attachment_store else {
                return Err(CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "Attachment store is unavailable",
                ));
            };
            store
                .stage_ephemeral(
                    &self.store,
                    principal,
                    &run_key,
                    &attachment_ids,
                    seat.harness,
                    &prep.attachment_support,
                )
                .await?
        };

        let daemon_epoch = self.store.daemon_epoch();
        let port_base = match self.allocate_seat_port_base(&seat.seat_id).await {
            Ok(port) => port,
            Err(err) => {
                if !staged_attachments.is_empty() {
                    if let Some(store) = &self.attachment_store {
                        let _ = store.remove_ephemeral_run(&run_key).await;
                    }
                }
                return Err(err);
            }
        };
        let open_req = BtwSessionOpenRequest {
            btw_id: btw_id.clone(),
            seat_id: seat.seat_id.clone(),
            canonical_cwd: prep.canonical_cwd.clone(),
            model_slug: prep.model_slug,
            effort: prep.effort,
            trust_profile: prep.trust_profile,
            source_session_id: prep.source_session_id,
            claude_resume_at: prep.claude_resume_at,
            port_base,
            turn_timeout: prep.turn_timeout,
        };
        let driver_session = match prep.driver.open_btw_session(open_req).await {
            Ok(session) => session,
            Err(err) => {
                if !staged_attachments.is_empty() {
                    if let Some(store) = &self.attachment_store {
                        let _ = store.remove_ephemeral_run(&run_key).await;
                    }
                }
                return Err(err.into());
            }
        };

        let initial_forked = driver_session.forked_from_session();
        let now = Utc::now();
        let title = btw_title_from_prompt(&display_prompt);
        let entry_attachments: Vec<_> = staged_attachments.iter().map(|f| f.file.clone()).collect();
        let user_entry = build_btw_user_entry(
            &btw_id,
            seat,
            1,
            1,
            &display_prompt,
            entry_attachments,
            refs,
            now,
        );

        // Persist ONLY after all checks, staging, and fork open succeeded so failures never leave
        // an empty side chat in SQLite.
        if let Err(err) = self
            .store
            .create_btw_chat(&NewBtwChatRecord {
                btw_id: &btw_id,
                seat_id: &seat.seat_id,
                project_id: &seat.project_id,
                title: &title,
                forked_from_session: initial_forked,
                next_seq: user_entry.seq,
                user_entry: &user_entry,
                attachment_ids: &attachment_ids,
                now,
            })
            .await
        {
            driver_session.close().await;
            if !staged_attachments.is_empty() {
                if let Some(store) = &self.attachment_store {
                    let _ = store.remove_ephemeral_run(&run_key).await;
                }
            }
            return Err(err);
        }

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let session = Arc::new(ActiveBtw {
            btw_id: btw_id.clone(),
            seat_id: seat.seat_id.clone(),
            project_id: seat.project_id.clone(),
            canonical_cwd: prep.canonical_cwd,
            daemon_epoch,
            turn_timeout: prep.turn_timeout,
            attachment_support: prep.attachment_support,
            forked_from_session: AtomicBool::new(initial_forked),
            seq_offset: AtomicI64::new(user_entry.seq),
            driver_session,
            turn_done_notify: Arc::new(Notify::new()),
            state: Mutex::new(BtwTurnRuntime {
                turn_counter: 1,
                active_turn: Some(ActiveBtwTurn {
                    turn_number: 1,
                    cancel_tx: cancel_tx.clone(),
                }),
                idle_timer: None,
                ephemeral_run_keys: if staged_attachments.is_empty() {
                    Vec::new()
                } else {
                    vec![run_key]
                },
                fork_detached: false,
                closed: false,
            }),
            view: std::sync::Mutex::new(BtwTurnView {
                turn: 1,
                phase: BtwPhase::Starting,
                entries: vec![user_entry.clone()],
                error: None,
            }),
        });

        // Register WITHOUT replacing other open side chats on this seat.
        self.active_btws
            .lock()
            .await
            .insert(btw_id.clone(), Arc::clone(&session));
        drop(_policy_guard);
        drop(_opening);

        let driver_prompt =
            build_driver_prompt(None, &display_prompt, artifact_blocks_json.as_deref());
        self.spawn_btw_turn(
            Arc::clone(&session),
            seat.clone(),
            1,
            turn_key_for(&btw_id, 1),
            user_entry,
            Vec::new(),
            driver_prompt,
            staged_attachments,
            mentions,
            cancel_tx,
            cancel_rx,
        );

        Ok(BtwStartResult {
            btw_id,
            seat_id: seat.seat_id.clone(),
            forked_from_session: initial_forked,
            turn: Some(1),
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn ask_followup_btw(
        &self,
        principal: &Principal,
        seat: &SeatInstance,
        btw_id: &str,
        display_prompt: String,
        replace_newest: bool,
        attachment_ids: Vec<String>,
        mentions: Vec<acr_core::policy::FileMention>,
        artifact_blocks_json: Option<String>,
    ) -> CoreResult<BtwStartResult> {
        let refs = btw_message_refs(&mentions, artifact_blocks_json.as_deref());
        // If a live fork is currently cancelling its prior turn, wait outside locks for it to
        // settle cleanly so immediate follow-up after Stop does not fail with Conflict.
        let maybe_live = self.active_btws.lock().await.get(btw_id).cloned();
        if let Some(session) = maybe_live {
            if session.seat_id != seat.seat_id || session.project_id != seat.project_id {
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    "Side chat does not belong to target seat",
                ));
            }
            authorize_btw_resource_scope(principal, &session.project_id, &session.seat_id)?;

            let stop_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
            loop {
                let notified = session.turn_done_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let waiting_for_stop = {
                    let state = session.state.lock().await;
                    if state.closed {
                        return Err(CoreError::rejected(
                            RejectionCode::NotFound,
                            "Side chat has ended; start a new /btw",
                        ));
                    }
                    if state.fork_detached {
                        false
                    } else {
                        match &state.active_turn {
                            Some(active) if *active.cancel_tx.borrow() => true,
                            Some(_) => {
                                return Err(CoreError::rejected(
                                    RejectionCode::Conflict,
                                    "A side question is already running in this side chat",
                                ));
                            }
                            None => false,
                        }
                    }
                };
                if !waiting_for_stop {
                    break;
                }
                if tokio::time::timeout_at(stop_deadline, notified)
                    .await
                    .is_err()
                {
                    return Err(CoreError::rejected(
                        RejectionCode::Conflict,
                        "Previous side question is still stopping",
                    ));
                }
            }
        }

        let _opening = BtwOpeningGuard::try_acquire(&self.opening_btws, btw_id)?;

        // Check whether a live reusable fork is still present for `btw_id`.
        let live_candidate = self.active_btws.lock().await.get(btw_id).cloned();
        let live_session = if let Some(session) = live_candidate {
            let reusable = {
                let state = session.state.lock().await;
                if state.closed {
                    return Err(CoreError::rejected(
                        RejectionCode::NotFound,
                        "Side chat has ended; start a new /btw",
                    ));
                }
                if state.active_turn.is_some() {
                    return Err(CoreError::rejected(
                        RejectionCode::Conflict,
                        "A side question is already running in this side chat",
                    ));
                }
                !state.fork_detached && !session.driver_session.is_closed()
            };
            if reusable {
                Some(session)
            } else {
                None
            }
        } else {
            None
        };

        let _policy_guard = self.lock_project_policy(&seat.project_id).await;
        let seat = self.store.get_seat(&seat.seat_id).await?;
        if seat.lifecycle_state != acr_core::domain::SeatLifecycleState::Active {
            return Err(CoreError::rejected(
                RejectionCode::SeatNotFound,
                "seat is retired",
            ));
        }

        // Load authoritative persisted state from SQLite.
        let Some((meta, mut persisted_entries)) =
            self.store.load_btw_chat_with_turns(btw_id).await?
        else {
            return Err(CoreError::rejected(
                RejectionCode::NotFound,
                "Side chat has ended; start a new /btw",
            ));
        };
        if meta.summary.seat_id != seat.seat_id || meta.project_id != seat.project_id {
            return Err(CoreError::rejected(
                RejectionCode::NotFound,
                "Side chat does not belong to target seat",
            ));
        }
        authorize_btw_resource_scope(principal, &meta.project_id, &meta.summary.seat_id)?;

        let effective_phase = normalize_persisted_phase_without_live_turn(meta.summary.phase);
        if replace_newest && !matches!(effective_phase, BtwPhase::Failed | BtwPhase::Cancelled) {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "replaceNewest is only allowed when the newest question failed or was cancelled",
            ));
        }

        let project = self.verified_side_project(&seat).await?;
        let current_cwd = self.resolve_side_workspace_cwd(&seat, &project).await?;
        let path_matches = |a: &str, b: &str| {
            a == b
                || acr_core::sqlite::world::repo_paths_equal(
                    std::path::Path::new(a),
                    std::path::Path::new(b),
                )
        };

        // If a live fork exists AND its workspace cwd still matches, reuse it; otherwise detach
        // any stale fork and lazily reopen a fresh fork with prior Q&A background.
        let reusable_live = match live_session {
            Some(session) if path_matches(&session.canonical_cwd, &current_cwd) => Some(session),
            Some(stale) => {
                {
                    let mut active = self.active_btws.lock().await;
                    if active
                        .get(btw_id)
                        .is_some_and(|cur| Arc::ptr_eq(cur, &stale))
                    {
                        active.remove(btw_id);
                    }
                }
                self.detach_btw_fork(stale).await;
                None
            }
            None => None,
        };

        let next_turn = meta.summary.turn.saturating_add(1);
        let replace_turn = replace_newest.then_some(meta.summary.turn);
        let replacement_title = replace_newest.then(|| btw_title_from_prompt(&display_prompt));
        let run_key = format!("{btw_id}-t{next_turn}");

        if let Some(session) = reusable_live {
            // Fast path: reuse existing live fork without aborting `idle_timer` until committed.
            let settings = self.store.load_guild_settings().await.ok();
            let max_attachments = settings
                .as_ref()
                .map(|s| {
                    s.effective_u32("limits.attachmentsPerMessage", None)
                        .clamp(5, 100) as usize
                })
                .unwrap_or(acr_core::attachments::PROMPT_FILE_LIMIT);
            if attachment_ids.len() > max_attachments {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("at most {max_attachments} attachments may be sent in one message"),
                ));
            }
            if !mentions.is_empty() {
                crate::file_mentions::validate_paths(
                    std::path::Path::new(&session.canonical_cwd),
                    &mentions,
                )?;
            }

            let staged_attachments = if attachment_ids.is_empty() {
                Vec::new()
            } else {
                let Some(store) = &self.attachment_store else {
                    return Err(CoreError::rejected(
                        RejectionCode::ServiceUnavailable,
                        "Attachment store is unavailable",
                    ));
                };
                store
                    .stage_ephemeral(
                        &self.store,
                        principal,
                        &run_key,
                        &attachment_ids,
                        seat.harness,
                        &session.attachment_support,
                    )
                    .await?
            };

            let (cancel_tx, cancel_rx) = watch::channel(false);
            let now = Utc::now();
            let user_seq = session
                .seq_offset
                .load(Ordering::Acquire)
                .max(meta.next_seq)
                .saturating_add(1);
            let entry_attachments: Vec<_> =
                staged_attachments.iter().map(|f| f.file.clone()).collect();
            let user_entry = build_btw_user_entry(
                btw_id,
                &seat,
                next_turn,
                user_seq,
                &display_prompt,
                entry_attachments,
                refs,
                now,
            );

            // Check session wasn't closed/detached concurrently BEFORE committing SQLite write.
            {
                let state = session.state.lock().await;
                if state.closed {
                    if !staged_attachments.is_empty() {
                        if let Some(store) = &self.attachment_store {
                            let _ = store.remove_ephemeral_run(&run_key).await;
                        }
                    }
                    return Err(CoreError::rejected(
                        RejectionCode::NotFound,
                        "Side chat has ended; start a new /btw",
                    ));
                }
                if state.active_turn.is_some() {
                    if !staged_attachments.is_empty() {
                        if let Some(store) = &self.attachment_store {
                            let _ = store.remove_ephemeral_run(&run_key).await;
                        }
                    }
                    return Err(CoreError::rejected(
                        RejectionCode::Conflict,
                        "A side question is already running in this side chat",
                    ));
                }
            }

            let removed_entry_ids = match self
                .store
                .start_btw_followup_turn(&FollowupBtwTurnRecord {
                    btw_id,
                    turn: next_turn,
                    replace_turn,
                    replacement_title_if_first: replacement_title.as_deref(),
                    forked_from_session: session.forked(),
                    next_seq: user_entry.seq,
                    user_entry: &user_entry,
                    attachment_ids: &attachment_ids,
                    now,
                })
                .await
            {
                Ok(removed) => removed,
                Err(err) => {
                    if !staged_attachments.is_empty() {
                        if let Some(store) = &self.attachment_store {
                            let _ = store.remove_ephemeral_run(&run_key).await;
                        }
                    }
                    return Err(err);
                }
            };

            {
                let mut state = session.state.lock().await;
                if let Some(timer) = state.idle_timer.take() {
                    timer.abort();
                }
                state.turn_counter = next_turn;
                state.active_turn = Some(ActiveBtwTurn {
                    turn_number: next_turn,
                    cancel_tx: cancel_tx.clone(),
                });
                if !staged_attachments.is_empty() {
                    state.ephemeral_run_keys.push(run_key);
                }
            }
            session.seq_offset.store(user_entry.seq, Ordering::Release);
            drop(_policy_guard);
            drop(_opening);

            let driver_prompt =
                build_driver_prompt(None, &display_prompt, artifact_blocks_json.as_deref());
            self.spawn_btw_turn(
                Arc::clone(&session),
                seat.clone(),
                next_turn,
                turn_key_for(btw_id, next_turn),
                user_entry,
                removed_entry_ids,
                driver_prompt,
                staged_attachments,
                mentions,
                cancel_tx,
                cancel_rx,
            );

            return Ok(BtwStartResult {
                btw_id: session.btw_id.clone(),
                seat_id: seat.seat_id,
                forked_from_session: session.forked(),
                turn: Some(next_turn),
            });
        }

        // Reopen path: fork process is gone (idle timeout, CLI exit, trust/cwd change, session
        // reset, or restart). Open a fresh fork under the SAME `btw_id` and inject prior Q&A text
        // (without thinking or tool output) into the driver prompt.
        let prep = self
            .prepare_btw_fork_context(&seat, &mentions, attachment_ids.len())
            .await?;

        let staged_attachments = if attachment_ids.is_empty() {
            Vec::new()
        } else {
            let Some(store) = &self.attachment_store else {
                return Err(CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "Attachment store is unavailable",
                ));
            };
            store
                .stage_ephemeral(
                    &self.store,
                    principal,
                    &run_key,
                    &attachment_ids,
                    seat.harness,
                    &prep.attachment_support,
                )
                .await?
        };

        let daemon_epoch = self.store.daemon_epoch();
        let port_base = match self.allocate_seat_port_base(&seat.seat_id).await {
            Ok(port) => port,
            Err(err) => {
                if !staged_attachments.is_empty() {
                    if let Some(store) = &self.attachment_store {
                        let _ = store.remove_ephemeral_run(&run_key).await;
                    }
                }
                return Err(err);
            }
        };
        let open_req = BtwSessionOpenRequest {
            btw_id: btw_id.to_owned(),
            seat_id: seat.seat_id.clone(),
            canonical_cwd: prep.canonical_cwd.clone(),
            model_slug: prep.model_slug,
            effort: prep.effort,
            trust_profile: prep.trust_profile,
            source_session_id: prep.source_session_id,
            claude_resume_at: prep.claude_resume_at,
            port_base,
            turn_timeout: prep.turn_timeout,
        };
        let driver_session = match prep.driver.open_btw_session(open_req).await {
            Ok(session) => session,
            Err(err) => {
                if !staged_attachments.is_empty() {
                    if let Some(store) = &self.attachment_store {
                        let _ = store.remove_ephemeral_run(&run_key).await;
                    }
                }
                return Err(err.into());
            }
        };

        let new_forked = driver_session.forked_from_session();
        let now = Utc::now();
        let user_seq = meta.next_seq.saturating_add(1);
        let entry_attachments: Vec<_> = staged_attachments.iter().map(|f| f.file.clone()).collect();
        let user_entry = build_btw_user_entry(
            btw_id,
            &seat,
            next_turn,
            user_seq,
            &display_prompt,
            entry_attachments,
            refs,
            now,
        );

        let removed_entry_ids = match self
            .store
            .start_btw_followup_turn(&FollowupBtwTurnRecord {
                btw_id,
                turn: next_turn,
                replace_turn,
                replacement_title_if_first: replacement_title.as_deref(),
                forked_from_session: new_forked,
                next_seq: user_entry.seq,
                user_entry: &user_entry,
                attachment_ids: &attachment_ids,
                now,
            })
            .await
        {
            Ok(removed) => removed,
            Err(err) => {
                driver_session.close().await;
                if !staged_attachments.is_empty() {
                    if let Some(store) = &self.attachment_store {
                        let _ = store.remove_ephemeral_run(&run_key).await;
                    }
                }
                return Err(err);
            }
        };

        settle_unfinished_entries(&mut persisted_entries, None);
        let background = format_btw_qa_context(
            &persisted_entries,
            effective_phase,
            meta.summary.turn,
            MAX_BTW_REOPEN_HISTORY_BYTES,
            replace_turn,
            false,
        );
        let driver_prompt = build_driver_prompt(
            Some(&background),
            &display_prompt,
            artifact_blocks_json.as_deref(),
        );

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let session = Arc::new(ActiveBtw {
            btw_id: btw_id.to_owned(),
            seat_id: seat.seat_id.clone(),
            project_id: seat.project_id.clone(),
            canonical_cwd: prep.canonical_cwd,
            daemon_epoch,
            turn_timeout: prep.turn_timeout,
            attachment_support: prep.attachment_support,
            forked_from_session: AtomicBool::new(new_forked),
            seq_offset: AtomicI64::new(user_entry.seq),
            driver_session,
            turn_done_notify: Arc::new(Notify::new()),
            state: Mutex::new(BtwTurnRuntime {
                turn_counter: next_turn,
                active_turn: Some(ActiveBtwTurn {
                    turn_number: next_turn,
                    cancel_tx: cancel_tx.clone(),
                }),
                idle_timer: None,
                ephemeral_run_keys: if staged_attachments.is_empty() {
                    Vec::new()
                } else {
                    vec![run_key]
                },
                fork_detached: false,
                closed: false,
            }),
            view: std::sync::Mutex::new(BtwTurnView {
                turn: next_turn,
                phase: BtwPhase::Starting,
                entries: vec![user_entry.clone()],
                error: None,
            }),
        });

        self.active_btws
            .lock()
            .await
            .insert(btw_id.to_owned(), Arc::clone(&session));
        drop(_policy_guard);
        drop(_opening);

        self.spawn_btw_turn(
            Arc::clone(&session),
            seat.clone(),
            next_turn,
            turn_key_for(btw_id, next_turn),
            user_entry,
            removed_entry_ids,
            driver_prompt,
            staged_attachments,
            mentions,
            cancel_tx,
            cancel_rx,
        );

        Ok(BtwStartResult {
            btw_id: btw_id.to_owned(),
            seat_id: seat.seat_id,
            forked_from_session: new_forked,
            turn: Some(next_turn),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_btw_turn(
        &self,
        session: Arc<ActiveBtw>,
        seat: SeatInstance,
        turn_number: u32,
        turn_key: String,
        user_entry: ChatEntry,
        removed_entry_ids: Vec<String>,
        driver_prompt: String,
        attachments: Vec<acr_drivers::PromptFile>,
        mentions: Vec<acr_core::policy::FileMention>,
        cancel_tx: watch::Sender<bool>,
        cancel_rx: watch::Receiver<bool>,
    ) {
        let daemon_epoch = session.daemon_epoch;
        let initial_forked = session.forked();
        session.record(
            turn_number,
            BtwPhase::Starting,
            std::slice::from_ref(&user_entry),
            None,
        );
        let _ = self.events_tx.send(DaemonEvent::BtwUpdated {
            daemon_epoch,
            btw_id: session.btw_id.clone(),
            seat_id: session.seat_id.clone(),
            phase: BtwPhase::Starting,
            turn: Some(turn_number),
            entries: vec![user_entry.clone()],
            removed_entry_ids,
            error: None,
            forked_from_session: initial_forked,
        });

        let events_tx = self.events_tx.clone();
        let active_btws = Arc::clone(&self.active_btws);
        let store = self.store.clone();
        let attachment_store = self.attachment_store.clone();
        let idle_timeout = self.effective_btw_idle_timeout();
        let settle_grace = self.effective_btw_timeout_settle_grace();

        tokio::spawn(async move {
            let (ev_tx, mut ev_rx) = mpsc::channel::<BtwDriverEvent>(128);
            let cancel_watch = cancel_rx.clone();
            let turn_req = BtwTurnRequest {
                turn_key: turn_key.clone(),
                turn_number,
                prompt: driver_prompt,
                attachments,
                mentions,
            };

            let base_seq = session.seq_offset.load(Ordering::Acquire);
            let mut max_seq = base_seq;
            let mut transcript = crate::chat::ChatTranscript::new(&seat);
            let mut forked = initial_forked;
            let publish = |phase,
                           mut entries: Vec<ChatEntry>,
                           error: Option<String>,
                           forked_from_session,
                           max_seq: &mut i64| {
                for entry in &mut entries {
                    entry.seq += base_seq;
                    if entry.seq > *max_seq {
                        *max_seq = entry.seq;
                    }
                }
                session.record(turn_number, phase, &entries, error.as_ref());
                let _ = events_tx.send(DaemonEvent::BtwUpdated {
                    daemon_epoch,
                    btw_id: session.btw_id.clone(),
                    seat_id: session.seat_id.clone(),
                    phase,
                    turn: Some(turn_number),
                    entries,
                    removed_entry_ids: Vec::new(),
                    error,
                    forked_from_session,
                });
            };

            let mut completed = false;
            let mut timed_out = false;
            let mut transport_closed = false;

            // Keep `driver_fut` inside this dedicated scope so it is ALWAYS dropped (releasing any
            // internal driver session mutex held by `ask`) BEFORE `publish` and BEFORE calling
            // `driver_session.close().await`!
            let error = {
                let driver_session = Arc::clone(&session.driver_session);
                let driver_fut = driver_session.ask(turn_req, ev_tx, cancel_rx);
                tokio::pin!(driver_fut);

                let mut tick = tokio::time::interval(Duration::from_millis(50));
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                let mut dirty = false;
                let mut driver_result = None;
                let mut receive = true;
                let timeout_secs = session.turn_timeout.as_secs();
                let timeout = tokio::time::sleep(session.turn_timeout);
                tokio::pin!(timeout);

                let loop_err = loop {
                    if !receive {
                        if let Some(error) = driver_result.take() {
                            break error;
                        }
                    }
                    tokio::select! {
                        biased;
                        _ = &mut timeout => {
                            timed_out = true;
                            break Some(format!("Side question timed out after {timeout_secs}s"));
                        }
                        _ = tick.tick(), if dirty => {
                            let batch = transcript.side_question_batch(None);
                            if !batch.is_empty() {
                                publish(BtwPhase::Streaming, batch, None, forked, &mut max_seq);
                            }
                            dirty = false;
                        }
                        event = ev_rx.recv(), if receive => match event {
                            Some(BtwDriverEvent::Started { forked_from_session }) => {
                                forked = forked_from_session;
                                session
                                    .forked_from_session
                                    .store(forked_from_session, Ordering::Release);
                                publish(BtwPhase::Streaming, Vec::new(), None, forked, &mut max_seq);
                            }
                            Some(BtwDriverEvent::Chat(event)) => {
                                transcript.push_side_question(&turn_key, *event);
                                dirty = true;
                            }
                            Some(BtwDriverEvent::Completed) => completed = true,
                            None => receive = false,
                        },
                        result = &mut driver_fut, if driver_result.is_none() => {
                            ev_rx.close();
                            if matches!(result, Err(acr_drivers::DriverError::Closed)) {
                                transport_closed = true;
                            }
                            driver_result = Some(result.err().map(|err| {
                                acr_core::redaction::redact_sensitive_text(&err.to_string())
                            }));
                        }
                    }
                };

                if timed_out && driver_result.is_none() {
                    ev_rx.close();
                    let _ = cancel_tx.send(true);
                    match tokio::time::timeout(settle_grace, &mut driver_fut).await {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => {
                            if matches!(err, acr_drivers::DriverError::Closed) {
                                transport_closed = true;
                            }
                        }
                        Err(_) => {
                            // Driver hung past settle grace: drop `driver_fut` on scope exit and
                            // detach the fork process cleanly (keeping the persisted side chat).
                            transport_closed = true;
                        }
                    }
                }
                loop_err
            };

            if session.driver_session.is_closed() {
                transport_closed = true;
            }

            let (phase, status, error) = if timed_out {
                (BtwPhase::Failed, ChatTurnStatus::Failed, error)
            } else if *cancel_watch.borrow() {
                (BtwPhase::Cancelled, ChatTurnStatus::Interrupted, None)
            } else if !completed && error.is_some() {
                (BtwPhase::Failed, ChatTurnStatus::Failed, error)
            } else {
                (BtwPhase::Completed, ChatTurnStatus::Completed, None)
            };

            let mut final_batch = transcript.side_question_batch(Some(status));
            for entry in &mut final_batch {
                entry.seq += base_seq;
                if entry.seq > max_seq {
                    max_seq = entry.seq;
                }
            }
            let now = Utc::now();
            let mut settled_user = user_entry;
            settled_user.turn_status = status;
            settled_user.updated_at = now;

            // Update the in-memory view with the settled entries so we persist EVERY entry from
            // this turn (including tool calls or thinking emitted in earlier streaming batches).
            let all_turn_entries = {
                let mut view = session.view.lock().unwrap_or_else(|e| e.into_inner());
                if view.turn != turn_number {
                    view.entries.clear();
                    view.turn = turn_number;
                }
                view.phase = phase;
                view.error = error.clone();
                match view.entries.iter_mut().find(|e| e.id == settled_user.id) {
                    Some(known) => known.clone_from(&settled_user),
                    None => view.entries.insert(0, settled_user.clone()),
                }
                for entry in &final_batch {
                    match view.entries.iter_mut().find(|known| known.id == entry.id) {
                        Some(known) => known.clone_from(entry),
                        None => view.entries.push(entry.clone()),
                    }
                }
                for entry in &mut view.entries {
                    if entry.turn_status == ChatTurnStatus::Streaming {
                        entry.turn_status = status;
                    }
                }
                view.entries
                    .sort_by(|a, b| a.seq.cmp(&b.seq).then_with(|| a.id.cmp(&b.id)));
                view.entries.clone()
            };
            session.seq_offset.store(max_seq, Ordering::Release);

            // Only persist and emit terminal event if the side chat wasn't permanently closed.
            let was_closed = session.state.lock().await.closed;
            if !was_closed {
                let mut row_still_open = true;
                match store
                    .finish_btw_turn(&FinishBtwTurnRecord {
                        btw_id: &session.btw_id,
                        turn: turn_number,
                        phase,
                        forked_from_session: forked,
                        error: error.as_deref(),
                        next_seq: max_seq,
                        entries: &all_turn_entries,
                        now,
                    })
                    .await
                {
                    Ok(persisted) => row_still_open = persisted,
                    Err(db_err) => {
                        tracing::warn!(
                            btw_id = %session.btw_id,
                            turn = turn_number,
                            error = %db_err,
                            "failed persisting finished /btw turn"
                        );
                    }
                }
                if row_still_open && !session.state.lock().await.closed {
                    let _ = events_tx.send(DaemonEvent::BtwUpdated {
                        daemon_epoch,
                        btw_id: session.btw_id.clone(),
                        seat_id: session.seat_id.clone(),
                        phase,
                        turn: Some(turn_number),
                        entries: final_batch,
                        removed_entry_ids: Vec::new(),
                        error,
                        forked_from_session: forked,
                    });
                }
            }

            // Clear active turn slot. If the fork died or was detached, drop ONLY the fork process
            // without deleting the SQLite side chat and without emitting `BtwPhase::Ended`.
            let detach_run_keys: Option<Vec<String>> = {
                let mut state = session.state.lock().await;
                state.active_turn = None;
                if state.closed {
                    None
                } else if state.fork_detached || transport_closed {
                    state.fork_detached = true;
                    if let Some(prev_timer) = state.idle_timer.take() {
                        prev_timer.abort();
                    }
                    Some(std::mem::take(&mut state.ephemeral_run_keys))
                } else {
                    if let Some(prev_timer) = state.idle_timer.take() {
                        prev_timer.abort();
                    }
                    let idle_session = Arc::clone(&session);
                    let idle_btws = Arc::clone(&active_btws);
                    let idle_attachments = attachment_store.clone();
                    state.idle_timer = Some(tokio::spawn(async move {
                        tokio::time::sleep(idle_timeout).await;
                        // Claim idle fork detachment under `state` FIRST (only when still open
                        // and idle). Never hold `state` and `active_btws` simultaneously.
                        let run_keys = {
                            let mut st = idle_session.state.lock().await;
                            if st.closed || st.fork_detached || st.active_turn.is_some() {
                                return;
                            }
                            st.fork_detached = true;
                            st.idle_timer = None;
                            std::mem::take(&mut st.ephemeral_run_keys)
                        };
                        {
                            let mut active = idle_btws.lock().await;
                            if active
                                .get(&idle_session.btw_id)
                                .is_some_and(|cur| Arc::ptr_eq(cur, &idle_session))
                            {
                                active.remove(&idle_session.btw_id);
                            }
                        }
                        idle_session.turn_done_notify.notify_waiters();
                        idle_session.driver_session.close().await;
                        if let Some(store) = idle_attachments {
                            for key in run_keys {
                                let _ = store.remove_ephemeral_run(&key).await;
                            }
                        }
                        // Side chat stays persisted in SQLite; deliberately do NOT emit `Ended`.
                    }));
                    None
                }
            };
            session.turn_done_notify.notify_waiters();

            if let Some(run_keys) = detach_run_keys {
                {
                    let mut active = active_btws.lock().await;
                    if active
                        .get(&session.btw_id)
                        .is_some_and(|cur| Arc::ptr_eq(cur, &session))
                    {
                        active.remove(&session.btw_id);
                    }
                }
                session.driver_session.close().await;
                if let Some(store) = attachment_store {
                    for key in run_keys {
                        let _ = store.remove_ephemeral_run(&key).await;
                    }
                }
            }
        });
    }

    /// Closes ONLY the live fork process (idle timeout, CLI exit, trust/cwd change, session reset,
    /// app shutdown). Preserves the persisted side chat in SQLite and NEVER emits `Ended`.
    async fn detach_btw_fork(&self, session: Arc<ActiveBtw>) {
        let run_keys = {
            let mut state = session.state.lock().await;
            state.fork_detached = true;
            if let Some(timer) = state.idle_timer.take() {
                timer.abort();
            }
            if let Some(active_turn) = &state.active_turn {
                let _ = active_turn.cancel_tx.send(true);
            }
            if state.active_turn.is_some() {
                // Leave `ephemeral_run_keys` for the finishing turn task to clean up after the
                // driver stops reading the staged folder.
                Vec::new()
            } else {
                std::mem::take(&mut state.ephemeral_run_keys)
            }
        };
        session.turn_done_notify.notify_waiters();
        session.driver_session.close().await;
        if let Some(store) = &self.attachment_store {
            for key in run_keys {
                let _ = store.remove_ephemeral_run(&key).await;
            }
        }
    }

    /// Permanently tears down a live fork for a side chat that is being closed/ended.
    async fn teardown_closed_btw_fork(&self, session: Arc<ActiveBtw>) {
        let run_keys = {
            let mut state = session.state.lock().await;
            state.closed = true;
            state.fork_detached = true;
            if let Some(timer) = state.idle_timer.take() {
                timer.abort();
            }
            if let Some(active_turn) = state.active_turn.take() {
                let _ = active_turn.cancel_tx.send(true);
            }
            std::mem::take(&mut state.ephemeral_run_keys)
        };
        session.turn_done_notify.notify_waiters();
        session.driver_session.close().await;
        if let Some(store) = &self.attachment_store {
            for key in run_keys {
                let _ = store.remove_ephemeral_run(&key).await;
            }
        }
    }

    /// Cancels ONLY the currently running answer turn in `btw_id`. The side chat stays open for
    /// follow-up questions (or `replaceNewest`).
    pub(crate) async fn cancel_btw_question(
        &self,
        principal: &Principal,
        btw_id: &str,
        expected_turn: Option<u32>,
    ) -> CoreResult<BtwCancelResult> {
        let entry = self.active_btws.lock().await.get(btw_id).cloned();
        let Some(entry) = entry else {
            // Check persisted chat so out-of-scope remote callers still get Forbidden.
            if let Some(meta) = self.store.get_btw_meta(btw_id).await? {
                authorize_btw_resource_scope(principal, &meta.project_id, &meta.summary.seat_id)?;
            }
            return Ok(BtwCancelResult { cancelled: false });
        };
        authorize_btw_resource_scope(principal, &entry.project_id, &entry.seat_id)?;
        let cancel_tx = {
            let state = entry.state.lock().await;
            match &state.active_turn {
                Some(active) if expected_turn.is_none_or(|wanted| wanted == active.turn_number) => {
                    Some(active.cancel_tx.clone())
                }
                _ => None,
            }
        };
        if let Some(tx) = cancel_tx {
            let _ = tx.send(true);
            Ok(BtwCancelResult { cancelled: true })
        } else {
            Ok(BtwCancelResult { cancelled: false })
        }
    }

    /// Lists all open `/btw` side chats the caller is authorized to see, ordered oldest first.
    pub(crate) async fn list_btws(&self, principal: &Principal) -> CoreResult<Vec<BtwSummary>> {
        let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(principal);
        let metas = self
            .store
            .list_btw_metas_scoped(proj_allow.as_deref(), seat_allow.as_deref())
            .await?;

        let live_sessions: Vec<(String, Arc<ActiveBtw>)> = {
            let active = self.active_btws.lock().await;
            active
                .iter()
                .map(|(k, v)| (k.clone(), Arc::clone(v)))
                .collect()
        };
        let mut live_running: HashMap<String, (BtwPhase, u32, bool)> = HashMap::new();
        for (id, session) in live_sessions {
            let is_running = session.state.lock().await.active_turn.is_some();
            if is_running {
                let (turn, phase, _, _, forked) = session.snapshot_view();
                live_running.insert(id, (phase, turn, forked));
            }
        }

        let mut out = Vec::with_capacity(metas.len());
        for mut meta in metas {
            if let Some((phase, turn, forked)) = live_running.get(&meta.summary.btw_id) {
                meta.summary.phase = *phase;
                meta.summary.turn = *turn;
                meta.summary.forked_from_session = *forked;
            } else {
                meta.summary.phase =
                    normalize_persisted_phase_without_live_turn(meta.summary.phase);
            }
            out.push(meta.summary);
        }
        Ok(out)
    }

    /// Loads one open `/btw` side chat with persisted entries merged with any in-progress live
    /// streaming entries, returning `(project_id, BtwChat, entries_with_turns)`.
    pub(crate) async fn load_btw_chat_with_live(
        &self,
        btw_id: &str,
    ) -> CoreResult<Option<(ProjectId, BtwChat, Vec<(u32, ChatEntry)>)>> {
        let Some((mut meta, mut entries_with_turns)) =
            self.store.load_btw_chat_with_turns(btw_id).await?
        else {
            return Ok(None);
        };

        let live_session = self.active_btws.lock().await.get(btw_id).cloned();
        let live_running = if let Some(ref session) = live_session {
            session.state.lock().await.active_turn.is_some()
        } else {
            false
        };

        if live_running {
            if let Some(session) = live_session {
                let (live_turn, live_phase, live_entries, live_error, live_forked) =
                    session.snapshot_view();
                meta.summary.turn = live_turn;
                meta.summary.phase = live_phase;
                meta.summary.forked_from_session = live_forked;
                meta.error = live_error;
                settle_unfinished_entries(&mut entries_with_turns, Some(live_turn));
                for live_entry in live_entries {
                    match entries_with_turns
                        .iter_mut()
                        .find(|(_, existing)| existing.id == live_entry.id)
                    {
                        Some((turn_slot, existing)) => {
                            *turn_slot = live_turn;
                            existing.clone_from(&live_entry);
                        }
                        None => entries_with_turns.push((live_turn, live_entry)),
                    }
                }
                entries_with_turns
                    .sort_by(|(_, a), (_, b)| a.seq.cmp(&b.seq).then_with(|| a.id.cmp(&b.id)));
            }
        } else {
            meta.summary.phase = normalize_persisted_phase_without_live_turn(meta.summary.phase);
            settle_unfinished_entries(&mut entries_with_turns, None);
        }

        let entries = entries_with_turns
            .iter()
            .map(|(_, entry)| entry.clone())
            .collect();
        let chat = BtwChat {
            summary: meta.summary,
            entries,
            error: meta.error,
        };
        Ok(Some((meta.project_id, chat, entries_with_turns)))
    }

    /// Reads one open `/btw` side chat with every question and answer, oldest first (including
    /// in-progress content if currently answering).
    pub(crate) async fn read_btw(
        &self,
        principal: &Principal,
        btw_id: &str,
    ) -> CoreResult<BtwChat> {
        let Some((project_id, chat, _)) = self.load_btw_chat_with_live(btw_id).await? else {
            return Err(CoreError::rejected(
                RejectionCode::NotFound,
                "Side chat has ended",
            ));
        };
        authorize_btw_resource_scope(principal, &project_id, &chat.summary.seat_id)?;
        Ok(chat)
    }

    /// Permanently closes an open `/btw` side chat, deletes its SQLite records, tears down any
    /// live fork, and emits `BtwPhase::Ended`.
    pub(crate) async fn close_btw(&self, principal: &Principal, btw_id: &str) -> CoreResult<()> {
        let meta = self.store.get_btw_meta(btw_id).await?;
        let live = self.active_btws.lock().await.get(btw_id).cloned();

        let (seat_id, project_id, forked_fallback) = match (&meta, &live) {
            (Some(m), _) => (
                m.summary.seat_id.clone(),
                m.project_id.clone(),
                m.summary.forked_from_session,
            ),
            (None, Some(s)) => (s.seat_id.clone(), s.project_id.clone(), s.forked()),
            (None, None) => return Ok(()),
        };
        authorize_btw_resource_scope(principal, &project_id, &seat_id)?;

        let removed_live = self.active_btws.lock().await.remove(btw_id);
        let forked = removed_live
            .as_ref()
            .map(|s| s.forked())
            .unwrap_or(forked_fallback);
        if let Some(session) = removed_live {
            self.teardown_closed_btw_fork(session).await;
        }
        let deleted = self.store.delete_btw_chat(btw_id).await?;
        if deleted.is_some() || live.is_some() {
            let _ = self.events_tx.send(DaemonEvent::BtwUpdated {
                daemon_epoch: self.store.daemon_epoch(),
                btw_id: btw_id.to_owned(),
                seat_id,
                phase: BtwPhase::Ended,
                turn: None,
                entries: Vec::new(),
                removed_entry_ids: Vec::new(),
                error: None,
                forked_from_session: forked,
            });
        }
        Ok(())
    }

    /// Closes ONLY the live fork processes for every side chat in `project_id` (e.g. on trust
    /// change or project folder rebind). Keeps all persisted side chats and does NOT emit `Ended`.
    pub(super) async fn detach_btws_for_project(&self, project_id: &str) {
        let removed: Vec<Arc<ActiveBtw>> = {
            let mut active = self.active_btws.lock().await;
            let ids: Vec<String> = active
                .iter()
                .filter(|(_, entry)| entry.project_id == project_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| active.remove(&id))
                .collect()
        };
        for session in removed {
            self.detach_btw_fork(session).await;
        }
    }

    /// Closes ONLY the live fork processes for `seat_id` (e.g. on worktree removal or session
    /// rewind/reset). Keeps all persisted side chats and does NOT emit `Ended`.
    pub(super) async fn detach_btws_for_seat(&self, seat_id: &SeatId) {
        let removed: Vec<Arc<ActiveBtw>> = {
            let mut active = self.active_btws.lock().await;
            let ids: Vec<String> = active
                .iter()
                .filter(|(_, entry)| entry.seat_id == *seat_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| active.remove(&id))
                .collect()
        };
        for session in removed {
            self.detach_btw_fork(session).await;
        }
    }

    /// Permanently ends every side chat belonging to `seat_id` (called on seat retirement):
    /// tears down live forks, deletes SQLite records, and emits `BtwPhase::Ended` for each.
    pub(super) async fn end_btws_for_seat(&self, seat_id: &SeatId) {
        let removed_live: Vec<Arc<ActiveBtw>> = {
            let mut active = self.active_btws.lock().await;
            let ids: Vec<String> = active
                .iter()
                .filter(|(_, entry)| entry.seat_id == *seat_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| active.remove(&id))
                .collect()
        };
        let mut ended_map: BTreeMap<String, bool> = BTreeMap::new();
        for session in removed_live {
            ended_map.insert(session.btw_id.clone(), session.forked());
            self.teardown_closed_btw_fork(session).await;
        }
        match self.store.delete_btws_for_seat(seat_id).await {
            Ok(deleted) => {
                for (btw_id, forked) in deleted {
                    ended_map.entry(btw_id).or_insert(forked);
                }
            }
            Err(error) => {
                tracing::warn!(%seat_id, %error, "failed deleting /btw chats on seat retirement");
            }
        }
        let daemon_epoch = self.store.daemon_epoch();
        for (btw_id, forked_from_session) in ended_map {
            let _ = self.events_tx.send(DaemonEvent::BtwUpdated {
                daemon_epoch,
                btw_id,
                seat_id: seat_id.clone(),
                phase: BtwPhase::Ended,
                turn: None,
                entries: Vec::new(),
                removed_entry_ids: Vec::new(),
                error: None,
                forked_from_session,
            });
        }
    }

    /// Closes all live fork processes during daemon shutdown. Persisted side chats remain intact
    /// in SQLite (any in-progress turn reads as `cancelled` on restart) and NO `Ended` is emitted.
    pub(super) async fn close_all_btws(&self) {
        let removed: Vec<Arc<ActiveBtw>> = {
            let mut active = self.active_btws.lock().await;
            active.drain().map(|(_, s)| s).collect()
        };
        for session in removed {
            self.detach_btw_fork(session).await;
        }
    }

    /// Under the project policy lock, apply the same identity checks to every
    /// read-only side request as to a regular launch.
    pub(super) async fn verified_side_project(
        &self,
        seat: &SeatInstance,
    ) -> CoreResult<acr_core::domain::ProjectPod> {
        let project = self.store.get_project(&seat.project_id).await?;
        if project
            .repo_trust_hash
            .as_deref()
            .is_some_and(acr_core::management::is_workspace_review_hash)
        {
            let identity = project.repo_path.as_deref().and_then(|path| {
                crate::workspaces::project_directory_identity(std::path::Path::new(path)).ok()
            });
            let Some(identity) = identity else {
                return Err(CoreError::rejected(
                    RejectionCode::WorkspaceUnreadable,
                    "project folder could not be read",
                ));
            };
            if !self
                .store
                .verify_project_trust_identity(&project, &identity)
                .await?
            {
                if self
                    .store
                    .save_project_trust(&project, None, None, &Default::default())
                    .await
                    .is_ok()
                {
                    let _ = self.interrupt_project_for_trust(&project.id).await;
                    self.invalidate_project_resume_bindings(&project.id).await;
                    let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
                        daemon_epoch: self.store.daemon_epoch(),
                        reason: "project_trust_changed".into(),
                    });
                }
                return Err(CoreError::rejected(
                    RejectionCode::UntrustedWorkspace,
                    "project folder identity changed",
                ));
            }
        }

        Ok(project)
    }

    pub(super) async fn resolve_side_workspace_cwd(
        &self,
        seat: &SeatInstance,
        project: &acr_core::domain::ProjectPod,
    ) -> CoreResult<String> {
        let bound = match self.store.lookup_seat_workspace(&seat.seat_id).await? {
            SeatWorkspaceLookup::ActiveWorktree(bound) => Some(bound),
            SeatWorkspaceLookup::NoBinding => None,
            SeatWorkspaceLookup::InactiveWorktree { state } => {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    format!("seat worktree binding is inactive (`{state}`)"),
                ));
            }
        };
        let Some(repo_path) = project.repo_path.as_deref() else {
            let path = self
                .worktrees
                .ensure_app_folder(&seat.project_id)
                .await?
                .to_string_lossy()
                .into_owned();
            let check_path = path.clone();
            tokio::task::spawn_blocking(move || {
                crate::workspaces::verify_shared_folder(std::path::Path::new(&check_path))
            })
            .await
            .map_err(|_| CoreError::Storage("workspace check task failed".into()))??;
            return Ok(path);
        };
        if let Some(bound) = bound {
            if let Some(worktree) = self
                .store
                .seat_managed_worktree(&seat.seat_id, &bound)
                .await?
                .filter(|wt| {
                    wt.repo_path == repo_path
                        || acr_core::sqlite::world::repo_paths_equal(
                            std::path::Path::new(&wt.repo_path),
                            std::path::Path::new(repo_path),
                        )
                })
            {
                if !self.worktrees.is_intact(&worktree) {
                    return Err(CoreError::rejected(
                        RejectionCode::Conflict,
                        "the seat's worktree no longer belongs to its repository",
                    ));
                }
                return Ok(worktree.worktree_path);
            }
        }
        let repo_owned = repo_path.to_owned();
        let check_path = repo_owned.clone();
        tokio::task::spawn_blocking(move || {
            crate::workspaces::verify_shared_folder(std::path::Path::new(&check_path))
        })
        .await
        .map_err(|_| CoreError::Storage("workspace check task failed".into()))??;
        Ok(repo_owned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonHandle;

    async fn wait_btw_event(
        rx: &mut tokio::sync::broadcast::Receiver<DaemonEvent>,
        target_id: &str,
        target_turn: Option<u32>,
        target_phase: BtwPhase,
    ) -> (bool, Option<String>, Option<String>, Vec<String>, i64) {
        let mut last_reply = None;
        let mut last_error = None;
        let mut removed = Vec::new();
        let mut max_seq = 0;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated {
                btw_id,
                phase,
                turn,
                entries,
                removed_entry_ids,
                error,
                ..
            })) = tokio::time::timeout(Duration::from_millis(400), rx.recv()).await
            {
                if btw_id != target_id {
                    continue;
                }
                if !removed_entry_ids.is_empty() {
                    removed = removed_entry_ids;
                }
                for entry in entries {
                    max_seq = max_seq.max(entry.seq);
                    if let acr_core::sqlite::chat::ChatContent::Assistant { text, .. } =
                        entry.content
                    {
                        last_reply = Some(text);
                    }
                }
                if phase == target_phase && (target_turn.is_none() || turn == target_turn) {
                    last_error = error;
                    return (true, last_reply, last_error, removed, max_seq);
                }
            }
        }
        (false, last_reply, last_error, removed, max_seq)
    }

    async fn assert_no_ended_event(
        rx: &mut tokio::sync::broadcast::Receiver<DaemonEvent>,
        target_id: &str,
        window: Duration,
    ) {
        let deadline = tokio::time::Instant::now() + window;
        while tokio::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, rx.recv()).await {
                Ok(Ok(DaemonEvent::BtwUpdated {
                    btw_id,
                    phase: BtwPhase::Ended,
                    ..
                })) if btw_id == target_id => {
                    panic!("unexpected BtwPhase::Ended emitted for `{target_id}`");
                }
                Ok(Ok(_)) => continue,
                _ => break,
            }
        }
    }

    #[tokio::test]
    async fn btw_streams_persists_user_and_reply_cancels_cleanly_and_enforces_remote_scopes() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        let seat = seats
            .iter()
            .find(|s| s.harness != HarnessKind::Byok)
            .expect("seeded non-BYOK seat")
            .clone();
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        // 1) Command catalog exposes /btw at baseline and preserves it across live updates.
        let catalog = daemon.list_commands(&seat.seat_id).await.unwrap();
        assert!(catalog.entries.iter().any(|e| e.command_id == "btw"));
        daemon
            .set_seat_command_catalog(CommandCatalog {
                seat_id: seat.seat_id.clone(),
                catalog_revision: 2,
                scope: None,
                stale: false,
                cached: false,
                entries: vec![],
                updated_at: Utc::now(),
            })
            .await;
        let updated_catalog = daemon.list_commands(&seat.seat_id).await.unwrap();
        assert!(updated_catalog
            .entries
            .iter()
            .any(|e| e.command_id == "btw"));

        // 2) Streaming /btw writes zero main chat entries, emits user entry on first event, and
        //    persists the full side chat for `list_btws` / `read_btw`.
        let chat_req = || acr_core::sqlite::chat::ChatHistoryRequest {
            thread_key: Some(seat.seat_id.clone()),
            before_seq: None,
            limit: Some(100),
            expected_daemon_epoch: daemon.daemon_epoch(),
        };
        let before_chat = daemon
            .store()
            .chat_history(&Principal::Desktop, chat_req())
            .await
            .unwrap();
        let before_count: usize = before_chat.threads.iter().map(|t| t.entries.len()).sum();
        let mut rx = daemon.subscribe_events();
        let started = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "  What does this seat own?  ".into(),
                Some(daemon.daemon_epoch()),
            )
            .await
            .unwrap();
        assert_eq!(started.seat_id, seat.seat_id);

        let mut phases = Vec::new();
        let mut saw_user_on_first = false;
        let mut saw_tool = false;
        let mut final_reply = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated {
                btw_id,
                phase,
                entries,
                ..
            })) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await
            {
                if btw_id != started.btw_id {
                    continue;
                }
                if phases.is_empty() {
                    saw_user_on_first = entries.iter().any(|entry| {
                        matches!(
                            &entry.content,
                            ChatContent::User { text, .. } if text == "What does this seat own?"
                        )
                    });
                }
                phases.push(phase);
                for entry in entries {
                    assert_eq!(entry.turn_id, started.btw_id);
                    assert!(entry.seq > 0, "wire entries require a positive sequence");
                    match entry.content {
                        ChatContent::ToolCall {
                            tool_name,
                            succeeded: Some(true),
                            ..
                        } => {
                            assert_eq!(tool_name, "Read");
                            saw_tool = true;
                        }
                        ChatContent::Assistant { text, .. } if phase == BtwPhase::Completed => {
                            final_reply = Some(text)
                        }
                        _ => {}
                    }
                }
                if phase == BtwPhase::Completed {
                    break;
                }
            }
        }
        assert!(saw_user_on_first, "first btw_updated must carry user entry");
        assert!(phases.contains(&BtwPhase::Starting));
        assert!(phases.contains(&BtwPhase::Streaming));
        assert!(phases.contains(&BtwPhase::Completed));
        assert!(saw_tool);
        assert_eq!(
            final_reply.as_deref(),
            Some("fake-btw: What does this seat own?")
        );

        let after_chat = daemon
            .store()
            .chat_history(&Principal::Desktop, chat_req())
            .await
            .unwrap();
        let after_count: usize = after_chat.threads.iter().map(|t| t.entries.len()).sum();
        assert_eq!(before_count, after_count);

        let listed = daemon.list_btws(&Principal::Desktop).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].btw_id, started.btw_id);
        assert_eq!(listed[0].title, "What does this seat own?");
        assert_eq!(listed[0].phase, BtwPhase::Completed);

        let chat = daemon
            .read_btw(&Principal::Desktop, &started.btw_id)
            .await
            .unwrap();
        assert_eq!(chat.summary.btw_id, started.btw_id);
        assert!(chat
            .entries
            .iter()
            .any(|e| matches!(&e.content, ChatContent::User { text, .. } if text == "What does this seat own?")));
        assert!(chat.entries.iter().any(
            |e| matches!(&e.content, ChatContent::ToolCall { tool_name, .. } if tool_name == "Read")
        ));
        assert!(chat
            .entries
            .iter()
            .any(|e| matches!(&e.content, ChatContent::Assistant { text, .. } if text == "fake-btw: What does this seat own?")));

        // 3) Slow /btw can be cancelled cleanly and enforces RemoteDevice scope checks.
        let slow = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow: check something".into(),
                None,
            )
            .await
            .unwrap();

        let other_scopes = vec![
            "companion:read".into(),
            "companion:write".into(),
            "seat:other-seat".into(),
        ];
        let other_device = Principal::RemoteDevice {
            device_id: "dev-other".into(),
            scopes: other_scopes.clone(),
        };
        daemon
            .store()
            .enroll_device(&"dev-other".into(), "Other", &other_scopes)
            .await
            .unwrap();
        assert_eq!(
            daemon
                .start_btw_question(&other_device, &seat.seat_id, "hi".into(), None)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );
        assert_eq!(
            daemon
                .cancel_btw_question(&other_device, &slow.btw_id, None)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );
        assert_eq!(
            daemon
                .read_btw(&other_device, &slow.btw_id)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );
        assert!(daemon.list_btws(&other_device).await.unwrap().is_empty());

        // Read-only Companion device can list & read, but cannot start/cancel/close.
        let ro_scopes = vec!["companion:read".into()];
        let ro_device = Principal::RemoteDevice {
            device_id: "dev-ro".into(),
            scopes: ro_scopes.clone(),
        };
        daemon
            .store()
            .enroll_device(&"dev-ro".into(), "ReadOnly", &ro_scopes)
            .await
            .unwrap();
        assert_eq!(daemon.list_btws(&ro_device).await.unwrap().len(), 2);
        assert!(daemon.read_btw(&ro_device, &started.btw_id).await.is_ok());
        assert_eq!(
            daemon
                .close_btw(&ro_device, &started.btw_id)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );

        let cancel_res = daemon
            .cancel_btw_question(&Principal::Desktop, &slow.btw_id, None)
            .await
            .unwrap();
        assert!(cancel_res.cancelled);

        let (saw_cancelled, _, _, _, _) =
            wait_btw_event(&mut rx, &slow.btw_id, Some(1), BtwPhase::Cancelled).await;
        assert!(saw_cancelled);

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_trust_revocation_detaches_fork_without_ending_and_retirement_ends_side_chats() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        let seat = seats
            .iter()
            .find(|s| s.harness != HarnessKind::Byok)
            .expect("seeded non-BYOK seat")
            .clone();
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let mut rx = daemon.subscribe_events();

        // 1) Active /btw is cancelled & fork detached when project trust is revoked, but the
        //    persisted side chat stays open (NO `Ended` emitted).
        let slow_trust = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow: trust revoke test".into(),
                None,
            )
            .await
            .unwrap();
        daemon
            .runtime()
            .interrupt_project_for_trust(&seat.project_id)
            .await
            .unwrap();
        let (saw_trust_cancel, _, _, _, _) =
            wait_btw_event(&mut rx, &slow_trust.btw_id, Some(1), BtwPhase::Cancelled).await;
        assert!(
            saw_trust_cancel,
            "interrupt_project_for_trust must cancel active turn"
        );
        assert_no_ended_event(&mut rx, &slow_trust.btw_id, Duration::from_millis(120)).await;
        assert!(
            daemon
                .read_btw(&Principal::Desktop, &slow_trust.btw_id)
                .await
                .is_ok(),
            "side chat must remain persisted after trust revocation"
        );
        // A refused project removal keeps them too.
        assert!(daemon
            .abandon_project_pod(&seat.project_id, daemon.store().daemon_epoch())
            .await
            .is_err());
        assert!(daemon
            .read_btw(&Principal::Desktop, &slow_trust.btw_id)
            .await
            .is_ok());

        // 2) Seat retirement permanently ends all side chats for that seat (`Ended` + removed)
        //    and retired seats reject new /btw.
        let slow_retire = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow: retire test".into(),
                None,
            )
            .await
            .unwrap();
        daemon
            .runtime()
            .retire_managed_seat(&seat.seat_id)
            .await
            .unwrap();
        let (saw_retire_ended, _, _, _, _) =
            wait_btw_event(&mut rx, &slow_retire.btw_id, None, BtwPhase::Ended).await;
        assert!(
            saw_retire_ended,
            "retiring a seat must emit BtwPhase::Ended"
        );
        assert!(daemon
            .list_btws(&Principal::Desktop)
            .await
            .unwrap()
            .into_iter()
            .all(|s| s.seat_id != seat.seat_id));
        assert_eq!(
            daemon
                .read_btw(&Principal::Desktop, &slow_trust.btw_id)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::NotFound
        );
        assert_eq!(
            daemon
                .read_btw(&Principal::Desktop, &slow_retire.btw_id)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::NotFound
        );

        let retired_err = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "after retirement".into(),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(
            retired_err.to_wire_rejection().code,
            RejectionCode::SeatNotFound
        );
    }

    #[tokio::test]
    async fn btw_uses_current_workspace_and_drops_mismatched_trust_or_cwd_resume() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        let seat = seats
            .iter()
            .find(|s| s.harness != HarnessKind::Byok)
            .expect("seeded non-BYOK seat")
            .clone();
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let foreign_dir = std::env::temp_dir().join(format!("acr-btw-foreign-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&foreign_dir).unwrap();
        daemon
            .store()
            .record_harness_session(
                &"conn-btw-foreign".into(),
                &seat.seat_id,
                seat.harness,
                "1.0.0",
                "schema",
                None,
                &foreign_dir.to_string_lossy(),
                acr_core::domain::TrustProfile::UserTrusted,
                None,
                1,
            )
            .await
            .unwrap();
        daemon
            .store()
            .bind_harness_session_id(&"conn-btw-foreign".into(), "sess-foreign")
            .await
            .unwrap();

        let started = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "Check trust boundary".into(),
                None,
            )
            .await
            .unwrap();
        assert!(
            !started.forked_from_session,
            "mismatched trust/cwd resume session must not be passed as source_session_id"
        );
        let _ = std::fs::remove_dir_all(&foreign_dir);
    }

    #[tokio::test]
    async fn btw_rejects_invalidated_live_session_and_detaches_on_project_rebind() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        let seat = seats
            .iter()
            .find(|s| s.harness != HarnessKind::Byok)
            .expect("seeded non-BYOK seat")
            .clone();
        let fake_driver = Arc::new(acr_drivers::FakeDriver::new(seat.harness));
        let _ = daemon.runtime().register_driver(fake_driver.clone()).await;

        let current_cwd = daemon
            .runtime()
            .worktrees
            .ensure_app_folder(&seat.project_id)
            .await
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let plan = fake_driver
            .prepare_launch(acr_drivers::protocol::DriverLaunchRequest {
                connection_id: "conn-live-invalid".into(),
                seat_id: seat.seat_id.clone(),
                harness: seat.harness,
                daemon_epoch: daemon.daemon_epoch(),
                conn_gen: 1,
                canonical_cwd: current_cwd.clone(),
                model_slug: seat.model_slug.clone(),
                effort: seat.effort.clone(),
                approval_mode: seat.approval_mode,
                autonomy_mode: seat.autonomy_mode,
                collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
                trust_profile: acr_core::domain::TrustProfile::Untrusted,
                resume_binding: None,
                mcp_config_path: None,
                world_skill_dir: None,
                port_base: 43200,
                env_allowlist: std::collections::BTreeMap::new(),
            })
            .await
            .unwrap();
        let (session, _channels) = fake_driver.spawn_session(plan).await.unwrap();
        let mut live_fence = session.fence().clone();
        live_fence.harness_session_id = Some("live-sess-123".into());
        let briefing = daemon
            .runtime()
            .seat_briefing(&seat.seat_id)
            .await
            .unwrap()
            .next_launch;
        daemon.runtime().live_sessions.write().await.insert(
            seat.seat_id.clone(),
            LiveSessionHandle {
                session: session.into(),
                fence: live_fence.clone(),
                operation_id: None,
                target_thread: acr_core::runtime::ThreadScope::Lead,
                canonical_cwd: current_cwd.clone(),
                trust_profile: acr_core::domain::TrustProfile::Untrusted,
                active_turn_id: Arc::new(RwLock::new(None)),
                steer_inflight: Arc::new(Mutex::new(())),
                steer_boundary_tx: None,
                briefing,
                isolate_project_config: true,
                policy_stop: Arc::new(Notify::new()),
            },
        );

        let valid_started = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "Valid live fork".into(),
                None,
            )
            .await
            .unwrap();
        assert!(
            valid_started.forked_from_session,
            "matching non-invalidated live-only session should be reused for /btw"
        );

        daemon
            .store()
            .record_harness_session(
                &live_fence.connection_id,
                &seat.seat_id,
                seat.harness,
                "1.0.0",
                "schema",
                None,
                &current_cwd,
                acr_core::domain::TrustProfile::Untrusted,
                None,
                live_fence.conn_gen,
            )
            .await
            .unwrap();
        daemon
            .store()
            .bind_harness_session_id(&live_fence.connection_id, "live-sess-123")
            .await
            .unwrap();
        daemon
            .runtime()
            .invalidated_resume_connections
            .lock()
            .unwrap()
            .insert(live_fence.connection_id.clone(), std::time::Instant::now());
        let invalidated_started = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "After invalidation".into(),
                None,
            )
            .await
            .unwrap();
        assert!(
            !invalidated_started.forked_from_session,
            "invalidated live and persisted session must not be reused for /btw"
        );
        daemon
            .runtime()
            .live_sessions
            .write()
            .await
            .remove(&seat.seat_id);

        // Project rebind detaches active fork (cancels running turn), keeps persisted side chat.
        let mut rx = daemon.subscribe_events();
        let slow = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow: rebind test".into(),
                None,
            )
            .await
            .unwrap();
        daemon
            .runtime()
            .invalidate_project_resume_bindings(&seat.project_id)
            .await;
        let (saw_cancelled, _, _, _, _) =
            wait_btw_event(&mut rx, &slow.btw_id, Some(1), BtwPhase::Cancelled).await;
        assert!(
            saw_cancelled,
            "project rebind (invalidate_project_resume_bindings) must cancel active turn"
        );
        assert_no_ended_event(&mut rx, &slow.btw_id, Duration::from_millis(120)).await;
        assert!(daemon
            .read_btw(&Principal::Desktop, &slow.btw_id)
            .await
            .is_ok());

        let repo_a = std::env::temp_dir().join(format!("acr-btw-repo-a-{}", Uuid::new_v4()));
        let wt_a = std::env::temp_dir().join(format!("acr-btw-wt-a-{}", Uuid::new_v4()));
        let repo_b = std::env::temp_dir().join(format!("acr-btw-repo-b-{}", Uuid::new_v4()));
        daemon
            .store()
            .record_managed_worktree(&acr_core::sqlite::ManagedWorktree {
                worktree_id: "wt-btw-1".into(),
                project_id: seat.project_id.clone(),
                seat_id: seat.seat_id.clone(),
                repo_path: repo_a.to_string_lossy().into_owned(),
                repo_common_dir: repo_a.join(".git").to_string_lossy().into_owned(),
                worktree_path: wt_a.to_string_lossy().into_owned(),
                branch_ref: "refs/heads/acr/wt-btw-1".into(),
                branch_created_by_app: true,
                base_oid: "0123456789abcdef0123456789abcdef01234567".into(),
                created_at: Utc::now().to_rfc3339(),
            })
            .await
            .unwrap();
        assert!(daemon
            .store()
            .project_managed_worktree_matches_repo(
                &seat.project_id,
                &repo_a.to_string_lossy(),
                &wt_a.to_string_lossy(),
            )
            .await
            .unwrap());
        assert!(!daemon
            .store()
            .project_managed_worktree_matches_repo(
                &seat.project_id,
                &repo_b.to_string_lossy(),
                &wt_a.to_string_lossy(),
            )
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn btw_multi_turn_cancel_keepalive_attachments_and_close() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        let seat = seats
            .iter()
            .find(|s| s.harness == HarnessKind::Grok)
            .or_else(|| seats.iter().find(|s| s.harness != HarnessKind::Byok))
            .expect("seeded non-BYOK seat")
            .clone();
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let grok_catalog = daemon.list_commands(&seat.seat_id).await.unwrap();
        assert!(grok_catalog.entries.iter().any(|e| e.command_id == "btw"));

        let project = daemon.store().get_project(&seat.project_id).await.unwrap();
        let ws = daemon
            .runtime()
            .resolve_side_workspace_cwd(&seat, &project)
            .await
            .unwrap();
        std::fs::write(std::path::Path::new(&ws).join("notes.txt"), "hello").unwrap();
        let uploaded = daemon
            .add_prompt_attachment(
                &Principal::Desktop,
                daemon.daemon_epoch(),
                "sample.txt",
                b"attachment body".to_vec(),
            )
            .await
            .unwrap();

        let mut rx = daemon.subscribe_events();

        // Turn 1: start side chat with attachment + @mention.
        let t1 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "First question".into(),
                    btw_id: None,
                    attachment_ids: vec![uploaded.attachment_id.clone()],
                    mentions: vec![acr_core::policy::FileMention {
                        path: "notes.txt".into(),
                    }],
                    artifact_mentions: vec![],
                    expected_daemon_epoch: Some(daemon.daemon_epoch()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t1.turn, Some(1));

        let (ok1, reply1, _, _, seq1) =
            wait_btw_event(&mut rx, &t1.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(ok1, "turn 1 must complete");
        assert_eq!(
            reply1.as_deref(),
            Some("fake-btw: First question (files=[sample.txt]; mentions=[notes.txt])")
        );
        assert!(seq1 > 0);

        // `read_btw` returns the full BtwChat (user prompt + tool + assistant).
        let chat1 = daemon
            .read_btw(&Principal::Desktop, &t1.btw_id)
            .await
            .unwrap();
        assert_eq!(
            (chat1.summary.phase, chat1.summary.turn, &chat1.error),
            (BtwPhase::Completed, 1, &None)
        );
        assert!(chat1.entries.iter().any(
            |e| matches!(&e.content, ChatContent::User { text, .. } if text == "First question")
        ));
        assert!(chat1
            .entries
            .iter()
            .any(|e| matches!(&e.content, ChatContent::Assistant { text, .. } if Some(text) == reply1.as_ref())));

        // Turn 2: slow follow-up -> cancel ONLY the turn, then IMMEDIATELY ask turn 3.
        let t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "slow: second question".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    expected_daemon_epoch: Some(daemon.daemon_epoch()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.btw_id, t1.btw_id);
        assert_eq!(t2.turn, Some(2));
        let cancel_res = daemon
            .cancel_btw_question(&Principal::Desktop, &t1.btw_id, Some(2))
            .await
            .unwrap();
        assert!(cancel_res.cancelled);

        // Turn 3: follow-up on the SAME fork waits for turn 2 stop and succeeds!
        let t3 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "Third question after cancel".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    expected_daemon_epoch: Some(daemon.daemon_epoch()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t3.btw_id, t1.btw_id);
        assert_eq!(t3.turn, Some(3));
        let (ok3, reply3, _, _, seq3) =
            wait_btw_event(&mut rx, &t1.btw_id, Some(3), BtwPhase::Completed).await;
        assert!(ok3, "turn 3 must complete on same fork");
        assert_eq!(
            reply3.as_deref(),
            Some("fake-btw(t3, prev=1): Third question after cancel")
        );
        assert!(seq3 > seq1, "seq must increase monotonically across turns");

        // `read_btw` returns ALL turns oldest first (turn 1, turn 2, turn 3).
        let chat3 = daemon
            .read_btw(&Principal::Desktop, &t1.btw_id)
            .await
            .unwrap();
        assert_eq!(chat3.summary.turn, 3);
        let user_texts: Vec<&str> = chat3
            .entries
            .iter()
            .filter_map(|e| match &e.content {
                ChatContent::User { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            user_texts,
            vec![
                "First question",
                "slow: second question",
                "Third question after cancel"
            ]
        );
        assert!(chat3.entries.windows(2).all(|w| w[0].seq <= w[1].seq));

        // Explicit close emits BtwPhase::Ended and removes records everywhere.
        daemon
            .close_btw(&Principal::Desktop, &t1.btw_id)
            .await
            .unwrap();
        let (ended, _, _, _, _) = wait_btw_event(&mut rx, &t1.btw_id, None, BtwPhase::Ended).await;
        assert!(ended, "close_btw must emit BtwPhase::Ended");
        assert!(daemon
            .list_btws(&Principal::Desktop)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            daemon
                .read_btw(&Principal::Desktop, &t1.btw_id)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::NotFound
        );

        let after_close = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "Too late".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            after_close.to_wire_rejection().code,
            RejectionCode::NotFound
        );

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_timeout_clean_settle_keeps_fork_and_hung_driver_detaches_without_deadlock() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        daemon
            .runtime()
            .set_test_btw_turn_timeout(Some(Duration::from_millis(80)));
        daemon
            .runtime()
            .set_test_btw_timeout_settle_grace(Duration::from_millis(300));
        let mut rx = daemon.subscribe_events();

        // Case A: Turn 1 times out, driver settles cleanly within grace -> Failed, fork kept.
        let s1 = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow_settle: old question".into(),
                None,
            )
            .await
            .unwrap();
        let (failed1, _, err1, _, _) =
            wait_btw_event(&mut rx, &s1.btw_id, Some(1), BtwPhase::Failed).await;
        assert!(failed1, "timeout must emit Failed, not Cancelled");
        assert!(
            err1.as_deref()
                .is_some_and(|e| e.to_ascii_lowercase().contains("timed out")),
            "timeout failure must report timeout reason: {err1:?}"
        );

        daemon
            .runtime()
            .set_test_btw_turn_timeout(Some(Duration::from_secs(5)));
        let t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "brand new followup".into(),
                    btw_id: Some(s1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.turn, Some(2));
        let (ok2, reply2, _, _, _) =
            wait_btw_event(&mut rx, &s1.btw_id, Some(2), BtwPhase::Completed).await;
        assert!(ok2);
        assert_eq!(
            reply2.as_deref(),
            Some("fake-btw(t2, prev=0): brand new followup")
        );

        // Case B: Driver ignores cancel and hangs -> Failed, drops `driver_fut` BEFORE `close()`
        // (no deadlock!), detaches fork WITHOUT emitting `Ended`, and allows a follow-up to reopen!
        daemon
            .runtime()
            .set_test_btw_turn_timeout(Some(Duration::from_millis(60)));
        daemon
            .runtime()
            .set_test_btw_timeout_settle_grace(Duration::from_millis(80));
        let t3 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "hang: never settles".into(),
                    btw_id: Some(s1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t3.turn, Some(3));
        let (failed3, _, err3, _, _) =
            wait_btw_event(&mut rx, &s1.btw_id, Some(3), BtwPhase::Failed).await;
        assert!(failed3, "hung turn timeout must emit Failed");
        assert!(err3
            .as_deref()
            .is_some_and(|e| e.to_ascii_lowercase().contains("timed out")));

        // Wait briefly for detached fork removal from `active_btws` without deadlock or `Ended`.
        let detach_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < detach_deadline {
            if !daemon
                .runtime()
                .active_btws
                .lock()
                .await
                .contains_key(&s1.btw_id)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            !daemon
                .runtime()
                .active_btws
                .lock()
                .await
                .contains_key(&s1.btw_id),
            "hung fork must detach cleanly from active_btws without deadlock"
        );
        assert_no_ended_event(&mut rx, &s1.btw_id, Duration::from_millis(100)).await;

        // Follow-up reopens a fresh fork under the SAME `btw_id`!
        daemon
            .runtime()
            .set_test_btw_turn_timeout(Some(Duration::from_secs(5)));
        let t4 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "recovered after hang".into(),
                    btw_id: Some(s1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t4.turn, Some(4));
        let (ok4, reply4, _, _, _) =
            wait_btw_event(&mut rx, &s1.btw_id, Some(4), BtwPhase::Completed).await;
        assert!(ok4);
        assert!(reply4
            .as_deref()
            .is_some_and(|r| r.contains("recovered after hang")));

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_followup_attachment_failure_preserves_idle_timer_and_detaches_fork() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        daemon
            .runtime()
            .set_test_btw_idle_timeout(Duration::from_millis(180));
        let mut rx = daemon.subscribe_events();

        let s1 = daemon
            .start_btw_question(&Principal::Desktop, &seat.seat_id, "first".into(), None)
            .await
            .unwrap();
        let (done1, _, _, _, _) =
            wait_btw_event(&mut rx, &s1.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(done1);

        // Follow-up fails during `stage_ephemeral` with a nonexistent attachment id.
        let err = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "bad attachment".into(),
                    btw_id: Some(s1.btw_id.clone()),
                    attachment_ids: vec!["att-does-not-exist".into()],
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_ne!(err.to_wire_rejection().code, RejectionCode::Conflict);

        // Idle timer armed after Turn 1 must STILL fire and detach the fork (without `Ended`)!
        let reap_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < reap_deadline {
            if !daemon
                .runtime()
                .active_btws
                .lock()
                .await
                .contains_key(&s1.btw_id)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            !daemon
                .runtime()
                .active_btws
                .lock()
                .await
                .contains_key(&s1.btw_id),
            "failed follow-up staging must not abort the existing idle timer"
        );
        assert_no_ended_event(&mut rx, &s1.btw_id, Duration::from_millis(100)).await;
        // Persisted side chat is untouched (still turn 1, no corrupt turn 2).
        let chat = daemon
            .read_btw(&Principal::Desktop, &s1.btw_id)
            .await
            .unwrap();
        assert_eq!(chat.summary.turn, 1);
        assert_eq!(chat.summary.phase, BtwPhase::Completed);

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_cancel_with_stale_turn_does_not_stop_active_turn_across_daemon_and_http() {
        use axum::body::Body;
        use axum::http::{header, Method, Request, StatusCode};
        use tower::ServiceExt;

        let temp_dir = std::env::temp_dir().join(format!("acr-btw-cancel-http-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let mut config = crate::DaemonConfig::for_data_dir(temp_dir.clone());
        config.in_memory_db = true;
        config.secret_vault = crate::config::SecretVaultKind::Memory;
        config.seed_starter_campus = true;
        config.companion.transport_mode = acr_core::policy::CompanionTransportMode::LanHttps;
        config.companion.allowed_origin = Some("https://acr.example.test".into());
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let mut rx = daemon.subscribe_events();
        let t1 = daemon
            .start_btw_question(&Principal::Desktop, &seat.seat_id, "quick t1".into(), None)
            .await
            .unwrap();
        let (done1, _, _, _, _) =
            wait_btw_event(&mut rx, &t1.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(done1);

        let t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "slow: active turn 2".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.turn, Some(2));

        let stale = daemon
            .cancel_btw_question(&Principal::Desktop, &t1.btw_id, Some(1))
            .await
            .unwrap();
        assert!(!stale.cancelled);

        let scopes = vec!["companion:read".into(), "companion:write".into()];
        daemon
            .store()
            .enroll_device(&"dev-btw-cancel".into(), "Phone", &scopes)
            .await
            .unwrap();
        let sess = daemon
            .companion_auth()
            .issue_session_for_device("dev-btw-cancel")
            .unwrap();
        let router = crate::companion::build_companion_router(
            daemon.clone(),
            daemon.companion_auth().clone(),
            daemon.ws_registry().clone(),
        )
        .unwrap();
        let stale_http = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/btw/{}/cancel", t1.btw_id))
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", sess.session_cookie_value),
                    )
                    .header(header::ORIGIN, "https://acr.example.test")
                    .header("x-acr-csrf", &sess.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"turn":1}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stale_http.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(stale_http.into_body(), 4096)
            .await
            .unwrap();
        let body: BtwCancelResult = serde_json::from_slice(&bytes).unwrap();
        assert!(!body.cancelled);

        let stop_http = router
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/btw/{}/cancel", t1.btw_id))
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", sess.session_cookie_value),
                    )
                    .header(header::ORIGIN, "https://acr.example.test")
                    .header("x-acr-csrf", &sess.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stop_http.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(stop_http.into_body(), 4096)
            .await
            .unwrap();
        let body: BtwCancelResult = serde_json::from_slice(&bytes).unwrap();
        assert!(body.cancelled);

        daemon.graceful_shutdown().await.unwrap();
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn btw_model_override_locks_attachment_support_for_first_turn_and_followups() {
        use acr_core::attachments::HandedOver;
        use acr_core::harness_health::{
            HarnessAuth, HarnessHealth, HarnessInstallState, HarnessModelOption, ModelInput,
        };
        use acr_core::policy::AttachmentKind;
        use acr_core::runtime::AttachmentMode;
        use acr_core::setting_specs::{PatchSettingsRequest, SettingValue};

        struct CapturingBtwDriver {
            inner: acr_drivers::FakeDriver,
            captured: Arc<std::sync::Mutex<Vec<Vec<HandedOver>>>>,
        }
        struct CapturingBtwSession {
            captured: Arc<std::sync::Mutex<Vec<Vec<HandedOver>>>>,
        }
        #[async_trait::async_trait]
        impl BtwSession for CapturingBtwSession {
            fn forked_from_session(&self) -> bool {
                false
            }
            async fn ask(
                &self,
                turn: BtwTurnRequest,
                events: mpsc::Sender<BtwDriverEvent>,
                _cancel: watch::Receiver<bool>,
            ) -> acr_drivers::DriverResult<()> {
                self.captured
                    .lock()
                    .unwrap()
                    .push(turn.attachments.iter().map(|a| a.handed_over).collect());
                let _ = events
                    .send(BtwDriverEvent::Started {
                        forked_from_session: false,
                    })
                    .await;
                let _ = events.send(BtwDriverEvent::Completed).await;
                Ok(())
            }
            async fn close(&self) {}
        }
        #[async_trait::async_trait]
        impl acr_drivers::AgentDriver for CapturingBtwDriver {
            fn manifest(&self) -> &acr_drivers::DriverManifest {
                self.inner.manifest()
            }
            async fn prepare_launch(
                &self,
                request: acr_drivers::DriverLaunchRequest,
            ) -> acr_drivers::DriverResult<acr_drivers::VerifiedLaunchPlan> {
                self.inner.prepare_launch(request).await
            }
            async fn spawn_session(
                &self,
                plan: acr_drivers::VerifiedLaunchPlan,
            ) -> acr_drivers::DriverResult<(
                Box<dyn acr_drivers::DriverSession>,
                acr_drivers::DriverEventChannels,
            )> {
                self.inner.spawn_session(plan).await
            }
            async fn open_btw_session(
                &self,
                _req: BtwSessionOpenRequest,
            ) -> acr_drivers::DriverResult<Arc<dyn BtwSession>> {
                Ok(Arc::new(CapturingBtwSession {
                    captured: Arc::clone(&self.captured),
                }))
            }
        }

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::Codex)
            .expect("codex seat");
        let captured = Arc::new(std::sync::Mutex::new(Vec::<Vec<HandedOver>>::new()));
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(CapturingBtwDriver {
                inner: acr_drivers::FakeDriver::new(seat.harness),
                captured: Arc::clone(&captured),
            }))
            .await;

        let mut health = HarnessHealth::new(HarnessKind::Codex, HarnessInstallState::Ready);
        health.auth = HarnessAuth::SignedIn;
        health.models = vec![
            HarnessModelOption {
                id: seat.model_slug.clone(),
                label: "Main Model".into(),
                description: None,
                is_default: true,
                efforts: vec![],
                efforts_unverified: false,
                default_effort: None,
                inputs: Some(vec![ModelInput::Text, ModelInput::Image]),
                quota_model_slug: None,
                smart_approval: None,
                attachment_support: None,
            },
            HarnessModelOption {
                id: "text-only-btw".into(),
                label: "Text Only".into(),
                description: None,
                is_default: false,
                efforts: vec![],
                efforts_unverified: false,
                default_effort: None,
                inputs: Some(vec![ModelInput::Text]),
                quota_model_slug: None,
                smart_approval: None,
                attachment_support: None,
            },
        ];
        daemon
            .runtime()
            .provider_smart_health
            .write()
            .await
            .insert(HarnessKind::Codex, health);

        daemon
            .patch_settings(
                &Principal::Desktop,
                PatchSettingsRequest {
                    harness: Some(HarnessKind::Codex),
                    set: [("btw.model".into(), SettingValue::text("text-only-btw"))].into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();

        let img = daemon
            .add_prompt_attachment(
                &Principal::Desktop,
                daemon.daemon_epoch(),
                "pic.png",
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde".to_vec(),
            )
            .await
            .unwrap();

        let mut rx = daemon.subscribe_events();
        let t1 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "turn 1 with image".into(),
                    attachment_ids: vec![img.attachment_id.clone()],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let (ok1, _, _, _, _) =
            wait_btw_event(&mut rx, &t1.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(ok1);

        let stored_support = daemon
            .runtime()
            .active_btws
            .lock()
            .await
            .get(&t1.btw_id)
            .expect("active btw")
            .attachment_support
            .clone();
        assert_eq!(
            stored_support.get(&AttachmentKind::Image),
            Some(&AttachmentMode::Path),
        );

        let _t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "turn 2 with image".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    attachment_ids: vec![img.attachment_id],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let (ok2, _, _, _, _) =
            wait_btw_event(&mut rx, &t1.btw_id, Some(2), BtwPhase::Completed).await;
        assert!(ok2);

        assert_eq!(
            *captured.lock().unwrap(),
            vec![vec![HandedOver::Path], vec![HandedOver::Path]],
        );

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_allows_attachment_only_first_turn_followup_and_artifact_mentions_while_rejecting_empty(
    ) {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let att1 = daemon
            .add_prompt_attachment(
                &Principal::Desktop,
                daemon.daemon_epoch(),
                "diagram.png",
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde".to_vec(),
            )
            .await
            .unwrap();
        let att2 = daemon
            .add_prompt_attachment(
                &Principal::Desktop,
                daemon.daemon_epoch(),
                "notes.txt",
                b"attachment only followup".to_vec(),
            )
            .await
            .unwrap();
        let artifact = daemon
            .store()
            .pin_whiteboard_artifact(
                &seat.project_id,
                "Design Spec",
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                42,
                "text/markdown",
                acr_core::whiteboard::ArtifactProvenance::Generated {
                    producer: "test".into(),
                    rel_path: "spec.md".into(),
                },
                "artifacts/spec.md",
                None,
            )
            .await
            .unwrap();

        let empty_err = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "   ".into(),
                    attachment_ids: vec![],
                    artifact_mentions: vec![acr_core::policy::ArtifactMention {
                        artifact_id: artifact.artifact_id.clone(),
                    }],
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            empty_err,
            CoreError::Rejected {
                code: RejectionCode::InvalidInput,
                ..
            }
        ));

        let mut rx = daemon.subscribe_events();

        // Turn 1: attachment-only succeeds and has empty title.
        let t1 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: String::new(),
                    attachment_ids: vec![att1.attachment_id.clone()],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let (ok1, reply1, _, _, _) =
            wait_btw_event(&mut rx, &t1.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(ok1);
        assert_eq!(reply1.as_deref(), Some("fake-btw:  (files=[diagram.png])"));

        // Follow-up with both text and attachments empty is rejected.
        let empty_followup = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "  ".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            empty_followup,
            CoreError::Rejected {
                code: RejectionCode::InvalidInput,
                ..
            }
        ));

        // Turn 2: attachment-only follow-up succeeds.
        let t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "   ".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    attachment_ids: vec![att2.attachment_id.clone()],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.turn, Some(2));
        let (ok2, reply2, _, _, _) =
            wait_btw_event(&mut rx, &t1.btw_id, Some(2), BtwPhase::Completed).await;
        assert!(ok2);
        assert_eq!(
            reply2.as_deref(),
            Some("fake-btw(t2, prev=1):  (files=[notes.txt])")
        );

        // Turn 3: raw prompt + attachment + artifact_mentions -> driver receives attributedData
        // JSON, while stored user entry & title keep ONLY raw trimmed user text!
        let t3 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "  Check spec details  ".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    attachment_ids: vec![att2.attachment_id],
                    artifact_mentions: vec![acr_core::policy::ArtifactMention {
                        artifact_id: artifact.artifact_id.clone(),
                    }],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t3.turn, Some(3));
        let (ok3, reply3, _, _, _) =
            wait_btw_event(&mut rx, &t1.btw_id, Some(3), BtwPhase::Completed).await;
        assert!(ok3);
        let reply3 = reply3.unwrap();
        assert!(
            reply3.contains("\"attributedData\"")
                && reply3.contains(&artifact.artifact_id)
                && reply3.contains("files=[notes.txt]"),
            "driver must receive composed artifact envelope, got: {reply3}"
        );

        let stored = daemon
            .read_btw(&Principal::Desktop, &t1.btw_id)
            .await
            .unwrap();
        assert_eq!(stored.summary.title, "");
        let t3_user = stored
            .entries
            .iter()
            .find(|e| e.id == format!("{}-t3-user", t1.btw_id))
            .expect("turn 3 user entry");
        match &t3_user.content {
            ChatContent::User { text, .. } => {
                assert_eq!(text, "Check spec details");
                assert!(!text.contains("attributedData"));
            }
            other => panic!("expected User entry, got {other:?}"),
        }

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_multiple_concurrent_side_chats_coexist_and_answer_independently() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let mut rx = daemon.subscribe_events();

        // Start side chat A (slow) first.
        let chat_a = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow: side chat A".into(),
                None,
            )
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(15)).await;

        // Starting side chat B on the SAME seat must NOT cancel or end A!
        let chat_b = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "fast side chat B".into(),
                None,
            )
            .await
            .unwrap();
        assert_ne!(chat_a.btw_id, chat_b.btw_id);

        // Asking a follow-up on the SAME still-running side chat A rejects with Conflict.
        let conflict = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "too early on A".into(),
                    btw_id: Some(chat_a.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(conflict.to_wire_rejection().code, RejectionCode::Conflict);

        // B completes cleanly while A is still running.
        let (ok_b, reply_b, _, _, _) =
            wait_btw_event(&mut rx, &chat_b.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(ok_b);
        assert_eq!(reply_b.as_deref(), Some("fake-btw: fast side chat B"));

        // `list_btws` returns both oldest-first: A (still running) then B (completed).
        let listed = daemon.list_btws(&Principal::Desktop).await.unwrap();
        let ids: Vec<&str> = listed.iter().map(|s| s.btw_id.as_str()).collect();
        assert_eq!(ids, vec![chat_a.btw_id.as_str(), chat_b.btw_id.as_str()]);
        assert!(matches!(
            listed[0].phase,
            BtwPhase::Starting | BtwPhase::Streaming
        ));
        assert_eq!(listed[1].phase, BtwPhase::Completed);

        // Cancel A cleanly; B stays untouched and completed.
        daemon
            .cancel_btw_question(&Principal::Desktop, &chat_a.btw_id, Some(1))
            .await
            .unwrap();
        let (cancelled_a, _, _, _, _) =
            wait_btw_event(&mut rx, &chat_a.btw_id, Some(1), BtwPhase::Cancelled).await;
        assert!(cancelled_a);
        assert_eq!(
            daemon
                .read_btw(&Principal::Desktop, &chat_b.btw_id)
                .await
                .unwrap()
                .summary
                .phase,
            BtwPhase::Completed
        );

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_idle_detaches_fork_preserves_chat_and_reopens_with_clean_qa_background() {
        use acr_drivers::protocol::DriverEvent;

        struct ReopenCapturingDriver {
            inner: acr_drivers::FakeDriver,
            open_count: Arc<std::sync::atomic::AtomicUsize>,
            prompts: Arc<std::sync::Mutex<Vec<String>>>,
        }
        struct ReopenCapturingSession {
            forked: bool,
            prompts: Arc<std::sync::Mutex<Vec<String>>>,
        }
        #[async_trait::async_trait]
        impl BtwSession for ReopenCapturingSession {
            fn forked_from_session(&self) -> bool {
                self.forked
            }
            async fn ask(
                &self,
                turn: BtwTurnRequest,
                events: mpsc::Sender<BtwDriverEvent>,
                _cancel: watch::Receiver<bool>,
            ) -> acr_drivers::DriverResult<()> {
                self.prompts.lock().unwrap().push(turn.prompt.clone());
                let _ = events
                    .send(BtwDriverEvent::Started {
                        forked_from_session: self.forked,
                    })
                    .await;
                let _ = events
                    .send(BtwDriverEvent::Chat(Box::new(DriverEvent::Thinking {
                        turn_id: turn.turn_key.clone(),
                        child_id: None,
                        item_id: None,
                        text: "SECRET_THINKING_SHOULD_NOT_LEAK".into(),
                        snapshot: true,
                    })))
                    .await;
                let _ = events
                    .send(BtwDriverEvent::Chat(Box::new(DriverEvent::ToolStarted {
                        turn_id: turn.turn_key.clone(),
                        child_id: None,
                        tool_call_id: format!("call-{}", turn.turn_number),
                        tool_name: "Read".into(),
                        input: serde_json::json!({ "path": "SECRET_TOOL_INPUT" }),
                        category: Some("read".into()),
                        parsed_command: None,
                    })))
                    .await;
                let _ = events
                    .send(BtwDriverEvent::Chat(Box::new(DriverEvent::ToolCompleted {
                        turn_id: turn.turn_key.clone(),
                        child_id: None,
                        tool_call_id: format!("call-{}", turn.turn_number),
                        succeeded: true,
                        output_summary: Some("SECRET_TOOL_OUTPUT".into()),
                        parsed_output: None,
                    })))
                    .await;
                let _ = events
                    .send(BtwDriverEvent::Chat(Box::new(
                        DriverEvent::AssistantSnapshot {
                            turn_id: turn.turn_key.clone(),
                            item_id: None,
                            text: format!("Answer for turn {}", turn.turn_number),
                            truncated: false,
                        },
                    )))
                    .await;
                let _ = events.send(BtwDriverEvent::Completed).await;
                Ok(())
            }
            async fn close(&self) {}
        }
        #[async_trait::async_trait]
        impl acr_drivers::AgentDriver for ReopenCapturingDriver {
            fn manifest(&self) -> &acr_drivers::DriverManifest {
                self.inner.manifest()
            }
            async fn prepare_launch(
                &self,
                request: acr_drivers::DriverLaunchRequest,
            ) -> acr_drivers::DriverResult<acr_drivers::VerifiedLaunchPlan> {
                self.inner.prepare_launch(request).await
            }
            async fn spawn_session(
                &self,
                plan: acr_drivers::VerifiedLaunchPlan,
            ) -> acr_drivers::DriverResult<(
                Box<dyn acr_drivers::DriverSession>,
                acr_drivers::DriverEventChannels,
            )> {
                self.inner.spawn_session(plan).await
            }
            async fn open_btw_session(
                &self,
                _req: BtwSessionOpenRequest,
            ) -> acr_drivers::DriverResult<Arc<dyn BtwSession>> {
                let n = self.open_count.fetch_add(1, Ordering::SeqCst) + 1;
                // First open is NOT forked; reopened fork IS forked, so we verify
                // `forked_from_session` refreshes on reopen.
                Ok(Arc::new(ReopenCapturingSession {
                    forked: n >= 2,
                    prompts: Arc::clone(&self.prompts),
                }))
            }
        }

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let open_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let prompts = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(ReopenCapturingDriver {
                inner: acr_drivers::FakeDriver::new(seat.harness),
                open_count: Arc::clone(&open_count),
                prompts: Arc::clone(&prompts),
            }))
            .await;

        let artifact = daemon
            .store()
            .pin_whiteboard_artifact(
                &seat.project_id,
                "Arch Note",
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                12,
                "text/markdown",
                acr_core::whiteboard::ArtifactProvenance::Generated {
                    producer: "test".into(),
                    rel_path: "arch.md".into(),
                },
                "artifacts/arch.md",
                None,
            )
            .await
            .unwrap();

        daemon
            .runtime()
            .set_test_btw_idle_timeout(Duration::from_millis(80));
        let mut rx = daemon.subscribe_events();

        let t1 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "  Why does X happen?  ".into(),
                    artifact_mentions: vec![acr_core::policy::ArtifactMention {
                        artifact_id: artifact.artifact_id.clone(),
                    }],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert!(!t1.forked_from_session);
        let (ok1, _, _, _, _) =
            wait_btw_event(&mut rx, &t1.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(ok1);

        // Wait for idle timeout to detach the fork process.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            if !daemon
                .runtime()
                .active_btws
                .lock()
                .await
                .contains_key(&t1.btw_id)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            !daemon
                .runtime()
                .active_btws
                .lock()
                .await
                .contains_key(&t1.btw_id),
            "idle timeout must detach fork process"
        );
        assert_no_ended_event(&mut rx, &t1.btw_id, Duration::from_millis(100)).await;

        // Side chat is still listed and readable with all persisted entries (incl. thinking/tool).
        let listed = daemon.list_btws(&Principal::Desktop).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].btw_id, t1.btw_id);
        assert_eq!(listed[0].title, "Why does X happen?");
        assert!(!listed[0].forked_from_session);
        let chat_before = daemon
            .read_btw(&Principal::Desktop, &t1.btw_id)
            .await
            .unwrap();
        assert!(chat_before
            .entries
            .iter()
            .any(|e| matches!(e.content, ChatContent::Thinking { .. })));
        assert!(chat_before
            .entries
            .iter()
            .any(|e| matches!(e.content, ChatContent::ToolCall { .. })));

        // Follow-up reopens a fresh fork under the SAME `btw_id` and injects clean Q&A background.
        let t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "And what about Y?".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.btw_id, t1.btw_id);
        assert_eq!(t2.turn, Some(2));
        assert!(
            t2.forked_from_session,
            "forked_from_session must update from newly opened fork"
        );
        let (ok2, _, _, _, _) =
            wait_btw_event(&mut rx, &t1.btw_id, Some(2), BtwPhase::Completed).await;
        assert!(ok2);
        assert_eq!(open_count.load(Ordering::SeqCst), 2);

        let captured = prompts.lock().unwrap().clone();
        assert_eq!(captured.len(), 2);
        let p2 = &captured[1];
        assert!(p2.contains("User: Why does X happen?"), "got: {p2}");
        assert!(p2.contains("Assistant: Answer for turn 1"), "got: {p2}");
        assert!(p2.contains("And what about Y?"), "got: {p2}");
        assert!(!p2.contains("SECRET_THINKING_SHOULD_NOT_LEAK"));
        assert!(!p2.contains("SECRET_TOOL_INPUT"));
        assert!(!p2.contains("SECRET_TOOL_OUTPUT"));
        assert!(
            !p2.contains("attributedData"),
            "reopen background must use raw user text, not artifact JSON: {p2}"
        );

        let chat_after = daemon
            .read_btw(&Principal::Desktop, &t1.btw_id)
            .await
            .unwrap();
        assert!(chat_after.summary.forked_from_session);
        assert_eq!(chat_after.summary.turn, 2);

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_survives_restart_and_marks_unfinished_turn_cancelled() {
        let dir = std::env::temp_dir().join(format!("acr-btw-restart-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut config = crate::DaemonConfig::for_data_dir(dir.clone());
        config.in_memory_db = false;
        config.secret_vault = crate::config::SecretVaultKind::Memory;
        config.seed_starter_campus = true;

        let daemon1 = DaemonHandle::bootstrap(config.clone()).await.unwrap();
        let seat = daemon1
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        daemon1
            .runtime()
            .drivers
            .write()
            .await
            .replace(Arc::new(acr_drivers::FakeDriver::new(seat.harness)));

        let mut rx = daemon1.subscribe_events();

        // A: Completed side chat.
        let done_chat = daemon1
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "Persisted Q1".into(),
                None,
            )
            .await
            .unwrap();
        let (ok_a, _, _, _, _) =
            wait_btw_event(&mut rx, &done_chat.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(ok_a);

        // B: Unfinished (still streaming in SQLite when daemon exits abruptly).
        let crashed_id = format!("btw-{}", Uuid::new_v4());
        let now = Utc::now();
        let crashed_user = build_btw_user_entry(
            &crashed_id,
            &seat,
            1,
            1,
            "Mid-flight crash Q",
            vec![],
            Default::default(),
            now,
        );
        daemon1
            .store()
            .create_btw_chat(&NewBtwChatRecord {
                btw_id: &crashed_id,
                seat_id: &seat.seat_id,
                project_id: &seat.project_id,
                title: "Mid-flight crash Q",
                forked_from_session: false,
                next_seq: 1,
                user_entry: &crashed_user,
                attachment_ids: &[],
                now,
            })
            .await
            .unwrap();

        daemon1.graceful_shutdown().await.unwrap();
        drop(daemon1);

        // Boot a brand-new DaemonHandle against the same SQLite database.
        let daemon2 = DaemonHandle::bootstrap(config).await.unwrap();
        daemon2
            .runtime()
            .drivers
            .write()
            .await
            .replace(Arc::new(acr_drivers::FakeDriver::new(seat.harness)));

        let listed = daemon2.list_btws(&Principal::Desktop).await.unwrap();
        assert_eq!(listed.len(), 2);
        let summary_a = listed
            .iter()
            .find(|s| s.btw_id == done_chat.btw_id)
            .expect("completed chat survives restart");
        let summary_b = listed
            .iter()
            .find(|s| s.btw_id == crashed_id)
            .expect("unfinished chat survives restart");
        assert_eq!(summary_a.phase, BtwPhase::Completed);
        assert_eq!(summary_b.phase, BtwPhase::Cancelled);

        let read_b = daemon2
            .read_btw(&Principal::Desktop, &crashed_id)
            .await
            .unwrap();
        assert_eq!(read_b.summary.phase, BtwPhase::Cancelled);
        assert!(read_b
            .entries
            .iter()
            .all(|e| e.turn_status == ChatTurnStatus::Interrupted));

        // While the next answer runs, the unfinished one stays settled.
        let mut rx2 = daemon2.subscribe_events();
        let ask = |prompt: &str| {
            let request = BtwStartRequest {
                prompt: prompt.into(),
                btw_id: Some(crashed_id.clone()),
                ..Default::default()
            };
            daemon2.start_btw(&Principal::Desktop, &seat.seat_id, request)
        };
        ask("Reopen").await.unwrap();
        let (reopened, _, _, _, _) =
            wait_btw_event(&mut rx2, &crashed_id, Some(2), BtwPhase::Completed).await;
        assert!(reopened);
        ask("slow: next question").await.unwrap();
        let running = daemon2
            .read_btw(&Principal::Desktop, &crashed_id)
            .await
            .unwrap();
        assert_eq!(running.summary.turn, 3);
        assert_eq!(running.entries[0].turn_status, ChatTurnStatus::Interrupted);
        assert!(running
            .entries
            .iter()
            .any(|entry| entry.turn_status == ChatTurnStatus::Streaming));
        daemon2
            .cancel_btw_question(&Principal::Desktop, &crashed_id, Some(3))
            .await
            .unwrap();
        let (stopped, _, _, _, _) =
            wait_btw_event(&mut rx2, &crashed_id, Some(3), BtwPhase::Cancelled).await;
        assert!(stopped);

        // Can replace a stopped turn after restart!
        let retried = daemon2
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "Clean retry after restart".into(),
                    btw_id: Some(crashed_id.clone()),
                    replace_newest: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(retried.turn, Some(4));
        let (ok_retry, reply_retry, _, _, _) =
            wait_btw_event(&mut rx2, &crashed_id, Some(4), BtwPhase::Completed).await;
        assert!(ok_retry);
        assert!(reply_retry
            .as_deref()
            .is_some_and(|r| r.contains("Clean retry after restart")));

        daemon2.graceful_shutdown().await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn btw_create_with_client_id_replace_newest_and_failed_start_atomicity() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let mut rx = daemon.subscribe_events();

        // 1) Invalid client btwId with `create: true` -> InvalidInput.
        let bad_id = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "bad id".into(),
                    btw_id: Some("not-a-valid-id".into()),
                    create: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(bad_id.to_wire_rejection().code, RejectionCode::InvalidInput);

        // 2) Failed create (bad attachment) leaves NO empty side chat in DB.
        let client_id = format!("btw-{}", Uuid::new_v4());
        let failed_create = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "fails before commit".into(),
                    btw_id: Some(client_id.clone()),
                    create: true,
                    attachment_ids: vec!["att-missing".into()],
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            failed_create.to_wire_rejection().code,
            RejectionCode::AttachmentUnreadable
        );
        assert!(daemon
            .list_btws(&Principal::Desktop)
            .await
            .unwrap()
            .is_empty());

        // 3) Valid `create: true` with the same client_id now succeeds; duplicate returns Conflict.
        let created = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "Initial turn 1".into(),
                    btw_id: Some(client_id.clone()),
                    create: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(created.btw_id, client_id);
        assert_eq!(created.turn, Some(1));
        let (ok1, _, _, _, _) =
            wait_btw_event(&mut rx, &client_id, Some(1), BtwPhase::Completed).await;
        assert!(ok1);

        let dup = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "duplicate".into(),
                    btw_id: Some(client_id.clone()),
                    create: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(dup.to_wire_rejection().code, RejectionCode::Conflict);

        // 4) `replaceNewest: true` on Completed turn -> Conflict.
        let bad_replace = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "cannot replace completed".into(),
                    btw_id: Some(client_id.clone()),
                    replace_newest: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            bad_replace.to_wire_rejection().code,
            RejectionCode::Conflict
        );

        // 5) Turn 2 cancelled -> failed replace does not mutate DB -> valid replace removes turn 2
        //    entries, emits `removedEntryIds`, and increments turn to 3.
        let t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "slow: doomed turn 2".into(),
                    btw_id: Some(client_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.turn, Some(2));
        daemon
            .cancel_btw_question(&Principal::Desktop, &client_id, Some(2))
            .await
            .unwrap();
        let (cancelled2, _, _, _, _) =
            wait_btw_event(&mut rx, &client_id, Some(2), BtwPhase::Cancelled).await;
        assert!(cancelled2);

        let before_failed_replace = daemon
            .read_btw(&Principal::Desktop, &client_id)
            .await
            .unwrap();
        let failed_replace = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "replace fails".into(),
                    btw_id: Some(client_id.clone()),
                    replace_newest: true,
                    attachment_ids: vec!["att-missing".into()],
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            failed_replace.to_wire_rejection().code,
            RejectionCode::AttachmentUnreadable
        );
        let after_failed_replace = daemon
            .read_btw(&Principal::Desktop, &client_id)
            .await
            .unwrap();
        assert_eq!(
            after_failed_replace.entries.len(),
            before_failed_replace.entries.len()
        );

        let t3 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "Replacement turn 3".into(),
                    btw_id: Some(client_id.clone()),
                    replace_newest: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t3.turn, Some(3));
        let (ok3, _, _, removed_ids, _) =
            wait_btw_event(&mut rx, &client_id, Some(3), BtwPhase::Completed).await;
        assert!(ok3);
        assert!(
            removed_ids
                .iter()
                .any(|id| id == &format!("{client_id}-t2-user")),
            "removedEntryIds must list replaced turn 2 entries, got: {removed_ids:?}"
        );
        let chat_final = daemon
            .read_btw(&Principal::Desktop, &client_id)
            .await
            .unwrap();
        assert_eq!(chat_final.summary.turn, 3);
        assert_eq!(chat_final.summary.title, "Initial turn 1");
        assert!(chat_final
            .entries
            .iter()
            .all(|e| !e.turn_id.ends_with("-t2")));
        assert!(chat_final.entries.iter().any(
            |e| matches!(&e.content, ChatContent::User { text, .. } if text == "Replacement turn 3")
        ));

        // 6) Replacing turn 1 refreshes `title`.
        let first_cancel = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow: original title".into(),
                None,
            )
            .await
            .unwrap();
        daemon
            .cancel_btw_question(&Principal::Desktop, &first_cancel.btw_id, Some(1))
            .await
            .unwrap();
        let (c1, _, _, _, _) =
            wait_btw_event(&mut rx, &first_cancel.btw_id, Some(1), BtwPhase::Cancelled).await;
        assert!(c1);
        let r2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "Updated title question".into(),
                    btw_id: Some(first_cancel.btw_id.clone()),
                    replace_newest: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(r2.turn, Some(2));
        let (ok_r2, _, _, _, _) =
            wait_btw_event(&mut rx, &first_cancel.btw_id, Some(2), BtwPhase::Completed).await;
        assert!(ok_r2);
        let updated = daemon
            .read_btw(&Principal::Desktop, &first_cancel.btw_id)
            .await
            .unwrap();
        assert_eq!(updated.summary.title, "Updated title question");

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_http_list_and_read_enforce_scopes_and_redact_remote_entries() {
        use axum::body::Body;
        use axum::http::{header, Method, Request, StatusCode};
        use tower::ServiceExt;

        let temp_dir =
            std::env::temp_dir().join(format!("acr-btw-list-read-http-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let mut config = crate::DaemonConfig::for_data_dir(temp_dir.clone());
        config.in_memory_db = true;
        config.secret_vault = crate::config::SecretVaultKind::Memory;
        config.seed_starter_campus = true;
        config.companion.transport_mode = acr_core::policy::CompanionTransportMode::LanHttps;
        config.companion.allowed_origin = Some("https://acr.example.test".into());
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats: Vec<_> = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .filter(|s| s.harness != HarnessKind::Byok)
            .collect();
        assert!(seats.len() >= 2, "starter campus needs at least two seats");
        let seat_a = seats[0].clone();
        let seat_b = seats[1].clone();
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat_a.harness)))
            .await;
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat_b.harness)))
            .await;

        let mut rx = daemon.subscribe_events();
        let btw_a = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat_a.seat_id,
                "Seat A Q".into(),
                None,
            )
            .await
            .unwrap();
        let (ok_a, _, _, _, _) =
            wait_btw_event(&mut rx, &btw_a.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(ok_a);
        let btw_b = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat_b.seat_id,
                "Seat B Q".into(),
                None,
            )
            .await
            .unwrap();
        let (ok_b, _, _, _, _) =
            wait_btw_event(&mut rx, &btw_b.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(ok_b);

        // Scoped non-desktop remote device: only sees seat_a, entries are redacted.
        let scoped_scopes = vec!["companion:read".into(), format!("seat:{}", seat_a.seat_id)];
        daemon
            .store()
            .enroll_device(&"dev-scoped-btw".into(), "Scoped", &scoped_scopes)
            .await
            .unwrap();
        let scoped_sess = daemon
            .companion_auth()
            .issue_session_for_device("dev-scoped-btw")
            .unwrap();

        // Desktop-authority remote device: sees both and unredacted tool payloads.
        let desk_scopes = vec![acr_core::policy::COMPANION_DESKTOP_SCOPE.into()];
        daemon
            .store()
            .enroll_device(&"dev-desk-btw".into(), "DesktopRemote", &desk_scopes)
            .await
            .unwrap();
        let desk_sess = daemon
            .companion_auth()
            .issue_session_for_device("dev-desk-btw")
            .unwrap();

        let router = crate::companion::build_companion_router(
            daemon.clone(),
            daemon.companion_auth().clone(),
            daemon.ws_registry().clone(),
        )
        .unwrap();

        // GET /api/v1/btw for scoped device returns only btw_a.
        let resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/btw")
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", scoped_sess.session_cookie_value),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let list_bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let list: Vec<BtwSummary> = serde_json::from_slice(&list_bytes).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].btw_id, btw_a.btw_id);

        // GET /api/v1/btw/{btw_b} for scoped device -> 403 Forbidden.
        let denied = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/btw/{}", btw_b.btw_id))
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", scoped_sess.session_cookie_value),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);

        // GET /api/v1/btw/{btw_a} for non-desktop remote redacts tool summaries.
        let read_remote = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/btw/{}", btw_a.btw_id))
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", scoped_sess.session_cookie_value),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(read_remote.status(), StatusCode::OK);
        let remote_bytes = axum::body::to_bytes(read_remote.into_body(), 64 * 1024)
            .await
            .unwrap();
        let remote_chat: BtwChat = serde_json::from_slice(&remote_bytes).unwrap();
        let remote_tool = remote_chat
            .entries
            .iter()
            .find_map(|e| match &e.content {
                ChatContent::ToolCall { input, output, .. } => {
                    Some((input.as_str(), output.as_deref()))
                }
                _ => None,
            })
            .expect("tool entry in btw chat");
        assert!(
            remote_tool.0.is_empty() && remote_tool.1.is_none(),
            "remote companion read_btw must redact tool call summaries: {remote_tool:?}"
        );

        // Desktop-authority device sees unredacted tool call summaries.
        let read_desk = router
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/btw/{}", btw_a.btw_id))
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", desk_sess.session_cookie_value),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(read_desk.status(), StatusCode::OK);
        let desk_bytes = axum::body::to_bytes(read_desk.into_body(), 64 * 1024)
            .await
            .unwrap();
        let desk_chat: BtwChat = serde_json::from_slice(&desk_bytes).unwrap();
        let desk_tool = desk_chat
            .entries
            .iter()
            .find_map(|e| match &e.content {
                ChatContent::ToolCall { input, output, .. } => {
                    Some((input.as_str(), output.as_deref()))
                }
                _ => None,
            })
            .expect("tool entry in desktop btw chat");
        assert!(
            !desk_tool.0.is_empty(),
            "desktop-authority remote read_btw must preserve tool call input: {desk_tool:?}"
        );

        daemon.graceful_shutdown().await.unwrap();
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn btw_mentions_inject_qa_context_budget_sharing_registry_command_and_guards() {
        use acr_core::commands::{CommandArgs, CommandInvokeRequest, PromptInputEnvelope};
        use acr_core::domain::{DispatchTarget, SeatRole};
        use acr_core::policy::{
            ArtifactMention, BtwMention, OperationAdmissionRequest, MAX_ATTRIBUTED_BLOCK_BYTES,
            MAX_ATTRIBUTED_TOTAL_BYTES,
        };

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats: Vec<_> = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .filter(|s| s.harness != HarnessKind::Byok)
            .collect();
        let seat_a = seats[0].clone();
        let seat_b = seats[1].clone();
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat_a.harness)))
            .await;
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat_b.harness)))
            .await;

        let mut rx = daemon.subscribe_events();

        // 1) Seed a completed side chat with thinking + tool call + user + assistant entries.
        let chat_id = format!("btw-{}", Uuid::new_v4());
        let now = Utc::now();
        let u1 = build_btw_user_entry(
            &chat_id,
            &seat_b,
            1,
            1,
            "How is auth checked?",
            vec![],
            Default::default(),
            now,
        );
        daemon
            .store()
            .create_btw_chat(&NewBtwChatRecord {
                btw_id: &chat_id,
                seat_id: &seat_b.seat_id,
                project_id: &seat_b.project_id,
                title: "How is auth checked?",
                forked_from_session: false,
                next_seq: 1,
                user_entry: &u1,
                attachment_ids: &[],
                now,
            })
            .await
            .unwrap();
        let make_entry = |id: &str, seq: i64, content: ChatContent| ChatEntry {
            id: id.into(),
            seq,
            seat_id: seat_b.seat_id.clone(),
            project_id: seat_b.project_id.clone(),
            thread_key: chat_id.clone(),
            turn_id: chat_id.clone(),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            attachments: vec![],
            content,
        };
        let mut u1_done = u1.clone();
        u1_done.turn_status = ChatTurnStatus::Completed;
        daemon
            .store()
            .finish_btw_turn(&FinishBtwTurnRecord {
                btw_id: &chat_id,
                turn: 1,
                phase: BtwPhase::Completed,
                forked_from_session: false,
                error: None,
                next_seq: 4,
                entries: &[
                    u1_done,
                    make_entry(
                        "e-think",
                        2,
                        ChatContent::Thinking {
                            text: "HIDDEN_THOUGHT".into(),
                        },
                    ),
                    make_entry(
                        "e-tool",
                        3,
                        ChatContent::ToolCall {
                            tool_name: "Read".into(),
                            input: "HIDDEN_TOOL_IN".into(),
                            output: Some("HIDDEN_TOOL_OUT".into()),
                            succeeded: Some(true),
                            category: Some("read".into()),
                            parsed_command: None,
                            parsed_output: None,
                        },
                    ),
                    make_entry(
                        "e-ans",
                        4,
                        ChatContent::Assistant {
                            text: "Auth uses HMAC session cookies.".into(),
                            author_label: seat_b.display_name.clone(),
                        },
                    ),
                ],
                now,
            })
            .await
            .unwrap();

        // Admit a main-chat prompt mentioning `chat_id`.
        let ack = daemon
            .admit_operation(
                &Principal::Desktop,
                OperationAdmissionRequest {
                    client_request_id: "btw-mention-ok".into(),
                    target: DispatchTarget::Seat {
                        seat_id: seat_a.seat_id.clone(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "Use this finding".into(),
                        attributed_context: vec![],
                    },
                    expected_turn_id: None,
                    mentions: vec![],
                    artifact_mentions: vec![],
                    btw_mentions: vec![BtwMention {
                        btw_id: chat_id.clone(),
                    }],
                    attachment_ids: vec![],
                },
            )
            .await
            .unwrap();
        let load_op_envelope = |op_id: String, store: SqliteStore| async move {
            let op = store.get_operation(&op_id).await.unwrap();
            let intent: PersistedDispatchIntent =
                serde_json::from_str(op.input_ref.as_deref().unwrap()).unwrap();
            intent.input
        };

        let envelope = load_op_envelope(ack.operation_id.clone(), daemon.store().clone()).await;
        let PromptInputEnvelope::LiteralPrompt {
            attributed_context, ..
        } = envelope
        else {
            panic!("expected LiteralPrompt");
        };
        assert_eq!(attributed_context.len(), 1);
        assert_eq!(attributed_context[0].source_kind, "btw_mention");
        assert_eq!(attributed_context[0].source_label, "How is auth checked?");
        assert!(attributed_context[0]
            .content
            .contains("User: How is auth checked?"));
        assert!(attributed_context[0]
            .content
            .contains("Assistant: Auth uses HMAC session cookies."));
        assert!(!attributed_context[0].content.contains("HIDDEN_THOUGHT"));
        assert!(!attributed_context[0].content.contains("HIDDEN_TOOL_IN"));
        assert!(!attributed_context[0].content.contains("HIDDEN_TOOL_OUT"));

        // 2) Live in-progress side chat adds an incomplete-answer note.
        let live_slow = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat_a.seat_id,
                "slow: ongoing analysis".into(),
                None,
            )
            .await
            .unwrap();
        let ack_live = daemon
            .admit_operation(
                &Principal::Desktop,
                OperationAdmissionRequest {
                    client_request_id: "btw-mention-live".into(),
                    target: DispatchTarget::Seat {
                        seat_id: seat_a.seat_id.clone(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "Check in-progress btw".into(),
                        attributed_context: vec![],
                    },
                    expected_turn_id: None,
                    mentions: vec![],
                    artifact_mentions: vec![],
                    btw_mentions: vec![BtwMention {
                        btw_id: live_slow.btw_id.clone(),
                    }],
                    attachment_ids: vec![],
                },
            )
            .await
            .unwrap();
        let PromptInputEnvelope::LiteralPrompt {
            attributed_context: live_blocks,
            ..
        } = load_op_envelope(ack_live.operation_id.clone(), daemon.store().clone()).await
        else {
            panic!("expected LiteralPrompt");
        };
        assert!(
            live_blocks[0].content.contains("still being answered"),
            "in-progress btw mention must note incomplete answer, got: {}",
            live_blocks[0].content
        );
        daemon
            .cancel_btw_question(&Principal::Desktop, &live_slow.btw_id, Some(1))
            .await
            .unwrap();
        let _ = wait_btw_event(&mut rx, &live_slow.btw_id, Some(1), BtwPhase::Cancelled).await;

        // 3) Budget sharing: 4 huge side chats + an artifact mention + existing attributed context
        //    must NEVER exceed 64 KB total or 16 KB per block, keeping newest Q&A with omission note.
        let artifact = daemon
            .store()
            .pin_whiteboard_artifact(
                &seat_a.project_id,
                "Big Spec",
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                99,
                "text/markdown",
                acr_core::whiteboard::ArtifactProvenance::Generated {
                    producer: "test".into(),
                    rel_path: "big.md".into(),
                },
                "artifacts/big.md",
                None,
            )
            .await
            .unwrap();
        let mut huge_ids = Vec::new();
        for idx in 0..4 {
            let hid = format!("btw-{}", Uuid::new_v4());
            let mut entries = Vec::new();
            for turn in 1..=6u32 {
                let mut u = build_btw_user_entry(
                    &hid,
                    &seat_a,
                    turn,
                    i64::from(turn * 2 - 1),
                    &format!("Old Q{turn} for chat {idx} {}", "x".repeat(2000)),
                    vec![],
                    Default::default(),
                    now,
                );
                u.turn_status = ChatTurnStatus::Completed;
                let a = ChatEntry {
                    id: format!("{hid}-t{turn}-ans"),
                    seq: i64::from(turn * 2),
                    seat_id: seat_a.seat_id.clone(),
                    project_id: seat_a.project_id.clone(),
                    thread_key: turn_key_for(&hid, turn),
                    turn_id: turn_key_for(&hid, turn),
                    created_at: now,
                    updated_at: now,
                    rewound_at: None,
                    turn_status: ChatTurnStatus::Completed,
                    truncated: false,
                    attachments: vec![],
                    content: ChatContent::Assistant {
                        text: format!("Answer T{turn} chat {idx} {}", "y".repeat(2500)),
                        author_label: seat_a.display_name.clone(),
                    },
                };
                if turn == 1 {
                    daemon
                        .store()
                        .create_btw_chat(&NewBtwChatRecord {
                            btw_id: &hid,
                            seat_id: &seat_a.seat_id,
                            project_id: &seat_a.project_id,
                            title: &format!("Huge chat {idx}"),
                            forked_from_session: false,
                            next_seq: 1,
                            user_entry: &u,
                            attachment_ids: &[],
                            now,
                        })
                        .await
                        .unwrap();
                } else {
                    daemon
                        .store()
                        .start_btw_followup_turn(&FollowupBtwTurnRecord {
                            btw_id: &hid,
                            turn,
                            replace_turn: None,
                            replacement_title_if_first: None,
                            forked_from_session: false,
                            next_seq: u.seq,
                            user_entry: &u,
                            attachment_ids: &[],
                            now,
                        })
                        .await
                        .unwrap();
                }
                entries.clear();
                entries.push(u);
                entries.push(a);
                daemon
                    .store()
                    .finish_btw_turn(&FinishBtwTurnRecord {
                        btw_id: &hid,
                        turn,
                        phase: BtwPhase::Completed,
                        forked_from_session: false,
                        error: None,
                        next_seq: i64::from(turn * 2),
                        entries: &entries,
                        now,
                    })
                    .await
                    .unwrap();
            }
            huge_ids.push(hid);
        }

        let ack_budget = daemon
            .admit_operation(
                &Principal::Desktop,
                OperationAdmissionRequest {
                    client_request_id: "btw-budget-share".into(),
                    target: DispatchTarget::Seat {
                        seat_id: seat_a.seat_id.clone(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "Synthesize all 4 huge side chats".into(),
                        attributed_context: vec![acr_core::commands::AttributedContextBlock {
                            source_kind: "user_note".into(),
                            source_label: "Existing".into(),
                            content: "z".repeat(12 * 1024),
                        }],
                    },
                    expected_turn_id: None,
                    mentions: vec![],
                    artifact_mentions: vec![ArtifactMention {
                        artifact_id: artifact.artifact_id.clone(),
                    }],
                    btw_mentions: huge_ids
                        .iter()
                        .map(|id| BtwMention { btw_id: id.clone() })
                        .collect(),
                    attachment_ids: vec![],
                },
            )
            .await
            .unwrap();
        let PromptInputEnvelope::LiteralPrompt {
            attributed_context: budget_blocks,
            ..
        } = load_op_envelope(ack_budget.operation_id.clone(), daemon.store().clone()).await
        else {
            panic!("expected LiteralPrompt");
        };
        assert_eq!(budget_blocks.len(), 6); // 1 existing + 1 artifact + 4 btw
        let mut total_bytes = 0usize;
        for block in &budget_blocks {
            let sz = block.source_kind.len() + block.source_label.len() + block.content.len();
            assert!(sz <= MAX_ATTRIBUTED_BLOCK_BYTES);
            total_bytes += sz;
            if block.source_kind == "btw_mention" {
                assert!(
                    block.content.contains("Omitted"),
                    "truncated huge btw must state omission: {}",
                    &block.content[..block.content.len().min(200)]
                );
                assert!(
                    block.content.contains("Answer T6"),
                    "truncated huge btw must preserve newest turn"
                );
            }
        }
        assert!(total_bytes <= MAX_ATTRIBUTED_TOTAL_BYTES);

        // 4) RegistryCommand with native_turn_spelling (plan) receives btwMentions.
        let catalog = daemon.list_commands(&seat_a.seat_id).await.unwrap();
        let ack_cmd = daemon
            .admit_operation(
                &Principal::Desktop,
                OperationAdmissionRequest {
                    client_request_id: "btw-registry-cmd".into(),
                    target: DispatchTarget::Seat {
                        seat_id: seat_a.seat_id.clone(),
                    },
                    input: PromptInputEnvelope::RegistryCommand {
                        request: CommandInvokeRequest {
                            target_seat_id: seat_a.seat_id.clone(),
                            catalog_revision: catalog.catalog_revision,
                            command_id: "plan".into(),
                            args: "Design fix".into(),
                            structured_args: None,
                            client_request_id: "btw-registry-cmd".into(),
                        },
                    },
                    expected_turn_id: None,
                    mentions: vec![],
                    artifact_mentions: vec![],
                    btw_mentions: vec![BtwMention {
                        btw_id: chat_id.clone(),
                    }],
                    attachment_ids: vec![],
                },
            )
            .await
            .unwrap();
        let PromptInputEnvelope::RegistryCommand {
            request: stored_cmd,
        } = load_op_envelope(ack_cmd.operation_id.clone(), daemon.store().clone()).await
        else {
            panic!("expected RegistryCommand");
        };
        let Some(CommandArgs::Context { blocks }) = stored_cmd.structured_args else {
            panic!("expected CommandArgs::Context");
        };
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].source_kind, "btw_mention");

        // 5) Over MAX_BTW_MENTIONS (5 items) -> InvalidInput.
        let too_many = daemon
            .admit_operation(
                &Principal::Desktop,
                OperationAdmissionRequest {
                    client_request_id: "btw-too-many".into(),
                    target: DispatchTarget::Seat {
                        seat_id: seat_a.seat_id.clone(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "too many".into(),
                        attributed_context: vec![],
                    },
                    expected_turn_id: None,
                    mentions: vec![],
                    artifact_mentions: vec![],
                    btw_mentions: (0..5)
                        .map(|i| BtwMention {
                            btw_id: format!("btw-item-{i}"),
                        })
                        .collect(),
                    attachment_ids: vec![],
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            too_many.to_wire_rejection().code,
            RejectionCode::InvalidInput
        );

        // 6) Remote device without scope over `seat_b` cannot mention `seat_b`'s side chat.
        let scoped_a = vec![
            "companion:read".into(),
            "companion:write".into(),
            format!("seat:{}", seat_a.seat_id),
        ];
        let dev_a = Principal::RemoteDevice {
            device_id: "dev-only-a".into(),
            scopes: scoped_a.clone(),
        };
        daemon
            .store()
            .enroll_device(&"dev-only-a".into(), "OnlyA", &scoped_a)
            .await
            .unwrap();
        let forbidden = daemon
            .admit_operation(
                &dev_a,
                OperationAdmissionRequest {
                    client_request_id: "btw-mention-forbidden".into(),
                    target: DispatchTarget::Seat {
                        seat_id: seat_a.seat_id.clone(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "leak seat b btw".into(),
                        attributed_context: vec![],
                    },
                    expected_turn_id: None,
                    mentions: vec![],
                    artifact_mentions: vec![],
                    btw_mentions: vec![BtwMention {
                        btw_id: chat_id.clone(),
                    }],
                    attachment_ids: vec![],
                },
            )
            .await
            .unwrap_err();
        assert_eq!(forbidden.to_wire_rejection().code, RejectionCode::Forbidden);

        // 7) Cross-project btwMention -> CrossProjectDenied.
        let other_repo =
            std::env::temp_dir().join(format!("acr-btw-other-proj-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&other_repo).unwrap();
        let other_proj = daemon
            .create_project_pod(acr_core::domain::CreateProjectPodRequest {
                expected_daemon_epoch: daemon.daemon_epoch(),
                client_request_id: "other-proj-btw".into(),
                draft: acr_core::domain::ProjectPodDraft {
                    name: "Other Project".into(),
                    repo_path: other_repo.to_string_lossy().into_owned(),
                    accent_color: "#4a90e2".into(),
                    shape_glyph: "square".into(),
                    collaboration_mode: None,
                },
            })
            .await
            .unwrap();
        let other_seat = daemon
            .create_seat(
                &Principal::Desktop,
                acr_core::management::CreateSeatRequest {
                    expected_daemon_epoch: daemon.daemon_epoch(),
                    client_request_id: "other-seat-btw".into(),
                    draft: acr_core::management::SeatDraft {
                        project_id: other_proj.id.clone(),
                        display_name: "Other Claude".into(),
                        seat_object_id: None,
                        seat_role: SeatRole::Worker,
                        source: acr_core::management::SeatSource::Custom {
                            settings: acr_core::management::SeatSettingsDraft {
                                harness: HarnessKind::ClaudeCode,
                                family: "claude".into(),
                                model_id: "claude-sonnet".into(),
                                effort: None,
                                approval_mode: None,
                                autonomy_mode: None,
                            },
                        },
                    },
                },
            )
            .await
            .unwrap();
        let other_btw = daemon
            .start_btw_question(
                &Principal::Desktop,
                &other_seat.seat_id,
                "Other project secret".into(),
                None,
            )
            .await
            .unwrap();
        let _ = wait_btw_event(&mut rx, &other_btw.btw_id, Some(1), BtwPhase::Completed).await;
        let cross_err = daemon
            .admit_operation(
                &Principal::Desktop,
                OperationAdmissionRequest {
                    client_request_id: "btw-mention-cross".into(),
                    target: DispatchTarget::Seat {
                        seat_id: seat_a.seat_id.clone(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "cross project mention".into(),
                        attributed_context: vec![],
                    },
                    expected_turn_id: None,
                    mentions: vec![],
                    artifact_mentions: vec![],
                    btw_mentions: vec![BtwMention {
                        btw_id: other_btw.btw_id.clone(),
                    }],
                    attachment_ids: vec![],
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            cross_err.to_wire_rejection().code,
            RejectionCode::CrossProjectDenied
        );

        // 8) Closed / nonexistent btwMention -> NotFound.
        daemon
            .close_btw(&Principal::Desktop, &chat_id)
            .await
            .unwrap();
        let closed_err = daemon
            .admit_operation(
                &Principal::Desktop,
                OperationAdmissionRequest {
                    client_request_id: "btw-mention-closed".into(),
                    target: DispatchTarget::Seat {
                        seat_id: seat_a.seat_id.clone(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "closed mention".into(),
                        attributed_context: vec![],
                    },
                    expected_turn_id: None,
                    mentions: vec![],
                    artifact_mentions: vec![],
                    btw_mentions: vec![BtwMention {
                        btw_id: chat_id.clone(),
                    }],
                    attachment_ids: vec![],
                },
            )
            .await
            .unwrap_err();
        assert_eq!(closed_err.to_wire_rejection().code, RejectionCode::NotFound);

        daemon.graceful_shutdown().await.unwrap();
        let _ = std::fs::remove_dir_all(&other_repo);
    }

    #[tokio::test]
    async fn btw_open_chat_protects_attachments_from_retention_and_manual_remove_until_closed() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let att = daemon
            .add_prompt_attachment(
                &Principal::Desktop,
                daemon.daemon_epoch(),
                "keep-me.txt",
                b"important attachment".to_vec(),
            )
            .await
            .unwrap();

        let mut rx = daemon.subscribe_events();
        let started = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "Read keep-me".into(),
                    attachment_ids: vec![att.attachment_id.clone()],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let (ok, _, _, _, _) =
            wait_btw_event(&mut rx, &started.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(ok);

        // Age the attachment past the default 7-day retention window.
        let old_ts = (Utc::now() - chrono::Duration::days(30)).to_rfc3339();
        sqlx::query("UPDATE prompt_attachments SET created_at = ? WHERE attachment_id = ?")
            .bind(&old_ts)
            .bind(&att.attachment_id)
            .execute(daemon.store().pool())
            .await
            .unwrap();

        // Manual remove refuses to delete an attachment used by an open side chat.
        let remove_err = daemon
            .remove_prompt_attachment(
                &Principal::Desktop,
                daemon.daemon_epoch(),
                &att.attachment_id,
            )
            .await
            .unwrap_err();
        assert_eq!(
            remove_err.to_wire_rejection().code,
            RejectionCode::AttachmentUnreadable,
            "open /btw attachment must not be deleted by manual draft remove"
        );
        let after_manual_remove: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM prompt_attachments WHERE attachment_id = ?")
                .bind(&att.attachment_id)
                .fetch_one(daemon.store().pool())
                .await
                .unwrap();
        assert_eq!(
            after_manual_remove, 1,
            "open /btw attachment row must remain after refused manual remove"
        );

        // Retention cleanup must keep the attachment while the side chat is open.
        daemon
            .attachment_store
            .retain(daemon.store())
            .await
            .unwrap();
        let still_there: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM prompt_attachments WHERE attachment_id = ?")
                .bind(&att.attachment_id)
                .fetch_one(daemon.store().pool())
                .await
                .unwrap();
        assert_eq!(
            still_there, 1,
            "open /btw attachment must survive retention cleanup"
        );

        // Scoped remote device with seat access is authorized to read the attachment.
        let scoped_scopes = vec!["companion:read".into(), format!("seat:{}", seat.seat_id)];
        let scoped_device = Principal::RemoteDevice {
            device_id: "dev-att-read".into(),
            scopes: scoped_scopes.clone(),
        };
        daemon
            .store()
            .enroll_device(&"dev-att-read".into(), "AttReader", &scoped_scopes)
            .await
            .unwrap();
        let (_mime, bytes) = daemon
            .read_prompt_attachment(&scoped_device, daemon.daemon_epoch(), &att.attachment_id)
            .await
            .unwrap();
        assert_eq!(bytes, b"important attachment");

        // After closing the side chat, retention cleans up the aged attachment cleanly.
        daemon
            .close_btw(&Principal::Desktop, &started.btw_id)
            .await
            .unwrap();
        daemon
            .attachment_store
            .retain(daemon.store())
            .await
            .unwrap();
        let after_close: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM prompt_attachments WHERE attachment_id = ?")
                .bind(&att.attachment_id)
                .fetch_one(daemon.store().pool())
                .await
                .unwrap();
        assert_eq!(
            after_close, 0,
            "aged attachment should be eligible for retention once /btw is closed"
        );

        daemon.graceful_shutdown().await.unwrap();
    }
}
