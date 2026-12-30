use std::collections::{BTreeMap, HashMap, HashSet};

use acr_core::domain::SeatInstance;
use acr_core::redaction::{could_be_secret_token_prefix, redact_json_map, redact_sensitive_text};
use acr_core::runtime::{OperationKind, OperationRecord, SessionFence, ThreadScope};
use acr_core::sqlite::chat::{
    bounded_chat_text, ChatActivityKind, ChatContent, ChatEntry, ChatTurnStatus,
    CHAT_IDENTIFIER_BYTES, CHAT_TEXT_BYTES,
};
use acr_core::sqlite::SqliteStore;
use acr_core::tool_command::{
    sanitize_parsed_tool_command, sanitize_parsed_tool_output, tool_output_max_bytes,
};
use acr_drivers::protocol::{
    append_bounded_text, DriverEvent, EventOrigin, FencedDriverEvent, TurnActivity, TurnOutcome,
};
use chrono::Utc;
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::events::DaemonEvent;

const MAX_ENTRIES: usize = 4096;
const MAX_EVICTED_BACKLOG: usize = 65_536;
const MAX_ITEMS: usize = 512;
const MAX_EARLY_EVENTS: usize = 8192;
const MAX_EARLY_BYTES: usize = 16 * 1024 * 1024;
/// Entry ids of lead-to-subagent prompts shown on a subagent's thread.
pub(crate) const CHILD_PROMPT_ID_PREFIX: &str = "child-prompt-";

#[derive(Debug, PartialEq, Eq)]
enum EntryKey {
    /// One assistant message segment. Anonymous segments (`None`) continue only the turn's latest
    /// visible entry; native-id segments (`Some(id)`) match their own segment or upgrade a
    /// compatible trailing anonymous segment.
    Assistant(Option<String>),
    /// Task prompt or follow-up message sent from a lead agent into a subagent child thread.
    ChildPrompt(Option<String>),
    Tool(String),
    Diff,
    Plan,
    /// One block of reasoning. Blocks without a native id continue only the turn's latest visible
    /// entry.
    Thinking(Option<String>),
    Compaction,
    Retry,
    /// The harness's own live summary; one per turn, updated in place.
    Status,
    /// Terminal error message reported by the CLI/runtime for a failed or faulted turn.
    Error,
}

struct TextPart {
    item_id: Option<String>,
    text: String,
    final_item: bool,
    truncated: bool,
}

#[derive(Default)]
struct AssistantText {
    parts: Vec<TextPart>,
    full: Option<(String, bool)>,
    bounded: bool,
}

impl AssistantText {
    fn apply(&mut self, item_id: Option<String>, text: &str, snapshot: bool, truncated: bool) {
        if snapshot && item_id.is_none() {
            let mut bounded = String::new();
            let truncated = append_bounded_text(&mut bounded, text, CHAT_TEXT_BYTES) || truncated;
            self.full = Some((bounded, truncated));
            self.parts.clear();
            return;
        }
        if self.full.is_some() {
            return;
        }
        if snapshot
            && item_id.is_some()
            && self.parts.len() == 1
            && self.parts[0].item_id.is_none()
            && text.starts_with(&self.parts[0].text)
        {
            self.parts.clear();
        }
        let index = match self.parts.iter().position(|part| part.item_id == item_id) {
            Some(index) => index,
            None if self.parts.len() < MAX_ITEMS => {
                self.parts.push(TextPart {
                    item_id,
                    text: String::new(),
                    final_item: false,
                    truncated: false,
                });
                self.parts.len() - 1
            }
            None => {
                self.bounded = true;
                return;
            }
        };
        let used_elsewhere: usize = self
            .parts
            .iter()
            .enumerate()
            .filter(|(part_index, _)| *part_index != index)
            .map(|(_, part)| part.text.len())
            .sum();
        let part = &mut self.parts[index];
        if snapshot {
            part.text.clear();
            part.truncated = truncated;
            part.final_item = true;
        } else if part.final_item {
            return;
        }
        part.truncated |= append_bounded_text(
            &mut part.text,
            text,
            CHAT_TEXT_BYTES.saturating_sub(used_elsewhere),
        );
    }

    fn has_text(&self) -> bool {
        self.full.as_ref().is_some_and(|(t, _)| !t.is_empty())
            || self.parts.iter().any(|p| !p.text.is_empty())
    }

    fn is_upgradeable_anonymous_for_snapshot(&self, snapshot_text: &str) -> bool {
        self.full.is_none()
            && (self.parts.is_empty()
                || (self.parts.len() == 1
                    && self.parts[0].item_id.is_none()
                    && snapshot_text.starts_with(&self.parts[0].text)))
    }

    fn render(&self, loss: bool, streaming: bool) -> (String, bool) {
        if let Some((text, truncated)) = &self.full {
            return (redact_assistant(text, *truncated), *truncated);
        }
        let mut text = String::new();
        // A final snapshot carries the whole text, so a dropped live update cannot have cut it.
        let complete = !self.parts.is_empty() && self.parts.iter().all(|part| part.final_item);
        let mut truncated = self.bounded || (loss && !complete);
        for part in &self.parts {
            if !text.is_empty() && part.item_id.is_some() {
                truncated |= append_bounded_text(&mut text, "\n\n", CHAT_TEXT_BYTES);
            }
            truncated |=
                part.truncated | append_bounded_text(&mut text, &part.text, CHAT_TEXT_BYTES);
        }
        // The next delta may finish a secret. Avoid exposing a partial credential as a live token.
        let hide_tail = self
            .parts
            .last()
            .is_some_and(|part| part.truncated || (!part.final_item && (streaming || loss)));
        (redact_assistant(&text, hide_tail), truncated)
    }
}

fn redact_assistant(text: &str, hide_tail: bool) -> String {
    let visible = if hide_tail && !text.ends_with(char::is_whitespace) {
        let ws_idx = text.rfind(char::is_whitespace);
        let tail_start = match ws_idx {
            Some(idx) => idx + text[idx..].chars().next().map_or(0, char::len_utf8),
            None => 0,
        };
        if could_be_secret_token_prefix(&text[tail_start..]) {
            &text[..ws_idx.unwrap_or(0)]
        } else {
            text
        }
    } else {
        text
    };
    bounded_chat_text(visible, CHAT_TEXT_BYTES).0
}

struct CapturedEntry {
    key: EntryKey,
    entry: ChatEntry,
    assistant: AssistantText,
    dirty: bool,
    /// True once at least one snapshot of this entry has been handed to the ordered SQLite writer.
    persisted: bool,
    /// Sealed at a mid-turn steer boundary so post-steer anonymous chunks start fresh rows below
    /// the steered user prompt instead of appending into pre-steer bubbles.
    sealed: bool,
}

type ChatWriteBatch = (Vec<ChatEntry>, Option<oneshot::Sender<()>>);

pub(crate) struct ChatCapture {
    fence: SessionFence,
    lead_thread: String,
    target: ThreadScope,
    transcript: ChatTranscript,
    /// Terminal statuses observed per `(thread_key, turn_id)` via `settle_turn`, so evicted
    /// subagent entries inherit their own turn's outcome instead of the parent lead's status.
    settled_turns: HashMap<(String, String), ChatTurnStatus>,
    early: Vec<FencedDriverEvent>,
    early_bytes: usize,
    writer: mpsc::Sender<ChatWriteBatch>,
    write_task: JoinHandle<()>,
    review: HashMap<String, crate::turn_changes::PendingChanges>,
    review_store: SqliteStore,
    review_events: broadcast::Sender<DaemonEvent>,
    cwd: std::path::PathBuf,
    operation_id: String,
}

pub(crate) fn broadcast_entry(
    events: &broadcast::Sender<DaemonEvent>,
    daemon_epoch: i64,
    entry: ChatEntry,
) {
    let _ = events.send(DaemonEvent::ChatUpsert {
        daemon_epoch,
        thread_key: entry.thread_key.clone(),
        entries: vec![entry],
    });
}

impl ChatCapture {
    pub(crate) fn new(
        store: SqliteStore,
        events: broadcast::Sender<DaemonEvent>,
        fence: SessionFence,
        seat: &SeatInstance,
        op: &OperationRecord,
        cwd: &str,
    ) -> Self {
        let lead_thread = if op.kind == OperationKind::ProjectTalk {
            format!("pod:{}", seat.project_id)
        } else {
            seat.seat_id.clone()
        };
        Self::new_inner(
            store,
            events,
            fence,
            seat,
            op.op_id.clone(),
            lead_thread,
            op.target_thread.clone(),
            cwd,
        )
    }

