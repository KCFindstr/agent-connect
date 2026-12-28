//! ACP launch calls are represented by their children, never by a second lead tool.
//! A single frame can include a result. Launches and updates share the same settlement path.
use super::*;
use acr_core::domain::SubagentLifecycleState;

const MAX_CHILDREN: usize = 64;
const MAX_RETIRED_LAUNCHES: usize = 128;

impl AcpNormalizerState {
    fn finish_child_call(
        &mut self,
        id: &str,
        fence: &SessionFence,
        now: DateTime<Utc>,
        out: &mut AcpNormalizeOutput,
    ) {
        self.retire_child_call(id);
        let closed = self.take_pending_permissions(|p| p.child_id.as_deref() == Some(id));
        out.events
            .extend(permission_closed_events(fence, closed, now));
    }

    fn retire_child_call(&mut self, id: &str) {
        self.active_subagents.remove(id);
        if self.is_grok() {
            self.grok_child_sessions.retain(|_, owner| owner != id);
            self.grok_child_file_diffs
                .retain(|(sid, _), _| self.grok_child_sessions.contains_key(sid));
        }
        self.retired_subagent_calls.push_back(id.to_owned());
        if self.retired_subagent_calls.len() > MAX_RETIRED_LAUNCHES {
            self.retired_subagent_calls.pop_front();
        }
    }
}

pub(super) struct ChildCall<'a> {
    pub fence: &'a SessionFence,
    pub origin: EventOrigin,
    pub now: DateTime<Utc>,
    pub id: &'a str,
    pub status: Option<&'a str>,
    pub raw_output: Option<&'a Value>,
    pub content: Option<&'a Value>,
}

