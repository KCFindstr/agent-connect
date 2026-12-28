//! Lead tool frames share metadata decoding and plan handling. Opening a card
//! and patching an existing card have different lifecycle and output rules.
use super::super::antigravity;
use super::*;

pub(super) struct ToolFrame {
    pub(super) tool_call_id: String,
    pub(super) name: Option<String>,
    pub(super) args: Option<Value>,
    pub(super) title: Option<String>,
    pub(super) kind: Option<String>,
    pub(super) raw_input: Option<Value>,
    pub(super) locations: Option<Value>,
    pub(super) status: Option<String>,
    pub(super) content: Option<Value>,
    pub(super) raw_output: Option<Value>,
    pub(super) meta: Option<Value>,
}

pub(super) struct Context<'a> {
    pub(super) state: &'a mut AcpNormalizerState,
    pub(super) fence: &'a SessionFence,
    pub(super) session_id: &'a str,
    pub(super) origin: EventOrigin,
    pub(super) now: DateTime<Utc>,
}

impl ToolFrame {
    pub(super) fn apply(
        mut self,
        ctx: Context<'_>,
        opening: bool,
        mut out: AcpNormalizeOutput,
    ) -> AcpNormalizeOutput {
        // Grok may supply name/kind only under _meta["x.ai/tool"].
        let xai_tool = self.meta.as_ref().and_then(|m| m.get("x.ai/tool"));
        let field = |key: &str| {
            xai_tool
                .and_then(|t| t.get(key))
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        self.name = self.name.or_else(|| field("name"));
        self.kind = self.kind.or_else(|| field("kind"));
        if try_handle_antigravity_update_steps(
            ctx.state,
            ctx.fence,
            ctx.session_id,
            ctx.origin,
            ctx.now,
            &self.tool_call_id,
            self.name.as_deref(),
            self.title.as_deref(),
            self.kind.as_deref(),
            self.status.as_deref(),
            self.raw_input.as_ref(),
            self.args.as_ref(),
            self.content.as_ref(),
            &mut out,
        ) {
            return out;
        }
        if opening {
            self.open(ctx, &mut out);
        } else {
            self.update(ctx, &mut out);
        }
        out
    }

    fn open(self, ctx: Context<'_>, out: &mut AcpNormalizeOutput) {
        let Context {
            state,
            fence,
            session_id,
            origin,
            now,
        } = ctx;
        let Self {
            tool_call_id,
            name,
            args,
            title,
            kind,
            raw_input,
            locations,
            status,
            content,
            raw_output,
            ..
        } = self;
        let effective_input = raw_input.as_ref().or(args.as_ref());
        let turn_id = if let Some(tid) = &state.active_turn_id {
            tid.clone()
        } else if origin == EventOrigin::AutonomousWake {
            // P1.10: Open detached wake tracking on tool-only wake work as well!
            state.ensure_detached_wake_id(session_id)
        } else {
            format!("acp-replay-{}", session_id)
        };
        if status.as_deref() == Some("completed") {
            let is_search_replace = name
                .as_deref()
                .is_some_and(|n| n.eq_ignore_ascii_case("search_replace"));
            let emitted = acp_file_edits(
                fence,
                &ThreadScope::Lead,
                &turn_id,
                origin,
                now,
                content.as_ref(),
                is_search_replace,
                &mut out.events,
            );
            if emitted == 0 && state.is_antigravity {
                if let Some(pending_edit) = antigravity::build_pending_file_edit(
                    title.as_deref(),
                    kind.as_deref(),
                    raw_input.as_ref(),
                    locations.as_ref(),
                    None,
                    0,
                ) {
                    antigravity::emit_fallback_file_edit(
                        fence,
                        &turn_id,
                        origin,
                        now,
                        None,
                        pending_edit,
                        &mut out.events,
                    );
                }
            }
        } else {
            if let Some(diff_content) = content.as_ref().filter(|c| acp_has_diff(c)).cloned() {
                if state.pending_file_diffs.len() < 16 {
                    state
                        .pending_file_diffs
                        .insert(tool_call_id.clone(), diff_content);
                }
            }
            if state.is_antigravity {
                if let Some(pending_edit) = antigravity::build_pending_file_edit(
                    title.as_deref(),
                    kind.as_deref(),
                    raw_input.as_ref(),
                    locations.as_ref(),
                    state.bound_worktree_root.as_deref(),
                    state.pending_file_edits.len(),
                ) {
                    state
                        .pending_file_edits
                        .insert(tool_call_id.clone(), pending_edit);
                }
            }
        }
        let tool_name = title
            .clone()
            .or_else(|| name.clone())
            .or_else(|| kind.clone())
            .unwrap_or_else(|| "tool".to_string());
        let child_call = subagents::ChildCall {
            fence,
            origin,
            now,
            id: &tool_call_id,
            status: status.as_deref(),
            raw_output: raw_output.as_ref(),
            content: content.as_ref(),
        };
        if child_call.start(
            state,
            &turn_id,
            (name.as_deref(), title.as_deref(), kind.as_deref()),
            effective_input,
            out,
        ) {
            return;
        }
        // Replayed tasks belonged to the previous process.
        let background = detect_acp_bg_tool(&tool_name.to_ascii_lowercase(), raw_input.as_ref())
            .filter(|_| origin != EventOrigin::HistoryReplay);
        if let Some(bg_tool) = background {
            let st = status.as_deref();
            if !matches!(st, Some("failed" | "cancelled")) {
                match bg_tool.tool_kind {
                    AcpBgToolKind::Schedule {
                        kind: bg_kind,
                        title: bg_title,
                        schedule,
                    } => {
                        if st == Some("pending") {
                            if state.pending_bg_tools.len() < 32 {
                                state.pending_bg_tools.insert(
                                    tool_call_id.clone(),
                                    PendingAcpBgTool {
                                        tool_kind: AcpBgToolKind::Schedule {
                                            kind: bg_kind,
                                            title: bg_title,
                                            schedule,
                                        },
                                    },
                                );
                            }
                        } else {
                            let explicit_id = extract_acp_bg_output_task_id(None, content.as_ref());
                            let emitted_id =
                                explicit_id.clone().unwrap_or_else(|| tool_call_id.clone());
                            let ev = state.start_bg_task(
                                &tool_call_id,
                                emitted_id,
                                explicit_id,
                                bg_kind,
                                bg_title,
                                schedule,
                                st != Some("completed"),
                            );
                            out.events.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Lead,
                                    origin,
                                    emitted_at: now,
                                    event: ev,
                                },
                            ));
                        }
                    }
                    AcpBgToolKind::Command {
                        title: bg_title,
                        is_daemon,
                    } => {
                        if st == Some("completed") {
                            let (confirmed, explicit_id) = command_output_confirms_background(
                                None,
                                content.as_ref(),
                                is_daemon,
                            );
                            if confirmed {
                                let emitted_id =
                                    explicit_id.clone().unwrap_or_else(|| tool_call_id.clone());
                                let ev = state.start_bg_task(
                                    &tool_call_id,
                                    emitted_id,
                                    explicit_id,
                                    acr_core::runtime::BackgroundTaskKind::Command,
                                    bg_title,
                                    None,
                                    false,
                                );
                                out.events.push((
                                    true,
                                    FencedDriverEvent {
                                        fence: fence.clone(),
                                        thread_scope: ThreadScope::Lead,
                                        origin,
                                        emitted_at: now,
                                        event: ev,
                                    },
                                ));
                            }
                        } else if st == Some("in_progress") {
                            let (confirmed, explicit_id) = command_output_confirms_background(
                                None,
                                content.as_ref(),
                                is_daemon,
                            );
                            if confirmed {
                                let emitted_id =
                                    explicit_id.clone().unwrap_or_else(|| tool_call_id.clone());
                                let ev = state.start_bg_task(
                                    &tool_call_id,
                                    emitted_id,
                                    explicit_id,
                                    acr_core::runtime::BackgroundTaskKind::Command,
                                    bg_title,
                                    None,
                                    true,
                                );
                                out.events.push((
                                    true,
                                    FencedDriverEvent {
                                        fence: fence.clone(),
                                        thread_scope: ThreadScope::Lead,
                                        origin,
                                        emitted_at: now,
                                        event: ev,
                                    },
                                ));
                            } else if state.pending_bg_tools.len() < 32 {
                                state.pending_bg_tools.insert(
                                    tool_call_id.clone(),
                                    PendingAcpBgTool {
                                        tool_kind: AcpBgToolKind::Command {
                                            title: bg_title,
                                            is_daemon,
                                        },
                                    },
                                );
                            }
                        } else if state.pending_bg_tools.len() < 32 {
                            state.pending_bg_tools.insert(
                                tool_call_id.clone(),
                                PendingAcpBgTool {
                                    tool_kind: AcpBgToolKind::Command {
                                        title: bg_title,
                                        is_daemon,
                                    },
                                },
                            );
                        }
                    }
                    AcpBgToolKind::Kill { task_id } => {
                        if st == Some("completed") {
                            let resolved_id = state.resolve_kill_bg_task_id(&task_id);
                            state.remove_active_bg_task(&resolved_id);
                            out.events.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Lead,
                                    origin,
                                    emitted_at: now,
                                    event: DriverEvent::BackgroundTaskEnded {
                                        task_id: resolved_id,
                                        status: acr_core::runtime::BackgroundTaskStatus::Stopped,
                                        detail: None,
                                    },
                                },
                            ));
                        } else if state.pending_bg_tools.len() < 32 {
                            state.pending_bg_tools.insert(
                                tool_call_id.clone(),
                                PendingAcpBgTool {
                                    tool_kind: AcpBgToolKind::Kill { task_id },
                                },
                            );
                        }
                    }
                }
            }
        }
        let redacted_input = effective_input
            .map(redact_json_value)
            .unwrap_or(Value::Null);
        let parsed_command = Some(
            crate::tool_parser::acp_tool_parser(state.vendor).parse_command(
                &crate::tool_parser::ToolCommandContext {
                    tool_name: &tool_name,
                    native_name: name.as_deref(),
                    title: title.as_deref(),
                    category: kind.as_deref(),
                    input: &redacted_input,
                    locations: locations.as_ref(),
                },
            ),
        );
        let (tc_terminal, tc_succeeded) = is_terminal_acp_status(status.as_deref());
        if !tc_terminal {
            // Cards that never closed (a cancelled turn, a replayed history) are stale
            // by now; drop them rather than stop taking new ones.
            if state.started_tool_cards.len() >= MAX_STARTED_TOOL_CARDS
                && !state.started_tool_cards.contains_key(&tool_call_id)
            {
                state.started_tool_cards.clear();
            }
            state.started_tool_cards.insert(
                tool_call_id.clone(),
                StartedAcpToolCard {
                    turn_id: turn_id.clone(),
                    name: name.clone(),
                    title: title.clone(),
                    kind: kind.clone(),
                    input: redacted_input.clone(),
                    locations: locations.clone(),
                },
            );
        } else {
            state.started_tool_cards.remove(&tool_call_id);
        }
        out.events.push((
            false,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::ToolStarted {
                    turn_id: turn_id.clone(),
                    child_id: None,
                    tool_call_id: tool_call_id.clone(),
                    tool_name: tool_name.clone(),
                    input: redacted_input,
                    category: kind.clone(),
                    parsed_command,
                },
            },
        ));
        // ACP lets the first `tool_call` frame already carry a terminal status (agy
        // reports finished edits this way). No `tool_call_update` follows, so close the
        // card here or it reads as failed once the turn ends.
        if tc_terminal {
            // A background tool confirmed on this same frame keeps running after its
            // card closes. Remember that the card is settled, so its later terminal
            // update ends the task without closing the card a second time.
            if state.bg_tool_call_to_task_id.contains_key(&tool_call_id) {
                state.note_settled_bg_tool_call(&tool_call_id);
            }
            let (output_summary, parsed_output) = acp_tool_completion(
                state.vendor,
                title.as_deref(),
                raw_output.as_ref(),
                content.as_ref(),
            );
            out.events.push((
                false,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin,
                    emitted_at: now,
                    event: DriverEvent::ToolCompleted {
                        turn_id,
                        child_id: None,
                        tool_call_id,
                        succeeded: tc_succeeded,
                        output_summary,
                        parsed_output,
                    },
                },
            ));
        }
    }

    fn update(self, ctx: Context<'_>, out: &mut AcpNormalizeOutput) {
        let Context {
            state,
            fence,
            session_id,
            origin,
            now,
        } = ctx;
        let Self {
            tool_call_id,
            name,
            args,
            title,
            kind,
            raw_input,
            locations,
            status,
            content,
            raw_output,
            ..
        } = self;
        let child_call = subagents::ChildCall {
            fence,
            origin,
            now,
            id: &tool_call_id,
            status: status.as_deref(),
            raw_output: raw_output.as_ref(),
            content: content.as_ref(),
        };
        if child_call.apply_status(state, out) {
            return;
        }
        if let Some(card) = refresh_started_tool_card(
            state,
            &tool_call_id,
            name.as_deref(),
            title.as_deref(),
            kind.as_deref(),
            raw_input.as_ref().or(args.as_ref()),
            locations.as_ref(),
        ) {
            let tool_name = card
                .title
                .clone()
                .or_else(|| card.name.clone())
                .or_else(|| card.kind.clone())
                .unwrap_or_else(|| "tool".to_string());
            let parsed_command = Some(
                crate::tool_parser::acp_tool_parser(state.vendor).parse_command(
                    &crate::tool_parser::ToolCommandContext {
                        tool_name: &tool_name,
                        native_name: card.name.as_deref(),
                        title: card.title.as_deref(),
                        category: card.kind.as_deref(),
                        input: &card.input,
                        locations: card.locations.as_ref(),
                    },
                ),
            );
            out.events.push((
                false,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin,
                    emitted_at: now,
                    event: DriverEvent::ToolStarted {
                        turn_id: card.turn_id,
                        child_id: None,
                        tool_call_id: tool_call_id.clone(),
                        tool_name,
                        input: card.input,
                        category: card.kind,
                        parsed_command,
                    },
                },
            ));
        }
        let removed_card = if matches!(
            status.as_deref(),
            Some("completed" | "failed" | "cancelled")
        ) {
            state.started_tool_cards.remove(&tool_call_id)
        } else {
            None
        };
        let raw_content = content;
        let diff_content = raw_content.as_ref().filter(|c| acp_has_diff(c)).cloned();
        let st = status.as_deref();
        let track_bg = origin != EventOrigin::HistoryReplay;
        if matches!(st, Some("completed" | "failed" | "cancelled")) {
            let st = st.unwrap();
            let turn_id = if let Some(tid) = &state.active_turn_id {
                tid.clone()
            } else if origin == EventOrigin::AutonomousWake {
                state.ensure_detached_wake_id(session_id)
            } else {
                format!("acp-replay-{}", session_id)
            };
            let pending_diff = state.pending_file_diffs.remove(&tool_call_id);
            let pending_edit = state.pending_file_edits.remove(&tool_call_id);
            let pending_bg = state.pending_bg_tools.remove(&tool_call_id);
            state.turn_in_progress_bg_tool_calls.remove(&tool_call_id);
            let card_already_settled = state.settled_bg_tool_calls.remove(&tool_call_id);
            if let Some(emitted_id) = state
                .bg_tool_call_to_task_id
                .get(&tool_call_id)
                .filter(|_| track_bg)
                .cloned()
            {
                if st == "failed" || st == "cancelled" {
                    state.remove_active_bg_task(&emitted_id);
                    out.events.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::BackgroundTaskEnded {
                                task_id: emitted_id,
                                status: if st == "failed" {
                                    acr_core::runtime::BackgroundTaskStatus::Failed
                                } else {
                                    acr_core::runtime::BackgroundTaskStatus::Stopped
                                },
                                detail: None,
                            },
                        },
                    ));
                } else {
                    let ext_id =
                        extract_acp_bg_output_task_id(raw_output.as_ref(), raw_content.as_ref());
                    let is_registration_ack = ext_id.is_some();
                    if let Some(ext_id) = ext_id {
                        state.record_bg_task_alias(ext_id, &emitted_id);
                    }
                    let active_kind = state.active_bg_tasks.get(&emitted_id).copied();
                    let same_turn_as_start = state
                        .bg_task_started_turn
                        .get(&emitted_id)
                        .is_some_and(|started_turn| {
                            *started_turn == state.active_turn_id && state.active_turn_id.is_some()
                        });
                    let end_status = match active_kind {
                        Some(acr_core::runtime::BackgroundTaskKind::Command) => {
                            if let Some(code) =
                                command_exit_code(raw_output.as_ref(), raw_content.as_ref())
                            {
                                Some(if code == 0 {
                                    acr_core::runtime::BackgroundTaskStatus::Completed
                                } else {
                                    acr_core::runtime::BackgroundTaskStatus::Failed
                                })
                            } else if !same_turn_as_start && !is_registration_ack {
                                Some(acr_core::runtime::BackgroundTaskStatus::Completed)
                            } else {
                                None
                            }
                        }
                        Some(acr_core::runtime::BackgroundTaskKind::Timer) => {
                            if !same_turn_as_start || !is_registration_ack {
                                Some(acr_core::runtime::BackgroundTaskStatus::Completed)
                            } else {
                                None
                            }
                        }
                        _ => None,
                    };
                    if let Some(end_status) = end_status {
                        state.remove_active_bg_task(&emitted_id);
                        out.events.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin,
                                emitted_at: now,
                                event: DriverEvent::BackgroundTaskEnded {
                                    task_id: emitted_id,
                                    status: end_status,
                                    detail: None,
                                },
                            },
                        ));
                    }
                }
            } else if st == "completed" && track_bg {
                if let Some(bg_tool) = pending_bg {
                    if let Some(ev) = finish_acp_bg_tool(
                        state,
                        &tool_call_id,
                        bg_tool,
                        raw_output.as_ref(),
                        raw_content.as_ref(),
                    ) {
                        out.events.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin,
                                emitted_at: now,
                                event: ev,
                            },
                        ));
                    }
                }
            }
            if st == "completed" {
                let is_search_replace = name
                    .as_deref()
                    .or_else(|| removed_card.as_ref().and_then(|c| c.name.as_deref()))
                    .is_some_and(|n| n.eq_ignore_ascii_case("search_replace"));
                let emitted = acp_file_edits(
                    fence,
                    &ThreadScope::Lead,
                    &turn_id,
                    origin,
                    now,
                    diff_content.as_ref().or(pending_diff.as_ref()),
                    is_search_replace,
                    &mut out.events,
                );
                if emitted == 0 {
                    if let Some(pending_edit) = pending_edit {
                        antigravity::emit_fallback_file_edit(
                            fence,
                            &turn_id,
                            origin,
                            now,
                            state.bound_worktree_root.as_deref(),
                            pending_edit,
                            &mut out.events,
                        );
                    }
                }
            }
            if !card_already_settled {
                let (output_summary, parsed_output) = acp_tool_completion(
                    state.vendor,
                    title.as_deref(),
                    raw_output.as_ref(),
                    raw_content.as_ref(),
                );
                out.events.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin,
                        emitted_at: now,
                        event: DriverEvent::ToolCompleted {
                            turn_id,
                            child_id: None,
                            tool_call_id,
                            succeeded: st == "completed",
                            output_summary,
                            parsed_output,
                        },
                    },
                ));
            }
        } else {
            if let Some(emitted_id) = state
                .bg_tool_call_to_task_id
                .get(&tool_call_id)
                .filter(|_| track_bg)
                .cloned()
            {
                if let Some(ext_id) =
                    extract_acp_bg_output_task_id(raw_output.as_ref(), raw_content.as_ref())
                {
                    state.record_bg_task_alias(ext_id, &emitted_id);
                }
            } else if let Some(pending) = state
                .pending_bg_tools
                .get(&tool_call_id)
                .filter(|_| track_bg)
                .cloned()
            {
                match pending.tool_kind {
                    AcpBgToolKind::Schedule {
                        kind: bg_kind,
                        title: bg_title,
                        schedule,
                    } if st == Some("in_progress") => {
                        state.pending_bg_tools.remove(&tool_call_id);
                        let explicit_id = extract_acp_bg_output_task_id(
                            raw_output.as_ref(),
                            raw_content.as_ref(),
                        );
                        let emitted_id =
                            explicit_id.clone().unwrap_or_else(|| tool_call_id.clone());
                        let ev = state.start_bg_task(
                            &tool_call_id,
                            emitted_id,
                            explicit_id,
                            bg_kind,
                            bg_title,
                            schedule,
                            true,
                        );
                        out.events.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin,
                                emitted_at: now,
                                event: ev,
                            },
                        ));
                    }
                    AcpBgToolKind::Command {
                        title: bg_title,
                        is_daemon,
                    } => {
                        let (confirmed, explicit_id) = command_output_confirms_background(
                            raw_output.as_ref(),
                            raw_content.as_ref(),
                            is_daemon && st == Some("in_progress"),
                        );
                        if confirmed {
                            state.pending_bg_tools.remove(&tool_call_id);
                            let emitted_id =
                                explicit_id.clone().unwrap_or_else(|| tool_call_id.clone());
                            let ev = state.start_bg_task(
                                &tool_call_id,
                                emitted_id,
                                explicit_id,
                                acr_core::runtime::BackgroundTaskKind::Command,
                                bg_title,
                                None,
                                true,
                            );
                            out.events.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Lead,
                                    origin,
                                    emitted_at: now,
                                    event: ev,
                                },
                            ));
                        }
                    }
                    _ => {}
                }
            } else if track_bg && (raw_input.is_some() || title.is_some()) {
                let lower = title.as_deref().unwrap_or_default().to_ascii_lowercase();
                if let Some(PendingAcpBgTool {
                    tool_kind:
                        AcpBgToolKind::Schedule {
                            kind: bg_kind,
                            title: bg_title,
                            schedule,
                        },
                }) = detect_acp_bg_tool(&lower, raw_input.as_ref())
                {
                    if st != Some("pending") {
                        let explicit_id = extract_acp_bg_output_task_id(
                            raw_output.as_ref(),
                            raw_content.as_ref(),
                        );
                        let emitted_id =
                            explicit_id.clone().unwrap_or_else(|| tool_call_id.clone());
                        let ev = state.start_bg_task(
                            &tool_call_id,
                            emitted_id,
                            explicit_id,
                            bg_kind,
                            bg_title,
                            schedule,
                            true,
                        );
                        out.events.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin,
                                emitted_at: now,
                                event: ev,
                            },
                        ));
                    }
                }
            }
            if let Some(content) = diff_content {
                if state.pending_file_diffs.len() < 16
                    || state.pending_file_diffs.contains_key(&tool_call_id)
                {
                    state.pending_file_diffs.insert(tool_call_id, content);
                }
            }
        }
    }
}