    pub(crate) fn new_wake(
        store: SqliteStore,
        events: broadcast::Sender<DaemonEvent>,
        fence: SessionFence,
        seat: &SeatInstance,
        wake_id: String,
        cwd: &str,
    ) -> Self {
        Self::new_inner(
            store,
            events,
            fence,
            seat,
            wake_id,
            seat.seat_id.clone(),
            ThreadScope::Lead,
            cwd,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn new_inner(
        store: SqliteStore,
        events: broadcast::Sender<DaemonEvent>,
        fence: SessionFence,
        seat: &SeatInstance,
        operation_id: String,
        lead_thread: String,
        target: ThreadScope,
        cwd: &str,
    ) -> Self {
        let review_store = store.clone();
        let review_events = events.clone();
        let (writer, mut batches) = mpsc::channel::<ChatWriteBatch>(2);
        let op_id_for_writer = operation_id.clone();
        let harness_session_id = fence.harness_session_id.clone();
        let epoch = fence.daemon_epoch;
        let write_task = tokio::spawn(async move {
            while let Some((mut batch, ack)) = batches.recv().await {
                if !batch.is_empty() {
                    match store
                        .write_chat_batch_for_session(
                            &op_id_for_writer,
                            harness_session_id.as_deref(),
                            &mut batch,
                        )
                        .await
                    {
                        Ok(()) => {
                            let mut threads: BTreeMap<String, Vec<ChatEntry>> = BTreeMap::new();
                            for entry in batch {
                                threads
                                    .entry(entry.thread_key.clone())
                                    .or_default()
                                    .push(entry);
                            }
                            for (thread_key, entries) in threads {
                                let _ = events.send(DaemonEvent::ChatUpsert {
                                    daemon_epoch: epoch,
                                    thread_key,
                                    entries,
                                });
                            }
                        }
                        Err(error) => {
                            tracing::warn!(%error, op_id = %op_id_for_writer, "chat batch persistence failed")
                        }
                    }
                }
                if let Some(ack) = ack {
                    let _ = ack.send(());
                }
            }
        });
        Self {
            fence,
            lead_thread,
            target,
            transcript: ChatTranscript::new(seat),
            settled_turns: HashMap::new(),
            early: Vec::new(),
            early_bytes: 0,
            writer,
            write_task,
            review: HashMap::new(),
            review_store,
            review_events,
            cwd: cwd.into(),
            operation_id,
        }
    }

    pub(crate) fn matches_fence(&self, event: &FencedDriverEvent) -> bool {
        event.belongs_to(&self.fence)
    }

    pub(crate) fn name_child(&mut self, child_id: &str, nickname: &str) {
        if valid_id(child_id) && self.transcript.child_names.len() < MAX_ENTRIES {
            self.transcript.child_names.insert(
                child_id.to_owned(),
                bounded_chat_text(nickname, CHAT_IDENTIFIER_BYTES).0,
            );
        }
    }

    pub(crate) fn note_loss(&mut self) {
        self.transcript.note_loss();
    }

    pub(crate) fn acknowledge(&mut self, turn_id: &str) {
        for event in std::mem::take(&mut self.early) {
            self.ingest(event, Some(turn_id));
        }
        self.early_bytes = 0;
    }

    fn thread_key(&self, scope: &ThreadScope, origin: EventOrigin) -> String {
        match scope {
            ThreadScope::Lead if origin == EventOrigin::LiveTurn => self.lead_thread.clone(),
            ThreadScope::Lead => self.fence.seat_id.clone(),
            ThreadScope::Child { child_id, .. } => {
                format!("child:{}:{child_id}", self.fence.seat_id)
            }
        }
    }

    pub(crate) fn ingest(&mut self, envelope: FencedDriverEvent, active_turn: Option<&str>) {
        if !self.matches_fence(&envelope)
            || !matches!(
                envelope.origin,
                EventOrigin::LiveTurn | EventOrigin::AutonomousWake
            )
        {
            return;
        }
        let Some(turn_id) = envelope.event.chat_turn_id().map(str::to_owned) else {
            return;
        };
        if !valid_id(&turn_id)
            || matches!(&envelope.thread_scope, ThreadScope::Child { child_id, .. } if !valid_id(child_id))
        {
            self.note_loss();
            return;
        }
        let target = same_thread(&self.target, &envelope.thread_scope);
        if envelope.origin == EventOrigin::LiveTurn {
            if target && active_turn.is_none() {
                let bytes = acr_drivers::transport::estimate_fenced_event_bytes(&envelope);
                if self.early.len() < MAX_EARLY_EVENTS
                    && self.early_bytes.saturating_add(bytes) <= MAX_EARLY_BYTES
                {
                    self.early_bytes += bytes;
                    self.early.push(envelope);
                } else {
                    self.note_loss();
                }
                return;
            }
            if (target && active_turn != Some(turn_id.as_str()))
                || (!target && matches!(envelope.thread_scope, ThreadScope::Lead))
            {
                return;
            }
        }
        let mut thread_key = self.thread_key(&envelope.thread_scope, envelope.origin);
        if matches!(
            envelope.event,
            DriverEvent::DiffUpdated { .. } | DriverEvent::FileEdited { .. }
        ) {
            if (!target && active_turn != Some(turn_id.as_str()))
                || self.review.len() >= 8 && !self.review.contains_key(&turn_id)
            {
                return;
            }
            if !target
                && self.target == ThreadScope::Lead
                && envelope.origin == EventOrigin::LiveTurn
            {
                thread_key.clone_from(&self.lead_thread);
            }
            self.review
                .entry(turn_id.clone())
                .or_default()
                .record(&envelope.event);
        }
        self.transcript.record(
            thread_key,
            turn_id,
            envelope.thread_scope,
            envelope.emitted_at,
            envelope.event,
        );
        if self.transcript.evicted_backlog.len() >= 64 {
            self.flush_live();
        }
    }

    pub(crate) fn record_turn_error(
        &mut self,
        scope: &ThreadScope,
        origin: EventOrigin,
        turn_id: Option<&str>,
        status: ChatTurnStatus,
        message: &str,
    ) {
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return;
        }
        let thread_key = self.thread_key(scope, origin);
        let turn_id = turn_id
            .filter(|id| !id.is_empty())
            .unwrap_or(&self.operation_id)
            .to_owned();
        if self.transcript.entries.iter().any(|captured| {
            captured.key == EntryKey::Error
                && captured.entry.thread_key == thread_key
                && captured.entry.turn_id == turn_id
        }) {
            return;
        }
        let (safe_text, truncated) = bounded_chat_text(trimmed, 2048);
        let safe_text = safe_text.trim().to_owned();
        if safe_text.is_empty() {
            return;
        }
        // Claude sends an API error (a usage limit, an unknown model) as a reply, then again as the
        // failed result. Keep one row: the reply becomes the error, unless it was already saved.
        if let Some(index) = latest_visible_in_turn(&self.transcript.entries, &thread_key, &turn_id)
        {
            let captured = &mut self.transcript.entries[index];
            if matches!(captured.key, EntryKey::Assistant(_))
                && bounded_chat_text(&captured.assistant.render(false, false).0, 2048)
                    .0
                    .trim()
                    == safe_text
            {
                if !captured.persisted {
                    captured.key = EntryKey::Error;
                    captured.entry.id = format!("turn-error-{}", Uuid::new_v4());
                }
                settle(captured, status);
                return;
            }
        }
        if !self.transcript.ensure_capacity(true) {
            return;
        }
        let mut assistant = AssistantText::default();
        assistant.apply(None, &safe_text, true, truncated);
        let now = Utc::now();
        self.transcript.entries.push(CapturedEntry {
            key: EntryKey::Error,
            assistant,
            dirty: true,
            persisted: false,
            sealed: false,
            entry: ChatEntry {
                rewound_at: None,
                attachments: Vec::new(),
                id: format!("turn-error-{}", Uuid::new_v4()),
                seq: 0,
                seat_id: self.fence.seat_id.clone(),
                project_id: self.transcript.project_id.clone(),
                thread_key,
                turn_id,
                created_at: now,
                updated_at: now,
                turn_status: status,
                truncated,
                content: ChatContent::Assistant {
                    text: safe_text,
                    author_label: self.transcript.author_label.clone(),
                },
            },
        });
    }

    pub(crate) fn settle_turn(
        &mut self,
        scope: &ThreadScope,
        origin: EventOrigin,
        turn_id: &str,
        outcome: &TurnOutcome,
    ) {
        let thread_key = self.thread_key(scope, origin);
        let status = match outcome {
            TurnOutcome::Completed => ChatTurnStatus::Completed,
            TurnOutcome::Interrupted | TurnOutcome::Cancelled => ChatTurnStatus::Interrupted,
            TurnOutcome::Failed { .. } | TurnOutcome::UsageLimit { .. } => ChatTurnStatus::Failed,
        };
        self.settled_turns
            .insert((thread_key.clone(), turn_id.to_owned()), status);
        for entry in &mut self.transcript.evicted_backlog {
            if entry.thread_key == thread_key && entry.turn_id == turn_id {
                entry.turn_status = status;
                entry.updated_at = Utc::now().max(entry.updated_at);
            }
        }
        for captured in &mut self.transcript.entries {
            if captured.entry.thread_key == thread_key && captured.entry.turn_id == turn_id {
                settle(captured, status);
            }
        }
        if let Some(error_message) = outcome.failure_message() {
            self.record_turn_error(
                scope,
                origin,
                Some(turn_id),
                ChatTurnStatus::Failed,
                error_message,
            );
        }
    }

    pub(crate) fn flush_live(&mut self) {
        let Ok(slot) = self.writer.try_reserve() else {
            return;
        };
        let batch = self.transcript.drain_flush_batch(false);
        if !batch.is_empty() {
            slot.send((batch, None));
        }
    }

    /// Marks all currently streaming entries for `child_id` as settled (`Completed` / `Failed` /
    /// etc.) when a background subagent transitions to `Idle` or `Completed` while pinned.
    pub(crate) fn settle_child(&mut self, child_id: &str, status: ChatTurnStatus) {
        let thread_key = format!("child:{}:{child_id}", self.fence.seat_id);
        for entry in &mut self.transcript.evicted_backlog {
            if entry.thread_key == thread_key && entry.turn_status == ChatTurnStatus::Streaming {
                entry.turn_status = status;
                entry.updated_at = Utc::now().max(entry.updated_at);
                self.settled_turns
                    .insert((entry.thread_key.clone(), entry.turn_id.clone()), status);
            }
        }
        for captured in &mut self.transcript.entries {
            if captured.entry.thread_key == thread_key
                && captured.entry.turn_status == ChatTurnStatus::Streaming
            {
                self.settled_turns.insert(
                    (
                        captured.entry.thread_key.clone(),
                        captured.entry.turn_id.clone(),
                    ),
                    status,
                );
                settle(captured, status);
            }
        }
    }

    /// Flushes all pending dirty/evicted entries and shuts down the background writer without
    /// altering `Streaming` status on still-active background child threads (used when handing a
    /// pinned session back to a new lead turn).
    pub(crate) async fn finish_preserving_streaming(mut self) {
        let batch = self.transcript.drain_flush_batch(false);
        if !batch.is_empty() {
            let _ = self.writer.send((batch, None)).await;
        }
        drop(self.writer);
        let _ = self.write_task.await;
    }

    /// Flushes all pre-steer captured entries to SQLite (waiting for the writer commit barrier so
    /// their `seq` values are finalized) and seals existing lead-thread segments so post-steer
    /// output starts new entries below the steered user message.
    pub(crate) async fn flush_and_seal_for_steer(&mut self, active_turn_id: Option<&str>) {
        for captured in &mut self.transcript.entries {
            if captured.entry.thread_key == self.lead_thread
                && active_turn_id.is_none_or(|turn_id| captured.entry.turn_id == turn_id)
            {
                captured.sealed = true;
            }
        }
        self.transcript.evicted_assistants.retain(|(thread, turn)| {
            thread != &self.lead_thread || active_turn_id.is_some_and(|active| turn != active)
        });
        let batch = self.transcript.drain_flush_batch(false);
        let (ack_tx, ack_rx) = oneshot::channel();
        if self.writer.send((batch, Some(ack_tx))).await.is_ok() {
            let _ = ack_rx.await;
        }
    }

    pub(crate) async fn finish(mut self, status: ChatTurnStatus, turn_id: Option<&str>) {
        if self.transcript.loss {
            if let Some(turn_id) = turn_id {
                let target_scope = self.target.clone();
                let thread = self.thread_key(&target_scope, EventOrigin::LiveTurn);
                let has_assistant = self.transcript.entries.iter().any(|c| {
                    matches!(c.key, EntryKey::Assistant(_))
                        && c.entry.turn_id == turn_id
                        && c.entry.thread_key == thread
                }) || self
                    .transcript
                    .evicted_assistants
                    .contains(&(thread.clone(), turn_id.to_owned()));
                if !has_assistant {
                    self.ingest(
                        FencedDriverEvent {
                            fence: self.fence.clone(),
                            thread_scope: target_scope,
                            origin: EventOrigin::LiveTurn,
                            emitted_at: Utc::now(),
                            event: DriverEvent::AssistantDelta {
                                turn_id: turn_id.to_owned(),
                                child_id: None,
                                item_id: None,
                                text_delta: String::new(),
                            },
                        },
                        Some(turn_id),
                    );
                }
            }
        }
        let target_thread = match &self.target {
            ThreadScope::Lead => self.lead_thread.clone(),
            ThreadScope::Child { child_id, .. } => {
                format!("child:{}:{child_id}", self.fence.seat_id)
            }
        };
        for entry in &mut self.transcript.evicted_backlog {
            if entry.turn_status == ChatTurnStatus::Streaming {
                entry.turn_status = self
                    .settled_turns
                    .get(&(entry.thread_key.clone(), entry.turn_id.clone()))
                    .copied()
                    .unwrap_or_else(|| {
                        let is_target = Some(entry.turn_id.as_str()) == turn_id
                            && entry.thread_key == target_thread;
                        if is_target || status == ChatTurnStatus::Interrupted {
                            status
                        } else {
                            ChatTurnStatus::Indeterminate
                        }
                    });
                entry.updated_at = Utc::now().max(entry.updated_at);
            }
        }
        for captured in &mut self.transcript.entries {
            if captured.entry.turn_status == ChatTurnStatus::Streaming {
                let is_target = Some(captured.entry.turn_id.as_str()) == turn_id
                    && captured.entry.thread_key == target_thread;
                settle(
                    captured,
                    if is_target || status == ChatTurnStatus::Interrupted {
                        status
                    } else {
                        ChatTurnStatus::Indeterminate
                    },
                );
            }
        }
        for (turn_id, pending) in std::mem::take(&mut self.review) {
            let cwd = self.cwd.clone();
            let Ok(changes) = tokio::task::spawn_blocking(move || pending.build(&cwd)).await else {
                continue;
            };
            if changes.is_empty() {
                self.transcript
                    .entries
                    .retain(|entry| entry.key != EntryKey::Diff || entry.entry.turn_id != turn_id);
                continue;
            }
            let summary = changes.summary();
            match self
                .review_store
                .store_turn_changes_reporting_prune_error(
                    &self.operation_id,
                    &turn_id,
                    &changes.into_files(),
                )
                .await
            {
                Ok(prune_warn) => {
                    if let Some(error) = prune_warn {
                        tracing::warn!(
                            op_id = %self.operation_id,
                            turn_id = %turn_id,
                            %error,
                            "could not read guild settings for retention.changeTurns; skipped turn-change pruning"
                        );
                    }
                    for captured in self
                        .transcript
                        .entries
                        .iter_mut()
                        .filter(|entry| entry.entry.turn_id == turn_id)
                    {
                        if let ChatContent::Diff { summary: text } = &mut captured.entry.content {
                            text.clone_from(&summary);
                        }
                    }
                    let _ = self.review_events.send(DaemonEvent::TurnChangesUpdated {
                        daemon_epoch: self.fence.daemon_epoch,
                        seat_id: self.fence.seat_id.clone(),
                        turn_id,
                    });
                }
                Err(error) => {
                    self.transcript.entries.retain(|entry| {
                        entry.key != EntryKey::Diff || entry.entry.turn_id != turn_id
                    });
                    tracing::warn!(%error, "turn changes persistence failed");
                }
            }
        }
        let batch = self.transcript.drain_flush_batch(true);
        if !batch.is_empty() {
            let _ = self.writer.send((batch, None)).await;
        }
        drop(self.writer);
        let _ = self.write_task.await;
        if self.transcript.evicted_any {
            let target_thread_turn = turn_id.map(|id| (target_thread.as_str(), id));
            match self
                .review_store
                .settle_streaming_chat_entries(
                    &self.operation_id,
                    target_thread_turn,
                    status,
                    &self.settled_turns,
                )
                .await
            {
                Ok(settled) if !settled.is_empty() => {
                    let mut threads: BTreeMap<String, Vec<ChatEntry>> = BTreeMap::new();
                    for entry in settled {
                        threads
                            .entry(entry.thread_key.clone())
                            .or_default()
                            .push(entry);
                    }
                    for (thread_key, entries) in threads {
                        let _ = self.review_events.send(DaemonEvent::ChatUpsert {
                            daemon_epoch: self.fence.daemon_epoch,
                            thread_key,
                            entries,
                        });
                    }
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!(%error, op_id = %self.operation_id, "settling evicted chat entries failed");
                }
            }
        }
    }
}

/// Shared in-memory timeline. The caller owns routing and persistence, so a side
/// question can use the same redaction and item reconciliation without a writer.
pub(crate) struct ChatTranscript {
    // Ephemeral entries never go through SQLite's AUTOINCREMENT.
    side_question_seq: i64,
    seat_id: String,
    project_id: String,
    author_label: String,
    child_names: HashMap<String, String>,
    loss: bool,
    entries: Vec<CapturedEntry>,
    /// Ordered overflow queue for entries evicted from `entries` before `flush_live` drained them;
    /// always flushed ahead of `entries` so SQLite `seq` order never reverses.
    evicted_backlog: Vec<ChatEntry>,
    /// Set once any entry is evicted out of `entries`, so `finish()` settles any evicted rows still
    /// marked `streaming` in SQLite and broadcasts their terminal state.
    evicted_any: bool,
    /// `(thread_key, turn_id)` pairs that already emitted non-empty assistant text in an evicted
    /// entry since the last steer boundary, so turn-wide fallback snapshots will not duplicate them.
    evicted_assistants: HashSet<(String, String)>,
}

impl ChatTranscript {
    pub(crate) fn new(seat: &SeatInstance) -> Self {
        Self {
            side_question_seq: 0,
            seat_id: seat.seat_id.clone(),
            project_id: seat.project_id.clone(),
            author_label: bounded_chat_text(&seat.display_name, CHAT_IDENTIFIER_BYTES).0,
            child_names: HashMap::new(),
            loss: false,
            entries: Vec::new(),
            evicted_backlog: Vec::new(),
            evicted_any: false,
            evicted_assistants: HashSet::new(),
        }
    }