impl ChildCall<'_> {
    /// A launch consumes the tool frame. Management calls keep their own tool card.
    pub(super) fn start(
        &self,
        state: &mut AcpNormalizerState,
        turn_id: &str,
        labels: (Option<&str>, Option<&str>, Option<&str>),
        effective_input: Option<&Value>,
        out: &mut AcpNormalizeOutput,
    ) -> bool {
        if self.origin == EventOrigin::HistoryReplay {
            return false;
        }
        let (name, title, kind) = labels;
        let (fence, origin, now) = (self.fence, self.origin, self.now);
        if state.is_antigravity {
            let named = |tool: &str| {
                acp_tool_labels(name, title, kind)
                    .any(|s| acp_tool_token(s).eq_ignore_ascii_case(tool))
            };
            if named("manage_subagents") {
                if let Some(targets) = subagent_stop_targets(state, effective_input) {
                    if self.is_terminal() {
                        self.apply_stop(state, targets, out);
                    } else if state.pending_subagent_stops.len() < MAX_CHILDREN {
                        state
                            .pending_subagent_stops
                            .insert(self.id.to_owned(), targets);
                    }
                }
                return false;
            }
            if named("send_message") {
                if let Some(recipient) = effective_input.and_then(|v| {
                    v.get("Recipient")
                        .or_else(|| v.get("recipient"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                }) {
                    let matched_child_id = state
                        .active_subagents
                        .iter_mut()
                        .find(|(_, child)| {
                            child.is_async_launch
                                && child.conversation_id.as_deref() == Some(recipient)
                        })
                        .map(|(cid, child)| {
                            child.is_idle = false;
                            cid.clone()
                        });
                    if let Some(woken_child_id) = matched_child_id {
                        if state.subagent_wake_requests.len() < MAX_CHILDREN {
                            state
                                .subagent_wake_requests
                                .push((woken_child_id.clone(), turn_id.to_owned()));
                        }
                        out.events.push(acp_child_updated(
                            fence,
                            origin,
                            now,
                            woken_child_id,
                            "Running".to_string(),
                            None,
                            Some(acr_core::domain::SubagentLifecycleState::Running),
                        ));
                    }
                }

                return false;
            }
        }
        if !is_acp_subagent_tool(name, title, kind, effective_input) {
            return false;
        }
        if state.active_subagents.contains_key(self.id) {
            return self.apply_status(state, out);
        }
        // Never emit a child that we could not track and settle.
        if state.active_subagents.len() >= MAX_CHILDREN {
            state.retire_child_call(self.id);
            return true;
        }
        let tool_call_id = self.id.to_owned();
        let (nickname, role_label) = extract_acp_subagent_metadata(name, title, effective_input);
        let is_async_launch = is_acp_async_subagent_launch(name, title, kind, effective_input);
        let spawn_prompt = effective_input.and_then(|v| {
            v.get("Prompt")
                .or_else(|| v.get("prompt"))
                .or_else(|| v.get("task"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        });

        let launch_desc = effective_input
            .and_then(|v| v.get("description").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        state.active_subagents.insert(
            tool_call_id.clone(),
            ActiveAcpSubagent {
                is_async_launch,
                conversation_id: None,
                authoritative_conversation_id: None,
                launch_ack_received: false,
                is_idle: false,
                description: launch_desc,
                turn_id: state.active_turn_id.clone(),
            },
        );
        if state.is_antigravity
            && is_async_launch
            && !matches!(self.status, Some("failed" | "cancelled"))
            && state.subagent_transcript_requests.len() < MAX_CHILDREN
        {
            let role = effective_input.and_then(|v| {
                v.get("Role")
                    .or_else(|| v.get("role"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
            state.subagent_transcript_requests.push(
                crate::acp::subagent_transcript::AgySubagentTranscriptRequest {
                    child_id: tool_call_id.clone(),
                    conversation_id: self.conversation_id(),
                    turn_id: turn_id.to_owned(),
                    role,
                    prompt: spawn_prompt.clone(),
                    spawned_at: now,
                },
            );
        }
        out.events.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Child {
                    child_id: tool_call_id.clone(),
                    native_thread_id: None,
                },
                origin,
                emitted_at: now,
                event: DriverEvent::Subagent {
                    event: SubagentEvent::Spawned {
                        child_id: tool_call_id.clone(),
                        parent_child_id: None,
                        nickname,
                        role_label,
                        native_thread_id: None,
                        address_handle: ChildAddressHandle::ParentRelayOnly {
                            tool_use_id: tool_call_id.clone(),
                        },
                        interaction_tier: SubagentInteractionTier::SteerViaLead,
                        supported_actions: vec![
                            SubagentAction::ApproveOrAnswer,
                            SubagentAction::SteerViaLead,
                        ],
                        depth: 1,
                    },
                },
            },
        ));
        if let Some(prompt_text) = spawn_prompt {
            let mut text = String::new();
            crate::protocol::append_bounded_text(
                &mut text,
                &redact_sensitive_text(&prompt_text),
                crate::protocol::MAX_ASSISTANT_TEXT_BYTES,
            );
            out.events.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Child {
                        child_id: tool_call_id.clone(),
                        native_thread_id: None,
                    },
                    origin,
                    emitted_at: now,
                    event: DriverEvent::ChildPrompt {
                        turn_id: turn_id.to_owned(),
                        child_id: tool_call_id.clone(),
                        item_id: Some("step-0".to_owned()),
                        text,
                    },
                },
            ));
        }

        if self.is_terminal() {
            self.apply_status(state, out);
        }
        true
    }

    fn conversation_id(&self) -> Option<String> {
        self.raw_output
            .and_then(launch_conversation_id)
            .or_else(|| self.content.and_then(launch_conversation_id))
    }

    fn is_terminal(&self) -> bool {
        matches!(self.status, Some("completed" | "failed" | "cancelled"))
    }

    fn apply_stop(
        &self,
        state: &mut AcpNormalizerState,
        targets: Vec<String>,
        out: &mut AcpNormalizeOutput,
    ) {
        if self.status != Some("completed") {
            return;
        }
        let count = self
            .raw_output
            .and_then(stopped_subagent_count)
            .or_else(|| self.content.and_then(stopped_subagent_count));
        // A partial result does not identify which children stopped.
        if count.unwrap_or_default() < targets.len() {
            return;
        }
        for id in targets {
            if state.active_subagents.contains_key(&id) {
                self.complete(state, &id, None, out);
            }
        }
    }

    fn complete(
        &self,
        state: &mut AcpNormalizerState,
        id: &str,
        summary: Option<String>,
        out: &mut AcpNormalizeOutput,
    ) {
        state.finish_child_call(id, self.fence, self.now, out);
        out.events.push(acp_child_completed(
            self.fence,
            self.origin,
            self.now,
            id.to_owned(),
            summary,
        ));
    }

    pub(super) fn apply_status(
        &self,
        state: &mut AcpNormalizerState,
        out: &mut AcpNormalizeOutput,
    ) -> bool {
        if self.origin == EventOrigin::HistoryReplay {
            return false;
        }
        if self.is_terminal() {
            if let Some(targets) = state.pending_subagent_stops.remove(self.id) {
                self.apply_stop(state, targets, out);
                return false;
            }
        }
        let Some(child) = state.active_subagents.get_mut(self.id) else {
            return false;
        };
        let launch_ack = child.is_async_launch && self.status == Some("completed");
        if launch_ack {
            let first_ack = !child.launch_ack_received;
            child.launch_ack_received = true;
            if let Some(id) = self.conversation_id() {
                child.authoritative_conversation_id = Some(id.clone());
                child.conversation_id = Some(id);
            }
            if state.is_antigravity && state.subagent_launch_acks.len() < 128 {
                state.subagent_launch_acks.push((
                    self.id.to_owned(),
                    child.authoritative_conversation_id.clone(),
                ));
            }
            // A later ACK can supply the authoritative ID without reporting another start.
            if !first_ack {
                return true;
            }
        }
        let (fence, origin, now) = (self.fence, self.origin, self.now);
        if launch_ack || !self.is_terminal() {
            if !child.is_idle {
                let label = if self.status == Some("pending") {
                    "Pending"
                } else {
                    "Running"
                };
                out.events.push(acp_child_updated(
                    fence,
                    origin,
                    now,
                    self.id.to_owned(),
                    label.into(),
                    None,
                    Some(SubagentLifecycleState::Running),
                ));
            }
            return true;
        }
        let summary =
            extract_acp_tool_output_summary(self.raw_output, self.content, state.is_grok());
        if self.status == Some("completed") {
            // A synchronous result can arrive in a later update or at lead settlement.
            let Some(reply) = summary.as_ref() else {
                // A correlated Grok launch loses its alias at subagent_finished.
                // In that case an empty final update is a real completion.
                if state.is_grok()
                    && state.active_subagents[self.id].conversation_id.is_some()
                    && !state.grok_child_sessions.values().any(|id| id == self.id)
                {
                    self.complete(state, self.id, None, out);
                }
                return true;
            };
            let turn_id = state
                .active_turn_id
                .clone()
                .unwrap_or_else(|| format!("acp-child-{}", self.id));
            out.events.push((
                false,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Child {
                        child_id: self.id.to_owned(),
                        native_thread_id: None,
                    },
                    origin,
                    emitted_at: now,
                    event: DriverEvent::AssistantSnapshot {
                        turn_id,
                        item_id: Some(format!("acp-sync-{}", self.id)),
                        text: reply.clone(),
                        truncated: false,
                    },
                },
            ));
        }
        self.complete(
            state,
            self.id,
            summary.or_else(|| self.status.map(str::to_owned)),
            out,
        );
        true
    }
}

pub(super) fn grok_notification(
    fence: &SessionFence,
    state: &mut AcpNormalizerState,
    params: &Value,
    now: DateTime<Utc>,
    out: &mut AcpNormalizeOutput,
) {
    let Some(bound) = state.bound_session_id.as_deref() else {
        return;
    };
    let notif_sid = params.get("sessionId").and_then(Value::as_str);
    if notif_sid != Some(bound) || state.quarantining_load_replay {
        return;
    }
    let Some(update) = params.get("update") else {
        return;
    };
    match update.get("sessionUpdate").and_then(Value::as_str) {
        Some("subagent_spawned") => {
            let child_sid = update
                .get("child_session_id")
                .or_else(|| update.get("subagent_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(child_sid) = child_sid {
                let desc = update
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let matched_key =
                    match_grok_spawned_child(&state.active_subagents, child_sid, desc);
                if let Some(tool_call_id) = matched_key {
                    if let Some(sub) = state.active_subagents.get_mut(&tool_call_id) {
                        sub.conversation_id = Some(child_sid.to_owned());
                        sub.authoritative_conversation_id = Some(child_sid.to_owned());
                    }
                    if state.grok_child_sessions.len() < MAX_CHILDREN {
                        state
                            .grok_child_sessions
                            .insert(child_sid.to_owned(), tool_call_id);
                    }
                }
            }
        }
        Some("subagent_finished") => {
            let child_sid = update
                .get("child_session_id")
                .or_else(|| update.get("subagent_id"))
                .and_then(Value::as_str);
            if let Some(sid) = child_sid {
                state
                    .grok_child_file_diffs
                    .retain(|(child, _), _| child != sid);
            }
            if let Some(child_id) = child_sid.and_then(|s| state.grok_child_sessions.remove(s)) {
                // Grok does not withdraw the request of a child that was stopped.
                let closed =
                    state.take_pending_permissions(|p| p.child_id.as_ref() == Some(&child_id));
                out.events
                    .extend(permission_closed_events(fence, closed, now));
                if state
                    .active_subagents
                    .get(&child_id)
                    .is_some_and(|s| s.is_async_launch)
                {
                    state.retire_child_call(&child_id);
                    // Child events stay `LiveTurn` even when the lead turn has ended, as with
                    // parked Antigravity children: they settle the child chat on `Completed`,
                    // where a wake origin would open a wake chat no lead terminal ever closes.
                    let origin = EventOrigin::LiveTurn;
                    let output = update
                        .get("output")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(redact_sensitive_text);
                    if let Some(ref reply_text) = output {
                        let child_turn_id = state
                            .active_turn_id
                            .clone()
                            .unwrap_or_else(|| format!("acp-child-{child_id}"));
                        out.events.push((
                            false,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Child {
                                    child_id: child_id.clone(),
                                    native_thread_id: child_sid.map(str::to_owned),
                                },
                                origin,
                                emitted_at: now,
                                event: DriverEvent::AssistantSnapshot {
                                    turn_id: child_turn_id,
                                    item_id: Some(format!("acp-async-{child_id}")),
                                    text: reply_text.clone(),
                                    truncated: false,
                                },
                            },
                        ));
                    }
                    out.events
                        .push(acp_child_completed(fence, origin, now, child_id, output));
                }
            }
        }
        _ => {}
    }
}
fn clean_acp_subagent_label(raw: &str, max_chars: usize) -> Option<String> {
    let redacted = redact_sensitive_text(raw);
    let collapsed: String = redacted
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect();
    let trimmed = collapsed.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

// ACP titles can include descriptions, commands and file paths. Match only the
// leading tool token (e.g. "Run invoke_subagent" or "Agent: Scout"), never a
// mention inside a wait/status tool or its arguments.
fn acp_tool_token(label: &str) -> &str {
    let mut words = label
        .split([' ', '\t', ':', '('])
        .filter(|word| !word.is_empty());
    let first = words.next().unwrap_or_default();
    if first.eq_ignore_ascii_case("run") {
        words.next().unwrap_or_default()
    } else {
        first
    }
}

fn acp_tool_labels<'a>(
    name: Option<&'a str>,
    title: Option<&'a str>,
    kind: Option<&'a str>,
) -> impl Iterator<Item = &'a str> {
    // A status tool may have a descriptive title like "Subagent status".
    name.filter(|n| !n.trim().is_empty())
        .or(title)
        .into_iter()
        .chain(kind)
}

