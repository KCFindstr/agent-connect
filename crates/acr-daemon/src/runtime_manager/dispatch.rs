//! A seat's supervisor owns each operation through finalization. Project policy
//! is locked only through launch and registration. No turn waits under that lock.
use super::pinned::PinnedSessionResources as SessionResources;
use super::*;
use acr_core::domain::{ProjectPod, TrustProfile};
use acr_core::persona::SeatPersonaRecord;

mod launch;
mod turn;

struct Dispatch {
    op: OperationRecord,
    intent: PersistedDispatchIntent,
    seat: SeatInstance,
    project: ProjectPod,
    trust_profile: TrustProfile,
    locale: String,
    prompt_suggestions: bool,
    persona: Option<SeatPersonaRecord>,
    persona_section: Option<String>,
    prompt_files: Vec<acr_drivers::PromptFile>,
}

struct TurnSignals {
    live_turn_id: Arc<RwLock<Option<String>>>,
    policy_stop: Arc<Notify>,
    steer_boundary_rx: mpsc::UnboundedReceiver<oneshot::Sender<()>>,
    held_lease_snapshot: Option<WorkspaceWriterLease>,
    retirement: Arc<Notify>,
}

struct Settlement {
    current_state: OperationState,
    target: Option<OperationState>,
    turn_id: Option<String>,
    terminal_error_detail: Option<String>,
    conversation: Option<String>,
}

impl RuntimeManager {
    pub(super) async fn dispatch_one_operation(
        self: &Arc<Self>,
        op: OperationRecord,
        intent: PersistedDispatchIntent,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) {
        // Acquire per-seat supervisor lock for the entire session lifecycle through cleanup (P0-01).
        let seat_lock = self.seat_supervisor_lock(&op.seat_id).await;
        let _seat_guard = seat_lock.lock_owned().await;
        self.cancel_prediction(&op.seat_id).await;
        let retirement = self.retirement_signal(&op.seat_id).await;

        let seat = match self.store.get_seat(&op.seat_id).await {
            Ok(s) => s,
            Err(err) => {
                self.settle_pre_send_failure(&op.op_id, &format!("seat lookup failed: {err}"))
                    .await;
                return;
            }
        };
        if seat.lifecycle_state == acr_core::domain::SeatLifecycleState::Retired {
            self.settle_pre_send_failure(&op.op_id, "seat is retired")
                .await;
            return;
        }
        let policy_guard = self.lock_project_policy(&seat.project_id).await;

        let Some(ctx) = self.prepare_dispatch(op, intent).await else {
            return;
        };
        let Some(mut res) = self.open_dispatch_session(&ctx, &shutdown_rx).await else {
            return;
        };
        let signals = self
            .register_dispatch(&ctx.op, &res, retirement, policy_guard)
            .await;
        let Some(settlement) = self
            .run_managed_turn(&ctx, &mut res, signals, &mut shutdown_rx)
            .await
        else {
            // Inbox admission failed and the session was already torn down.
            return;
        };
        self.finish_dispatch(&ctx.op, res, settlement, shutdown_rx)
            .await;
    }