    pub(crate) fn push_side_question(&mut self, id: &str, event: DriverEvent) {
        self.record(
            id.to_owned(),
            id.to_owned(),
            ThreadScope::Lead,
            Utc::now(),
            event,
        );
        if let Some(last) = self.entries.last_mut().filter(|last| last.entry.seq == 0) {
            self.side_question_seq += 1;
            last.entry.seq = self.side_question_seq;
        }
    }

    pub(crate) fn side_question_batch(&mut self, status: Option<ChatTurnStatus>) -> Vec<ChatEntry> {
        if let Some(status) = status {
            for entry in &mut self.entries {
                settle(entry, status);
            }
        }
        self.drain_flush_batch(false)
    }

    /// Some live text of this turn was dropped. Only text without a final snapshot can miss it.
    pub(crate) fn note_loss(&mut self) {
        if !self.loss {
            self.loss = true;
            for captured in &mut self.entries {
                captured.dirty = true;
            }
        }
    }

    fn record(
        &mut self,
        thread_key: String,
        turn_id: String,
        thread_scope: ThreadScope,
        emitted_at: chrono::DateTime<Utc>,
        event: DriverEvent,
    ) {
        let key = match &event {
            DriverEvent::ToolStarted { tool_call_id, .. }
            | DriverEvent::ToolCompleted { tool_call_id, .. } => {
                // Native tool IDs are only used within this session, never serialized to the UI.
                if !valid_id(tool_call_id) {
                    self.note_loss();
                    return;
                }
                EntryKey::Tool(tool_call_id.clone())
            }
            DriverEvent::DiffUpdated { .. } | DriverEvent::FileEdited { .. } => EntryKey::Diff,
            DriverEvent::PlanUpdated { .. } => EntryKey::Plan,
            DriverEvent::Thinking { item_id, .. } => {
                EntryKey::Thinking(item_id.clone().filter(|id| valid_id(id)))
            }
            DriverEvent::TurnActivity {
                activity: TurnActivity::Retrying { .. },
                ..
            } => EntryKey::Retry,
            DriverEvent::TurnActivity { .. } => EntryKey::Compaction,
            DriverEvent::TaskSummary { .. } => EntryKey::Status,
            DriverEvent::ChildPrompt { item_id, .. } => {
                EntryKey::ChildPrompt(item_id.clone().filter(|id| valid_id(id)))
            }
            DriverEvent::AssistantDelta { item_id, .. }
            | DriverEvent::AssistantSnapshot { item_id, .. } => {
                EntryKey::Assistant(item_id.clone().filter(|id| valid_id(id)))
            }
            _ => return,
        };
        let starts_compaction = matches!(
            event,
            DriverEvent::TurnActivity {
                activity: TurnActivity::Compacting,
                ..
            }
        );
        let snapshot_text = match &event {
            DriverEvent::AssistantSnapshot { text, .. } => Some(text.as_str()),
            _ => None,
        };
        let is_turn_wide_fallback =
            matches!(event, DriverEvent::AssistantSnapshot { item_id: None, .. });
        let existing = if is_turn_wide_fallback {
            let assistant_indices: Vec<usize> = self
                .entries
                .iter()
                .enumerate()
                .filter(|(_, c)| {
                    !c.sealed
                        && c.entry.thread_key == thread_key
                        && c.entry.turn_id == turn_id
                        && matches!(c.key, EntryKey::Assistant(_))
                })
                .map(|(idx, _)| idx)
                .collect();
            let any_non_empty = assistant_indices
                .iter()
                .any(|&idx| self.entries[idx].assistant.has_text())
                || self
                    .evicted_assistants
                    .contains(&(thread_key.clone(), turn_id.clone()));
            if any_non_empty {
                let single_trailing_anonymous = assistant_indices.len() == 1
                    && self.entries[assistant_indices[0]].key == EntryKey::Assistant(None)
                    && latest_visible_in_turn(&self.entries, &thread_key, &turn_id)
                        == Some(assistant_indices[0]);
                if single_trailing_anonymous && !snapshot_text.unwrap_or_default().is_empty() {
                    Some(assistant_indices[0])
                } else {
                    // Turn-wide fallback must never erase or duplicate already-captured assistant segments.
                    return;
                }
            } else {
                latest_visible_in_turn(&self.entries, &thread_key, &turn_id).filter(|&idx| {
                    !self.entries[idx].sealed && self.entries[idx].key == EntryKey::Assistant(None)
                })
            }
        } else {
            find_entry(
                &self.entries,
                &key,
                &thread_key,
                &turn_id,
                starts_compaction,
                snapshot_text,
            )
        };
        let high_priority = matches!(
            key,
            EntryKey::Assistant(_) | EntryKey::ChildPrompt(_) | EntryKey::Error
        );
        let index = match existing {
            Some(index) => {
                if matches!(self.entries[index].key, EntryKey::Assistant(None))
                    && matches!(key, EntryKey::Assistant(Some(_)))
                {
                    self.entries[index].key = key;
                }
                index
            }
            None if self.ensure_capacity(high_priority) => {
                let content = match key {
                    EntryKey::Assistant(_) => {
                        let name = match &thread_scope {
                            ThreadScope::Child { child_id, .. } => {
                                self.child_names.get(child_id).unwrap_or(&self.author_label)
                            }
                            ThreadScope::Lead => &self.author_label,
                        };
                        ChatContent::Assistant {
                            text: String::new(),
                            author_label: name.clone(),
                        }
                    }
                    EntryKey::ChildPrompt(_) => ChatContent::Assistant {
                        text: String::new(),
                        author_label: self.author_label.clone(),
                    },
                    EntryKey::Diff => ChatContent::Diff {
                        summary: String::new(),
                    },
                    EntryKey::Plan => ChatContent::Plan {
                        text: String::new(),
                    },
                    EntryKey::Thinking(_) => ChatContent::Thinking {
                        text: String::new(),
                    },
                    EntryKey::Compaction | EntryKey::Retry => ChatContent::Activity {
                        activity: ChatActivityKind::Compacting,
                        attempt: None,
                        max_attempts: None,
                    },
                    EntryKey::Status | EntryKey::Error => ChatContent::Status {
                        text: String::new(),
                    },
                    EntryKey::Tool(_) => ChatContent::ToolCall {
                        tool_name: "Tool".into(),
                        input: String::new(),
                        output: None,
                        succeeded: None,
                        category: None,
                        parsed_command: None,
                        parsed_output: None,
                    },
                };
                let entry_id = match (&key, &thread_scope) {
                    (EntryKey::ChildPrompt(Some(item_id)), ThreadScope::Child { child_id, .. }) => {
                        deterministic_child_prompt_id(&self.seat_id, child_id, item_id)
                    }
                    (EntryKey::ChildPrompt(_), _) => {
                        format!("{CHILD_PROMPT_ID_PREFIX}{}", Uuid::new_v4())
                    }
                    _ => Uuid::new_v4().to_string(),
                };
                let initial_status = if matches!(key, EntryKey::ChildPrompt(_)) {
                    ChatTurnStatus::Completed
                } else {
                    ChatTurnStatus::Streaming
                };
                self.entries.push(CapturedEntry {
                    key,
                    assistant: AssistantText::default(),
                    dirty: true,
                    persisted: false,
                    sealed: false,
                    entry: ChatEntry {
                        rewound_at: None,
                        attachments: Vec::new(),
                        id: entry_id,
                        seq: 0,
                        seat_id: self.seat_id.clone(),
                        project_id: self.project_id.clone(),
                        thread_key,
                        turn_id,
                        created_at: emitted_at,
                        updated_at: emitted_at,
                        turn_status: initial_status,
                        truncated: false,
                        content,
                    },
                });
                self.entries.len() - 1
            }
            None => {
                self.note_loss();
                return;
            }
        };
        let captured = &mut self.entries[index];
        captured.dirty = true;
        captured.entry.updated_at = captured.entry.updated_at.max(emitted_at);
        match (event, &mut captured.entry.content) {
            (
                DriverEvent::AssistantDelta {
                    item_id,
                    text_delta,
                    ..
                },
                ChatContent::Assistant { .. },
            ) => {
                captured.assistant.apply(
                    item_id.filter(|id| valid_id(id)),
                    &text_delta,
                    false,
                    false,
                );
            }
            (
                DriverEvent::AssistantSnapshot {
                    item_id,
                    text,
                    truncated,
                    ..
                },
                ChatContent::Assistant { .. },
            ) => {
                if item_id.as_ref().is_some_and(|id| !valid_id(id)) {
                    captured.assistant.bounded = true;
                } else {
                    captured.assistant.apply(item_id, &text, true, truncated);
                }
            }
            (
                DriverEvent::ToolStarted {
                    tool_name,
                    input,
                    category,
                    parsed_command,
                    ..
                },
                ChatContent::ToolCall {
                    tool_name: name,
                    input: saved,
                    category: saved_category,
                    parsed_command: saved_parsed_command,
                    ..
                },
            ) => {
                *saved_category = category.filter(|category| {
                    category.len() <= 32
                        && category
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
                });
                let (tool_name, name_truncated) =
                    bounded_chat_text(&tool_name, CHAT_IDENTIFIER_BYTES);
                *name = tool_name;
                let wrapper = serde_json::Map::from_iter([("input".into(), input)]);
                let safe = redact_json_map(&wrapper);
                let (input, trimmed) =
                    bounded_chat_text(&safe["input"].to_string(), CHAT_TEXT_BYTES);
                *saved = input;
                *saved_parsed_command = parsed_command.map(sanitize_parsed_tool_command);
                captured.entry.truncated |= trimmed || name_truncated;
            }
            (
                DriverEvent::ToolCompleted {
                    succeeded,
                    output_summary,
                    parsed_output,
                    ..
                },
                ChatContent::ToolCall {
                    succeeded: result,
                    output,
                    parsed_output: saved_parsed_output,
                    ..
                },
            ) => {
                *result = Some(succeeded);
                if let Some(summary) = output_summary {
                    // `limits.toolOutputKb`, the same for every CLI. Agents get the full output
                    // from their CLI; this copy is only for the chat.
                    let (summary, trimmed) = bounded_chat_text(&summary, tool_output_max_bytes());
                    *output = Some(summary);
                    captured.entry.truncated |= trimmed;
                }
                if let Some(parsed) = parsed_output {
                    *saved_parsed_output = Some(sanitize_parsed_tool_output(parsed));
                }
            }
            (
                DriverEvent::Thinking {
                    item_id,
                    text,
                    snapshot,
                    ..
                },
                ChatContent::Thinking { .. },
            ) => {
                captured
                    .assistant
                    .apply(item_id.filter(|id| valid_id(id)), &text, snapshot, false);
            }
            (
                DriverEvent::TurnActivity { activity, .. },
                ChatContent::Activity {
                    activity: kind,
                    attempt: saved_attempt,
                    max_attempts: saved_max,
                },
            ) => {
                (*kind, *saved_attempt, *saved_max) = match activity {
                    TurnActivity::Compacting => (ChatActivityKind::Compacting, None, None),
                    TurnActivity::Compacted => (ChatActivityKind::Compacted, None, None),
                    TurnActivity::CompactionFailed => {
                        (ChatActivityKind::CompactionFailed, None, None)
                    }
                    TurnActivity::Retrying {
                        attempt,
                        max_attempts,
                    } => {
                        let counted = attempt > 0 && max_attempts > 0;
                        (
                            ChatActivityKind::Retrying,
                            counted.then_some(attempt),
                            counted.then_some(max_attempts),
                        )
                    }
                };
            }
            (DriverEvent::TaskSummary { text, .. }, ChatContent::Status { text: saved }) => {
                let line = text.unwrap_or_default();
                let line = line.lines().next().unwrap_or_default().trim();
                *saved = bounded_chat_text(&redact_sensitive_text(line), 256).0;
            }
            (DriverEvent::ChildPrompt { text, .. }, ChatContent::Assistant { .. }) => {
                let redacted = redact_sensitive_text(&text);
                let (bounded, truncated) = bounded_chat_text(&redacted, CHAT_TEXT_BYTES);
                captured.assistant.apply(None, &bounded, true, truncated);
                captured.entry.turn_status = ChatTurnStatus::Completed;
                captured.entry.truncated |= truncated;
            }
            (DriverEvent::PlanUpdated { text, .. }, ChatContent::Plan { text: saved }) => {
                let (text, truncated) = bounded_chat_text(&text, 64 * 1024);
                *saved = text;
                captured.entry.truncated |= truncated;
            }
            _ => {}
        }
    }