fn acp_label_matches_subagent(label: &str) -> bool {
    matches!(
        acp_tool_token(label).to_ascii_lowercase().as_str(),
        "agent"
            | "subagent"
            | "invoke_subagent"
            | "spawn_agent"
            | "spawn_subagent"
            | "run_agent"
            | "run_subagent"
    )
}

/// Detects whether an ACP `tool_call` spawns a subagent from its tool `name`, `title`, `kind`,
/// or structured `rawInput`/`args`. Callers must skip this for `EventOrigin::HistoryReplay`.
pub fn is_acp_subagent_tool(
    name: Option<&str>,
    title: Option<&str>,
    kind: Option<&str>,
    raw_input: Option<&Value>,
) -> bool {
    if acp_tool_labels(name, title, kind).any(acp_label_matches_subagent) {
        return true;
    }
    if let Some(obj) = raw_input.and_then(Value::as_object) {
        if obj.contains_key("subagent_type")
            || obj.contains_key("SubagentType")
            || obj.contains_key("agent_type")
            || obj.contains_key("AgentType")
        {
            return true;
        }
        let has_role = obj.contains_key("Role") || obj.contains_key("role");
        let has_type_name = obj.contains_key("TypeName") || obj.contains_key("type_name");
        if has_role && has_type_name {
            return true;
        }
    }
    false
}