    async fn prepare_dispatch(
        &self,
        op: OperationRecord,
        intent: PersistedDispatchIntent,
    ) -> Option<Dispatch> {
        let seat = match self.store.get_seat(&op.seat_id).await {
            Ok(seat) => seat,
            Err(err) => {
                self.settle_pre_send_failure(&op.op_id, &format!("seat lookup failed: {err}"))
                    .await;
                return None;
            }
        };
        let project = match self.store.get_project(&seat.project_id).await {
            Ok(p) => p,
            Err(err) => {
                self.settle_pre_send_failure(&op.op_id, &format!("project lookup failed: {err}"))
                    .await;
                return None;
            }
        };

        // Validate RegistryCommand target seat matches resolved dispatch seat (P1-04).
        if let PromptInputEnvelope::RegistryCommand { ref request } = intent.input {
            if request.target_seat_id != seat.seat_id {
                self.settle_pre_send_failure(
                    &op.op_id,
                    "registry command targetSeatId does not match dispatch seat",
                )
                .await;
                return None;
            }
        }
        // Reject steer targeting an expected_turn_id when no live session is active on this seat (P1-03).
        if intent.expected_turn_id.is_some()
            && !self.live_sessions.read().await.contains_key(&seat.seat_id)
        {
            self.settle_pre_send_failure(
                &op.op_id,
                "cannot steer expected_turn_id without an active live turn session",
            )
            .await;
            return None;
        }

        if project
            .repo_trust_hash
            .as_deref()
            .is_some_and(acr_core::management::is_workspace_review_hash)
        {
            let identity = project.repo_path.as_deref().and_then(|path| {
                crate::workspaces::project_directory_identity(std::path::Path::new(path)).ok()
            });
            let matches = match identity {
                Some(identity) => {
                    self.store
                        .verify_project_trust_identity(&project, &identity)
                        .await
                }
                None => {
                    let message = "project folder could not be read";
                    let code = RejectionCode::WorkspaceUnreadable;
                    let _ = self.events_tx.send(DaemonEvent::HarnessLaunchRejected {
                        daemon_epoch: self.store.daemon_epoch(),
                        seat_id: op.seat_id.clone(),
                        rejection: CoreError::rejected(code, message).to_wire_rejection(),
                    });
                    self.settle_pre_send_rejection(&op.op_id, message, code)
                        .await;
                    return None;
                }
            };
            match matches {
                Ok(true) => {}
                Ok(false) => {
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
                    self.settle_pre_send_rejection(
                        &op.op_id,
                        "project folder identity changed",
                        RejectionCode::UntrustedWorkspace,
                    )
                    .await;
                    return None;
                }
                Err(err) => {
                    self.refuse_launch(&op, err).await;
                    return None;
                }
            }
        }

        let prompt_files = match self.stage_prompt_files(&op.op_id).await {
            Ok(files) => files,
            Err(error) => {
                let rejection = error.to_wire_rejection();
                self.settle_pre_send_rejection(&op.op_id, &rejection.message, rejection.code)
                    .await;
                let _ = self.events_tx.send(DaemonEvent::HarnessLaunchRejected {
                    daemon_epoch: self.store.daemon_epoch(),
                    seat_id: op.seat_id.clone(),
                    rejection,
                });
                return None;
            }
        };

        let trust_profile = launch_trust(seat.trust_profile, project.repo_trust_hash.as_deref());
        // Load persisted GuildSettings.locale for localized World Skill, Project-Talk & relay prompts (#11).
        let settings = self.store.load_guild_settings().await.unwrap_or_default();
        let prompt_suggestions = self
            .drivers
            .read()
            .await
            .get(seat.harness)
            .and_then(|driver| driver.manifest().prediction)
            .is_some_and(|mode| {
                mode == acr_drivers::prediction::PredictionMode::NativePush
                    && prediction::enabled(&settings, seat.harness, mode)
            });
        let locale = settings.locale;
        let persona = self
            .store
            .seat_persona(&seat.seat_id)
            .await
            .unwrap_or_default();
        let persona_section = persona
            .as_ref()
            .and_then(|record| record.persona.as_ref())
            .and_then(|persona| {
                acr_core::persona::render_section(persona, seat.autonomy_mode, &locale)
            });

        Some(Dispatch {
            op,
            intent,
            seat,
            project,
            trust_profile,
            locale,
            prompt_suggestions,
            persona,
            persona_section,
            prompt_files,
        })
    }

    async fn register_dispatch(
        &self,
        op: &OperationRecord,
        res: &SessionResources,
        retirement: Arc<Notify>,
        policy_guard: tokio::sync::OwnedMutexGuard<()>,
    ) -> TurnSignals {
        let SessionResources {
            session,
            fence,
            seat,
            cwd,
            briefing: current_briefing,
            active_worktree,
            pre_spawn_marker,
            ..
        } = res;
        let live_turn_id = Arc::new(RwLock::new(None));
        let policy_stop = Arc::new(Notify::new());
        let (steer_boundary_tx, steer_boundary_rx) =
            mpsc::unbounded_channel::<oneshot::Sender<()>>();
        self.live_sessions.write().await.insert(
            seat.seat_id.clone(),
            LiveSessionHandle {
                session: Arc::clone(session),
                fence: fence.clone(),
                operation_id: Some(op.op_id.clone()),
                target_thread: op.target_thread.clone(),
                canonical_cwd: cwd.clone(),
                trust_profile: res.trust_profile,
                active_turn_id: Arc::clone(&live_turn_id),
                steer_inflight: Arc::new(Mutex::new(())),
                steer_boundary_tx: Some(steer_boundary_tx),
                briefing: current_briefing.clone(),
                isolate_project_config: res.isolate_project_config,
                policy_stop: Arc::clone(&policy_stop),
            },
        );

        drop(policy_guard);
        self.refresh_peer_read_access().await;

        let held_lease_snapshot = active_worktree.as_ref().map(|wt| WorkspaceWriterLease {
            worktree_path: wt.clone(),
            holder_seat_id: seat.seat_id.clone(),
            holder_connection_id: fence.connection_id.clone(),
            lease_epoch: fence.daemon_epoch,
            process_tree_id: Some(pre_spawn_marker.clone()),
            process_tree_verified_dead: false,
            acquired_at: Utc::now(),
            released_at: None,
        });

        self.update_seat_axes_with_fence(
            &seat.seat_id,
            TransportState::Connected,
            SessionBindingState::Bound,
            Some(fence.clone()),
            Some(op.clone()),
            self.store
                .list_pending_approvals(Some(&seat.seat_id))
                .await
                .unwrap_or_default(),
            held_lease_snapshot.clone(),
            Vec::new(),
        )
        .await;

        TurnSignals {
            live_turn_id,
            policy_stop,
            steer_boundary_rx,
            held_lease_snapshot,
            retirement,
        }
    }

