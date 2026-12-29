//! Prepare the request and drive a single managed turn. The same loop owns
//! sending, output, control and fault handling so backpressure cannot block ACKs.
use super::*;

struct PreparedPrompt {
    driver_req: DriverRequest,
    persona_delivery: Option<acr_core::sqlite::PersonaDelivery>,
    record_locale: bool,
    known_locale: Option<String>,
}

impl Dispatch {
    fn starts_lead_turn(&self) -> bool {
        self.op.kind != OperationKind::SlashCommand
            && self.intent.expected_turn_id.is_none()
            && self.op.target_thread == ThreadScope::Lead
    }
}

impl RuntimeManager {
    async fn prepare_turn_prompt(
        &self,
        ctx: &Dispatch,
        res: &SessionResources,
        peer_items: &[acr_core::inbox::InboxItem],
    ) -> PreparedPrompt {
        let Dispatch {
            op,
            intent,
            seat,
            project,
            persona,
            persona_section,
            locale,
            ..
        } = ctx;
        let starts_turn = ctx.starts_lead_turn();
        let resumed_session = &res.conversation;
        let canonical_locale = res.locale.as_str();
        let world_skill_dir = &res.world_skill_dir;
        let raw_prompt = match &intent.input {
            PromptInputEnvelope::RegistryCommand { request } if starts_turn => {
                // The driver supplies the native spelling. Keep review data distinct from the task.
                match &request.structured_args {
                    Some(acr_core::commands::CommandArgs::Context { blocks })
                        if !blocks.is_empty() =>
                    {
                        let data = serde_json::to_string(blocks).unwrap_or_default();
                        format!(
                            "{}\n\n{}",
                            request.args,
                            acr_drivers::ndjson::format_attributed_context("context", &data)
                        )
                    }
                    _ => request.args.clone(),
                }
            }
            _ => intent.prompt_text(),
        };
        let localized_prompt = match op.kind {
            OperationKind::ProjectTalk => {
                render_project_talk_prompt(locale, &project.name, &raw_prompt)
            }
            OperationKind::SubagentRelaySteer => {
                let child_label = intent
                    .relay_child_id
                    .as_deref()
                    .or(match &op.target_thread {
                        ThreadScope::Child { child_id, .. } => Some(child_id.as_str()),
                        ThreadScope::Lead => None,
                    })
                    .unwrap_or("subagent");
                render_subagent_steer_relay(locale, child_label, &raw_prompt)
            }
            _ => raw_prompt,
        };
        // A conversation learns its persona and language from the instructions of its first launch.
        // Later changes reach it once, in front of the next prompt, because a CLI may keep the
        // instructions it started with. The stored prompt stays what the user typed.
        let mut persona_note = None;
        let mut language_note = None;
        let mut persona_delivery = None;
        let known_locale = match resumed_session {
            Some(session) => match self.store.session_locale(&seat.seat_id, session).await {
                Ok(known) => known,
                Err(err) => {
                    tracing::warn!("session locale could not be read: {err}");
                    None
                }
            },
            None => None,
        };
        let (send_language_note, record_locale, locale_changed) = plan_session_locale_delivery(
            starts_turn,
            resumed_session.is_some(),
            known_locale.as_deref(),
            canonical_locale,
            world_skill_dir.is_some(),
            seat.harness,
        );
        if send_language_note {
            language_note = Some(acr_core::prompt_templates::render_language_change_note(
                canonical_locale,
            ));
        }
        if let Some(record) = persona {
            let wanted = acr_core::sqlite::PersonaDelivery {
                revision: record.revision,
                active: persona_section.is_some(),
            };
            match resumed_session {
                Some(session) => {
                    match self.store.persona_delivery(&seat.seat_id, session).await {
                        // Kept up to date in case the CLI resumes under another id.
                        Ok(known) if known == Some(wanted) && !locale_changed => {
                            persona_delivery = Some(wanted);
                        }
                        Ok(known) if starts_turn => {
                            if wanted.active || known.is_some_and(|known| known.active) {
                                persona_note = Some(acr_core::persona::render_change(
                                    record.persona.as_ref(),
                                    seat.autonomy_mode,
                                    canonical_locale,
                                ));
                            }
                            persona_delivery = Some(wanted);
                        }
                        Ok(_) => {}
                        Err(err) => tracing::warn!("persona delivery could not be read: {err}"),
                    }
                }
                // An ACP agent may get its guide with the first prompt instead.
                None if world_skill_dir.is_some()
                    && (starts_turn
                        || !matches!(
                            seat.harness,
                            acr_core::domain::HarnessKind::Acp
                                | acr_core::domain::HarnessKind::Grok
                        )) =>
                {
                    persona_delivery = Some(wanted);
                }
                None if world_skill_dir.is_none() && starts_turn => {
                    if let Some(section) = persona_section {
                        persona_note = Some(section.clone());
                    }
                    persona_delivery = Some(wanted);
                }
                None => {}
            }
        }
        let style_and_language_note = match (language_note, persona_note) {
            (Some(lang), Some(style)) => Some(format!("{lang}\n\n{style}")),
            (Some(lang), None) => Some(lang),
            (None, Some(style)) => Some(style),
            (None, None) => None,
        };
        let is_registry_command =
            matches!(&intent.input, PromptInputEnvelope::RegistryCommand { .. });
        let localized_prompt = assemble_turn_prompt(
            localized_prompt,
            is_registry_command,
            starts_turn,
            style_and_language_note.as_deref(),
            peer_items,
            project.custom_instructions_md.as_deref(),
            locale,
        );
        let driver_req = match (&intent.input, &intent.expected_turn_id) {
            (PromptInputEnvelope::RegistryCommand { request }, _) => {
                DriverRequest::InvokeMappedRpc {
                    command_id: request.command_id.clone(),
                    args: if starts_turn {
                        localized_prompt
                    } else {
                        request.args.clone()
                    },
                    client_request_id: op.client_request_id.clone(),
                }
            }
            (_, Some(expected_turn_id)) => DriverRequest::SteerTurn {
                client_request_id: op.client_request_id.clone(),
                expected_turn_id: expected_turn_id.clone(),
                input_text: localized_prompt,
                attributed_context: intent.attributed_context_json(),
                target_thread: op.target_thread.clone(),
                child_handle: intent.child_handle.clone(),
            },
            _ => DriverRequest::StartTurn {
                client_request_id: op.client_request_id.clone(),
                prompt_text: localized_prompt,
                attributed_context: intent.attributed_context_json(),
                target_thread: op.target_thread.clone(),
                child_handle: intent.child_handle.clone(),
            },
        };

        PreparedPrompt {
            driver_req,
            persona_delivery,
            record_locale,
            known_locale,
        }
    }