fn is_acp_async_subagent_launch(
    name: Option<&str>,
    title: Option<&str>,
    kind: Option<&str>,
    raw_input: Option<&Value>,
) -> bool {
    if acp_tool_labels(name, title, kind)
        .any(|s| acp_tool_token(s).eq_ignore_ascii_case("invoke_subagent"))
    {
        return true;
    }
    raw_input.and_then(Value::as_object).is_some_and(|obj| {
        obj.get("background").and_then(Value::as_bool) == Some(true)
            || obj.get("run_in_background").and_then(Value::as_bool) == Some(true)
            || ((obj.contains_key("Role") || obj.contains_key("role"))
                && (obj.contains_key("TypeName") || obj.contains_key("type_name")))
    })
}

fn extract_acp_subagent_metadata(
    name: Option<&str>,
    title: Option<&str>,
    raw_input: Option<&Value>,
) -> (String, String) {
    let obj = raw_input.and_then(Value::as_object);
    let pick = |keys: &[&str]| -> Option<String> {
        let map = obj?;
        for key in keys {
            if let Some(val) = map.get(*key).and_then(Value::as_str) {
                if let Some(cleaned) = clean_acp_subagent_label(val, 120) {
                    return Some(cleaned);
                }
            }
        }
        None
    };

    let nickname = pick(&[
        "Role",
        "role",
        "Name",
        "name",
        "nickname",
        "Description",
        "description",
        "toolSummary",
    ])
    .or_else(|| title.and_then(|t| clean_acp_subagent_label(t, 120)))
    .or_else(|| name.and_then(|n| clean_acp_subagent_label(n, 120)))
    .unwrap_or_else(|| "ACP Subagent".to_string());

    let role_label = pick(&[
        "TypeName",
        "type_name",
        "subagent_type",
        "SubagentType",
        "agent_type",
        "AgentType",
    ])
    .unwrap_or_else(|| "subagent".to_string());

    (nickname, role_label)
}