    /// Ensures `self.entries` has room for another entry without dropping long-turn outputs.
    /// Evicts the oldest settled/inactive entry (preferring ones already flushed to SQLite); if
    /// all inactive entries are still dirty, snapshots the oldest one into `evicted_backlog` so
    /// the ordered SQLite writer persists it ahead of newer entries.
    fn ensure_capacity(&mut self, high_priority: bool) -> bool {
        if self.entries.len() < MAX_ENTRIES {
            return true;
        }
        let mut latest_visible_by_turn: HashMap<(&str, &str), usize> = HashMap::new();
        for (idx, captured) in self.entries.iter().enumerate() {
            if !is_invisible_in_timeline(&captured.key) {
                latest_visible_by_turn.insert(
                    (
                        captured.entry.thread_key.as_str(),
                        captured.entry.turn_id.as_str(),
                    ),
                    idx,
                );
            }
        }
        let is_evictable_inactive = |idx: usize, captured: &CapturedEntry| -> bool {
            if matches!(
                captured.key,
                EntryKey::Diff | EntryKey::Status | EntryKey::Error
            ) {
                return false;
            }
            let is_open_tail = !captured.sealed
                && latest_visible_by_turn
                    .get(&(
                        captured.entry.thread_key.as_str(),
                        captured.entry.turn_id.as_str(),
                    ))
                    .copied()
                    == Some(idx);
            if is_open_tail {
                return false;
            }
            match &captured.key {
                EntryKey::Tool(_) => matches!(
                    captured.entry.content,
                    ChatContent::ToolCall {
                        succeeded: Some(_),
                        ..
                    }
                ),
                EntryKey::Compaction => !matches!(
                    captured.entry.content,
                    ChatContent::Activity {
                        activity: ChatActivityKind::Compacting,
                        ..
                    }
                ),
                _ => true,
            }
        };

        // 1. Best case: already flushed to SQLite and inactive: drop straight from RAM.
        let clean_idx = self
            .entries
            .iter()
            .enumerate()
            .find(|&(idx, c)| c.persisted && !c.dirty && is_evictable_inactive(idx, c))
            .map(|(idx, _)| idx);
        if let Some(idx) = clean_idx {
            self.evict_at(idx, false);
            return true;
        }

        // 2. Inactive but not yet flushed: queue its snapshot into the ordered backlog.
        if self.evicted_backlog.len() < MAX_EVICTED_BACKLOG {
            let dirty_inactive_idx = self
                .entries
                .iter()
                .enumerate()
                .find(|&(idx, c)| is_evictable_inactive(idx, c))
                .map(|(idx, _)| idx);
            if let Some(idx) = dirty_inactive_idx {
                self.evict_at(idx, true);
                return true;
            }

            // 3. High-priority entries (Assistant reply or turn Error) must never be dropped
            // because concurrent in-flight tools filled the live window.
            if high_priority {
                let fallback_idx = self
                    .entries
                    .iter()
                    .enumerate()
                    .find(|&(_, c)| {
                        !matches!(
                            c.key,
                            EntryKey::Diff
                                | EntryKey::Status
                                | EntryKey::Error
                                | EntryKey::Assistant(_)
                                | EntryKey::ChildPrompt(_)
                        )
                    })
                    .map(|(idx, _)| idx);
                if let Some(idx) = fallback_idx {
                    self.evict_at(idx, true);
                    return true;
                }
            }
        }
        false
    }