    pub(super) async fn run_managed_turn(
        self: &Arc<Self>,
        ctx: &Dispatch,
        res: &mut SessionResources,
        signals: TurnSignals,
        shutdown_rx: &mut broadcast::Receiver<()>,
    ) -> Settlement {
        let Dispatch {
            op,
            seat,
            intent,
            prompt_files,
            ..
        } = ctx;
        let TurnSignals {
            live_turn_id,
            policy_stop,
            retirement,
            mut steer_boundary_rx,
            held_lease_snapshot,
        } = signals;
        let session = &res.session;
        let fence = &res.fence;
        let trust_profile = res.trust_profile;
        let cwd = &res.cwd;
        let starts_turn = ctx.starts_lead_turn();
        let wake = op.kind == OperationKind::AgentWake;
        let scheduled_wake = op.kind == OperationKind::ScheduledWake;
        let mut peer_items = Vec::new();
        // The user can stop the prompt while its CLI starts or a wake gives way to it. It is then
        // never sent, and messages from other agents stay in the inbox.
        let stopped_unsent = matches!(self.store.stop_request(&op.op_id).await, Ok(Some(_)));
        if starts_turn && !stopped_unsent {
            let claimed = if scheduled_wake {
                match self
                    .store
                    .claim_scheduled_wake_turn(&seat.seat_id, &op.op_id, Utc::now())
                    .await
                {
                    Ok(Some(items)) => Ok(items),
                    Ok(None) => Err(None),
                    Err(error) => Err(Some(error)),
                }
            } else {
                match self
                    .store
                    .claim_inbox_turn(&seat.seat_id, &op.op_id, wake, Utc::now())
                    .await
                {
                    Ok(items) if !wake || !items.is_empty() => Ok(items),
                    Ok(_) => Err(None),
                    Err(error) => Err(Some(error)),
                }
            };
            match claimed {
                Ok(items) => peer_items = items,
                Err(maybe_err) => {
                    if let Some(error) = maybe_err {
                        tracing::warn!(%error, "could not prepare the inbox for dispatch");
                    }
                    // No prompt reached the transport. Keep an existing healthy CLI usable.
                    return Settlement {
                        ready: true,
                        current_state: OperationState::Dispatching,
                        target: Some(if scheduled_wake {
                            OperationState::Interrupted
                        } else {
                            OperationState::Failed
                        }),
                        turn_id: None,
                        terminal_error_detail: None,
                        conversation: res.conversation.clone(),
                    };
                }
            }
        }

        let PreparedPrompt {
            driver_req,
            persona_delivery,
            record_locale,
            known_locale,
        } = self.prepare_turn_prompt(ctx, res, &peer_items).await;
        let resumed_session = &res.conversation;
        let canonical_locale = res.locale.as_str();
        let channels = &mut res.channels;
        let mut conversation = res
            .conversation
            .clone()
            .or_else(|| fence.harness_session_id.clone());
        let mut ready = stopped_unsent;
        let mut current_state = OperationState::Dispatching;
        let mut turn = ManagedTurn::new(
            &op.target_thread,
            &op.client_request_id,
            intent.expected_turn_id.clone(),
        );
        let mut pre_ack_task_list: Option<acr_core::runtime::LiveTaskList> = None;
        let mut final_target_state: Option<OperationState> = None;
        let mut terminal_error_detail: Option<String> = None;
        let mut chat = ChatCapture::new(
            self.store.clone(),
            self.events_tx.clone(),
            fence.clone(),
            seat,
            op,
            cwd,
        );
        {
            let map = self.seats.read().await;
            if let Some(runtime) = map.get(&seat.seat_id) {
                for sub in &runtime.subagents {
                    chat.name_child(&sub.child_id, &sub.nickname);
                }
            }
        }
        // The session outlives a turn: a loss before this turn says nothing about its text.
        channels.delta_loss.store(false, Ordering::Release);
        let mut chat_tick = tokio::time::interval(std::time::Duration::from_millis(100));
        chat_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut deltas_open = true;
        let mut snapshots_open = true;

        // Poll `send_fenced`, `channels.control.recv()`, AND the persistent out-of-band `channels.fault`
        // signal concurrently so startup bursts drain cleanly while `send_fenced` is in flight AND
        // a saturated control queue can NEVER mask a publisher/transport fault (R6/R8 P1 #1, #2).
        'turn: {
            if stopped_unsent {
                final_target_state = Some(OperationState::Interrupted);
                break 'turn;
            }
            let mut send_fut = Box::pin(session.send_prompt_with_files(
                fence,
                driver_req,
                &intent.mentions,
                prompt_files,
            ));
            let mut send_pending = true;

            loop {
                let envelope = tokio::select! {
                    _ = policy_stop.notified() => {
                        if !current_state.is_terminal() {
                            final_target_state = Some(OperationState::Interrupted);
                        }
                        break;
                    }
                    _ = retirement.notified() => {
                        if !current_state.is_terminal() {
                            final_target_state = Some(OperationState::Interrupted);
                        }
                        break;
                    }
                    _ = shutdown_rx.recv() => {
                        if !current_state.is_terminal() {
                            final_target_state = Some(OperationState::Indeterminate);
                        }
                        break;
                    }
                    fault_reason = wait_for_channel_fault(&mut channels.fault) => {
                        // R9/R10 P1 #2: Drain the entire bounded `StartupFlush` (waiting on
                        // `channels.startup_done` up to 1.5s if still publishing) before tearing
                        // down on out-of-band fault so startup ledger events are never lost!
                        self.drain_startup_controls_bounded(
                            channels,
                            fence,
                            &seat.seat_id,
                            trust_profile,
                            cwd,
                        )
                        .await;
                        tracing::warn!(op_id = %op.op_id, reason = %fault_reason, "out-of-band session fault signaled");
                        let safe_reason = acr_core::redaction::redact_sensitive_text(fault_reason.trim());
                        if !safe_reason.is_empty() && terminal_error_detail.is_none() {
                            terminal_error_detail = Some(safe_reason.clone());
                        }
                        if !current_state.is_terminal() {
                            if !safe_reason.is_empty() {
                                chat.record_turn_error(
                                    &op.target_thread,
                                    EventOrigin::LiveTurn,
                                    turn.id(),
                                    acr_core::sqlite::chat::ChatTurnStatus::Indeterminate,
                                    &safe_reason,
                                );
                            }
                            final_target_state = Some(OperationState::Indeterminate);
                        }
                        break;
                    }
                    send_res = &mut send_fut, if send_pending => {
                        send_pending = false;
                        if let Err(err) = send_res {
                            if matches!(err, DriverError::AuthRequired) { self.record_cli_sign_out(seat).await; }
                            if !peer_items.is_empty() {
                                let rejected = matches!(err, DriverError::AuthRequired | DriverError::FenceMismatch(_) | DriverError::Unsupported(_));
                                let _ = self.store.settle_peer_delivery(&peer_items, rejected, "start_turn_send_failed").await;
                                peer_items.clear();
                            }
                            // R10 P1 #2: `send_fenced` can fail (e.g. `DriverError::Closed` after
                            // live overflow closes the writer) while `StartupFlush` is still
                            // actively publishing >128 startup events. Drain until `startup_done`
                            // (bounded 1.5s) before tearing down so no startup quota/session events
                            // are dropped!
                            self.drain_startup_controls_bounded(
                                channels,
                                fence,
                                &seat.seat_id,
                                trust_profile,
                                cwd,
                            )
                            .await;
                            tracing::warn!(op_id = %op.op_id, error = %err, "send_fenced failed; marking Indeterminate");
                            let safe_err = acr_core::redaction::redact_sensitive_text(&err.to_string());
                            if !safe_err.is_empty() && terminal_error_detail.is_none() {
                                terminal_error_detail = Some(safe_err.clone());
                            }
                            if !current_state.is_terminal() {
                                if !safe_err.is_empty() {
                                    chat.record_turn_error(
                                        &op.target_thread,
                                        EventOrigin::LiveTurn,
                                        turn.id(),
                                        acr_core::sqlite::chat::ChatTurnStatus::Indeterminate,
                                        &safe_err,
                                    );
                                }
                                final_target_state = Some(OperationState::Indeterminate);
                            }
                            break;
                        }
                        continue;
                    }
                    delta = channels.deltas.recv(), if deltas_open => {
                        match delta {
                            Some(delta) => chat.ingest(delta, turn.id()),
                            None => deltas_open = false,
                        }
                        continue;
                    }
                    snapshot = channels.snapshots.recv(), if snapshots_open => {
                        match snapshot {
                            Some(snapshot) => {
                                drain_chat_lane(&mut chat, &mut channels.deltas, turn.id());
                                chat.ingest(snapshot, turn.id());
                            }
                            None => snapshots_open = false,
                        }
                        continue;
                    }
                    Some(ack_tx) = steer_boundary_rx.recv() => {
                        drain_chat_lane(&mut chat, &mut channels.deltas, turn.id());
                        drain_chat_lane(
                            &mut chat,
                            &mut channels.snapshots,
                            turn.id(),
                        );
                        chat.flush_and_seal_for_steer(turn.id()).await;
                        let _ = ack_tx.send(());
                        continue;
                    }
                    _ = chat_tick.tick() => {
                        if channels.delta_loss.swap(false, Ordering::AcqRel) { chat.note_loss(); }
                        chat.flush_live();
                        continue;
                    }
                    maybe_ev = channels.control.recv() => match maybe_ev {
                        Some(ev) => ev,
                        None => break,
                    }
                };

                let Some(envelope) = self
                    .route_session_event(seat, fence, session, envelope, Some(&mut chat), None)
                    .await
                else {
                    continue;
                };

                if matches!(
                    envelope.event,
                    DriverEvent::AssistantSnapshot { .. } | DriverEvent::TurnTerminal { .. }
                ) {
                    // Drain the bounded display backlog preceding terminal control.
                    drain_chat_lane(&mut chat, &mut channels.deltas, turn.id());
                    drain_chat_lane(&mut chat, &mut channels.snapshots, turn.id());
                }
                if envelope.event.chat_turn_id().is_some() {
                    chat.ingest(envelope, turn.id());
                    continue;
                }

                match envelope.event {
                    DriverEvent::SessionBound {
                        harness_session_id,
                        canonical_cwd,
                        ..
                    } => {
                        if self
                            .store
                            .bind_harness_session_id(&fence.connection_id, &harness_session_id)
                            .await
                            .is_ok()
                        {
                            let _ = self.store.clear_seat_fork_origin(&seat.seat_id).await;
                        }
                        conversation = Some(harness_session_id.clone());
                        if let Some(handle) =
                            self.live_sessions.write().await.get_mut(&seat.seat_id)
                        {
                            if handle.fence.connection_id == fence.connection_id {
                                handle.briefing.native_session_id =
                                    Some(harness_session_id.clone());
                            }
                        }
                        self.resume_bindings.write().await.insert(
                            seat.seat_id.clone(),
                            ResumeBinding {
                                claude_fork: None,
                                harness_session_id,
                                canonical_cwd,
                                trust_profile,
                                fork_session: false,
                            },
                        );
                    }
                    DriverEvent::CliReviewDecided { review } => {
                        if matches!(
                            envelope.origin,
                            acr_drivers::protocol::EventOrigin::LiveTurn
                                | acr_drivers::protocol::EventOrigin::AutonomousWake
                        ) && self
                            .store
                            .record_cli_review(fence, &review, envelope.emitted_at)
                            .await
                            .unwrap_or(false)
                        {
                            record_and_broadcast_activity(
                                &self.store,
                                &self.events_tx,
                                ActivityKind::ApprovalResolved,
                                Some(&seat.project_id),
                                Some(&seat.seat_id),
                                review.title,
                                Some("cli_reviewer".into()),
                            )
                            .await;
                        }
                    }
                    DriverEvent::CheckpointRecorded { turn_id } => {
                        if seat.harness == HarnessKind::ClaudeCode
                            && turn.owns(&envelope.thread_scope, envelope.origin, &turn_id)
                        {
                            let _ = self
                                .store
                                .record_checkpoint(&op.op_id, &fence.connection_id, &turn_id)
                                .await;
                        }
                    }
                    event @ (DriverEvent::ApprovalRequested { .. }
                    | DriverEvent::ApprovalResolvedExternally { .. }
                    | DriverEvent::UserInputRequested { .. }) => {
                        self.apply_approval_event(seat, fence, event).await;
                    }
                    event if turn.admit(&envelope.thread_scope, envelope.origin, &event) => {
                        // Both ACK and native start can establish acceptance. Commit it once,
                        // keeping the queued ACK separate from the actual start timestamp.
                        let turn_id = turn.id().expect("admission binds a turn").to_owned();
                        let queued =
                            matches!(event, DriverEvent::TurnAcknowledged { queued: true, .. });
                        chat.acknowledge(&turn_id);
                        if let Some(list) = pre_ack_task_list
                            .take()
                            .filter(|list| list.turn_id == turn_id)
                        {
                            self.update_live_task_list(seat, list).await;
                        }
                        // Read under the lock: a user stop either came before the turn and is found
                        // here, or sees the turn and interrupts it itself.
                        let stop_request = {
                            let mut live_turn = live_turn_id.write().await;
                            *live_turn = Some(turn_id.clone());
                            if current_state == OperationState::Dispatching {
                                self.store.stop_request(&op.op_id).await.ok().flatten()
                            } else {
                                None
                            }
                        };
                        if let Some(request_id) = stop_request {
                            // Not awaited: the driver settles it through events this loop reads.
                            drop(spawn_interrupt(
                                Arc::clone(session),
                                fence.clone(),
                                turn_id.clone(),
                                op.target_thread.clone(),
                                request_id,
                            ));
                        }
                        self.notify_dispatch();
                        if current_state == OperationState::Dispatching {
                            if let Ok(mut updated) = self
                                .store
                                .transition_operation(
                                    &op.op_id,
                                    Some(OperationState::Dispatching),
                                    OperationState::Accepted,
                                    Some(&fence.connection_id),
                                    Some(fence.conn_gen),
                                    fence.harness_session_id.as_deref(),
                                    Some(&turn_id),
                                )
                                .await
                            {
                                updated.target_thread.clone_from(&op.target_thread);
                                current_state = OperationState::Accepted;
                                // The acceptance transaction may have superseded a pending
                                // continuation. Refresh it before publishing the active turn.
                                if self.seats.read().await.get(&seat.seat_id)
                                    .is_some_and(|runtime| runtime.quota_resume.is_some())
                                {
                                    self.refresh_prompt_queue(&seat.seat_id).await;
                                }
                                peer_items.clear();
                                if let Ok(Some(entry)) = self.store.chat_user_entry(&op.op_id).await
                                {
                                    crate::chat::broadcast_entry(
                                        &self.events_tx,
                                        self.store.daemon_epoch(),
                                        entry,
                                    );
                                }
                                if wake {
                                    self.note_agent_wake_started(seat, op).await;
                                } else if scheduled_wake {
                                    self.note_scheduled_wake_started(
                                        seat,
                                        &updated,
                                        intent.wake_prompt_key,
                                    )
                                    .await;
                                } else if op.kind == OperationKind::QuotaResume {
                                    self.note_quota_resume_started(seat, &updated).await;
                                }
                                record_and_broadcast_activity(
                                    &self.store,
                                    &self.events_tx,
                                    ActivityKind::TurnStarted,
                                    Some(&seat.project_id),
                                    Some(&seat.seat_id),
                                    "Turn started",
                                    activity_turn_detail(op.summary.as_deref()),
                                )
                                .await;
                                self.notify_coin_turn_started(&seat.seat_id);
                                let pending = self
                                    .store
                                    .list_pending_approvals(Some(&seat.seat_id))
                                    .await
                                    .unwrap_or_default();
                                self.update_seat_axes_with_fence(
                                    &seat.seat_id,
                                    TransportState::Connected,
                                    SessionBindingState::Bound,
                                    Some(fence.clone()),
                                    Some(updated),
                                    pending,
                                    held_lease_snapshot.clone(),
                                    Vec::new(),
                                )
                                .await;
                            }
                        }
                        if !queued {
                            let _ = self
                                .store
                                .note_turn_started(
                                    &op.op_id,
                                    fence,
                                    &envelope.thread_scope,
                                    &turn_id,
                                    envelope.emitted_at,
                                )
                                .await;
                        }
                    }
                    DriverEvent::TaskListUpdated {
                        turn_id,
                        source_label,
                        items,
                    } => {
                        if matches!(envelope.thread_scope, ThreadScope::Lead)
                            && envelope.origin == EventOrigin::LiveTurn
                            && thread_scope_matches(&op.target_thread, &envelope.thread_scope)
                        {
                            let list = acr_core::runtime::LiveTaskList {
                                turn_id,
                                source_label,
                                items,
                                updated_at: envelope.emitted_at,
                            };
                            if turn.id() == Some(list.turn_id.as_str()) {
                                self.update_live_task_list(seat, list).await;
                            } else if turn.id().is_none() {
                                pre_ack_task_list = Some(list);
                            }
                        }
                    }
                    DriverEvent::TurnTerminal { turn_id, outcome } => {
                        chat.settle_turn(
                            &envelope.thread_scope,
                            envelope.origin,
                            &turn_id,
                            &outcome,
                        );
                        if !turn.owns(&envelope.thread_scope, envelope.origin, &turn_id) {
                            continue;
                        }
                        *live_turn_id.write().await = None;
                        if op.target_thread == ThreadScope::Lead {
                            self.clear_live_task_list(&seat.seat_id, Some(&turn_id))
                                .await;
                        }
                        let target = match outcome {
                            TurnOutcome::Completed => {
                                self.record_persona_delivery(
                                    &seat.seat_id,
                                    conversation.as_deref(),
                                    persona_delivery,
                                )
                                .await;
                                let session_id_rotated =
                                    conversation.as_deref() != resumed_session.as_deref();
                                if record_locale
                                    || (known_locale.as_deref() == Some(canonical_locale)
                                        && session_id_rotated)
                                {
                                    if let Some(session_id) = conversation.as_deref() {
                                        if let Err(err) = self
                                            .store
                                            .record_session_locale(
                                                &seat.seat_id,
                                                session_id,
                                                canonical_locale,
                                            )
                                            .await
                                        {
                                            tracing::warn!(
                                                "session locale was not recorded: {err}"
                                            );
                                        }
                                    }
                                }
                                self.record_cli_turn_completed(seat).await;
                                OperationState::Completed
                            }
                            TurnOutcome::Interrupted | TurnOutcome::Cancelled => {
                                OperationState::Interrupted
                            }
                            TurnOutcome::Failed { .. } => OperationState::Failed,
                            TurnOutcome::UsageLimit { .. } => {
                                self.note_quota_stop(op, &turn_id).await;
                                OperationState::Failed
                            }
                        };
                        if let Some(error_message) = outcome.failure_message() {
                            tracing::warn!(op_id = %op.op_id, error = %error_message, "turn failed");
                            let safe_err =
                                acr_core::redaction::redact_sensitive_text(error_message.trim());
                            if !safe_err.is_empty() {
                                terminal_error_detail = Some(safe_err);
                            }
                        }
                        // Only the matching terminal proves that the driver finished the turn.
                        ready = true;
                        final_target_state = Some(target);
                        break;
                    }
                    DriverEvent::TurnModelReported {
                        turn_id,
                        actual_model,
                    } => {
                        if matches!(envelope.thread_scope, ThreadScope::Lead)
                            && turn.owns(&envelope.thread_scope, envelope.origin, &turn_id)
                        {
                            if let Some(handle) =
                                self.live_sessions.write().await.get_mut(&seat.seat_id)
                            {
                                if handle.fence.connection_id == fence.connection_id {
                                    handle.briefing.actual_model = Some(actual_model.clone());
                                }
                            }
                        }
                        let _ = self
                            .store
                            .record_turn_model(
                                fence,
                                &envelope.thread_scope,
                                &turn_id,
                                &actual_model,
                                None,
                            )
                            .await;
                    }
                    DriverEvent::CommandCatalogDiscovered { entries } => {
                        self.update_cli_catalog(&seat.seat_id, trust_profile, cwd, entries)
                            .await;
                    }
                    DriverEvent::TransportFaulted { reason, .. } => {
                        tracing::warn!(op_id = %op.op_id, reason = %reason, "transport faulted");
                        let safe_reason = acr_core::redaction::redact_sensitive_text(reason.trim());
                        if !safe_reason.is_empty() && terminal_error_detail.is_none() {
                            terminal_error_detail = Some(safe_reason.clone());
                        }
                        if !safe_reason.is_empty() && !current_state.is_terminal() {
                            chat.record_turn_error(
                                &op.target_thread,
                                EventOrigin::LiveTurn,
                                turn.id(),
                                acr_core::sqlite::chat::ChatTurnStatus::Indeterminate,
                                &safe_reason,
                            );
                        }
                        final_target_state = Some(OperationState::Indeterminate);
                        break;
                    }
                    _ => {}
                }
            }
        }

        let target = final_target_state.or_else(|| {
            if !current_state.is_terminal() && current_state != OperationState::Indeterminate {
                Some(OperationState::Indeterminate)
            } else {
                None
            }
        });
        drain_chat_lane(&mut chat, &mut channels.deltas, turn.id());
        drain_chat_lane(&mut chat, &mut channels.snapshots, turn.id());
        if channels.delta_loss.swap(false, Ordering::AcqRel) {
            chat.note_loss();
        }
        chat.finish(
            target.unwrap_or(OperationState::Indeterminate).into(),
            turn.id(),
        )
        .await;
        if matches!(op.target_thread, ThreadScope::Lead) {
            self.clear_live_task_list(&seat.seat_id, turn.id()).await;
        }

        Settlement {
            ready,
            current_state,
            target,
            turn_id: turn.id().map(str::to_owned),
            terminal_error_detail,
            conversation,
        }
    }
}
