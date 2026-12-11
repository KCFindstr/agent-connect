use std::collections::{BTreeMap, HashMap};

use acr_core::domain::SeatInstance;
use acr_core::redaction::{redact_json_map, redact_sensitive_text};
use acr_core::runtime::{OperationKind, OperationRecord, SessionFence, ThreadScope};
use acr_core::sqlite::chat::{
    bounded_chat_text, ChatActivityKind, ChatContent, ChatEntry, ChatTurnStatus,
    CHAT_IDENTIFIER_BYTES, CHAT_TEXT_BYTES,
};
use acr_core::sqlite::SqliteStore;
use acr_drivers::protocol::{
    append_bounded_text, DriverEvent, EventOrigin, FencedDriverEvent, TurnActivity, TurnOutcome,
};
use chrono::Utc;
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::events::DaemonEvent;

const MAX_ENTRIES: usize = 128;
const MAX_ITEMS: usize = 32;
const MAX_EARLY_EVENTS: usize = 512;
const MAX_EARLY_BYTES: usize = 512 * 1024;

#[derive(Debug, PartialEq, Eq)]
enum EntryKey {
    /// One assistant message segment. Anonymous segments (`None`) continue only the turn's latest
    /// visible entry; native-id segments (`Some(id)`) match their own segment or upgrade a
    /// compatible trailing anonymous segment.
    Assistant(Option<String>),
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
        let mut truncated = loss || self.bounded;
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
        &text[..text.rfind(char::is_whitespace).unwrap_or(0)]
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
}