fn launch_conversation_id(output: &Value) -> Option<String> {
    let id = output
        .get("conversationId")
        .and_then(Value::as_str)
        .or_else(|| {
            let text = extract_text_from_value(output)?;
            let (_, tail) = text.split_once("conversationId")?;
            let value = tail
                .trim_start_matches('"')
                .trim_start()
                .strip_prefix(':')?
                .trim_start();
            value.strip_prefix('"')?.split_once('"').map(|(id, _)| id)
        })?;
    (!id.is_empty() && id.len() <= 256).then(|| id.to_owned())
}

fn subagent_stop_targets(state: &AcpNormalizerState, input: Option<&Value>) -> Option<Vec<String>> {
    let input = input?;
    let children = state
        .active_subagents
        .iter()
        .filter(|(_, child)| child.is_async_launch);
    match input.get("Action")?.as_str()? {
        // Snapshot now: children launched while the stop is pending must survive.
        "kill_all" => Some(children.map(|(id, _)| id.clone()).collect()),
        "kill" => {
            let ids = input.get("ConversationIds")?.as_array()?;
            if ids.is_empty() || ids.len() > 64 {
                return None;
            }
            ids.iter()
                .map(|value| {
                    let target = value.as_str()?;
                    let mut matches = children
                        .clone()
                        .filter(|(_, child)| child.conversation_id.as_deref() == Some(target));
                    let (id, _) = matches.next()?;
                    matches.next().is_none().then(|| id.clone())
                })
                .collect()
        }
        _ => None,
    }
}

fn stopped_subagent_count(output: &Value) -> Option<usize> {
    let text = extract_text_from_value(output)?.trim();
    let (count, rest) = text.strip_prefix("Successfully killed ")?.split_once(' ')?;
    if !rest.starts_with("subagent") {
        return None;
    }
    count.parse().ok()
}

pub(super) fn acp_child_updated(
    fence: &SessionFence,
    origin: EventOrigin,
    emitted_at: chrono::DateTime<Utc>,
    child_id: String,
    status_label: String,
    active_tool: Option<String>,
    lifecycle_state: Option<acr_core::domain::SubagentLifecycleState>,
) -> (bool, FencedDriverEvent) {
    (
        true,
        FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Child {
                child_id: child_id.clone(),
                native_thread_id: None,
            },
            origin,
            emitted_at,
            event: DriverEvent::Subagent {
                event: SubagentEvent::Updated {
                    child_id,
                    status_label,
                    active_tool,
                    lifecycle_state,
                },
            },
        },
    )
}

fn acp_child_completed(
    fence: &SessionFence,
    origin: EventOrigin,
    emitted_at: chrono::DateTime<Utc>,
    child_id: String,
    summary: Option<String>,
) -> (bool, FencedDriverEvent) {
    (
        true,
        FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Child {
                child_id: child_id.clone(),
                native_thread_id: None,
            },
            origin,
            emitted_at,
            event: DriverEvent::Subagent {
                event: SubagentEvent::Completed { child_id, summary },
            },
        },
    )
}