    async fn finish_dispatch(
        self: &Arc<Self>,
        op: &OperationRecord,
        mut res: SessionResources,
        settlement: Settlement,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) {
        let Settlement {
            mut current_state,
            target,
            turn_id,
            terminal_error_detail,
            conversation,
        } = settlement;
        let seat = &res.seat;
        let fence = &res.fence;
        let native_pending = match (target, conversation.as_deref(), turn_id.as_deref()) {
            (Some(OperationState::Completed), Some(session), Some(turn)) => {
                self.arm_prediction(op, &res, session, turn).await
            }
            _ => false,
        };
        let keep_pinned = target == Some(OperationState::Completed)
            && (native_pending || self.should_keep_pinned(&seat.seat_id).await)
            && !seat.user_paused
            && !seat.user_asleep
            && shutdown_rx.try_recv().is_err();
        if keep_pinned {
            if current_state == OperationState::Dispatching {
                if self
                    .store
                    .transition_operation(
                        &op.op_id,
                        Some(OperationState::Dispatching),
                        OperationState::Accepted,
                        Some(&fence.connection_id),
                        Some(fence.conn_gen),
                        fence.harness_session_id.as_deref(),
                        turn_id.as_deref(),
                    )
                    .await
                    .is_ok()
                {
                    current_state = OperationState::Accepted;
                }
            }
            if self
                .store
                .transition_operation(
                    &op.op_id,
                    Some(current_state),
                    OperationState::Completed,
                    Some(&fence.connection_id),
                    Some(fence.conn_gen),
                    fence.harness_session_id.as_deref(),
                    turn_id.as_deref(),
                )
                .await
                .is_ok()
            {
                record_and_broadcast_activity(
                    &self.store,
                    &self.events_tx,
                    ActivityKind::TurnCompleted,
                    None,
                    Some(&seat.seat_id),
                    "Turn finished",
                    Some("completed".to_owned()),
                )
                .await;
            }
            let _ = self.store.mark_operation_process_ended(&op.op_id).await;
            if let Some(binding) = self.resume_bindings.read().await.get(&seat.seat_id) {
                crate::file_mentions::invalidate(std::path::Path::new(&binding.canonical_cwd));
            }
        } else {
            self.clear_background_tasks(&seat.seat_id).await;
            self.clear_seat_subagents(&seat.seat_id).await;
            let completed = self
                .teardown_and_finalize(
                    &seat.seat_id,
                    &op.op_id,
                    current_state,
                    target,
                    turn_id.as_deref(),
                    terminal_error_detail.as_deref(),
                    &res.session,
                    fence,
                    res.leased_worktree,
                    res.mcp_config_path.as_deref(),
                    res.world_skill_dir.as_deref(),
                )
                .await;
            if completed && matches!(op.target_thread, ThreadScope::Lead) {
                self.notify_coin_turn_completed(
                    &seat.seat_id,
                    turn_id.as_deref().unwrap_or(&op.op_id),
                );
            }
        }
        if seat.harness == HarnessKind::ClaudeCode && turn_id.as_deref().is_some() {
            if let Some(session_id) = conversation.as_deref() {
                let _ = self
                    .store
                    .finish_claude_rewind(&seat.seat_id, session_id)
                    .await;
            }
        }
        if conversation.is_some() {
            let _ = self.store.clear_seat_fork_origin(&seat.seat_id).await;
        }
        if let Ok(Some(entry)) = self.store.chat_user_entry(&op.op_id).await {
            broadcast_entry(&self.events_tx, fence.daemon_epoch, entry);
        }

        if keep_pinned {
            self.on_seat_turn_finished(&seat.seat_id, Utc::now()).await;
            if matches!(op.target_thread, ThreadScope::Lead) {
                self.notify_coin_turn_completed(
                    &seat.seat_id,
                    turn_id.as_deref().unwrap_or(&op.op_id),
                );
            }

            res.conversation = conversation;
            self.park_pinned_session(res, shutdown_rx).await;
        }
    }
}