    fn evict_at(&mut self, index: usize, queue_snapshot: bool) {
        let mut removed = self.entries.remove(index);
        if matches!(removed.key, EntryKey::Assistant(_))
            && !removed.sealed
            && removed.assistant.has_text()
        {
            self.evicted_assistants.insert((
                removed.entry.thread_key.clone(),
                removed.entry.turn_id.clone(),
            ));
        }
        if queue_snapshot && removed.key != EntryKey::Diff {
            self.evicted_backlog
                .push(snapshot_one(&mut removed, self.loss));
        }
        self.evicted_any = true;
    }

    fn drain_flush_batch(&mut self, all: bool) -> Vec<ChatEntry> {
        let mut batch = std::mem::take(&mut self.evicted_backlog);
        batch.extend(snapshot_entries(&mut self.entries, self.loss, all));
        batch
    }
}

fn is_invisible_in_timeline(key: &EntryKey) -> bool {
    matches!(key, EntryKey::Status | EntryKey::Diff)
}

/// The last visible timeline entry in `(thread_key, turn_id)`, skipping invisible/deferred rows
/// (`Status`, `Diff`) so mid-stream status updates do not split adjacent text or thinking deltas.
fn latest_visible_in_turn(
    entries: &[CapturedEntry],
    thread_key: &str,
    turn_id: &str,
) -> Option<usize> {
    entries.iter().rposition(|captured| {
        captured.entry.thread_key == thread_key
            && captured.entry.turn_id == turn_id
            && !is_invisible_in_timeline(&captured.key)
    })
}

/// The entry an event updates. Anonymous thinking and assistant deltas continue only the turn's
/// latest visible entry; native-id assistant snapshots match their id or upgrade a compatible
/// trailing anonymous assistant entry; a starting compaction reuses a row only while still compacting.
fn find_entry(
    entries: &[CapturedEntry],
    key: &EntryKey,
    thread_key: &str,
    turn_id: &str,
    starts_compaction: bool,
    snapshot_text: Option<&str>,
) -> Option<usize> {
    let same_turn = |captured: &CapturedEntry| {
        captured.entry.thread_key == thread_key && captured.entry.turn_id == turn_id
    };
    match key {
        EntryKey::Thinking(None) => {
            return latest_visible_in_turn(entries, thread_key, turn_id).filter(|&index| {
                !entries[index].sealed && entries[index].key == EntryKey::Thinking(None)
            });
        }
        EntryKey::Assistant(None) => {
            return latest_visible_in_turn(entries, thread_key, turn_id).filter(|&index| {
                !entries[index].sealed && entries[index].key == EntryKey::Assistant(None)
            });
        }
        EntryKey::Assistant(Some(_)) => {
            if let Some(index) = entries
                .iter()
                .rposition(|captured| captured.key == *key && same_turn(captured))
            {
                return Some(index);
            }
            if let Some(text) = snapshot_text {
                return latest_visible_in_turn(entries, thread_key, turn_id).filter(|&index| {
                    !entries[index].sealed
                        && entries[index].key == EntryKey::Assistant(None)
                        && entries[index]
                            .assistant
                            .is_upgradeable_anonymous_for_snapshot(text)
                });
            }
            return None;
        }
        EntryKey::ChildPrompt(Some(_)) => {
            return entries.iter().rposition(|captured| {
                captured.key == *key && captured.entry.thread_key == thread_key
            });
        }
        _ => {}
    }
    let index = entries
        .iter()
        .rposition(|captured| captured.key == *key && same_turn(captured))?;
    let finished = !matches!(
        entries[index].entry.content,
        ChatContent::Activity {
            activity: ChatActivityKind::Compacting,
            ..
        }
    );
    (!(starts_compaction && *key == EntryKey::Compaction && finished)).then_some(index)
}

fn same_thread(a: &ThreadScope, b: &ThreadScope) -> bool {
    match (a, b) {
        (ThreadScope::Lead, ThreadScope::Lead) => true,
        (ThreadScope::Child { child_id: a, .. }, ThreadScope::Child { child_id: b, .. }) => a == b,
        _ => false,
    }
}

fn deterministic_child_prompt_id(seat_id: &str, child_id: &str, item_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(seat_id.as_bytes());
    hasher.update([0u8]);
    hasher.update(child_id.as_bytes());
    hasher.update([0u8]);
    hasher.update(item_id.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(24);
    for byte in &digest[..12] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("{CHILD_PROMPT_ID_PREFIX}{hex}")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= CHAT_IDENTIFIER_BYTES && !id.chars().any(char::is_control)
}

fn settle(captured: &mut CapturedEntry, status: ChatTurnStatus) {
    captured.entry.turn_status = status;
    captured.entry.updated_at = Utc::now().max(captured.entry.updated_at);
    captured.dirty = true;
}

fn snapshot_one(captured: &mut CapturedEntry, loss: bool) -> ChatEntry {
    captured.dirty = false;
    captured.persisted = true;
    let mut entry = captured.entry.clone();
    if let ChatContent::Assistant { text, .. } | ChatContent::Thinking { text } = &mut entry.content
    {
        let (rendered, truncated) = captured.assistant.render(
            loss || entry.turn_status == ChatTurnStatus::Indeterminate,
            entry.turn_status == ChatTurnStatus::Streaming,
        );
        *text = rendered;
        entry.truncated = truncated;
    }
    entry
}

fn snapshot_entries(entries: &mut [CapturedEntry], loss: bool, all: bool) -> Vec<ChatEntry> {
    entries
        .iter_mut()
        .filter(|entry| all || entry.dirty && entry.key != EntryKey::Diff)
        .map(|captured| snapshot_one(captured, loss))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn captured(key: EntryKey, turn_id: &str, content: ChatContent) -> CapturedEntry {
        CapturedEntry {
            key,
            assistant: AssistantText::default(),
            dirty: false,
            persisted: false,
            sealed: false,
            entry: ChatEntry {
                id: Uuid::new_v4().to_string(),
                seq: 0,
                seat_id: "seat".into(),
                project_id: "project".into(),
                thread_key: "seat".into(),
                turn_id: turn_id.into(),
                created_at: Utc::now(),
                updated_at: Utc::now(),
                rewound_at: None,
                turn_status: ChatTurnStatus::Streaming,
                truncated: false,
                attachments: Vec::new(),
                content,
            },
        }
    }

    #[test]
    fn thinking_blocks_split_around_other_output_and_compactions_get_rows() {
        let thinking = || ChatContent::Thinking {
            text: String::new(),
        };
        let mut entries = vec![captured(EntryKey::Thinking(None), "turn", thinking())];
        let find = |entries: &[CapturedEntry], key: EntryKey, compacting| {
            find_entry(entries, &key, "seat", "turn", compacting, None)
        };
        // Anonymous thought chunks continue the block while nothing else came after it.
        assert_eq!(find(&entries, EntryKey::Thinking(None), false), Some(0));
        entries.push(captured(
            EntryKey::Tool("tool".into()),
            "turn",
            ChatContent::ToolCall {
                tool_name: "Read".into(),
                input: String::new(),
                output: None,
                succeeded: None,
                category: None,
                parsed_command: None,
                parsed_output: None,
            },
        ));
        assert_eq!(find(&entries, EntryKey::Thinking(None), false), None);
        // Native ids always find their own block.
        entries.push(captured(
            EntryKey::Thinking(Some("r1".into())),
            "turn",
            thinking(),
        ));
        assert_eq!(
            find(&entries, EntryKey::Thinking(Some("r1".into())), false),
            Some(2)
        );
        assert_eq!(
            find(&entries, EntryKey::Thinking(Some("r2".into())), false),
            None
        );
        assert_eq!(
            find_entry(
                &entries,
                &EntryKey::Thinking(None),
                "seat",
                "other",
                false,
                None
            ),
            None
        );

        let activity = |activity| ChatContent::Activity {
            activity,
            attempt: None,
            max_attempts: None,
        };
        entries.push(captured(
            EntryKey::Compaction,
            "turn",
            activity(ChatActivityKind::Compacting),
        ));
        assert_eq!(find(&entries, EntryKey::Compaction, true), Some(3));
        assert_eq!(find(&entries, EntryKey::Compaction, false), Some(3));
        entries[3].entry.content = activity(ChatActivityKind::Compacted);
        // A repeated "compacted" report updates the same row; a new compaction gets a new one.
        assert_eq!(find(&entries, EntryKey::Compaction, false), Some(3));
        assert_eq!(find(&entries, EntryKey::Compaction, true), None);
        // A failed compaction is just as finished.
        entries[3].entry.content = activity(ChatActivityKind::CompactionFailed);
        assert_eq!(find(&entries, EntryKey::Compaction, true), None);
    }

    #[test]
    fn assistant_items_reconcile_and_utf8_bounds_mark_loss() {
        let mut assistant = AssistantText::default();
        assistant.apply(Some("first".into()), "prefix ", false, false);
        assistant.apply(Some("first".into()), "prefix and first result", true, false);
        assistant.apply(Some("second".into()), "second result", true, false);
        assert_eq!(
            assistant.render(false, false),
            ("prefix and first result\n\nsecond result".into(), false)
        );
        assert!(
            !assistant.render(true, false).1,
            "a final snapshot is complete even when live text was dropped"
        );
        let mut live_only = AssistantText::default();
        live_only.apply(None, "no snapshot follows", false, false);
        assert!(live_only.render(true, false).1);
        assistant.apply(None, &"abc ? ".repeat(CHAT_TEXT_BYTES), true, false);
        let (text, truncated) = assistant.render(false, false);
        assert!(truncated);
        assert!(text.len() <= CHAT_TEXT_BYTES);
        assert!(text.starts_with("abc ? abc"));
    }

    async fn make_capture() -> (ChatCapture, acr_core::runtime::SessionFence, SqliteStore) {
        let store = SqliteStore::open(std::path::Path::new("unused"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let seat = store.get_seat("seat-claude-lead").await.unwrap();
        let fence = SessionFence {
            connection_id: "conn-1".into(),
            seat_id: seat.seat_id.clone(),
            daemon_epoch: store.daemon_epoch(),
            conn_gen: 1,
            harness_session_id: None,
        };
        let (events_tx, _) = broadcast::channel(16);
        let capture = ChatCapture::new_wake(
            store.clone(),
            events_tx,
            fence.clone(),
            &seat,
            "op-timeline".into(),
            ".",
        );
        (capture, fence, store)
    }

    fn fenced(fence: &SessionFence, event: DriverEvent) -> FencedDriverEvent {
        FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: Utc::now(),
            event,
        }
    }

    #[tokio::test]
    async fn dropped_live_text_marks_only_replies_without_a_final_snapshot() {
        let (mut capture, fence, _) = make_capture().await;
        let delta = |item: &str, text: &str| {
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "t1".into(),
                    child_id: None,
                    item_id: Some(item.into()),
                    text_delta: text.into(),
                },
            )
        };
        capture.ingest(delta("a", "Half"), Some("t1"));
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::ToolStarted {
                    turn_id: "t1".into(),
                    child_id: None,
                    tool_call_id: "call-1".into(),
                    tool_name: "run_command".into(),
                    input: serde_json::json!({ "cmd": "ls" }),
                    category: Some("command".into()),
                    parsed_command: None,
                },
            ),
            Some("t1"),
        );
        capture.note_loss();
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantSnapshot {
                    turn_id: "t1".into(),
                    item_id: Some("a".into()),
                    text: "Half and the rest".into(),
                    truncated: false,
                },
            ),
            Some("t1"),
        );
        capture.ingest(delta("b", "Only live text"), Some("t1"));
        let marks: Vec<bool> = snapshot_entries(
            &mut capture.transcript.entries,
            capture.transcript.loss,
            true,
        )
        .iter()
        .map(|entry| entry.truncated)
        .collect();
        assert_eq!(marks, [false, false, true]);
    }

    #[tokio::test]
    async fn chronological_timeline_splits_assistant_segments_around_thinking_and_tools() {
        // 1. ACP style (`item_id: None`): Pre-thinking text -> Thinking -> Tool -> post-tool text
        let (mut acp, fence, _) = make_capture().await;
        acp.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "t1".into(),
                    child_id: None,
                    item_id: None,
                    text_delta: "Let me check. ".into(),
                },
            ),
            Some("t1"),
        );
        acp.ingest(
            fenced(
                &fence,
                DriverEvent::Thinking {
                    turn_id: "t1".into(),
                    child_id: None,
                    item_id: None,
                    text: "Planning command".into(),
                    snapshot: false,
                },
            ),
            Some("t1"),
        );
        acp.ingest(
            fenced(
                &fence,
                DriverEvent::ToolStarted {
                    turn_id: "t1".into(),
                    child_id: None,
                    tool_call_id: "call-1".into(),
                    tool_name: "run_command".into(),
                    input: serde_json::json!({ "cmd": "ls" }),
                    category: Some("command".into()),
                    parsed_command: None,
                },
            ),
            Some("t1"),
        );
        acp.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "t1".into(),
                    child_id: None,
                    item_id: None,
                    text_delta: "All done! ".into(),
                },
            ),
            Some("t1"),
        );
        let acp_rendered = snapshot_entries(&mut acp.transcript.entries, false, true);
        assert_eq!(acp_rendered.len(), 4);
        assert!(matches!(
            &acp_rendered[0].content,
            ChatContent::Assistant { text, .. } if text == "Let me check. "
        ));
        assert!(matches!(
            &acp_rendered[1].content,
            ChatContent::Thinking { text } if text.starts_with("Planning")
        ));
        assert!(matches!(
            &acp_rendered[2].content,
            ChatContent::ToolCall { tool_name, .. } if tool_name == "run_command"
        ));
        assert!(matches!(
            &acp_rendered[3].content,
            ChatContent::Assistant { text, .. } if text == "All done! "
        ));
        assert_ne!(acp_rendered[0].id, acp_rendered[3].id);

        // 2. Codex/Claude style (`item_id: Some(...)`): 4 distinct entries in chronological order
        let (mut native, fence, _) = make_capture().await;
        native.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "t2".into(),
                    child_id: None,
                    item_id: Some("msg-1".into()),
                    text_delta: "Checking now. ".into(),
                },
            ),
            Some("t2"),
        );
        native.ingest(
            fenced(
                &fence,
                DriverEvent::Thinking {
                    turn_id: "t2".into(),
                    child_id: None,
                    item_id: Some("reason-1".into()),
                    text: "Inspecting workspace ".into(),
                    snapshot: false,
                },
            ),
            Some("t2"),
        );
        native.ingest(
            fenced(
                &fence,
                DriverEvent::ToolStarted {
                    turn_id: "t2".into(),
                    child_id: None,
                    tool_call_id: "call-2".into(),
                    tool_name: "run_command".into(),
                    input: serde_json::json!({ "cmd": "cargo test" }),
                    category: Some("command".into()),
                    parsed_command: None,
                },
            ),
            Some("t2"),
        );
        native.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "t2".into(),
                    child_id: None,
                    item_id: Some("msg-2".into()),
                    text_delta: "Tests passed. ".into(),
                },
            ),
            Some("t2"),
        );
        let native_rendered = snapshot_entries(&mut native.transcript.entries, false, true);
        assert_eq!(native_rendered.len(), 4);
        assert!(matches!(
            &native_rendered[0].content,
            ChatContent::Assistant { text, .. } if text == "Checking now. "
        ));
        assert!(matches!(
            &native_rendered[1].content,
            ChatContent::Thinking { text } if text == "Inspecting workspace "
        ));
        assert!(matches!(
            &native_rendered[2].content,
            ChatContent::ToolCall { tool_name, .. } if tool_name == "run_command"
        ));
        assert!(matches!(
            &native_rendered[3].content,
            ChatContent::Assistant { text, .. } if text == "Tests passed. "
        ));
        assert_ne!(native_rendered[0].id, native_rendered[3].id);
    }

    #[tokio::test]
    async fn task_summary_mid_stream_does_not_split_adjacent_text_or_thinking() {
        let (mut capture, fence, _) = make_capture().await;
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::Thinking {
                    turn_id: "t1".into(),
                    child_id: None,
                    item_id: None,
                    text: "First thought ".into(),
                    snapshot: false,
                },
            ),
            Some("t1"),
        );
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::TaskSummary {
                    turn_id: "t1".into(),
                    text: Some("Analyzing".into()),
                },
            ),
            Some("t1"),
        );
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::Thinking {
                    turn_id: "t1".into(),
                    child_id: None,
                    item_id: None,
                    text: "and second thought ".into(),
                    snapshot: false,
                },
            ),
            Some("t1"),
        );
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "t1".into(),
                    child_id: None,
                    item_id: None,
                    text_delta: "Hello ".into(),
                },
            ),
            Some("t1"),
        );
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::TaskSummary {
                    turn_id: "t1".into(),
                    text: Some("Writing reply".into()),
                },
            ),
            Some("t1"),
        );
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "t1".into(),
                    child_id: None,
                    item_id: None,
                    text_delta: "world! ".into(),
                },
            ),
            Some("t1"),
        );

        let rendered = snapshot_entries(&mut capture.transcript.entries, false, true);
        let thinking_entries: Vec<_> = rendered
            .iter()
            .filter(|e| matches!(e.content, ChatContent::Thinking { .. }))
            .collect();
        let assistant_entries: Vec<_> = rendered
            .iter()
            .filter(|e| matches!(e.content, ChatContent::Assistant { .. }))
            .collect();
        assert_eq!(thinking_entries.len(), 1);
        assert_eq!(assistant_entries.len(), 1);
        assert!(matches!(
            &thinking_entries[0].content,
            ChatContent::Thinking { text } if text == "First thought and second thought "
        ));
        assert!(matches!(
            &assistant_entries[0].content,
            ChatContent::Assistant { text, .. } if text == "Hello world! "
        ));
    }

    #[tokio::test]
    async fn turn_wide_fallback_snapshot_does_not_erase_earlier_segments() {
        let (mut capture, fence, _) = make_capture().await;
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "t1".into(),
                    child_id: None,
                    item_id: Some("m1".into()),
                    text_delta: "Commentary before tool. ".into(),
                },
            ),
            Some("t1"),
        );
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::ToolStarted {
                    turn_id: "t1".into(),
                    child_id: None,
                    tool_call_id: "call-1".into(),
                    tool_name: "run_command".into(),
                    input: serde_json::json!({}),
                    category: None,
                    parsed_command: None,
                },
            ),
            Some("t1"),
        );
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "t1".into(),
                    child_id: None,
                    item_id: Some("m2".into()),
                    text_delta: "Final answer. ".into(),
                },
            ),
            Some("t1"),
        );
        // Turn-wide fallback snapshot arrives at turn end with only the final answer text.
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantSnapshot {
                    turn_id: "t1".into(),
                    item_id: None,
                    text: "Final answer.".into(),
                    truncated: false,
                },
            ),
            Some("t1"),
        );

        let rendered = snapshot_entries(&mut capture.transcript.entries, false, true);
        let assistants: Vec<&str> = rendered
            .iter()
            .filter_map(|e| match &e.content {
                ChatContent::Assistant { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            assistants,
            vec!["Commentary before tool. ", "Final answer. "]
        );

        // When no assistant text was captured yet, fallback snapshot still populates the entry.
        let (mut fallback_only, fence, _) = make_capture().await;
        fallback_only.ingest(
            fenced(
                &fence,
                DriverEvent::ToolStarted {
                    turn_id: "t2".into(),
                    child_id: None,
                    tool_call_id: "call-2".into(),
                    tool_name: "run_command".into(),
                    input: serde_json::json!({}),
                    category: None,
                    parsed_command: None,
                },
            ),
            Some("t2"),
        );
        fallback_only.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantSnapshot {
                    turn_id: "t2".into(),
                    item_id: None,
                    text: "Fallback summary".into(),
                    truncated: false,
                },
            ),
            Some("t2"),
        );
        let fallback_rendered = snapshot_entries(&mut fallback_only.transcript.entries, false, true);
        assert_eq!(fallback_rendered.len(), 2);
        assert!(matches!(
            &fallback_rendered[1].content,
            ChatContent::Assistant { text, .. } if text == "Fallback summary"
        ));
    }

    #[test]
    fn streaming_render_preserves_cjk_and_normal_tail_while_hiding_partial_secrets() {
        let mut cjk = AssistantText::default();
        cjk.apply(
            None,
            "定位到报错在 runtime_manager.rs 的关键分支。",
            false,
            false,
        );
        assert_eq!(
            cjk.render(false, true),
            ("定位到报错在 runtime_manager.rs 的关键分支。".into(), false)
        );

        let mut cjk_no_space = AssistantText::default();
        cjk_no_space.apply(None, "**排查思考摘要最后几个字被切断的原因**", false, false);
        assert_eq!(
            cjk_no_space.render(false, true),
            ("**排查思考摘要最后几个字被切断的原因**".into(), false)
        );

        let mut english = AssistantText::default();
        english.apply(None, "Planning command", false, false);
        assert_eq!(
            english.render(false, true),
            ("Planning command".into(), false)
        );

        // Partial secret prefixes must still stay hidden while streaming (including bidi obfuscation).
        let mut secret = AssistantText::default();
        secret.apply(None, "token sk-12345", false, false);
        assert_eq!(secret.render(false, true), ("token".into(), false));
        secret.apply(None, "67890abcdef", false, false);
        assert_eq!(secret.render(false, true), ("token".into(), false));
        assert_eq!(
            secret.render(false, false),
            ("token [REDACTED]".into(), false)
        );

        let mut quoted_secret = AssistantText::default();
        quoted_secret.apply(None, "key \"AIzaSyB123", false, false);
        assert_eq!(quoted_secret.render(false, true), ("key".into(), false));

        let mut bidi_secret = AssistantText::default();
        bidi_secret.apply(None, "key s\u{202e}k-12345", false, false);
        assert_eq!(bidi_secret.render(false, true), ("key".into(), false));
    }

    #[tokio::test]
    async fn settle_turn_failed_records_redacted_turn_error_once() {
        let (mut capture, _fence, _store) = make_capture().await;
        capture.settle_turn(
            &ThreadScope::Lead,
            EventOrigin::LiveTurn,
            "turn-err-1",
            &TurnOutcome::Failed {
                error_message: "Model error with secret sk-1234567890abcdef1234".into(),
            },
        );
        // Duplicate error on the same turn is ignored.
        capture.record_turn_error(
            &ThreadScope::Lead,
            EventOrigin::LiveTurn,
            Some("turn-err-1"),
            ChatTurnStatus::Failed,
            "second duplicate error",
        );
        let rendered = snapshot_entries(&mut capture.transcript.entries, false, true);
        assert_eq!(rendered.len(), 1);
        assert!(rendered[0].id.starts_with("turn-error-"));
        assert_eq!(rendered[0].turn_status, ChatTurnStatus::Failed);
        assert!(matches!(
            &rendered[0].content,
            ChatContent::Assistant { text, .. }
                if text.contains("Model error")
                    && text.contains("[REDACTED]")
                    && !text.contains("sk-1234567890")
        ));
    }

    #[tokio::test]
    async fn an_api_error_repeated_as_the_result_shows_once() {
        let limit = "You've hit your 5-hour limit · resets 9:10pm (America/Los_Angeles)";
        let reply = |item: &str, text: &str| DriverEvent::AssistantSnapshot {
            turn_id: "turn-limit".into(),
            item_id: Some(item.into()),
            text: text.into(),
            truncated: false,
        };
        let failed = |message: &str| TurnOutcome::Failed {
            error_message: message.into(),
        };
        let rows = |capture: &mut ChatCapture| {
            snapshot_entries(&mut capture.transcript.entries, false, true)
                .into_iter()
                .map(|entry| {
                    let ChatContent::Assistant { text, .. } = entry.content else {
                        panic!("unexpected row {:?}", entry.id)
                    };
                    assert_eq!(entry.turn_status, ChatTurnStatus::Failed);
                    (entry.id.starts_with("turn-error-"), text)
                })
                .collect::<Vec<_>>()
        };

        // The reply before it stays, and the repeated text is one error row.
        let (mut capture, fence, _store) = make_capture().await;
        for event in [reply("m1", "Working on it"), reply("m2", limit)] {
            capture.ingest(fenced(&fence, event), Some("turn-limit"));
        }
        capture.settle_turn(
            &ThreadScope::Lead,
            EventOrigin::LiveTurn,
            "turn-limit",
            &failed(limit),
        );
        assert_eq!(
            rows(&mut capture),
            [
                (false, "Working on it".to_owned()),
                (true, limit.to_owned())
            ]
        );

        // A reply that was already saved keeps its row and is not repeated.
        let (mut capture, fence, _store) = make_capture().await;
        capture.ingest(fenced(&fence, reply("m2", limit)), Some("turn-limit"));
        snapshot_entries(&mut capture.transcript.entries, false, false);
        capture.settle_turn(
            &ThreadScope::Lead,
            EventOrigin::LiveTurn,
            "turn-limit",
            &failed(limit),
        );
        assert_eq!(rows(&mut capture), [(false, limit.to_owned())]);

        // A different error says something new, so both stay.
        let (mut capture, fence, _store) = make_capture().await;
        capture.ingest(fenced(&fence, reply("m2", limit)), Some("turn-limit"));
        capture.settle_turn(
            &ThreadScope::Lead,
            EventOrigin::LiveTurn,
            "turn-limit",
            &failed("claude exited"),
        );
        assert_eq!(
            rows(&mut capture),
            [
                (false, limit.to_owned()),
                (true, "claude exited".to_owned())
            ]
        );
    }

    #[tokio::test]
    async fn flush_and_seal_for_steer_splits_anonymous_output_around_steered_user_prompt() {
        let (mut capture, fence, store) = make_capture().await;
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "turn-steer".into(),
                    child_id: None,
                    item_id: None,
                    text_delta: "Before steer ".into(),
                },
            ),
            Some("turn-steer"),
        );
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::Thinking {
                    turn_id: "turn-steer".into(),
                    child_id: None,
                    item_id: None,
                    text: "Pre-steer reasoning".into(),
                    snapshot: false,
                },
            ),
            Some("turn-steer"),
        );

        // Flush pre-steer entries to SQLite and seal them before inserting the steered prompt.
        capture.flush_and_seal_for_steer(Some("turn-steer")).await;

        let steered_op = store
            .admit_operation(
                &acr_core::policy::Principal::Desktop,
                &acr_core::policy::OperationAdmissionRequest {
                    client_request_id: "steer-msg".into(),
                    target: acr_core::domain::DispatchTarget::Seat {
                        seat_id: fence.seat_id.clone(),
                    },
                    input: acr_core::commands::PromptInputEnvelope::LiteralPrompt {
                        text: "Change direction now".into(),
                        attributed_context: Vec::new(),
                    },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                    btw_mentions: Vec::new(),
                    artifact_mentions: Vec::new(),
                    attachment_ids: Vec::new(),
                },
            )
            .await
            .unwrap()
            .ack
            .operation_id;
        store
            .reposition_queued_user_chat_entry(&steered_op)
            .await
            .unwrap();

        // Post-steer anonymous chunks must start fresh entries below the steered user message.
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::Thinking {
                    turn_id: "turn-steer".into(),
                    child_id: None,
                    item_id: None,
                    text: "Post-steer reasoning".into(),
                    snapshot: false,
                },
            ),
            Some("turn-steer"),
        );
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: "turn-steer".into(),
                    child_id: None,
                    item_id: None,
                    text_delta: "After steer".into(),
                },
            ),
            Some("turn-steer"),
        );
        capture
            .finish(ChatTurnStatus::Completed, Some("turn-steer"))
            .await;

        let page = store
            .chat_history(
                &acr_core::policy::Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some(fence.seat_id.clone()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let summary: Vec<String> = page.threads[0]
            .entries
            .iter()
            .map(|entry| match &entry.content {
                ChatContent::User { text, .. } => format!("user:{text}"),
                ChatContent::Assistant { text, .. } => format!("assistant:{text}"),
                ChatContent::Thinking { text } => format!("thinking:{text}"),
                other => format!("{other:?}"),
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                "assistant:Before steer ",
                "thinking:Pre-steer reasoning",
                "user:Change direction now",
                "thinking:Post-steer reasoning",
                "assistant:After steer",
            ]
        );
    }

    #[tokio::test]
    async fn long_turn_exceeding_max_entries_evicts_settled_tools_without_dropping_final_reply() {
        let (mut capture, fence, store) = make_capture().await;
        let turn_id = "turn-long-320";

        // Early progress note before a long burst of tool calls.
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: turn_id.into(),
                    child_id: None,
                    item_id: None,
                    text_delta: "Starting long refactor.".into(),
                },
            ),
            Some(turn_id),
        );

        // Emit more than MAX_ENTRIES completed tool calls, mixing live flushes and bursts.
        let tool_count = MAX_ENTRIES + 80;
        for i in 0..tool_count {
            let call_id = format!("call-{i}");
            capture.ingest(
                fenced(
                    &fence,
                    DriverEvent::ToolStarted {
                        turn_id: turn_id.into(),
                        child_id: None,
                        tool_call_id: call_id.clone(),
                        tool_name: "read_file".into(),
                        input: serde_json::json!({ "idx": i }),
                        category: Some("read".into()),
                        parsed_command: None,
                    },
                ),
                Some(turn_id),
            );
            capture.ingest(
                fenced(
                    &fence,
                    DriverEvent::ToolCompleted {
                        turn_id: turn_id.into(),
                        child_id: None,
                        tool_call_id: call_id,
                        succeeded: true,
                        output_summary: Some(format!("ok-{i}")),
                        parsed_output: None,
                    },
                ),
                Some(turn_id),
            );
            if i % 32 == 0 {
                capture.flush_live();
                tokio::task::yield_now().await;
            }
        }

        // Final assistant reply after all tools must be preserved intact with `truncated == false`.
        capture.ingest(
            fenced(
                &fence,
                DriverEvent::AssistantDelta {
                    turn_id: turn_id.into(),
                    child_id: None,
                    item_id: None,
                    text_delta: "All done! Every single fix is verified.".into(),
                },
            ),
            Some(turn_id),
        );
        assert!(
            capture.transcript.entries.len() <= MAX_ENTRIES,
            "in-memory live window must remain bounded"
        );
        assert!(
            !capture.transcript.loss,
            "evicting settled entries must not mark loss"
        );

        capture
            .finish(ChatTurnStatus::Completed, Some(turn_id))
            .await;

        // Read every persisted row directly across pagination boundaries.
        let mut all_entries = Vec::new();
        let mut before_seq = None;
        loop {
            let page = store
                .chat_history(
                    &acr_core::policy::Principal::Desktop,
                    acr_core::sqlite::chat::ChatHistoryRequest {
                        expected_daemon_epoch: store.daemon_epoch(),
                        thread_key: Some(fence.seat_id.clone()),
                        before_seq,
                        limit: Some(100),
                    },
                )
                .await
                .unwrap();
            let Some(thread) = page.threads.into_iter().next() else {
                break;
            };
            all_entries.extend(thread.entries);
            before_seq = thread.next_cursor;
            if before_seq.is_none() {
                break;
            }
        }
        all_entries.sort_by_key(|entry| entry.seq);

        assert_eq!(all_entries.len(), tool_count + 2);
        assert!(
            all_entries
                .iter()
                .all(|entry| entry.turn_status == ChatTurnStatus::Completed),
            "every evicted and retained entry must settle to Completed"
        );
        assert!(
            all_entries.iter().all(|entry| !entry.truncated),
            "no entry should be spuriously flagged as truncated"
        );
        assert!(matches!(
            &all_entries.first().unwrap().content,
            ChatContent::Assistant { text, .. } if text == "Starting long refactor."
        ));
        assert!(matches!(
            &all_entries.last().unwrap().content,
            ChatContent::Assistant { text, .. } if text == "All done! Every single fix is verified."
        ));
    }

    #[tokio::test]
    async fn long_turn_records_error_even_when_live_window_is_full_of_running_tools() {
        let (mut capture, fence, _store) = make_capture().await;
        let turn_id = "turn-full-err";
        for i in 0..MAX_ENTRIES {
            capture.ingest(
                fenced(
                    &fence,
                    DriverEvent::ToolStarted {
                        turn_id: turn_id.into(),
                        child_id: None,
                        tool_call_id: format!("open-call-{i}"),
                        tool_name: "run_command".into(),
                        input: serde_json::json!({}),
                        category: Some("execute".into()),
                        parsed_command: None,
                    },
                ),
                Some(turn_id),
            );
        }
        capture.record_turn_error(
            &ThreadScope::Lead,
            EventOrigin::LiveTurn,
            Some(turn_id),
            ChatTurnStatus::Failed,
            "CLI exited with code 1",
        );
        assert!(capture
            .transcript
            .entries
            .iter()
            .any(|c| c.key == EntryKey::Error));
    }

    #[tokio::test]
    async fn a_long_tool_output_is_kept_up_to_the_limit_in_the_settings() {
        let (mut capture, fence, store) = make_capture().await;
        let turn = "turn-long-output";
        for event in [
            DriverEvent::ToolStarted {
                turn_id: turn.into(),
                child_id: None,
                tool_call_id: "long-call".into(),
                tool_name: "commandExecution".into(),
                input: serde_json::json!({}),
                category: None,
                parsed_command: None,
            },
            DriverEvent::ToolCompleted {
                turn_id: turn.into(),
                child_id: None,
                tool_call_id: "long-call".into(),
                succeeded: true,
                output_summary: Some("line \n".repeat(60_000)),
                parsed_output: None,
            },
        ] {
            capture.ingest(fenced(&fence, event), Some(turn));
        }
        capture.finish(ChatTurnStatus::Completed, Some(turn)).await;

        let (kept, truncated): (i64, bool) = sqlx::query_as(
            "SELECT length(CAST(t.output_summary AS BLOB)), c.truncated
             FROM tool_calls t JOIN chat_entries c ON c.id = t.tool_call_id",
        )
        .fetch_one(store.pool())
        .await
        .unwrap();
        // Another test can change the setting, so this checks its largest value.
        assert!(kept > 0 && kept <= 256 * 1024, "kept {kept} bytes");
        assert!(truncated);
    }

    #[tokio::test]
    async fn evicted_subagent_entries_keep_subagent_failed_status_when_lead_succeeds() {
        let (mut capture, fence, store) = make_capture().await;
        let lead_turn = "turn-lead-ok";
        let child_scope = ThreadScope::Child {
            child_id: "helper-1".into(),
            native_thread_id: Some("native-helper-1".into()),
        };
        let child_turn = "turn-child-fail";
        let child_thread = format!("child:{}:helper-1", fence.seat_id);

        // Subagent emits a tool call early, gets flushed to SQLite, then lead floods > MAX_ENTRIES
        // completed tools to force eviction of the earlier subagent row.
        capture.ingest(
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: child_scope.clone(),
                origin: EventOrigin::LiveTurn,
                emitted_at: Utc::now(),
                event: DriverEvent::ToolStarted {
                    turn_id: child_turn.into(),
                    child_id: Some("helper-1".into()),
                    tool_call_id: "child-call-0".into(),
                    tool_name: "read_file".into(),
                    input: serde_json::json!({}),
                    category: Some("read".into()),
                    parsed_command: None,
                },
            },
            Some(lead_turn),
        );
        capture.ingest(
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: child_scope.clone(),
                origin: EventOrigin::LiveTurn,
                emitted_at: Utc::now(),
                event: DriverEvent::ToolCompleted {
                    turn_id: child_turn.into(),
                    child_id: Some("helper-1".into()),
                    tool_call_id: "child-call-0".into(),
                    succeeded: true,
                    output_summary: Some("ok".into()),
                    parsed_output: None,
                },
            },
            Some(lead_turn),
        );
        capture.flush_live();
        tokio::task::yield_now().await;

        for i in 0..(MAX_ENTRIES + 20) {
            let call_id = format!("lead-call-{i}");
            capture.ingest(
                fenced(
                    &fence,
                    DriverEvent::ToolStarted {
                        turn_id: lead_turn.into(),
                        child_id: None,
                        tool_call_id: call_id.clone(),
                        tool_name: "read_file".into(),
                        input: serde_json::json!({ "idx": i }),
                        category: Some("read".into()),
                        parsed_command: None,
                    },
                ),
                Some(lead_turn),
            );
            capture.ingest(
                fenced(
                    &fence,
                    DriverEvent::ToolCompleted {
                        turn_id: lead_turn.into(),
                        child_id: None,
                        tool_call_id: call_id,
                        succeeded: true,
                        output_summary: Some("ok".into()),
                        parsed_output: None,
                    },
                ),
                Some(lead_turn),
            );
            if i % 32 == 0 {
                capture.flush_live();
                tokio::task::yield_now().await;
            }
        }

        // Subagent fails while lead succeeds.
        capture.settle_turn(
            &child_scope,
            EventOrigin::LiveTurn,
            child_turn,
            &TurnOutcome::Failed {
                error_message: "subagent failed".into(),
            },
        );
        capture
            .finish(ChatTurnStatus::Completed, Some(lead_turn))
            .await;

        let child_page = store
            .chat_history(
                &acr_core::policy::Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some(child_thread),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let child_entries = &child_page.threads[0].entries;
        assert!(
            child_entries
                .iter()
                .any(|e| matches!(e.content, ChatContent::ToolCall { .. })),
            "evicted subagent tool call must still exist in SQLite"
        );
        assert!(
            child_entries
                .iter()
                .all(|e| e.turn_status == ChatTurnStatus::Failed),
            "evicted subagent rows must settle to Failed, not parent Completed: {:?}",
            child_entries
                .iter()
                .map(|e| (&e.id, e.turn_status))
                .collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn child_prompt_deduplicates_across_captures_and_pinned_child_settles_cleanly() {
        let (mut lead_capture, fence, store) = make_capture().await;
        let seat = store.get_seat(&fence.seat_id).await.unwrap();
        let (events, _) = broadcast::channel(32);

        let child_id = "sub-audit-1";
        let child_scope = ThreadScope::Child {
            child_id: child_id.into(),
            native_thread_id: Some("conv-uuid-1".into()),
        };
        let child_thread = format!("child:{}:{child_id}", seat.seat_id);

        // 1. Lead turn spawns subagent and emits initial ChildPrompt (`step-0`), then lead turn ends.
        lead_capture.name_child(child_id, "Pill Width Auditor");
        lead_capture.ingest(
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: child_scope.clone(),
                origin: EventOrigin::LiveTurn,
                emitted_at: Utc::now(),
                event: DriverEvent::ChildPrompt {
                    turn_id: "turn-lead-1".into(),
                    child_id: child_id.into(),
                    item_id: Some("step-0".into()),
                    text: "Audit full-width pills.".into(),
                },
            },
            Some("turn-lead-1"),
        );
        lead_capture
            .finish(ChatTurnStatus::Completed, Some("turn-lead-1"))
            .await;

        // 2. While pinned (`active_turn = None`), transcript tailer re-emits `step-0` ChildPrompt
        //    plus live Thinking, ToolStarted, ToolCompleted, AssistantSnapshot, and settles to Idle.
        let mut pinned_capture = ChatCapture::new_wake(
            store.clone(),
            events,
            fence.clone(),
            &seat,
            "pinned-child-test".into(),
            ".",
        );
        pinned_capture.name_child(child_id, "Pill Width Auditor");
        for ev in [
            DriverEvent::ChildPrompt {
                turn_id: "turn-lead-1".into(),
                child_id: child_id.into(),
                item_id: Some("step-0".into()),
                text: "Audit full-width pills.".into(),
            },
            DriverEvent::Thinking {
                turn_id: "turn-lead-1".into(),
                child_id: Some(child_id.into()),
                item_id: Some("agy-think-1".into()),
                text: "Inspecting Collapsible.tsx".into(),
                snapshot: true,
            },
            DriverEvent::ToolStarted {
                turn_id: "turn-lead-1".into(),
                child_id: Some(child_id.into()),
                tool_call_id: "agy-step-1-tool-0".into(),
                tool_name: "read_file".into(),
                input: serde_json::json!({ "Path": "Collapsible.tsx" }),
                category: Some("read".into()),
                parsed_command: None,
            },
            DriverEvent::ToolCompleted {
                turn_id: "turn-lead-1".into(),
                child_id: Some(child_id.into()),
                tool_call_id: "agy-step-1-tool-0".into(),
                succeeded: true,
                output_summary: Some("45 lines".into()),
                parsed_output: None,
            },
            DriverEvent::AssistantSnapshot {
                turn_id: "turn-lead-1".into(),
                item_id: Some("agy-report-2".into()),
                text: "Found 5 full-width offenders.".into(),
                truncated: false,
            },
        ] {
            pinned_capture.ingest(
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: child_scope.clone(),
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: ev,
                },
                None,
            );
        }
        pinned_capture.settle_child(child_id, ChatTurnStatus::Completed);
        pinned_capture.finish_preserving_streaming().await;

        let page = store
            .chat_history(
                &acr_core::policy::Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some(child_thread),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let entries = &page.threads[0].entries;
        let prompts: Vec<_> = entries
            .iter()
            .filter(|e| e.id.starts_with("child-prompt-"))
            .collect();
        assert_eq!(
            prompts.len(),
            1,
            "step-0 prompt must deduplicate across captures"
        );
        assert!(matches!(
            &prompts[0].content,
            ChatContent::Assistant { text, author_label }
                if text == "Audit full-width pills." && author_label == &seat.display_name
        ));
        assert!(entries
            .iter()
            .any(|e| matches!(&e.content, ChatContent::Thinking { text } if text.contains("Collapsible.tsx"))));
        assert!(entries.iter().any(|e| matches!(
            &e.content,
            ChatContent::ToolCall { tool_name, succeeded: Some(true), .. } if tool_name == "read_file"
        )));
        assert!(entries.iter().any(|e| matches!(
            &e.content,
            ChatContent::Assistant { text, author_label }
                if !e.id.starts_with("child-prompt-")
                && text == "Found 5 full-width offenders."
                && author_label == "Pill Width Auditor"
        )));
        assert!(
            entries
                .iter()
                .all(|e| e.turn_status == ChatTurnStatus::Completed),
            "all settled child entries must be Completed"
        );
    }
}