/// Picks the pending `spawn_subagent` launch a Grok `subagent_spawned` belongs to: the launch
/// already bound to this `subagent_id`, else the one unbound launch with exactly this description,
/// else the only unbound launch. With two or more equally plausible launches it returns `None`
/// rather than guess, so a child's output can never land on a sibling's card.
fn match_grok_spawned_child(
    active_subagents: &BTreeMap<String, ActiveAcpSubagent>,
    child_sid: &str,
    description: Option<&str>,
) -> Option<String> {
    if let Some((key, _)) = active_subagents.iter().find(|(_, sub)| {
        sub.authoritative_conversation_id.as_deref() == Some(child_sid)
            || sub.conversation_id.as_deref() == Some(child_sid)
    }) {
        return Some(key.clone());
    }
    let normalize = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let unbound: Vec<(&String, &ActiveAcpSubagent)> = active_subagents
        .iter()
        .filter(|(_, sub)| sub.conversation_id.is_none())
        .collect();
    if let Some(wanted) = description.map(normalize).filter(|d| !d.is_empty()) {
        let mut by_description = unbound.iter().filter(|(_, sub)| {
            sub.description.as_deref().map(normalize).as_deref() == Some(wanted.as_str())
        });
        if let (Some((key, _)), None) = (by_description.next(), by_description.next()) {
            return Some((*key).clone());
        }
    }
    match unbound.as_slice() {
        [(key, _)] => Some((*key).clone()),
        _ => None,
    }
}

/// Settles active ACP subagents when the lead turn (or detached wake) terminates:
/// - Reusable launched Antigravity async subagents (`is_antigravity && is_async_launch && launch_ack_received`)
///   remain registered and transition to `Idle` (sleeping standby) until explicitly killed via
///   `manage_subagents(kill/kill_all)` or session teardown.
/// - Acknowledged Grok background children (`background: true` / `run_in_background: true`) with
///   a correlated `grok_child_sessions` entry keep running across a successful lead turn until
///   Grok sends `subagent_finished`; uncorrelated launches and any other lead outcome retire them.
/// - One-shot / unacked / other subagents retire immediately with `SubagentEvent::Completed`
///   so no zombie subagents ever linger.
pub fn drain_active_subagent_events(
    fence: &SessionFence,
    state: &mut AcpNormalizerState,
    origin: EventOrigin,
    outcome: &TurnOutcome,
    emitted_at: chrono::DateTime<Utc>,
) -> Vec<(bool, FencedDriverEvent)> {
    state.pending_subagent_stops.clear();
    if state.active_subagents.is_empty() {
        state.grok_child_sessions.clear();
        state.grok_child_file_diffs.clear();
        return Vec::new();
    }
    let summary = match outcome {
        TurnOutcome::Completed => None,
        TurnOutcome::Interrupted => Some("Interrupted".to_string()),
        TurnOutcome::Cancelled => Some("Cancelled".to_string()),
        TurnOutcome::Failed { error_message } | TurnOutcome::UsageLimit { error_message } => {
            Some(redact_sensitive_text(error_message))
        }
    };
    let mut events = Vec::new();
    let mut retire_ids = Vec::new();
    let is_grok = state.is_grok();
    for (id, child) in state.active_subagents.iter_mut() {
        let reusable_idle =
            state.is_antigravity && child.is_async_launch && child.launch_ack_received;
        // Only a launch `subagent_spawned` tied to a child session can ever hear
        // `subagent_finished`; an uncorrelated one would pin the session forever, so it retires.
        let grok_background = is_grok
            && child.is_async_launch
            && child.launch_ack_received
            && *outcome == TurnOutcome::Completed
            && state.grok_child_sessions.values().any(|cid| cid == id);
        if grok_background {
            continue;
        }
        if reusable_idle {
            if !child.is_idle {
                child.is_idle = true;
                events.push(acp_child_updated(
                    fence,
                    origin,
                    emitted_at,
                    id.clone(),
                    "Idle".to_string(),
                    None,
                    Some(acr_core::domain::SubagentLifecycleState::Idle),
                ));
            }
        } else {
            retire_ids.push(id.clone());
        }
    }
    for id in retire_ids {
        state.retire_child_call(&id);
        events.push(acp_child_completed(
            fence,
            origin,
            emitted_at,
            id,
            summary.clone(),
        ));
    }
    events
}