pub(crate) struct ChatCapture {
    fence: SessionFence,
    project_id: String,
    lead_thread: String,
    author_label: String,
    target: ThreadScope,
    entries: Vec<CapturedEntry>,
    child_names: HashMap<String, String>,
    early: Vec<FencedDriverEvent>,
    early_bytes: usize,
    loss: bool,
    writer: mpsc::Sender<Vec<ChatEntry>>,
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
        let (writer, mut batches) = mpsc::channel::<Vec<ChatEntry>>(1);
        let op_id_for_writer = operation_id.clone();
        let epoch = fence.daemon_epoch;
        let write_task = tokio::spawn(async move {
            while let Some(mut batch) = batches.recv().await {
                match store.write_chat_batch(&op_id_for_writer, &mut batch).await {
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
                        tracing::warn!(%error, operation_id = %op_id_for_writer, "chat batch persistence failed")
                    }
                }
            }
        });
        Self {
            fence,
            project_id: seat.project_id.clone(),
            lead_thread,
            author_label: bounded_chat_text(&seat.display_name, CHAT_IDENTIFIER_BYTES).0,
            target,
            entries: Vec::new(),
            child_names: HashMap::new(),
            early: Vec::new(),
            early_bytes: 0,
            loss: false,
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
        event.fence.daemon_epoch == self.fence.daemon_epoch
            && event.fence.seat_id == self.fence.seat_id
            && event.fence.connection_id == self.fence.connection_id
            && event.fence.conn_gen == self.fence.conn_gen
    }

    pub(crate) fn name_child(&mut self, child_id: &str, nickname: &str) {
        if valid_id(child_id) && self.child_names.len() < MAX_ENTRIES {
            self.child_names.insert(
                child_id.to_owned(),
                bounded_chat_text(nickname, CHAT_IDENTIFIER_BYTES).0,
            );
        }
    }

    pub(crate) fn note_loss(&mut self) {
        if !self.loss {
            self.loss = true;
            for captured in &mut self.entries {
                captured.dirty = true;
            }
        }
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
        let turn_id = match &envelope.event {
            DriverEvent::AssistantDelta { turn_id, .. }
            | DriverEvent::AssistantSnapshot { turn_id, .. }
            | DriverEvent::Thinking { turn_id, .. }
            | DriverEvent::TurnActivity { turn_id, .. }
            | DriverEvent::TaskSummary { turn_id, .. }
            | DriverEvent::ToolStarted { turn_id, .. }
            | DriverEvent::ToolCompleted { turn_id, .. }
            | DriverEvent::DiffUpdated { turn_id, .. }
            | DriverEvent::FileEdited { turn_id, .. }
            | DriverEvent::PlanUpdated { turn_id, .. } => turn_id.clone(),
            _ => return,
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
        let key = match &envelope.event {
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
            DriverEvent::AssistantDelta { item_id, .. }
            | DriverEvent::AssistantSnapshot { item_id, .. } => {
                EntryKey::Assistant(item_id.clone().filter(|id| valid_id(id)))
            }
            _ => EntryKey::Assistant(None),
        };
        let starts_compaction = matches!(
            envelope.event,
            DriverEvent::TurnActivity {
                activity: TurnActivity::Compacting,
                ..
            }
        );
        let snapshot_text = match &envelope.event {
            DriverEvent::AssistantSnapshot { text, .. } => Some(text.as_str()),
            _ => None,
        };
        let is_turn_wide_fallback = matches!(
            envelope.event,
            DriverEvent::AssistantSnapshot { item_id: None, .. }
        );
        let existing = if is_turn_wide_fallback {
            let assistant_indices: Vec<usize> = self
                .entries
                .iter()
                .enumerate()
                .filter(|(_, c)| {
                    c.entry.thread_key == thread_key
                        && c.entry.turn_id == turn_id
                        && matches!(c.key, EntryKey::Assistant(_))
                })
                .map(|(idx, _)| idx)
                .collect();
            let any_non_empty = assistant_indices
                .iter()
                .any(|&idx| self.entries[idx].assistant.has_text());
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
                latest_visible_in_turn(&self.entries, &thread_key, &turn_id)
                    .filter(|&idx| self.entries[idx].key == EntryKey::Assistant(None))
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
        let index = match existing {
            Some(index) => {
                if matches!(self.entries[index].key, EntryKey::Assistant(None))
                    && matches!(key, EntryKey::Assistant(Some(_)))
                {
                    self.entries[index].key = key;
                }
                index
            }
            None if self.entries.len() < MAX_ENTRIES => {
                let content = match key {
                    EntryKey::Assistant(_) => {
                        let name = match &envelope.thread_scope {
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
                    EntryKey::Status => ChatContent::Status {
                        text: String::new(),
                    },
                    EntryKey::Tool(_) => ChatContent::ToolCall {
                        tool_name: "Tool".into(),
                        input: String::new(),
                        output: None,
                        succeeded: None,
                        category: None,
                    },
                };
                self.entries.push(CapturedEntry {
                    key,
                    assistant: AssistantText::default(),
                    dirty: true,
                    entry: ChatEntry {
                        rewound_at: None,
                        attachments: Vec::new(),
                        id: Uuid::new_v4().to_string(),
                        seq: 0,
                        seat_id: self.fence.seat_id.clone(),
                        project_id: self.project_id.clone(),
                        thread_key,
                        turn_id,
                        created_at: envelope.emitted_at,
                        updated_at: envelope.emitted_at,
                        turn_status: ChatTurnStatus::Streaming,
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
        captured.entry.updated_at = captured.entry.updated_at.max(envelope.emitted_at);
        match (envelope.event, &mut captured.entry.content) {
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
                    ..
                },
                ChatContent::ToolCall {
                    tool_name: name,
                    input: saved,
                    category: saved_category,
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
                captured.entry.truncated |= trimmed || name_truncated;
            }
            (
                DriverEvent::ToolCompleted {
                    succeeded,
                    output_summary,
                    ..
                },
                ChatContent::ToolCall {
                    succeeded: result,
                    output,
                    ..
                },
            ) => {
                *result = Some(succeeded);
                if let Some(summary) = output_summary {
                    let (summary, trimmed) = bounded_chat_text(&summary, CHAT_TEXT_BYTES);
                    *output = Some(summary);
                    captured.entry.truncated |= trimmed;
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
                    TurnActivity::Retrying {
                        attempt,
                        max_attempts,
                    } => (
                        ChatActivityKind::Retrying,
                        Some(attempt),
                        Some(max_attempts),
                    ),
                };
            }
            (DriverEvent::TaskSummary { text, .. }, ChatContent::Status { text: saved }) => {
                let line = text.unwrap_or_default();
                let line = line.lines().next().unwrap_or_default().trim();
                *saved = bounded_chat_text(&redact_sensitive_text(line), 256).0;
            }
            (DriverEvent::PlanUpdated { text, .. }, ChatContent::Plan { text: saved }) => {
                let (text, truncated) = bounded_chat_text(&text, 64 * 1024);
                *saved = text;
                captured.entry.truncated |= truncated;
            }
            _ => {}
        }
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
            TurnOutcome::Failed { .. } => ChatTurnStatus::Failed,
        };
        for captured in &mut self.entries {
            if captured.entry.thread_key == thread_key && captured.entry.turn_id == turn_id {
                settle(captured, status);
            }
        }
    }

    pub(crate) fn flush_live(&mut self) {
        let Ok(slot) = self.writer.try_reserve() else {
            return;
        };
        let batch = snapshot_entries(&mut self.entries, self.loss, false);
        if !batch.is_empty() {
            slot.send(batch);
        }
    }

    pub(crate) async fn finish(mut self, status: ChatTurnStatus, turn_id: Option<&str>) {
        if self.loss {
            if let Some(turn_id) = turn_id {
                let target_scope = self.target.clone();
                let thread = self.thread_key(&target_scope, EventOrigin::LiveTurn);
                if !self.entries.iter().any(|c| {
                    matches!(c.key, EntryKey::Assistant(_))
                        && c.entry.turn_id == turn_id
                        && c.entry.thread_key == thread
                }) {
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
        for captured in &mut self.entries {
            if captured.entry.turn_status == ChatTurnStatus::Streaming {
                let is_target = Some(captured.entry.turn_id.as_str()) == turn_id
                    && captured.entry.thread_key
                        == match &self.target {
                            ThreadScope::Lead => self.lead_thread.clone(),
                            ThreadScope::Child { child_id, .. } => {
                                format!("child:{}:{child_id}", self.fence.seat_id)
                            }
                        };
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
                self.entries
                    .retain(|entry| entry.key != EntryKey::Diff || entry.entry.turn_id != turn_id);
                continue;
            }
            let summary = changes.summary();
            match self
                .review_store
                .store_turn_changes(&self.operation_id, &turn_id, &changes.into_files())
                .await
            {
                Ok(()) => {
                    for captured in self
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
                    self.entries.retain(|entry| {
                        entry.key != EntryKey::Diff || entry.entry.turn_id != turn_id
                    });
                    tracing::warn!(%error, "turn changes persistence failed");
                }
            }
        }
        let batch = snapshot_entries(&mut self.entries, self.loss, true);
        if !batch.is_empty() {
            let _ = self.writer.send(batch).await;
        }
        drop(self.writer);
        let _ = self.write_task.await;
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
            return latest_visible_in_turn(entries, thread_key, turn_id)
                .filter(|&index| entries[index].key == EntryKey::Thinking(None));
        }
        EntryKey::Assistant(None) => {
            return latest_visible_in_turn(entries, thread_key, turn_id)
                .filter(|&index| entries[index].key == EntryKey::Assistant(None));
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
                    entries[index].key == EntryKey::Assistant(None)
                        && entries[index]
                            .assistant
                            .is_upgradeable_anonymous_for_snapshot(text)
                });
            }
            return None;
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

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= CHAT_IDENTIFIER_BYTES && !id.chars().any(char::is_control)
}

fn settle(captured: &mut CapturedEntry, status: ChatTurnStatus) {
    captured.entry.turn_status = status;
    captured.entry.updated_at = Utc::now().max(captured.entry.updated_at);
    captured.dirty = true;
}

fn snapshot_entries(entries: &mut [CapturedEntry], loss: bool, all: bool) -> Vec<ChatEntry> {
    entries
        .iter_mut()
        .filter(|entry| all || entry.dirty && entry.key != EntryKey::Diff)
        .map(|captured| {
            captured.dirty = false;
            let mut entry = captured.entry.clone();
            if let ChatContent::Assistant { text, .. } | ChatContent::Thinking { text } =
                &mut entry.content
            {
                let (rendered, truncated) = captured.assistant.render(
                    loss || entry.turn_status == ChatTurnStatus::Indeterminate,
                    entry.turn_status == ChatTurnStatus::Streaming,
                );
                *text = rendered;
                entry.truncated = truncated;
            } else {
                entry.truncated |= loss;
            }
            entry
        })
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
        assert!(assistant.render(true, false).1);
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
        let acp_rendered = snapshot_entries(&mut acp.entries, false, true);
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
        let native_rendered = snapshot_entries(&mut native.entries, false, true);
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

        let rendered = snapshot_entries(&mut capture.entries, false, true);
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

        let rendered = snapshot_entries(&mut capture.entries, false, true);
        let assistants: Vec<&str> = rendered
            .iter()
            .filter_map(|e| match &e.content {
                ChatContent::Assistant { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(assistants, vec!["Commentary before tool. ", "Final answer. "]);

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
        let fallback_rendered = snapshot_entries(&mut fallback_only.entries, false, true);
        assert_eq!(fallback_rendered.len(), 2);
        assert!(matches!(
            &fallback_rendered[1].content,
            ChatContent::Assistant { text, .. } if text == "Fallback summary"
        ));
    }
}
