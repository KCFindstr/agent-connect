use super::*;
use acr_core::domain::SubagentLifecycleState;
#[cfg(test)]
use acr_core::domain::{ChildAddressHandle, SubagentInteractionTier};
#[cfg(test)]
use acr_core::runtime::{BackgroundTaskKind, BackgroundTaskStatus};
use std::collections::VecDeque;
use tokio::sync::{mpsc, oneshot};

/// Settled wake ids kept per pinned session; late output arrives within moments.
const MAX_SETTLED_WAKES: usize = 32;

/// The most next-wake events held back while an earlier wake is still open.
const MAX_DEFERRED_WAKE_EVENTS: usize = 4096;

/// A pending approval is applied immediately. If another wake still owns the
/// seat, replay just its identity in arrival order with the display frames.
enum DeferredWake {
    Approval(String),
    Chat(FencedDriverEvent),
    TaskList(acr_core::runtime::LiveTaskList),
}

/// What a pinned session remembers about its autonomous wakes between driver events.
#[derive(Default)]
struct WakeLedger {
    /// Wakes that already ended, so their late buffered output never revives them.
    settled: VecDeque<String>,
    /// Output of a later wake that won the race against the open wake's terminal event (it rides
    /// another lane): held in arrival order and replayed once the open wake settles.
    deferred: Vec<DeferredWake>,
}

fn remember_settled_wake(settled: &mut VecDeque<String>, wake_id: String) {
    if settled.contains(&wake_id) {
        return;
    }
    if settled.len() >= MAX_SETTLED_WAKES {
        settled.pop_front();
    }
    settled.push_back(wake_id);
}

pub(super) struct PinnedSessionResources {
    pub seat: SeatInstance,
    pub session: Arc<dyn DriverSession>,
    pub fence: SessionFence,
    pub channels: acr_drivers::DriverEventChannels,
    pub cwd: String,
    pub trust_profile: acr_core::domain::TrustProfile,
    pub leased_worktree: bool,
    pub mcp_config_path: Option<PathBuf>,
    pub world_skill_dir: Option<PathBuf>,
    pub briefing: acr_core::briefing::SeatBriefingSnapshot,
    pub isolate_project_config: bool,
    pub pre_spawn_marker: String,
    pub active_worktree: Option<String>,
    pub conversation: Option<String>,
    pub locale: String,
    pub policy_revision: acr_core::ids::PolicyRevision,
    pub prompt_suggestions: bool,
}

type TakeReply = oneshot::Sender<Option<PinnedSessionResources>>;

/// Until a parked wake settles, its owner keeps draining the very same event
/// lanes. Only the deadline and whether we may send an interrupt change.
struct Takeover {
    reply: TakeReply,
    deadline: Option<tokio::time::Instant>,
    last: Option<String>,
}

impl Takeover {
    fn new(reply: TakeReply) -> Self {
        Self { reply, deadline: None, last: None }
    }

    /// A lead interrupt can cascade to all running children. Wait for them,
    /// then give all successive wakes a single budget starting at the first send.
    async fn interrupt_if_needed(
        &mut self,
        res: &PinnedSessionResources,
        turn: &str,
    ) -> Result<(), tokio::time::error::Elapsed> {
        if self.last.as_deref() == Some(turn) {
            return Ok(());
        }
        let deadline = *self.deadline.get_or_insert_with(|| {
            tokio::time::Instant::now() + std::time::Duration::from_secs(3)
        });
        self.last = Some(turn.to_owned());
        let interrupt = DriverRequest::InterruptTurn {
            correlation_id: Some(format!("pinned-takeover-{}", Uuid::new_v4().simple())),
            turn_id: self.last.clone(),
            target_thread: ThreadScope::Lead,
            child_thread_lineage: Vec::new(),
        };
        // A stale request can race its terminal. Only the terminal retires the wake.
        let _ = tokio::time::timeout_at(deadline, res.session.send_fenced(&res.fence, interrupt)).await?;
        Ok(())
    }
}

fn take_pinned_display(channels: &mut acr_drivers::DriverEventChannels) -> Vec<FencedDriverEvent> {
    let mut events = Vec::new();
    for lane in [&mut channels.deltas, &mut channels.snapshots] {
        for _ in 0..lane.len() {
            let Ok(event) = lane.try_recv() else { break };
            events.push(event);
        }
    }
    events
}

async fn wait_for_deadline(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

pub(super) enum PinnedCommand {
    Take(TakeReply),
    Stop(oneshot::Sender<()>),
    Release {
        idle_only: bool,
        reply: oneshot::Sender<CoreResult<()>>,
    },
}

pub(super) struct PinnedSessionHandle {
    pub cmd_tx: mpsc::Sender<PinnedCommand>,
    pub connection_id: String,
    pub policy_revision: acr_core::ids::PolicyRevision,
    pub rejected_model: Option<String>,
    pub model_unconfirmed: bool,
    pub model: String,
    pub effort: Option<String>,
    pub autonomy: acr_core::domain::AutonomyMode,
}

impl RuntimeManager {
    /// Whether a subagent is working right now; finished ones that can be resumed stay listed as idle.
    async fn has_running_subagents(&self, seat_id: &str) -> bool {
        self.seats.read().await.get(seat_id).is_some_and(|r| {
            r.subagents
                .iter()
                .any(|child| child.lifecycle_state != SubagentLifecycleState::Idle)
        })
    }

    #[cfg(test)]
    pub(super) async fn has_active_subagents(&self, seat_id: &str) -> bool {
        self.seats
            .read()
            .await
            .get(seat_id)
            .is_some_and(|r| !r.subagents.is_empty())
    }

    /// Returns true if the seat has any active background tasks or running subagents that require
    /// keeping the underlying CLI session process alive.
    pub(super) async fn should_keep_pinned(&self, seat_id: &str) -> bool {
        self.seats
            .read()
            .await
            .get(seat_id)
            .is_some_and(SeatRuntimeSnapshot::has_background_work)
    }

    /// Takes ownership of a parked pinned session for `seat_id` so the next turn reuses the live
    /// CLI process (preserving in-process timers, schedules, and background commands).
    pub(super) async fn take_pinned_session(
        &self,
        seat_id: &str,
    ) -> Option<PinnedSessionResources> {
        let handle = self.pinned_sessions.lock().await.remove(seat_id)?;
        let (tx, rx) = oneshot::channel();
        if handle.cmd_tx.send(PinnedCommand::Take(tx)).await.is_err() {
            return None;
        }
        rx.await.ok().flatten()
    }

    /// Stops any existing parked pinned handle without clearing the seat's background task list.
    pub(super) async fn stop_pinned_handle_only(&self, seat_id: &str) -> bool {
        let handle = self.pinned_sessions.lock().await.remove(seat_id);
        let Some(handle) = handle else {
            return false;
        };
        let (tx, rx) = oneshot::channel();
        if handle.cmd_tx.send(PinnedCommand::Stop(tx)).await.is_ok() {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(5), rx).await;
        }
        true
    }

    /// Stops and reaps any parked pinned session for `seat_id` and clears its background tasks
    /// and subagents.
    pub async fn stop_pinned_session(&self, seat_id: &str) {
        self.forget_prediction(seat_id).await;
        self.stop_pinned_handle_only(seat_id).await;
        self.clear_background_tasks(seat_id).await;
        self.clear_seat_subagents(seat_id).await;
    }

    /// This is a user request, never a wildcard stop of whichever connection is newest.
    pub(crate) async fn release_cli(
        &self,
        seat_id: &str,
        connection_id: &str,
        idle_only: bool,
    ) -> CoreResult<()> {
        let conflict =
            || CoreError::rejected(RejectionCode::Conflict, "CLI session changed or busy");
        let _guard = self
            .try_seat_supervisor_lock(&seat_id.to_owned())
            .await
            .ok_or_else(conflict)?;
        let cmd = self
            .pinned_sessions
            .lock()
            .await
            .get(seat_id)
            .filter(|handle| handle.connection_id == connection_id)
            .map(|handle| handle.cmd_tx.clone())
            .ok_or_else(conflict)?;
        let (reply, rx) = oneshot::channel();
        cmd.send(PinnedCommand::Release { idle_only, reply })
            .await
            .map_err(|_| conflict())?;
        rx.await.map_err(|_| conflict())??;
        self.forget_prediction(seat_id).await;
        Ok(())
    }

    /// Gracefully stops and reaps every parked pinned session on daemon shutdown.
    pub async fn shutdown_all_pinned_sessions(&self) {
        self.reset_predictions(None).await;
        let handles: Vec<PinnedSessionHandle> = self
            .pinned_sessions
            .lock()
            .await
            .drain()
            .map(|(_, h)| h)
            .collect();
        for handle in handles {
            let (tx, rx) = oneshot::channel();
            if handle.cmd_tx.send(PinnedCommand::Stop(tx)).await.is_ok() {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), rx).await;
            }
        }
    }

    pub(super) async fn teardown_pinned_resources(&self, res: PinnedSessionResources) -> bool {
        let seat_id = res.seat.seat_id.clone();
        {
            let mut guard = self.live_sessions.write().await;
            if guard
                .get(&seat_id)
                .is_some_and(|h| h.fence.connection_id == res.fence.connection_id)
            {
                guard.remove(&seat_id);
            }
        }
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            res.session.send_fenced(&res.fence, DriverRequest::Shutdown),
        )
        .await;
        let mut released = false;
        if let Ok(term_proof) = res.session.kill_process_tree().await {
            if term_proof.verified_dead {
                let fence_ok = term_proof.connection_id == res.fence.connection_id
                    && term_proof
                        .fence
                        .as_ref()
                        .map(|f| {
                            f.conn_gen == res.fence.conn_gen
                                && f.daemon_epoch == res.fence.daemon_epoch
                        })
                        .unwrap_or(true);
                if !res.leased_worktree {
                    released = fence_ok;
                } else if fence_ok {
                    if let Some(real_tree_id) = term_proof.process_tree_id.as_deref() {
                        if let Ok(sealed) = VerifiedProcessTreeDeath::from_verified_reap(
                            res.fence.connection_id.clone(),
                            res.fence.conn_gen,
                            real_tree_id,
                            OsReapMechanism::DriverSessionReap,
                        ) {
                            released = self
                                .store
                                .release_worktree_lease(&seat_id, &sealed)
                                .await
                                .is_ok();
                        }
                    }
                }
            }
        }
        let approvals_expired = self
            .store
            .expire_approvals_for_connection(&res.fence.connection_id)
            .await
            .is_ok();
        let closed = self
            .store
            .close_harness_session(&res.fence.connection_id)
            .await
            .is_ok();
        cleanup_temp_mcp_config(res.mcp_config_path.as_deref());
        cleanup_temp_world_skill_dir(res.world_skill_dir.as_deref());
        self.clear_background_tasks(&seat_id).await;
        self.clear_seat_subagents(&seat_id).await;
        let was_held = self
            .seats
            .read()
            .await
            .get(&seat_id)
            .is_some_and(|s| s.cli_restart_pending);
        self.finalize_stopped_seat_axes(&seat_id, res.fence).await;
        // A simultaneous quota hold can keep the queue parked after release.
        if was_held {
            self.refresh_prompt_queue(&seat_id).await;
        }
        self.notify_dispatch();
        released && approvals_expired && closed
    }

    pub(super) async fn park_pinned_session(
        self: &Arc<Self>,
        res: PinnedSessionResources,
        shutdown_rx: broadcast::Receiver<()>,
    ) {
        let seat_id = res.seat.seat_id.clone();
        // Only tear down an already-parked stale handle; preserve newly active background tasks
        // and running subagents belonging to the session being parked right now.
        let (preserved_tasks, preserved_subagents) = self
            .seats
            .read()
            .await
            .get(&seat_id)
            .map(|r| (r.background_tasks.clone(), r.subagents.clone()))
            .unwrap_or_default();
        if self.stop_pinned_handle_only(&seat_id).await
            && (!preserved_tasks.is_empty() || !preserved_subagents.is_empty())
        {
            let derived = {
                let mut snapshots = self.seats.write().await;
                snapshots.get_mut(&seat_id).map(|runtime| {
                    if !preserved_tasks.is_empty() {
                        runtime.background_tasks = preserved_tasks.clone();
                    }
                    if !preserved_subagents.is_empty() {
                        runtime.subagents = preserved_subagents.clone();
                    }
                    runtime.derived_animation
                })
            };
            if !preserved_tasks.is_empty() {
                let _ = self
                    .events_tx
                    .send(DaemonEvent::SeatBackgroundTasksUpdated {
                        seat_id: seat_id.clone(),
                        tasks: preserved_tasks,
                    });
            }
            if !preserved_subagents.is_empty() {
                if let Some(derived_animation) = derived {
                    let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
                        seat_id: seat_id.clone(),
                        derived_animation,
                    });
                }
            }
        }
        // Serialize publication with sleep: either sleep sees the handle, or
        // this task observes sleep and reaps the session instead of parking it.
        let asleep = self.seat_user_asleep.read().await;
        if asleep
            .get(&seat_id)
            .copied()
            .unwrap_or(res.seat.user_asleep)
        {
            drop(asleep);
            self.teardown_pinned_resources(res).await;
            return;
        }
        let (cmd_tx, cmd_rx) = mpsc::channel(4);
        let my_cmd_tx = cmd_tx.clone();
        self.pinned_sessions.lock().await.insert(
            seat_id.clone(),
            PinnedSessionHandle {
                cmd_tx,
                connection_id: res.fence.connection_id.clone(),
                policy_revision: res.policy_revision,
                rejected_model: None,
                model_unconfirmed: false,
                model: res.seat.model_slug.clone(),
                effort: res.seat.effort.clone(),
                autonomy: res.seat.autonomy_mode,
            },
        );
        let mgr = Arc::clone(self);
        drop(asleep);
        tokio::spawn(async move {
            mgr.run_pinned_session_loop(res, cmd_rx, my_cmd_tx, shutdown_rx)
                .await;
        });
    }

    async fn run_pinned_session_loop(
        self: Arc<Self>,
        mut res: PinnedSessionResources,
        mut cmd_rx: mpsc::Receiver<PinnedCommand>,
        my_cmd_tx: mpsc::Sender<PinnedCommand>,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) {
        let seat_id = res.seat.seat_id.clone();
        let live_turn_id = Arc::new(RwLock::new(None));
        // Preserve a policy stop delivered between the terminal and registration as idle.
        let mut live_sessions = self.live_sessions.write().await;
        let previous = live_sessions
            .get(&seat_id)
            .filter(|live| live.fence.connection_id == res.fence.connection_id);
        let policy_stop = previous
            .map(|live| Arc::clone(&live.policy_stop))
            .unwrap_or_default();
        let briefing = previous.map_or_else(|| res.briefing.clone(), |live| live.briefing.clone());
        live_sessions.insert(
            seat_id.clone(),
            LiveSessionHandle {
                session: Arc::clone(&res.session),
                fence: res.fence.clone(),
                operation_id: None,
                target_thread: ThreadScope::Lead,
                canonical_cwd: res.cwd.clone(),
                trust_profile: res.trust_profile,
                active_turn_id: Arc::clone(&live_turn_id),
                steer_inflight: Arc::new(Mutex::new(())),
                steer_boundary_tx: None,
                briefing,
                isolate_project_config: res.isolate_project_config,
                policy_stop: Arc::clone(&policy_stop),
            },
        );
        drop(live_sessions);
        let held_lease_snapshot = res.active_worktree.as_ref().map(|wt| WorkspaceWriterLease {
            worktree_path: wt.clone(),
            holder_seat_id: seat_id.clone(),
            holder_connection_id: res.fence.connection_id.clone(),
            lease_epoch: res.fence.daemon_epoch,
            process_tree_id: Some(res.pre_spawn_marker.clone()),
            process_tree_verified_dead: false,
            acquired_at: Utc::now(),
            released_at: None,
        });
        self.update_seat_axes_with_fence(
            &seat_id,
            TransportState::Connected,
            SessionBindingState::Bound,
            Some(res.fence.clone()),
            None,
            self.store
                .list_pending_approvals(Some(&seat_id))
                .await
                .unwrap_or_default(),
            held_lease_snapshot.clone(),
            Vec::new(),
        )
        .await;

        let mut wake_chat: Option<(String, ChatCapture)> = None;
        let mut wakes = WakeLedger::default();
        let mut child_chat: Option<ChatCapture> = None;
        let mut chat_tick = tokio::time::interval(std::time::Duration::from_millis(120));
        chat_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut idle_policy = self.idle_policy.subscribe();
        let mut idle_deadline = None;
        let mut release_reply = None;
        let mut deltas_open = true;
        let mut snapshots_open = true;
        let mut stop_reply = None;
        let mut takeover: Option<Takeover> = None;

        loop {
            // Approval-only wakes have a live ID even before they have a transcript.
            // A terminal may immediately replay a successor. Decide only *after* replay.
            let active = live_turn_id.read().await.clone();
            if let Some(mut request) = takeover.take() {
                let Some(turn) = active.as_deref() else {
                    if let Some(chat) = child_chat.take() {
                        chat.finish_preserving_streaming().await;
                    }
                    // Approval changes are serialized with dispatch by the project
                    // policy lock. Copy the mode actually acknowledged by the CLI.
                    if let Some(live) = self
                        .live_sessions
                        .read()
                        .await
                        .get(&seat_id)
                        .filter(|live| live.fence.connection_id == res.fence.connection_id)
                    {
                        res.briefing = live.briefing.clone();
                        res.seat.approval_mode = live.briefing.approval_mode;
                    }
                    let _ = request.reply.send(Some(res));
                    return;
                };
                let timed_out = !self.has_running_subagents(&seat_id).await
                    && request.interrupt_if_needed(&res, turn).await.is_err();
                takeover = Some(request);
                if timed_out {
                    break;
                }
            }
            let timeout = *idle_policy.borrow_and_update();
            if let Some(grace) = timeout {
                if active.is_some() || self.should_keep_pinned(&seat_id).await {
                    idle_deadline = None;
                } else {
                    idle_deadline.get_or_insert_with(|| tokio::time::Instant::now() + grace);
                }
            } else {
                idle_deadline = None;
            }
            let deadline = takeover.as_ref().and_then(|request| request.deadline).or(idle_deadline);
            tokio::select! {
                cmd = cmd_rx.recv() => {
                    match cmd {
                        Some(PinnedCommand::Take(reply)) => {
                            takeover = Some(Takeover::new(reply));
                        }
                        Some(PinnedCommand::Release { idle_only, reply }) => {
                            if active.is_some() || (idle_only && self.should_keep_pinned(&seat_id).await) {
                                let _ = reply.send(Err(CoreError::rejected(
                                    RejectionCode::Conflict, "CLI still has background work",
                                )));
                                continue;
                            }
                            release_reply = Some(reply);
                            break;
                        }
                        Some(PinnedCommand::Stop(done)) => {
                            stop_reply = Some(done);
                            break;
                        }
                        None => break,
                    }
                }
                _ = idle_policy.changed() => idle_deadline = None,
                _ = shutdown_rx.recv() => break,
                _ = policy_stop.notified() => break,
                _ = async {
                    wait_for_deadline(deadline).await;
                    if takeover.is_none() {
                        self.wait_native_prediction(&seat_id).await;
                    }
                } => break,
                _ = chat_tick.tick(), if wake_chat.is_some() || child_chat.is_some() => {
                    if let Some((_, chat)) = wake_chat.as_mut() {
                        chat.flush_live();
                    }
                    if let Some(chat) = child_chat.as_mut() {
                        chat.flush_live();
                    }
                }
                _ = wait_for_channel_fault(&mut res.channels.fault) => break,
                delta = res.channels.deltas.recv(), if deltas_open => {
                    match delta {
                        Some(ev) => {
                            self.ingest_pinned_chat(&res, &mut wake_chat, &mut child_chat, &live_turn_id, &mut wakes, ev).await;
                        }
                        None => deltas_open = false,
                    }
                }
                snap = res.channels.snapshots.recv(), if snapshots_open => {
                    match snap {
                        Some(ev) => {
                            self.ingest_pinned_chat(&res, &mut wake_chat, &mut child_chat, &live_turn_id, &mut wakes, ev).await;
                        }
                        None => snapshots_open = false,
                    }
                }
                control = res.channels.control.recv() => {
                    let Some(envelope) = control else {
                        break;
                    };
                    // Child replies and lifecycle edges travel on different channels.
                    // Capture the last reply while its roster name is still available.
                    if envelope.belongs_to(&res.fence) && matches!(
                        &envelope.event,
                        DriverEvent::Subagent {
                            event: SubagentEvent::Completed { .. } | SubagentEvent::Updated {
                                lifecycle_state: Some(SubagentLifecycleState::Idle), ..
                            }
                        }
                    ) {
                        for event in take_pinned_display(&mut res.channels) {
                            self.ingest_pinned_chat(
                                &res, &mut wake_chat, &mut child_chat, &live_turn_id, &mut wakes, event,
                            ).await;
                        }
                    }
                    let Some(envelope) = self.route_session_event(
                        &res.seat, &res.fence, &res.session, envelope,
                        wake_chat.as_mut().map(|(_, chat)| chat),
                        child_chat.as_mut(),
                    ).await else { continue };
                    match envelope.event {
                        DriverEvent::TurnTerminal { turn_id, outcome } => {
                            if !matches!(envelope.origin, EventOrigin::AutonomousWake | EventOrigin::LiveTurn)
                                || (envelope.thread_scope == ThreadScope::Lead
                                    && envelope.origin != EventOrigin::AutonomousWake)
                            {
                                continue;
                            }
                            self.settle_pinned_wake(
                                &mut res,
                                &mut wake_chat,
                                &mut child_chat,
                                &mut wakes,
                                &live_turn_id,
                                &envelope.thread_scope,
                                envelope.origin,
                                &turn_id,
                                &outcome,
                            )
                            .await;
                            // Only the final wake of a parked session makes the seat idle.
                            // During takeover the incoming operation owns the snapshot and clock.
                            if envelope.thread_scope != ThreadScope::Lead
                                || takeover.is_some()
                                || live_turn_id.read().await.is_some()
                            {
                                continue;
                            }
                            if outcome == TurnOutcome::Completed {
                                if let Some(session) = res
                                    .conversation
                                    .as_deref()
                                    .or(res.fence.harness_session_id.as_deref())
                                {
                                    self.arm_wake_prediction(&res, session, &turn_id).await;
                                }
                            }
                            self.on_seat_turn_finished(&seat_id, Utc::now()).await;
                            self.update_seat_axes_with_fence(
                                &seat_id,
                                TransportState::Connected,
                                SessionBindingState::Bound,
                                Some(res.fence.clone()),
                                None,
                                self.store
                                    .list_pending_approvals(Some(&seat_id))
                                    .await
                                    .unwrap_or_default(),
                                held_lease_snapshot.clone(),
                                Vec::new(),
                            )
                            .await;
                        }
                        DriverEvent::TransportFaulted { reason, .. } => {
                            if let Some((wake_id, mut chat)) = wake_chat.take() {
                                chat.record_turn_error(
                                    &ThreadScope::Lead,
                                    EventOrigin::AutonomousWake,
                                    Some(&wake_id),
                                    acr_core::sqlite::chat::ChatTurnStatus::Indeterminate,
                                    &reason,
                                );
                                chat.finish(
                                    acr_core::sqlite::chat::ChatTurnStatus::Indeterminate,
                                    Some(&wake_id),
                                )
                                .await;
                            }
                            let open = live_turn_id.write().await.take();
                            self.clear_live_task_list(&seat_id, open.as_deref()).await;
                            self.set_pinned_autonomous_turn(&seat_id, None).await;
                            break;
                        }
                        DriverEvent::ApprovalRequested { .. }
                        | DriverEvent::ApprovalResolvedExternally { .. }
                        | DriverEvent::UserInputRequested { .. } => {
                            self.handle_pinned_approval_event(
                                &res, &live_turn_id, &mut wakes, envelope,
                            ).await;
                        }
                        DriverEvent::TaskListUpdated { turn_id, source_label, items } => {
                            if envelope.thread_scope == ThreadScope::Lead
                                && envelope.origin == EventOrigin::AutonomousWake
                            {
                                let list = acr_core::runtime::LiveTaskList {
                                    turn_id,
                                    source_label,
                                    items,
                                    updated_at: envelope.emitted_at,
                                };
                                self.show_wake_task_list(&res.seat, &live_turn_id, &mut wakes, list)
                                    .await;
                            }
                        }
                        _ => {
                            self.ingest_pinned_chat(
                                &res, &mut wake_chat, &mut child_chat, &live_turn_id,
                                &mut wakes, envelope,
                            ).await;
                        }
                    }
                }
            }
        }

        if let Some(chat) = child_chat.take() {
            chat.finish(acr_core::sqlite::chat::ChatTurnStatus::Indeterminate, None)
                .await;
        }
        if let Some((wake_id, chat)) = wake_chat.take() {
            chat.finish(
                acr_core::sqlite::chat::ChatTurnStatus::Indeterminate,
                Some(&wake_id),
            )
            .await;
        }
        let open = live_turn_id.write().await.take();
        self.clear_live_task_list(&seat_id, open.as_deref()).await;
        self.set_pinned_autonomous_turn(&seat_id, None).await;
        // Remove ourselves from `pinned_sessions` only if still the registered handle.
        {
            let mut map = self.pinned_sessions.lock().await;
            if map
                .get(&seat_id)
                .is_some_and(|h| h.cmd_tx.same_channel(&my_cmd_tx))
            {
                map.remove(&seat_id);
            }
        }
        let released = self.teardown_pinned_resources(res).await;
        if let Some(reply) = release_reply {
            let _ = reply.send(if released {
                Ok(())
            } else {
                Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "CLI release could not be verified",
                ))
            });
        }
        if let Some(request) = takeover {
            let _ = request.reply.send(None);
        }
        if let Some(done) = stop_reply {
            let _ = done.send(());
        }
    }

    async fn seed_child_names_from_seat(&self, seat_id: &str, chat: &mut ChatCapture) {
        let map = self.seats.read().await;
        if let Some(runtime) = map.get(seat_id) {
            for sub in &runtime.subagents {
                chat.name_child(&sub.child_id, &sub.nickname);
            }
        }
    }

    /// A pinned wake turn ended, normally or during a takeover: drains the display backlog the
    /// driver queued before its terminal event into the live capture (so the final text lands in
    /// the same entries), settles and saves the chat, clears the live turn, remembers the wake as
    /// settled and reports a completed lead turn once (the coin engine dedups by turn key).
    #[allow(clippy::too_many_arguments)]
    async fn settle_pinned_wake(
        &self,
        res: &mut PinnedSessionResources,
        wake_chat: &mut Option<(String, ChatCapture)>,
        child_chat: &mut Option<ChatCapture>,
        wakes: &mut WakeLedger,
        live_turn_id: &Arc<RwLock<Option<String>>>,
        thread_scope: &ThreadScope,
        origin: EventOrigin,
        turn_id: &str,
        outcome: &TurnOutcome,
    ) {
        // Output already queued for a later wake (an overlapping next check-in) waits until this
        // one is settled, then opens that wake in order.
        let mut next_wakes = Vec::new();
        for event in take_pinned_display(&mut res.channels) {
            let other_wake = thread_scope == &ThreadScope::Lead
                && event.thread_scope == ThreadScope::Lead
                && event.origin == EventOrigin::AutonomousWake
                && event.event.chat_turn_id().is_some_and(|id| id != turn_id);
            if other_wake {
                next_wakes.push(event);
            } else {
                self.ingest_pinned_chat(res, wake_chat, child_chat, live_turn_id, wakes, event)
                    .await;
            }
        }
        // Codex emits native child turn terminals even while the lead is parked.
        // They cannot settle a lead approval, release a takeover or earn a lead turn.
        if matches!(thread_scope, ThreadScope::Child { .. }) {
            if let Some(chat) = child_chat {
                chat.settle_turn(thread_scope, origin, turn_id, outcome);
                chat.flush_live();
            }
            return;
        }
        let seat_id = res.seat.seat_id.clone();
        self.clear_live_task_list(&seat_id, Some(turn_id)).await;
        // A wake that opened before this one's terminal (this one showed nothing) stays open.
        let other_wake_open = origin == EventOrigin::AutonomousWake
            && (wake_chat.as_ref().is_some_and(|(id, _)| id != turn_id)
                || live_turn_id
                    .read()
                    .await
                    .as_deref()
                    .is_some_and(|id| id != turn_id));
        if other_wake_open {
            remember_settled_wake(&mut wakes.settled, turn_id.to_owned());
            if *outcome == TurnOutcome::Completed && matches!(thread_scope, ThreadScope::Lead) {
                self.notify_coin_turn_completed(&seat_id, turn_id);
            }
            // Queued output of the open wake goes on into it; a later wake's waits (deferred) for it.
            for event in next_wakes {
                self.ingest_pinned_chat(res, wake_chat, child_chat, live_turn_id, wakes, event)
                    .await;
            }
            return;
        }
        if let Some((wake_id, mut chat)) = wake_chat.take() {
            chat.settle_turn(thread_scope, origin, turn_id, outcome);
            chat.finish(
                match outcome {
                    TurnOutcome::Completed => acr_core::sqlite::chat::ChatTurnStatus::Completed,
                    TurnOutcome::Interrupted | TurnOutcome::Cancelled => {
                        acr_core::sqlite::chat::ChatTurnStatus::Interrupted
                    }
                    TurnOutcome::Failed { .. } | TurnOutcome::UsageLimit { .. } => acr_core::sqlite::chat::ChatTurnStatus::Failed,
                },
                Some(&wake_id),
            )
            .await;
            remember_settled_wake(&mut wakes.settled, wake_id);
        }
        remember_settled_wake(&mut wakes.settled, turn_id.to_owned());
        *live_turn_id.write().await = None;
        self.set_pinned_autonomous_turn(&seat_id, None).await;
        if *outcome == TurnOutcome::Completed && matches!(thread_scope, ThreadScope::Lead) {
            self.record_cli_turn_completed(&res.seat).await;
            self.notify_coin_turn_completed(&seat_id, turn_id);
        }
        // Next-wake output held back while this wake was open came first, then what was queued.
        let held = std::mem::take(&mut wakes.deferred);
        for event in held.into_iter().chain(next_wakes.into_iter().map(DeferredWake::Chat)) {
            match event {
                DeferredWake::Chat(frame) => {
                    self.ingest_pinned_chat(res, wake_chat, child_chat, live_turn_id, wakes, frame).await;
                }
                DeferredWake::Approval(id) => {
                    self.register_approval_wake(&seat_id, live_turn_id, wakes, id).await;
                }
                DeferredWake::TaskList(list) => {
                    self.show_wake_task_list(&res.seat, live_turn_id, wakes, list).await;
                }
            }
        }
    }

    /// A chat capture for one autonomous wake turn of this pinned session.
    async fn new_wake_capture(
        &self,
        res: &PinnedSessionResources,
        envelope: &FencedDriverEvent,
    ) -> ChatCapture {
        let mut wake_fence = res.fence.clone();
        if wake_fence.harness_session_id.is_none() {
            wake_fence.harness_session_id = envelope.fence.harness_session_id.clone();
        }
        let mut chat = ChatCapture::new_wake(
            self.store.clone(),
            self.events_tx.clone(),
            wake_fence,
            &res.seat,
            format!("wake-{}", Uuid::new_v4().simple()),
            &res.cwd,
        );
        self.seed_child_names_from_seat(&res.seat.seat_id, &mut chat)
            .await;
        chat
    }

    #[allow(clippy::too_many_arguments)]
    async fn ingest_pinned_chat(
        &self,
        res: &PinnedSessionResources,
        wake_chat: &mut Option<(String, ChatCapture)>,
        child_chat: &mut Option<ChatCapture>,
        live_turn_id: &Arc<RwLock<Option<String>>>,
        wakes: &mut WakeLedger,
        envelope: FencedDriverEvent,
    ) {
        if !envelope.belongs_to(&res.fence) || envelope.event.chat_turn_id().is_none() {
            return;
        }
        // A background subagent's output is never the lead's own wake: opening one would make the
        // next prompt interrupt a turn that does not exist.
        if matches!(envelope.thread_scope, ThreadScope::Child { .. })
            && matches!(
                envelope.origin,
                EventOrigin::LiveTurn | EventOrigin::AutonomousWake
            )
        {
            let turn_id = (envelope.origin == EventOrigin::AutonomousWake)
                .then(|| envelope.event.chat_turn_id().map(str::to_owned))
                .flatten();
            if child_chat.is_none() {
                let mut wake_fence = res.fence.clone();
                if wake_fence.harness_session_id.is_none() {
                    wake_fence.harness_session_id = envelope.fence.harness_session_id.clone();
                }
                let mut chat = ChatCapture::new_wake(
                    self.store.clone(),
                    self.events_tx.clone(),
                    wake_fence,
                    &res.seat,
                    format!("pinned-child-{}", Uuid::new_v4().simple()),
                    &res.cwd,
                );
                self.seed_child_names_from_seat(&res.seat.seat_id, &mut chat)
                    .await;
                *child_chat = Some(chat);
            }
            if let Some(chat) = child_chat.as_mut() {
                chat.ingest(envelope, turn_id.as_deref());
            }
            return;
        }
        if envelope.origin != EventOrigin::AutonomousWake {
            return;
        }
        let Some(turn_id) = envelope.event.chat_turn_id().map(str::to_owned) else {
            return;
        };
        // The backlog queued before a wake's terminal event is drained into its capture when it
        // settles, so anything for a settled wake now was emitted after the end: drop it, like a
        // live turn does. It never reopens the wake (no duplicate entry, no `RunningTurn`, no
        // minting).
        if wakes.settled.contains(&turn_id) {
            return;
        }
        // A later wake's output can win the race against the open wake's terminal event: it waits
        // for that wake to settle instead of landing in (or replacing) its capture.
        let other_wake_open = wake_chat.as_ref().is_some_and(|(open, _)| *open != turn_id)
            || live_turn_id
                .read()
                .await
                .as_deref()
                .is_some_and(|open| open != turn_id);
        if other_wake_open {
            if wakes.deferred.len() < MAX_DEFERRED_WAKE_EVENTS {
                wakes.deferred.push(DeferredWake::Chat(envelope));
            } else {
                tracing::warn!(seat_id = %res.seat.seat_id, %turn_id, "dropping next-wake output held too long");
            }
            return;
        }
        if wake_chat.is_none() {
            *live_turn_id.write().await = Some(turn_id.clone());
            self.notify_coin_turn_started(&res.seat.seat_id);
            let chat = self.new_wake_capture(res, &envelope).await;
            *wake_chat = Some((turn_id.clone(), chat));
            // Expose the autonomous wake turn ID in the runtime snapshot so UI stop requests
            // bind to this exact wake and cannot roll over onto a later human turn.
            self.set_pinned_autonomous_turn(&res.seat.seat_id, Some(turn_id.clone()))
                .await;
        }
        if let Some((wake_id, chat)) = wake_chat.as_mut() {
            chat.ingest(envelope, Some(wake_id.as_str()));
        }
    }

    async fn handle_pinned_approval_event(
        self: &Arc<Self>,
        res: &PinnedSessionResources,
        live_turn_id: &Arc<RwLock<Option<String>>>,
        wakes: &mut WakeLedger,
        envelope: FencedDriverEvent,
    ) {
        let turn = envelope.lead_wake_request().map(str::to_owned);
        self.apply_approval_event(&res.seat, &res.fence, envelope.event).await;
        if let Some(id) = turn {
            self.register_approval_wake(&res.seat.seat_id, live_turn_id, wakes, id).await;
        }
    }

    async fn register_approval_wake(
        &self,
        seat_id: &str,
        live_turn_id: &Arc<RwLock<Option<String>>>,
        wakes: &mut WakeLedger,
        id: String,
    ) {
        if wakes.settled.contains(&id) || self.open_wake(seat_id, live_turn_id, &id).await {
            return;
        }
        if wakes.deferred.len() < MAX_DEFERRED_WAKE_EVENTS {
            wakes.deferred.push(DeferredWake::Approval(id));
        }
    }

    /// Shows a wake's task list, which can arrive before any of its chat output.
    async fn show_wake_task_list(
        &self,
        seat: &SeatInstance,
        live_turn_id: &Arc<RwLock<Option<String>>>,
        wakes: &mut WakeLedger,
        list: acr_core::runtime::LiveTaskList,
    ) {
        if wakes.settled.contains(&list.turn_id) {
            return;
        }
        if self.open_wake(&seat.seat_id, live_turn_id, &list.turn_id).await {
            self.update_live_task_list(seat, list).await;
        } else if wakes.deferred.len() < MAX_DEFERRED_WAKE_EVENTS {
            wakes.deferred.push(DeferredWake::TaskList(list));
        }
    }

    /// Opens wake `id` unless another one is open. True when `id` is the open wake.
    async fn open_wake(
        &self,
        seat_id: &str,
        live_turn_id: &Arc<RwLock<Option<String>>>,
        id: &str,
    ) -> bool {
        let mut active = live_turn_id.write().await;
        if let Some(turn) = active.as_deref() {
            return turn == id;
        }
        *active = Some(id.to_owned());
        drop(active);
        self.set_pinned_autonomous_turn(seat_id, Some(id.to_owned())).await;
        true
    }

    async fn set_pinned_autonomous_turn(&self, seat_id: &str, turn_id: Option<String>) {
        if turn_id.is_some() {
            self.cancel_prediction(seat_id).await;
        }
        let now = Utc::now();
        let user_asleep = self
            .seat_user_asleep
            .read()
            .await
            .get(seat_id)
            .copied()
            .unwrap_or(false);
        let existing_paused = self
            .seats
            .read()
            .await
            .get(seat_id)
            .is_some_and(|s| s.user_paused);
        let stay_awake = self
            .is_stay_awake_active(seat_id, existing_paused, user_asleep, now)
            .await;
        let mut map = self.seats.write().await;
        let Some(entry) = map.get_mut(seat_id) else {
            return;
        };
        let next_turn = if entry.active_operation.is_some() {
            None
        } else {
            turn_id
        };
        let old_turn = std::mem::replace(&mut entry.active_autonomous_turn_id, next_turn);
        let next_anim = entry.animation_for_activity(stay_awake);
        let changed =
            entry.active_autonomous_turn_id != old_turn || entry.derived_animation != next_anim;
        entry.derived_animation = next_anim;
        if changed {
            entry.updated_at = now;
            let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
                seat_id: seat_id.to_owned(),
                derived_animation: next_anim,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_drivers::{AgentDriver, DriverLaunchRequest, FakeDriver};

    async fn animation(runtime: &RuntimeManager, seat_id: &str) -> DerivedAnimationState {
        runtime.get_snapshot(seat_id).await.unwrap().derived_animation
    }

    /// A parked fake session of the starter guild's GPT seat.
    async fn parked_fake() -> (crate::DaemonHandle, PinnedSessionResources) {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon.store().get_seat("seat-gpt-lead").await.unwrap();
        daemon.runtime().reflect_managed_seat(&seat).await;
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let driver = FakeDriver::new(seat.harness);
        let plan = driver
            .prepare_launch(DriverLaunchRequest {
                connection_id: "conn-late-wake".into(),
                seat_id: seat.seat_id.clone(),
                harness: seat.harness,
                daemon_epoch: daemon.daemon_epoch(),
                conn_gen: 1,
                canonical_cwd: cwd.clone(),
                model_slug: seat.model_slug.clone(),
                effort: None,
                approval_mode: seat.approval_mode,
                autonomy_mode: seat.autonomy_mode,
                collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
                trust_profile: seat.trust_profile,
                mcp_config_path: None,
                world_skill_dir: None,
                port_base: 0,
                env_allowlist: std::collections::BTreeMap::new(),
                resume_binding: None,
            })
            .await
            .unwrap();
        let (session, channels) = driver.spawn_session(plan).await.unwrap();
        let fence = SessionFence {
            connection_id: "conn-late-wake".into(),
            seat_id: seat.seat_id.clone(),
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 1,
            harness_session_id: Some("fake-late-sid".into()),
        };
        let res = PinnedSessionResources {
            seat: seat.clone(),
            session: Arc::from(session),
            fence: fence.clone(),
            channels,
            cwd,
            trust_profile: seat.trust_profile,
            leased_worktree: false,
            mcp_config_path: None,
            world_skill_dir: None,
            briefing: acr_core::briefing::SeatBriefingSnapshot {
                persona_section: None,
                world_prompt: None,
                tools: Vec::new(),
                working_folder: None,
                launch: acr_core::briefing::DriverLaunchDetails::default(),
                approval_mode: seat.approval_mode,
                autonomy_mode: seat.autonomy_mode,
                autonomy_settings: std::collections::BTreeMap::new(),
                requested_model: None,
                effort: None,
                actual_model: None,
                actual_effort: None,
                native_session_id: None,
                project_instruction_files: Vec::new(),
                trust_profile: seat.trust_profile,
                blocked_code: None,
                asks_questions: acr_core::domain::AsksQuestions::Native,
            },
            isolate_project_config: false,
            pre_spawn_marker: "fake-marker".into(),
            active_worktree: None,
            conversation: Some("fake-late-sid".into()),
            locale: "en".into(),
            policy_revision: 1,
            prompt_suggestions: false,
        };
        (daemon, res)
    }

    #[tokio::test]
    async fn sleep_and_retirement_cover_a_session_parked_after_the_terminal() {
        for retire in [false, true] {
            let (daemon, res) = parked_fake().await;
            let runtime = Arc::clone(daemon.runtime());
            let seat = res.seat.seat_id.clone();
            let (_shutdown, rx) = broadcast::channel(1);
            if retire {
                let guard = runtime.seat_supervisor_lock(&seat).await.lock_owned().await;
                let signal = runtime.retirement_signal(&seat).await;
                let manager = Arc::clone(&runtime);
                let id = seat.clone();
                let retiring = tokio::spawn(async move { manager.retire_managed_seat(&id).await });
                signal.notified().await;
                runtime.park_pinned_session(res, rx).await;
                drop(guard);
                retiring.await.unwrap().unwrap();
            } else {
                runtime.set_seat_awake_state(&seat, false, false).await;
                runtime.park_pinned_session(res, rx).await;
            }
            assert!(!runtime.pinned_sessions.lock().await.contains_key(&seat));
            assert!(!runtime.live_sessions.read().await.contains_key(&seat));
            daemon.graceful_shutdown().await.unwrap();
        }
    }

    #[tokio::test]
    async fn background_subagent_can_ask_and_survives_the_next_prompt() {
        let (daemon, mut res) = parked_fake().await;
        let (seat, fence) = (res.seat.clone(), res.fence.clone());
        let runtime = Arc::clone(daemon.runtime());
        let seat_id = seat.seat_id.as_str();
        // Approvals belong to a recorded session.
        daemon
            .store()
            .record_harness_session(
                &fence.connection_id,
                &seat.seat_id,
                seat.harness,
                "1",
                "fixture",
                None,
                &res.cwd,
                seat.trust_profile,
                None,
                fence.conn_gen,
            )
            .await
            .unwrap();
        let (control_tx, control_rx) = mpsc::channel(8);
        let (delta_tx, delta_rx) = mpsc::channel(8);
        res.channels.control = control_rx;
        res.channels.deltas = delta_rx;
        let event = |thread_scope: ThreadScope, event: DriverEvent| FencedDriverEvent {
            fence: fence.clone(),
            thread_scope,
            origin: EventOrigin::AutonomousWake,
            emitted_at: Utc::now(),
            event,
        };
        let text = |child_id: Option<&str>, turn_id: &str| {
            let scope = match child_id {
                Some(id) => ThreadScope::Child {
                    child_id: id.into(),
                    native_thread_id: None,
                },
                None => ThreadScope::Lead,
            };
            event(
                scope,
                DriverEvent::AssistantDelta {
                    turn_id: turn_id.into(),
                    child_id: child_id.map(str::to_owned),
                    item_id: None,
                    text_delta: "working".into(),
                },
            )
        };
        let (_shutdown_tx, shutdown_rx) = broadcast::channel(1);
        runtime
            .apply_subagent_event(
                seat_id,
                &SubagentEvent::Spawned {
                    child_id: "task-1".into(),
                    parent_child_id: None,
                    nickname: "Scout".into(),
                    role_label: "scout".into(),
                    native_thread_id: None,
                    address_handle: ChildAddressHandle::ParentRelayOnly {
                        tool_use_id: "toolu_agent".into(),
                    },
                    interaction_tier: SubagentInteractionTier::SteerViaLead,
                    supported_actions: Vec::new(),
                    depth: 1,
                },
            )
            .await;
        runtime
            .park_pinned_session(res, shutdown_rx.resubscribe())
            .await;

        // The lead's turn is over: the subagent's approval still reaches the user.
        control_tx
            .send(event(
                ThreadScope::Lead,
                DriverEvent::ApprovalRequested {
                    payload: acr_drivers::protocol::ApprovalRequestPayload {
                        plan: None,
                        native_request_id: acr_core::ids::NativeRequestId::Str {
                            value: "ask-1".into(),
                        },
                        child_id: Some("task-1".into()),
                        thread_id: None,
                        turn_id: None,
                        item_id: None,
                        title: "Approve Claude tool `Bash`".into(),
                        canonical_payload: "{}".into(),
                        cwd: None,
                        risk_class: ApprovalRiskClass::Medium,
                        offered_choices: Vec::new(),
                        expires_at: None,
                    },
                },
            ))
            .await
            .unwrap();
        let mut pending = Vec::new();
        for _ in 0..100 {
            pending = daemon
                .store()
                .list_pending_approvals(Some(seat_id))
                .await
                .unwrap();
            if !pending.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].child_id.as_deref(), Some("task-1"));

        // Subagent output alone opens no wake, so the next prompt takes the session at once.
        delta_tx.send(text(Some("task-1"), "claude-turn")).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(runtime.live_sessions.read().await[seat_id]
            .active_turn_id
            .read()
            .await
            .is_none());
        let res = runtime.take_pinned_session(seat_id).await.unwrap();

        // While the lead answers a finished subagent and another still runs, the prompt waits for
        // that answer: an interrupt would kill the running subagent.
        runtime
            .park_pinned_session(res, shutdown_rx.resubscribe())
            .await;
        delta_tx.send(text(None, "wake-1")).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let taker = Arc::clone(&runtime);
        let owned_seat = seat.seat_id.clone();
        let mut take =
            tokio::spawn(async move { taker.take_pinned_session(&owned_seat).await });
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(3500), &mut take)
                .await
                .is_err(),
            "the prompt waits past the old interrupt deadline"
        );
        control_tx
            .send(event(
                ThreadScope::Lead,
                DriverEvent::TurnTerminal {
                    turn_id: "wake-1".into(),
                    outcome: TurnOutcome::Completed,
                },
            ))
            .await
            .unwrap();
        let res = take.await.unwrap().expect("the live session is handed over");
        assert!(runtime.has_active_subagents(seat_id).await);
        runtime.teardown_pinned_resources(res).await;
    }

    /// A wake whose only output is the usage-limit text, which the driver queues right before the
    /// failed end that repeats it.
    #[tokio::test]
    async fn a_wake_that_only_hits_the_limit_saves_one_error() {
        let limit = "You've hit your 5-hour limit · resets 9:10pm (America/Los_Angeles)";
        let (daemon, mut res) = parked_fake().await;
        let seat_id = res.seat.seat_id.clone();
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        tx.send(FencedDriverEvent {
            fence: res.fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::AutonomousWake,
            emitted_at: Utc::now(),
            event: DriverEvent::AssistantSnapshot {
                turn_id: "wake-limit".into(),
                item_id: Some("m-limit".into()),
                text: limit.into(),
                truncated: false,
            },
        })
        .await
        .unwrap();
        res.channels.snapshots = rx;
        daemon
            .runtime()
            .settle_pinned_wake(
                &mut res,
                &mut None,
                &mut None,
                &mut WakeLedger::default(),
                &Arc::new(RwLock::new(None)),
                &ThreadScope::Lead,
                EventOrigin::AutonomousWake,
                "wake-limit",
                &TurnOutcome::Failed { error_message: limit.into() },
            )
            .await;
        let store = daemon.store();
        let page = store
            .chat_history(
                &acr_core::policy::Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some(seat_id),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let saved: Vec<_> = page
            .threads
            .iter()
            .flat_map(|thread| thread.entries.iter())
            .filter(|entry| entry.turn_id == "wake-limit")
            .collect();
        assert_eq!(saved.len(), 1, "{saved:?}");
        assert!(saved[0].id.starts_with("turn-error-"));
        assert!(matches!(
            &saved[0].content,
            acr_core::sqlite::chat::ChatContent::Assistant { text, .. } if text == limit
        ));
    }

    #[tokio::test]
    async fn late_output_for_a_settled_wake_does_not_reopen_it() {
        let (daemon, mut res) = parked_fake().await;
        let (seat, fence) = (res.seat.clone(), res.fence.clone());
        let runtime = daemon.runtime();
        let delta_text = |turn_id: &str, text: &str| FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::AutonomousWake,
            emitted_at: Utc::now(),
            event: DriverEvent::AssistantDelta {
                turn_id: turn_id.into(),
                child_id: None,
                item_id: None,
                text_delta: text.into(),
            },
        };
        let delta = |turn_id: &str| delta_text(turn_id, "checking in");
        let live_turn_id = Arc::new(RwLock::new(None));
        let (mut wake_chat, mut child_chat) = (None, None);
        let mut wakes = WakeLedger::default();

        runtime
            .ingest_pinned_chat(
                &res,
                &mut wake_chat,
                &mut child_chat,
                &live_turn_id,
                &mut wakes,
                delta("wake-1"),
            )
            .await;
        assert!(wake_chat.is_some());
        assert_eq!(animation(&runtime, &seat.seat_id).await, DerivedAnimationState::RunningTurn);

        // The next check-in's first delta wins the race against this wake's terminal event: it
        // waits instead of landing in (or replacing) the open capture.
        runtime
            .ingest_pinned_chat(
                &res,
                &mut wake_chat,
                &mut child_chat,
                &live_turn_id,
                &mut wakes,
                delta_text("wake-2", "back "),
            )
            .await;
        assert_eq!(wake_chat.as_ref().map(|(id, _)| id.as_str()), Some("wake-1"));
        assert_eq!(live_turn_id.read().await.as_deref(), Some("wake-1"));
        assert_eq!(wakes.deferred.len(), 1);

        // The driver queued the final delta before its terminal event, followed by more of the
        // overlapping next check-in: settling drains the former into this entry and replays the
        // held and queued next-wake output, in order, into the next wake.
        let (backlog_tx, backlog_rx) = tokio::sync::mpsc::channel(4);
        res.channels.deltas = backlog_rx;
        backlog_tx.send(delta_text("wake-1", ", all clear")).await.unwrap();
        backlog_tx.send(delta_text("wake-2", "again")).await.unwrap();
        runtime
            .settle_pinned_wake(
                &mut res,
                &mut wake_chat,
                &mut child_chat,
                &mut wakes,
                &live_turn_id,
                &ThreadScope::Lead,
                EventOrigin::AutonomousWake,
                "wake-1",
                &TurnOutcome::Completed,
            )
            .await;
        assert_eq!(wake_chat.as_ref().map(|(id, _)| id.as_str()), Some("wake-2"));
        assert_eq!(live_turn_id.read().await.as_deref(), Some("wake-2"));
        assert!(wakes.deferred.is_empty());
        assert_eq!(animation(&runtime, &seat.seat_id).await, DerivedAnimationState::RunningTurn);

        // Output for the settled wake emitted after its end is dropped, and leaves the open
        // next wake alone.
        runtime
            .ingest_pinned_chat(
                &res,
                &mut wake_chat,
                &mut child_chat,
                &live_turn_id,
                &mut wakes,
                delta("wake-1"),
            )
            .await;
        assert_eq!(wake_chat.as_ref().map(|(id, _)| id.as_str()), Some("wake-2"));
        assert_eq!(live_turn_id.read().await.as_deref(), Some("wake-2"));
        let store = daemon.store();
        let page = store
            .chat_history(
                &acr_core::policy::Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some(seat.seat_id.clone()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let entries_for = |turn: &str| -> Vec<_> {
            page.threads
                .iter()
                .flat_map(|thread| thread.entries.iter())
                .filter(|entry| entry.turn_id == turn)
                .cloned()
                .collect()
        };
        let wake_entries = entries_for("wake-1");
        assert_eq!(wake_entries.len(), 1, "one entry for the wake: {wake_entries:?}");
        assert!(matches!(
            &wake_entries[0].content,
            acr_core::sqlite::chat::ChatContent::Assistant { text, .. } if text == "checking in, all clear"
        ));
        assert_eq!(
            wake_entries[0].turn_status,
            acr_core::sqlite::chat::ChatTurnStatus::Completed
        );

        // The next check-in settles on its own with only its own text.
        runtime
            .settle_pinned_wake(
                &mut res,
                &mut wake_chat,
                &mut child_chat,
                &mut wakes,
                &live_turn_id,
                &ThreadScope::Lead,
                EventOrigin::AutonomousWake,
                "wake-2",
                &TurnOutcome::Completed,
            )
            .await;
        assert!(wake_chat.is_none());
        assert!(live_turn_id.read().await.is_none());
        let page = store
            .chat_history(
                &acr_core::policy::Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some(seat.seat_id.clone()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let next_entries: Vec<_> = page
            .threads
            .iter()
            .flat_map(|thread| thread.entries.iter())
            .filter(|entry| entry.turn_id == "wake-2")
            .collect();
        assert_eq!(next_entries.len(), 1, "one entry for the next wake: {next_entries:?}");
        assert!(matches!(
            &next_entries[0].content,
            acr_core::sqlite::chat::ChatContent::Assistant { text, .. } if text == "back again"
        ));
        assert_eq!(
            next_entries[0].turn_status,
            acr_core::sqlite::chat::ChatTurnStatus::Completed
        );

        // An outputless check-in (wake-3) ends after the next one (wake-4) already opened: the
        // open wake keeps its queued output and stays open.
        runtime
            .ingest_pinned_chat(
                &res,
                &mut wake_chat,
                &mut child_chat,
                &live_turn_id,
                &mut wakes,
                delta_text("wake-4", "fourth"),
            )
            .await;
        let (backlog_tx, backlog_rx) = tokio::sync::mpsc::channel(4);
        res.channels.deltas = backlog_rx;
        backlog_tx.send(delta_text("wake-4", " wake")).await.unwrap();
        runtime
            .settle_pinned_wake(
                &mut res,
                &mut wake_chat,
                &mut child_chat,
                &mut wakes,
                &live_turn_id,
                &ThreadScope::Lead,
                EventOrigin::AutonomousWake,
                "wake-3",
                &TurnOutcome::Completed,
            )
            .await;
        assert_eq!(wake_chat.as_ref().map(|(id, _)| id.as_str()), Some("wake-4"));
        assert_eq!(live_turn_id.read().await.as_deref(), Some("wake-4"));
        runtime
            .settle_pinned_wake(
                &mut res,
                &mut wake_chat,
                &mut child_chat,
                &mut wakes,
                &live_turn_id,
                &ThreadScope::Lead,
                EventOrigin::AutonomousWake,
                "wake-4",
                &TurnOutcome::Completed,
            )
            .await;
        let page = store
            .chat_history(
                &acr_core::policy::Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some(seat.seat_id.clone()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let entries: Vec<_> = page.threads.iter().flat_map(|thread| thread.entries.iter()).collect();
        assert!(entries.iter().all(|entry| entry.turn_id != "wake-3"), "an outputless wake adds no entry");
        let fourth: Vec<_> = entries.iter().filter(|entry| entry.turn_id == "wake-4").collect();
        assert_eq!(fourth.len(), 1, "one entry for wake-4: {fourth:?}");
        assert!(matches!(
            &fourth[0].content,
            acr_core::sqlite::chat::ChatContent::Assistant { text, .. } if text == "fourth wake"
        ));
        runtime.teardown_pinned_resources(res).await;
    }

    #[tokio::test]
    async fn delayed_autonomous_wake_interrupt_is_rejected_after_human_turn_starts_without_pausing()
    {
        let (daemon, mut res) = parked_fake().await;
        let seat_id = res.seat.seat_id.clone();
        let runtime = daemon.runtime();
        let store = daemon.store();
        let live_turn_id = Arc::new(RwLock::new(None));
        let (mut wake_chat, mut child_chat) = (None, None);
        let mut wakes = WakeLedger::default();

        // Mark seat connected & bound as a live parked session.
        runtime
            .update_seat_axes_with_fence(
                &seat_id,
                TransportState::Connected,
                SessionBindingState::Bound,
                Some(res.fence.clone()),
                None,
                Vec::new(),
                None,
                Vec::new(),
            )
            .await;

        // 1) Autonomous wake `wake-W` opens and publishes its turn ID on the runtime snapshot.
        let wake_event = FencedDriverEvent {
            fence: res.fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::AutonomousWake,
            emitted_at: Utc::now(),
            event: DriverEvent::AssistantDelta {
                turn_id: "wake-W".into(),
                child_id: None,
                item_id: Some("item-w".into()),
                text_delta: "Timer checking in".into(),
            },
        };
        runtime
            .ingest_pinned_chat(
                &res,
                &mut wake_chat,
                &mut child_chat,
                &live_turn_id,
                &mut wakes,
                wake_event,
            )
            .await;

        let snap_during_wake = runtime.get_snapshot(&seat_id).await.unwrap();
        assert_eq!(
            snap_during_wake.active_autonomous_turn_id.as_deref(),
            Some("wake-W"),
            "runtime snapshot must expose the autonomous wake ID for UI stop fencing"
        );
        assert_eq!(
            snap_during_wake.derived_animation,
            DerivedAnimationState::RunningTurn
        );
        let ui_bound_expected_turn_id = snap_during_wake.active_autonomous_turn_id.clone();

        // 2) While the UI's stop request is delayed in transit, `wake-W` finishes and a human turn `human-H` starts.
        runtime
            .settle_pinned_wake(
                &mut res,
                &mut wake_chat,
                &mut child_chat,
                &mut wakes,
                &live_turn_id,
                &ThreadScope::Lead,
                EventOrigin::AutonomousWake,
                "wake-W",
                &TurnOutcome::Completed,
            )
            .await;
        assert_eq!(
            runtime
                .get_snapshot(&seat_id)
                .await
                .unwrap()
                .active_autonomous_turn_id,
            None,
            "settling the wake clears active_autonomous_turn_id"
        );

        let admission = store
            .admit_operation(
                &acr_core::policy::Principal::Desktop,
                &acr_core::policy::OperationAdmissionRequest {
                    client_request_id: "human-after-wake-stop".into(),
                    input: acr_core::commands::PromptInputEnvelope::LiteralPrompt {
                        text: "Fresh user task".into(),
                        attributed_context: Vec::new(),
                    },
                    target: acr_core::domain::DispatchTarget::Seat {
                        seat_id: seat_id.clone(),
                    },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                    btw_mentions: Vec::new(),
                    artifact_mentions: Vec::new(),
                    attachment_ids: Vec::new(),
                },
            )
            .await
            .unwrap();
        let (human_op, _) = store.claim_next_queued_operation().await.unwrap().unwrap();
        assert_eq!(human_op.op_id, admission.ack.operation_id);
        sqlx::query(
            "INSERT INTO harness_sessions (connection_id, seat_id, harness, cli_version, schema_hash, canonical_cwd,
                trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms)
             VALUES (?, ?, 'codex', 'test', 'test', ?, 'user_trusted', ?, ?, ?, 1)",
        )
        .bind(&res.fence.connection_id)
        .bind(&seat_id)
        .bind(&res.cwd)
        .bind(res.fence.daemon_epoch)
        .bind(res.fence.conn_gen)
        .bind(Utc::now().to_rfc3339())
        .execute(store.pool())
        .await
        .unwrap();
        sqlx::query(
            "UPDATE operations SET state = 'accepted', connection_id = ?, conn_gen = ?, harness_turn_id = 'human-H'
             WHERE op_id = ?",
        )
        .bind(&res.fence.connection_id)
        .bind(res.fence.conn_gen)
        .bind(&human_op.op_id)
        .execute(store.pool())
        .await
        .unwrap();
        *live_turn_id.write().await = Some("human-H".into());
        {
            let mut live_map = runtime.live_sessions.write().await;
            live_map.insert(
                seat_id.clone(),
                LiveSessionHandle {
                    session: Arc::clone(&res.session),
                    fence: res.fence.clone(),
                    operation_id: None,
                    target_thread: ThreadScope::Lead,
                    canonical_cwd: res.cwd.clone(),
                    trust_profile: res.seat.trust_profile,
                    active_turn_id: Arc::clone(&live_turn_id),
                    steer_inflight: Arc::new(Mutex::new(())),
                    steer_boundary_tx: None,
                    briefing: res.briefing.clone(),
                    isolate_project_config: res.isolate_project_config,
                    policy_stop: Arc::new(Notify::new()),
                },
            );
        }
        let accepted_op = store.get_operation(&human_op.op_id).await.unwrap();
        runtime
            .update_seat_axes_with_fence(
                &seat_id,
                TransportState::Connected,
                SessionBindingState::Bound,
                Some(res.fence.clone()),
                Some(accepted_op),
                Vec::new(),
                None,
                Vec::new(),
            )
            .await;

        // 3) The delayed UI stop request arrives bound to `wake-W`: MUST reject with Conflict BEFORE pausing or interrupting `human-H`.
        let err = runtime
            .interrupt_seat_turn(
                &acr_core::policy::Principal::Desktop,
                &seat_id,
                ThreadScope::Lead,
                ui_bound_expected_turn_id,
                Some("delayed-wake-stop".into()),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                acr_core::error::CoreError::Rejected {
                    code: acr_core::error::RejectionCode::Conflict,
                    ..
                }
            ),
            "delayed wake stop must be rejected with Conflict, got {err:?}"
        );

        // Verify `human-H` was NOT interrupted and `user_paused` remains false in both SQLite and runtime snapshot.
        let seat_row = store.get_seat(&seat_id).await.unwrap();
        assert!(!seat_row.user_paused, "DB user_paused must remain false");
        let snap_after = runtime.get_snapshot(&seat_id).await.unwrap();
        assert!(!snap_after.user_paused, "runtime user_paused must remain false");
        let stop_req: Option<String> =
            sqlx::query_scalar("SELECT stop_request_id FROM operations WHERE op_id = ?")
                .bind(&human_op.op_id)
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(stop_req, None, "human turn must not be marked cancelling");
        assert_eq!(live_turn_id.read().await.as_deref(), Some("human-H"));

        runtime.live_sessions.write().await.remove(&seat_id);
        runtime.teardown_pinned_resources(res).await;
    }

    #[tokio::test]
    async fn overlapping_approval_only_wake_keeps_its_turn_after_replay() {
        let (daemon, mut res) = parked_fake().await;
        let runtime = daemon.runtime();
        let mut wakes = WakeLedger::default();
        let live = Arc::new(RwLock::new(Some("first".to_string())));
        runtime.register_approval_wake(&res.seat.seat_id, &live, &mut wakes, "second".into()).await;
        assert_eq!(live.read().await.as_deref(), Some("first"));
        runtime.settle_pinned_wake(
            &mut res, &mut None, &mut None, &mut wakes, &live, &ThreadScope::Lead,
            EventOrigin::AutonomousWake, "first", &TurnOutcome::Interrupted,
        ).await;
        assert_eq!(live.read().await.as_deref(), Some("second"));
        assert!(wakes.deferred.is_empty());
        runtime.teardown_pinned_resources(res).await;
    }

    #[tokio::test]
    async fn approval_before_chat_registers_autonomous_wake_id_and_delayed_stop_never_pauses_human_turn(
    ) {
        let (daemon, mut res) = parked_fake().await;
        let seat_id = res.seat.seat_id.clone();
        let runtime = daemon.runtime();
        let store = daemon.store();
        let live_turn_id = Arc::new(RwLock::new(None));
        let (mut wake_chat, mut child_chat) = (None, None);
        let mut wakes = WakeLedger::default();

        sqlx::query(
            "INSERT INTO harness_sessions (connection_id, seat_id, harness, cli_version, schema_hash, canonical_cwd,
                trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms)
             VALUES (?, ?, 'codex', 'test', 'test', ?, 'user_trusted', ?, ?, ?, 1)",
        )
        .bind(&res.fence.connection_id)
        .bind(&seat_id)
        .bind(&res.cwd)
        .bind(res.fence.daemon_epoch)
        .bind(res.fence.conn_gen)
        .bind(Utc::now().to_rfc3339())
        .execute(store.pool())
        .await
        .unwrap();

        runtime
            .update_seat_axes_with_fence(
                &seat_id,
                TransportState::Connected,
                SessionBindingState::Bound,
                Some(res.fence.clone()),
                None,
                Vec::new(),
                None,
                Vec::new(),
            )
            .await;

        // 0) A subagent approval MUST NEVER register or overwrite the lead's autonomous wake ID.
        let child_approval = DriverEvent::ApprovalRequested {
            payload: acr_drivers::ApprovalRequestPayload {
                native_request_id: acr_core::ids::NativeRequestId::Str {
                    value: "child-req-1".into(),
                },
                child_id: Some("sub-agent-1".into()),
                thread_id: Some("sub-thread-1".into()),
                turn_id: Some("child-turn-99".into()),
                item_id: None,
                title: "Child tool".into(),
                canonical_payload: "{}".into(),
                cwd: None,
                risk_class: acr_core::runtime::ApprovalRiskClass::Low,
                offered_choices: Vec::new(),
                plan: None,
                expires_at: None,
            },
        };
        runtime
            .handle_pinned_approval_event(
                &res,
                &live_turn_id,
                &mut wakes,
                FencedDriverEvent {
                    fence: res.fence.clone(),
                    thread_scope: ThreadScope::Child {
                    child_id: "sub-agent-1".into(),
                    native_thread_id: Some("sub-thread-1".into()),
                },
                    origin: EventOrigin::AutonomousWake,
                    emitted_at: Utc::now(),
                    event: child_approval,
                },
            )
            .await;
        assert_eq!(live_turn_id.read().await.as_deref(), None);
        assert_eq!(
            runtime
                .get_snapshot(&seat_id)
                .await
                .unwrap()
                .active_autonomous_turn_id,
            None,
            "subagent approval must never populate lead active_autonomous_turn_id"
        );

        // 1) A lead autonomous wake approval arrives BEFORE any chat delta/snapshot frame.
        let lead_approval = DriverEvent::ApprovalRequested {
            payload: acr_drivers::ApprovalRequestPayload {
                native_request_id: acr_core::ids::NativeRequestId::Str {
                    value: "lead-req-1".into(),
                },
                child_id: None,
                thread_id: None,
                turn_id: Some("wake-appr-W".into()),
                item_id: None,
                title: "Run check".into(),
                canonical_payload: "{\"cmd\":\"git status\"}".into(),
                cwd: None,
                risk_class: acr_core::runtime::ApprovalRiskClass::Medium,
                offered_choices: Vec::new(),
                plan: None,
                expires_at: None,
            },
        };
        runtime
            .handle_pinned_approval_event(
                &res,
                &live_turn_id,
                &mut wakes,
                FencedDriverEvent {
                    fence: res.fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin: EventOrigin::AutonomousWake,
                    emitted_at: Utc::now(),
                    event: lead_approval,
                },
            )
            .await;

        assert_eq!(live_turn_id.read().await.as_deref(), Some("wake-appr-W"));
        let snap_with_appr = runtime.get_snapshot(&seat_id).await.unwrap();
        assert_eq!(
            snap_with_appr.active_autonomous_turn_id.as_deref(),
            Some("wake-appr-W"),
            "lead autonomous approval arriving before chat must register wake turn ID"
        );
        assert_eq!(
            snap_with_appr.derived_animation,
            DerivedAnimationState::AwaitingApproval
        );
        let ui_bound_turn_id = snap_with_appr.active_autonomous_turn_id.clone();

        // 2) The autonomous wake settles and a human turn H takes over before the delayed stop arrives.
        runtime
            .settle_pinned_wake(
                &mut res,
                &mut wake_chat,
                &mut child_chat,
                &mut wakes,
                &live_turn_id,
                &ThreadScope::Lead,
                EventOrigin::AutonomousWake,
                "wake-appr-W",
                &TurnOutcome::Completed,
            )
            .await;
        assert_eq!(
            runtime
                .get_snapshot(&seat_id)
                .await
                .unwrap()
                .active_autonomous_turn_id,
            None
        );

        let admission = store
            .admit_operation(
                &acr_core::policy::Principal::Desktop,
                &acr_core::policy::OperationAdmissionRequest {
                    client_request_id: "human-after-appr-wake".into(),
                    input: acr_core::commands::PromptInputEnvelope::LiteralPrompt {
                        text: "User task H".into(),
                        attributed_context: Vec::new(),
                    },
                    target: acr_core::domain::DispatchTarget::Seat {
                        seat_id: seat_id.clone(),
                    },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                    btw_mentions: Vec::new(),
                    artifact_mentions: Vec::new(),
                    attachment_ids: Vec::new(),
                },
            )
            .await
            .unwrap();
        let (human_op, _) = store.claim_next_queued_operation().await.unwrap().unwrap();
        assert_eq!(human_op.op_id, admission.ack.operation_id);
        sqlx::query(
            "UPDATE operations SET state = 'accepted', connection_id = ?, conn_gen = ?, harness_turn_id = 'human-H'
             WHERE op_id = ?",
        )
        .bind(&res.fence.connection_id)
        .bind(res.fence.conn_gen)
        .bind(&human_op.op_id)
        .execute(store.pool())
        .await
        .unwrap();
        *live_turn_id.write().await = Some("human-H".into());
        {
            let mut live_map = runtime.live_sessions.write().await;
            live_map.insert(
                seat_id.clone(),
                LiveSessionHandle {
                    session: Arc::clone(&res.session),
                    fence: res.fence.clone(),
                    operation_id: None,
                    target_thread: ThreadScope::Lead,
                    canonical_cwd: res.cwd.clone(),
                    trust_profile: res.seat.trust_profile,
                    active_turn_id: Arc::clone(&live_turn_id),
                    steer_inflight: Arc::new(Mutex::new(())),
                    steer_boundary_tx: None,
                    briefing: res.briefing.clone(),
                    isolate_project_config: res.isolate_project_config,
                    policy_stop: Arc::new(Notify::new()),
                },
            );
        }

        // 3) Delayed stop bound to `wake-appr-W` is rejected with Conflict; H is untouched and unpaused.
        let err = runtime
            .interrupt_seat_turn(
                &acr_core::policy::Principal::Desktop,
                &seat_id,
                ThreadScope::Lead,
                ui_bound_turn_id,
                Some("delayed-appr-stop".into()),
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            acr_core::error::CoreError::Rejected {
                code: acr_core::error::RejectionCode::Conflict,
                ..
            }
        ));
        assert!(!store.get_seat(&seat_id).await.unwrap().user_paused);
        assert!(!runtime.get_snapshot(&seat_id).await.unwrap().user_paused);
        let stop_req: Option<String> =
            sqlx::query_scalar("SELECT stop_request_id FROM operations WHERE op_id = ?")
                .bind(&human_op.op_id)
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(stop_req, None);
        assert_eq!(live_turn_id.read().await.as_deref(), Some("human-H"));

        runtime.live_sessions.write().await.remove(&seat_id);
        runtime.teardown_pinned_resources(res).await;
    }

    struct RecordingSession {
        inner: Arc<dyn DriverSession>,
        interrupts: Arc<std::sync::atomic::AtomicUsize>,
        interrupted_turns: Arc<std::sync::Mutex<Vec<Option<String>>>>,
        approval_responses: Arc<std::sync::atomic::AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl DriverSession for RecordingSession {
        fn fence(&self) -> &SessionFence {
            self.inner.fence()
        }

        async fn send_fenced(
            &self,
            expected_fence: &SessionFence,
            request: DriverRequest,
        ) -> acr_drivers::DriverResult<()> {
            match &request {
                DriverRequest::InterruptTurn { turn_id, .. } => {
                    self.interrupts
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    self.interrupted_turns.lock().unwrap().push(turn_id.clone());
                }
                DriverRequest::ResolveApproval { .. }
                | DriverRequest::SubmitUserInput { .. } => {
                    let actual = self.inner.fence();
                    if expected_fence.connection_id != actual.connection_id
                        || expected_fence.seat_id != actual.seat_id
                        || expected_fence.daemon_epoch != actual.daemon_epoch
                        || expected_fence.conn_gen != actual.conn_gen
                    {
                        return Err(acr_drivers::DriverError::FenceMismatch(
                            "fence mismatch".into(),
                        ));
                    }
                    self.approval_responses
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    return Ok(());
                }
                _ => {}
            }
            self.inner.send_fenced(expected_fence, request).await
        }

        async fn kill_process_tree(
            &self,
        ) -> acr_drivers::DriverResult<acr_drivers::ProcessTreeTerminationProof> {
            self.inner.kill_process_tree().await
        }
    }

    #[tokio::test]
    async fn background_subagent_survives_next_prompt_when_lead_approval_arrives_before_chat() {
        exercise_approval_takeover(false).await;
    }

    #[tokio::test]
    async fn last_child_finishing_unblocks_takeover_and_keeps_its_final_snapshot() {
        exercise_approval_takeover(true).await;
    }

    async fn exercise_approval_takeover(child_finishes_first: bool) {
        let (daemon, mut res) = parked_fake().await;
        let interrupts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let approval_responses = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        res.session = Arc::new(RecordingSession {
            inner: Arc::clone(&res.session),
            interrupts: Arc::clone(&interrupts),
            interrupted_turns: Arc::new(std::sync::Mutex::new(Vec::new())),
            approval_responses: Arc::clone(&approval_responses),
        });
        let (seat, fence) = (res.seat.clone(), res.fence.clone());
        let runtime = Arc::clone(daemon.runtime());
        let seat_id = seat.seat_id.as_str();
        daemon
            .store()
            .record_harness_session(
                &fence.connection_id,
                &seat.seat_id,
                seat.harness,
                "1",
                "fixture",
                None,
                &res.cwd,
                seat.trust_profile,
                None,
                fence.conn_gen,
            )
            .await
            .unwrap();
        let (control_tx, control_rx) = mpsc::channel(8);
        let (snapshot_tx, snapshot_rx) = mpsc::channel(1);
        res.channels.control = control_rx;
        res.channels.snapshots = snapshot_rx;
        let event = |thread_scope: ThreadScope, event: DriverEvent| FencedDriverEvent {
            fence: fence.clone(),
            thread_scope,
            origin: EventOrigin::AutonomousWake,
            emitted_at: Utc::now(),
            event,
        };
        let (_shutdown_tx, shutdown_rx) = broadcast::channel(1);
        runtime
            .apply_subagent_event(
                seat_id,
                &SubagentEvent::Spawned {
                    child_id: "task-1".into(),
                    parent_child_id: None,
                    nickname: "Scout".into(),
                    role_label: "scout".into(),
                    native_thread_id: None,
                    address_handle: ChildAddressHandle::ParentRelayOnly {
                        tool_use_id: "toolu_agent".into(),
                    },
                    interaction_tier: SubagentInteractionTier::SteerViaLead,
                    supported_actions: Vec::new(),
                    depth: 1,
                },
            )
            .await;
        runtime
            .park_pinned_session(res, shutdown_rx.resubscribe())
            .await;

        // First event of the lead autonomous wake is an approval request — zero chat frames yet.
        control_tx
            .send(event(
                ThreadScope::Lead,
                DriverEvent::ApprovalRequested {
                    payload: acr_drivers::protocol::ApprovalRequestPayload {
                        plan: None,
                        native_request_id: acr_core::ids::NativeRequestId::Str {
                            value: "lead-ask-before-chat".into(),
                        },
                        child_id: None,
                        thread_id: None,
                        turn_id: Some("wake-appr-1".into()),
                        item_id: None,
                        title: "Approve Claude tool `Bash`".into(),
                        canonical_payload: "{\"cmd\":\"echo hi\"}".into(),
                        cwd: None,
                        risk_class: ApprovalRiskClass::Medium,
                        offered_choices: Vec::new(),
                        expires_at: None,
                    },
                },
            ))
            .await
            .unwrap();

        let mut registered = false;
        for _ in 0..100 {
            if runtime
                .live_sessions
                .read()
                .await
                .get(seat_id)
                .is_some()
            {
                let live_id = runtime.live_sessions.read().await[seat_id]
                    .active_turn_id
                    .read()
                    .await
                    .clone();
                if live_id.as_deref() == Some("wake-appr-1") {
                    registered = true;
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(registered, "approval-only wake must register live_turn_id");

        // A queued user prompt attempts Take while subagent `task-1` runs and `wake-appr-1` is
        // waiting on its approval (no wake_chat). It MUST wait without issuing InterruptTurn.
        let taker = Arc::clone(&runtime);
        let owned_seat = seat.seat_id.clone();
        let mut take =
            tokio::spawn(async move { taker.take_pinned_session(&owned_seat).await });
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(3500), &mut take)
                .await
                .is_err(),
            "Take must wait until approval-only wake settles instead of returning early"
        );
        assert_eq!(
            interrupts.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "Take must not interrupt the session while a background subagent is running"
        );

        if child_finishes_first {
            let scope = ThreadScope::Child { child_id: "task-1".into(), native_thread_id: None };
            snapshot_tx.send(event(scope.clone(), DriverEvent::AssistantSnapshot {
                turn_id: "child-final".into(), item_id: Some("item".into()),
                text: "done".into(), truncated: false,
            })).await.unwrap();
            control_tx.send(event(scope, DriverEvent::Subagent {
                event: SubagentEvent::Completed { child_id: "task-1".into(), summary: None }
            })).await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(1), async {
                while interrupts.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                    tokio::task::yield_now().await;
                }
            }).await.expect("the parked wake is interrupted as soon as its last child retires");
        }

        // A child that has not finished must survive the handoff.
        control_tx
            .send(event(
                ThreadScope::Lead,
                DriverEvent::TurnTerminal {
                    turn_id: "wake-appr-1".into(),
                    outcome: TurnOutcome::Completed,
                },
            ))
            .await
            .unwrap();
        let res = take
            .await
            .unwrap()
            .expect("the live session is handed over after wake settles");
        assert_eq!(
            interrupts.load(std::sync::atomic::Ordering::SeqCst),
            usize::from(child_finishes_first),
        );
        assert_eq!(runtime.has_active_subagents(seat_id).await, !child_finishes_first);
        if child_finishes_first {
            use acr_core::sqlite::chat::{ChatContent, ChatHistoryRequest, ChatTurnStatus};
            let store = daemon.store();
            let page = store.chat_history(&acr_core::policy::Principal::Desktop, ChatHistoryRequest {
                expected_daemon_epoch: store.daemon_epoch(),
                thread_key: Some(format!("child:{seat_id}:task-1")),
                before_seq: None, limit: Some(10),
            }).await.unwrap();
            let last = page.threads.iter().flat_map(|t| &t.entries)
                .find(|entry| entry.turn_id == "child-final").unwrap();
            assert_eq!(last.turn_status, ChatTurnStatus::Completed);
            assert!(matches!(&last.content, ChatContent::Assistant { text, author_label }
                if text == "done" && author_label == "Scout"));
        }
        runtime.teardown_pinned_resources(res).await;
    }

    #[tokio::test]
    async fn lead_approval_cancels_idle_reclaim_past_two_seconds_after_last_background_task_ends()
    {
        // Order A: lead approval arrives before the last background task ends.
        // Order B: last background task ends first (starting the 2s idle_deadline), then lead
        //          approval arrives before the 2s timer fires and must cancel reclaim.
        for approval_before_bg_end in [true, false] {
            let (daemon, mut res) = parked_fake().await;
            let interrupts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let approval_responses = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            res.session = Arc::new(RecordingSession {
                inner: Arc::clone(&res.session),
                interrupts: Arc::clone(&interrupts),
                interrupted_turns: Arc::new(std::sync::Mutex::new(Vec::new())),
                approval_responses: Arc::clone(&approval_responses),
            });
            let (seat, fence) = (res.seat.clone(), res.fence.clone());
            let runtime = Arc::clone(daemon.runtime());
            runtime
                .idle_policy
                .send_replace(Some(std::time::Duration::from_secs(2)));
            let seat_id = seat.seat_id.as_str();
            daemon
                .store()
                .record_harness_session(
                    &fence.connection_id,
                    &seat.seat_id,
                    seat.harness,
                    "1",
                    "fixture",
                    None,
                    &res.cwd,
                    seat.trust_profile,
                    None,
                    fence.conn_gen,
                )
                .await
                .unwrap();
            let (control_tx, control_rx) = mpsc::channel(16);
            res.channels.control = control_rx;
            let event = |event: DriverEvent| FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin: EventOrigin::AutonomousWake,
                emitted_at: Utc::now(),
                event,
            };
            let (_shutdown_tx, shutdown_rx) = broadcast::channel(1);
            runtime
                .apply_background_task_started(
                    seat_id,
                    "bg-1".into(),
                    BackgroundTaskKind::Timer,
                    "Watcher".into(),
                    None,
                    None,
                    Utc::now(),
                )
                .await;
            runtime
                .park_pinned_session(res, shutdown_rx.resubscribe())
                .await;

            let send_approval = || {
                control_tx.send(event(DriverEvent::ApprovalRequested {
                    payload: acr_drivers::protocol::ApprovalRequestPayload {
                        plan: None,
                        native_request_id: acr_core::ids::NativeRequestId::Str {
                            value: "lead-idle-approval".into(),
                        },
                        child_id: None,
                        thread_id: None,
                        turn_id: Some("wake-idle-W".into()),
                        item_id: None,
                        title: "Approve tool after bg end".into(),
                        canonical_payload: "{\"cmd\":\"git status\"}".into(),
                        cwd: None,
                        risk_class: ApprovalRiskClass::Medium,
                        offered_choices: Vec::new(),
                        expires_at: None,
                    },
                }))
            };
            let send_bg_end = || {
                control_tx.send(event(DriverEvent::BackgroundTaskEnded {
                    task_id: "bg-1".into(),
                    status: BackgroundTaskStatus::Completed,
                    detail: None,
                }))
            };

            if approval_before_bg_end {
                send_approval().await.unwrap();
                for _ in 0..100 {
                    if !daemon
                        .store()
                        .list_pending_approvals(Some(seat_id))
                        .await
                        .unwrap()
                        .is_empty()
                    {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                send_bg_end().await.unwrap();
            } else {
                send_bg_end().await.unwrap();
                // Allow the loop to observe BackgroundTaskEnded and arm the 2s idle_deadline.
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                send_approval().await.unwrap();
                for _ in 0..100 {
                    if !daemon
                        .store()
                        .list_pending_approvals(Some(seat_id))
                        .await
                        .unwrap()
                        .is_empty()
                    {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            }

            // Wait past PINNED_IDLE_GRACE (2s): the pinned session MUST remain alive and the
            // pending approval MUST remain answerable.
            tokio::time::sleep(std::time::Duration::from_millis(2400)).await;
            assert!(
                runtime.pinned_sessions.lock().await.contains_key(seat_id),
                "pinned session must survive past 2s idle grace while lead approval is pending (approval_before_bg_end={approval_before_bg_end})"
            );
            let pending = daemon
                .store()
                .list_pending_approvals(Some(seat_id))
                .await
                .unwrap();
            assert_eq!(pending.len(), 1, "approval must still be open past 2s");

            let decision = daemon
                .decide_approval(
                    &acr_core::policy::Principal::Desktop,
                    acr_core::policy::ApprovalDecisionRequest {
                        approval_id: pending[0].approval_id.clone(),
                        seat_id: seat.seat_id.clone(),
                        connection_id: fence.connection_id.clone(),
                        daemon_epoch: fence.daemon_epoch,
                        conn_gen: fence.conn_gen,
                        choice: ApprovalChoice::AllowOnce,
                        resolution: None,
                        note: None,
                        canonical_action_digest: pending[0].canonical_action_digest.clone(),
                        client_request_id: format!("decide-{approval_before_bg_end}"),
                    },
                )
                .await
                .unwrap();
            assert!(
                decision.delivered,
                "approval decision past 2s must deliver cleanly to the live pinned session"
            );
            assert_eq!(
                approval_responses.load(std::sync::atomic::Ordering::SeqCst),
                1
            );

            // Once the wake ends, the session should cleanly reclaim after PINNED_IDLE_GRACE.
            control_tx
                .send(event(DriverEvent::TurnTerminal {
                    turn_id: "wake-idle-W".into(),
                    outcome: TurnOutcome::Completed,
                }))
                .await
                .unwrap();
            let mut reclaimed = false;
            for _ in 0..35 {
                if !runtime.pinned_sessions.lock().await.contains_key(seat_id) {
                    reclaimed = true;
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            assert!(
                reclaimed,
                "pinned session should cleanly reclaim once approval-only wake settles (approval_before_bg_end={approval_before_bg_end})"
            );
        }
    }

    #[tokio::test]
    async fn a_wake_shows_its_task_list_until_it_ends() {
        for faulted in [false, true] {
            check_wake_task_list(faulted).await;
        }
    }

    async fn check_wake_task_list(faulted: bool) {
        let (daemon, mut res) = parked_fake().await;
        let (seat, fence) = (res.seat.clone(), res.fence.clone());
        let runtime = Arc::clone(daemon.runtime());
        let (control_tx, control_rx) = tokio::sync::mpsc::channel(16);
        res.channels.control = control_rx;
        let event = |event| FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::AutonomousWake,
            emitted_at: Utc::now(),
            event,
        };
        let list = |turn: &str| DriverEvent::TaskListUpdated {
            turn_id: turn.into(),
            source_label: "TodoWrite".into(),
            items: vec![acr_core::runtime::TaskListItem {
                content: "Check the build".into(),
                status: acr_core::runtime::TaskListItemStatus::InProgress,
            }],
        };
        let end = |turn: &str| DriverEvent::TurnTerminal {
            turn_id: turn.into(),
            outcome: TurnOutcome::Completed,
        };
        let shown = || async {
            let snapshot = runtime.get_snapshot(&seat.seat_id).await.unwrap();
            snapshot.active_task_list.map(|list| list.turn_id)
        };
        let wait_for = |turn: Option<&'static str>| async move {
            for _ in 0..200 {
                if shown().await.as_deref() == turn {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            panic!("expected the list of {turn:?}, got {:?}", shown().await);
        };
        let (_shutdown_tx, shutdown_rx) = broadcast::channel(1);
        // A running background task keeps the session parked.
        runtime
            .apply_background_task_started(
                &seat.seat_id,
                "bg-list".into(),
                BackgroundTaskKind::Timer,
                "Watcher".into(),
                None,
                None,
                Utc::now(),
            )
            .await;
        runtime.park_pinned_session(res, shutdown_rx).await;

        control_tx.send(event(list("W1"))).await.unwrap();
        wait_for(Some("W1")).await;
        control_tx.send(event(end("W1"))).await.unwrap();
        wait_for(None).await;
        // A late list of the ended wake stays hidden, the next wake's list shows.
        control_tx.send(event(list("W1"))).await.unwrap();
        control_tx.send(event(list("W2"))).await.unwrap();
        wait_for(Some("W2")).await;
        // An overlapping wake's list waits for the open wake to end.
        control_tx.send(event(list("W3"))).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(shown().await.as_deref(), Some("W2"));
        control_tx.send(event(end("W2"))).await.unwrap();
        wait_for(Some("W3")).await;
        // The list alone marks the wake as running, so nothing leaves it behind.
        if faulted {
            drop(control_tx);
            wait_for(None).await;
            return;
        }
        let taker = Arc::clone(&runtime);
        let owned_seat = seat.seat_id.clone();
        let mut take = tokio::spawn(async move { taker.take_pinned_session(&owned_seat).await });
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(120), &mut take)
                .await
                .is_err(),
            "a new prompt waits for the open wake"
        );
        control_tx.send(event(end("W3"))).await.unwrap();
        let res = take.await.unwrap().expect("the session is handed over");
        assert_eq!(shown().await, None);
        runtime.teardown_pinned_resources(res).await;
    }

    #[tokio::test]
    async fn take_waits_for_overlapping_w2_replayed_after_approval_only_w1_settles() {
        let (daemon, mut res) = parked_fake().await;
        let interrupts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let interrupted_turns = Arc::new(std::sync::Mutex::new(Vec::new()));
        let approval_responses = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        res.session = Arc::new(RecordingSession {
            inner: Arc::clone(&res.session),
            interrupts: Arc::clone(&interrupts),
            interrupted_turns: Arc::clone(&interrupted_turns),
            approval_responses: Arc::clone(&approval_responses),
        });
        let (seat, fence) = (res.seat.clone(), res.fence.clone());
        let runtime = Arc::clone(daemon.runtime());
        let seat_id = seat.seat_id.as_str();
        daemon
            .store()
            .record_harness_session(
                &fence.connection_id,
                &seat.seat_id,
                seat.harness,
                "1",
                "fixture",
                None,
                &res.cwd,
                seat.trust_profile,
                None,
                fence.conn_gen,
            )
            .await
            .unwrap();
        let (control_tx, control_rx) = mpsc::channel(16);
        let (delta_tx, delta_rx) = mpsc::channel(16);
        res.channels.control = control_rx;
        res.channels.deltas = delta_rx;
        let event = |event: DriverEvent| FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::AutonomousWake,
            emitted_at: Utc::now(),
            event,
        };
        let (_shutdown_tx, shutdown_rx) = broadcast::channel(1);
        runtime
            .apply_background_task_started(
                seat_id,
                "bg-overlap".into(),
                BackgroundTaskKind::Timer,
                "Watcher".into(),
                None,
                None,
                Utc::now(),
            )
            .await;
        // No running subagents: Take enters the interrupt-and-settle branch.
        runtime
            .park_pinned_session(res, shutdown_rx.resubscribe())
            .await;

        // 1) W1 opens via lead approval only (no chat frames).
        control_tx
            .send(event(DriverEvent::ApprovalRequested {
                payload: acr_drivers::protocol::ApprovalRequestPayload {
                    plan: None,
                    native_request_id: acr_core::ids::NativeRequestId::Str {
                        value: "w1-approval".into(),
                    },
                    child_id: None,
                    thread_id: None,
                    turn_id: Some("W1".into()),
                    item_id: None,
                    title: "Approve W1".into(),
                    canonical_payload: "{}".into(),
                    cwd: None,
                    risk_class: ApprovalRiskClass::Low,
                    offered_choices: Vec::new(),
                    expires_at: None,
                },
            }))
            .await
            .unwrap();
        let mut w1_live = false;
        for _ in 0..100 {
            if let Some(live) = runtime.live_sessions.read().await.get(seat_id) {
                if live.active_turn_id.read().await.as_deref() == Some("W1") {
                    w1_live = true;
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(w1_live, "W1 approval-only wake must register live_turn_id");

        // 2) Take starts and interrupts W1.
        let taker = Arc::clone(&runtime);
        let owned_seat = seat.seat_id.clone();
        let mut take =
            tokio::spawn(async move { taker.take_pinned_session(&owned_seat).await });
        for _ in 0..100 {
            if interrupts.load(std::sync::atomic::Ordering::SeqCst) >= 1 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(
            interrupted_turns.lock().unwrap().as_slice(),
            &[Some("W1".to_string())]
        );

        let previous_awake = runtime.last_awake_at.read().await.get(seat_id).copied();
        // A child terminal (LiveTurn, as emitted by Codex) is not the lead's terminal.
        let mut child_done = event(DriverEvent::TurnTerminal {
            turn_id: "child-turn".into(),
            outcome: TurnOutcome::Completed,
        });
        child_done.thread_scope = ThreadScope::Child {
            child_id: "child".into(),
            native_thread_id: None,
        };
        child_done.origin = EventOrigin::LiveTurn;
        control_tx.send(child_done).await.unwrap();

        // 3) A stale terminal for an earlier outputless wake W0 arrives while W1 is still open:
        //    Take MUST stay waiting and MUST NOT re-interrupt W1.
        control_tx
            .send(event(DriverEvent::TurnTerminal {
                turn_id: "W0".into(),
                outcome: TurnOutcome::Completed,
            }))
            .await
            .unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(120), &mut take)
                .await
                .is_err(),
            "stale W0 terminal must not prematurely hand off while W1 is active"
        );
        assert_eq!(
            interrupted_turns.lock().unwrap().as_slice(),
            &[Some("W1".to_string())],
            "stale W0 terminal must not trigger a duplicate interrupt for W1"
        );

        // 4) W2's first chat delta is queued BEFORE W1's TurnTerminal, then W1 settles.
        delta_tx
            .send(event(DriverEvent::AssistantDelta {
                turn_id: "W2".into(),
                child_id: None,
                item_id: Some("item-w2".into()),
                text_delta: "overlapping W2 output".into(),
            }))
            .await
            .unwrap();
        control_tx
            .send(event(DriverEvent::TurnTerminal {
                turn_id: "W1".into(),
                outcome: TurnOutcome::Interrupted,
            }))
            .await
            .unwrap();

        // After W1 settles, W2 is opened via replay, so Take MUST still not return and must
        // interrupt the newly opened W2.
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(250), &mut take)
                .await
                .is_err(),
            "Take must remain waiting after W1 settles because W2 opened via replay"
        );
        assert_eq!(
            interrupted_turns.lock().unwrap().as_slice(),
            &[Some("W1".to_string()), Some("W2".to_string())],
            "Take must interrupt newly opened W2 once W1 settles"
        );
        assert_eq!(
            runtime.live_sessions.read().await[seat_id]
                .active_turn_id
                .read()
                .await
                .as_deref(),
            Some("W2")
        );

        // 5) Once W2 settles, Take completes cleanly and W2's chat was persisted rather than dropped.
        control_tx
            .send(event(DriverEvent::TurnTerminal {
                turn_id: "W2".into(),
                outcome: TurnOutcome::Interrupted,
            }))
            .await
            .unwrap();
        let res = tokio::time::timeout(std::time::Duration::from_secs(1), take)
            .await
            .expect("Take should hand off promptly once W2 settles")
            .unwrap()
            .expect("live session handed over cleanly");
        assert_eq!(
            runtime.last_awake_at.read().await.get(seat_id).copied(),
            previous_awake,
            "the seat does not become idle between overlapping wakes and the next prompt"
        );

        let store = daemon.store();
        let page = store
            .chat_history(
                &acr_core::policy::Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some(seat.seat_id.clone()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let w2_entries: Vec<_> = page
            .threads
            .iter()
            .flat_map(|t| t.entries.iter())
            .filter(|e| e.turn_id == "W2")
            .collect();
        assert_eq!(
            w2_entries.len(),
            1,
            "W2 chat capture must be settled and saved rather than dropped: {w2_entries:?}"
        );
        runtime.teardown_pinned_resources(res).await;
    }

    #[tokio::test]
    async fn take_tears_down_cleanly_within_deadline_when_replayed_w2_never_settles() {
        let (daemon, mut res) = parked_fake().await;
        let interrupts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let interrupted_turns = Arc::new(std::sync::Mutex::new(Vec::new()));
        let approval_responses = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        res.session = Arc::new(RecordingSession {
            inner: Arc::clone(&res.session),
            interrupts: Arc::clone(&interrupts),
            interrupted_turns: Arc::clone(&interrupted_turns),
            approval_responses: Arc::clone(&approval_responses),
        });
        let (seat, fence) = (res.seat.clone(), res.fence.clone());
        let runtime = Arc::clone(daemon.runtime());
        let seat_id = seat.seat_id.as_str();
        daemon
            .store()
            .record_harness_session(
                &fence.connection_id,
                &seat.seat_id,
                seat.harness,
                "1",
                "fixture",
                None,
                &res.cwd,
                seat.trust_profile,
                None,
                fence.conn_gen,
            )
            .await
            .unwrap();
        let (control_tx, control_rx) = mpsc::channel(16);
        let (delta_tx, delta_rx) = mpsc::channel(16);
        res.channels.control = control_rx;
        res.channels.deltas = delta_rx;
        let event = |event: DriverEvent| FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::AutonomousWake,
            emitted_at: Utc::now(),
            event,
        };
        let (_shutdown_tx, shutdown_rx) = broadcast::channel(1);
        runtime
            .apply_background_task_started(
                seat_id,
                "bg-timeout".into(),
                BackgroundTaskKind::Timer,
                "Watcher".into(),
                None,
                None,
                Utc::now(),
            )
            .await;
        runtime
            .park_pinned_session(res, shutdown_rx.resubscribe())
            .await;

        control_tx
            .send(event(DriverEvent::ApprovalRequested {
                payload: acr_drivers::protocol::ApprovalRequestPayload {
                    plan: None,
                    native_request_id: acr_core::ids::NativeRequestId::Str {
                        value: "w1-timeout-appr".into(),
                    },
                    child_id: None,
                    thread_id: None,
                    turn_id: Some("W1".into()),
                    item_id: None,
                    title: "Approve W1".into(),
                    canonical_payload: "{}".into(),
                    cwd: None,
                    risk_class: ApprovalRiskClass::Low,
                    offered_choices: Vec::new(),
                    expires_at: None,
                },
            }))
            .await
            .unwrap();
        for _ in 0..100 {
            if let Some(live) = runtime.live_sessions.read().await.get(seat_id) {
                if live.active_turn_id.read().await.as_deref() == Some("W1") {
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }

        let taker = Arc::clone(&runtime);
        let owned_seat = seat.seat_id.clone();
        let take = tokio::spawn(async move { taker.take_pinned_session(&owned_seat).await });
        for _ in 0..100 {
            if interrupts.load(std::sync::atomic::Ordering::SeqCst) >= 1 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }

        delta_tx
            .send(event(DriverEvent::AssistantDelta {
                turn_id: "W2".into(),
                child_id: None,
                item_id: Some("item-w2-hung".into()),
                text_delta: "hung W2".into(),
            }))
            .await
            .unwrap();
        control_tx
            .send(event(DriverEvent::TurnTerminal {
                turn_id: "W1".into(),
                outcome: TurnOutcome::Interrupted,
            }))
            .await
            .unwrap();

        // Never send TurnTerminal("W2"): bounded 3s settle_deadline must fail-safe into full
        // teardown and return None rather than handing over a busy session or leaking wake_chat.
        let handoff = tokio::time::timeout(std::time::Duration::from_secs(5), take)
            .await
            .expect("Take must terminate within bounded settle deadline")
            .unwrap();
        assert!(
            handoff.is_none(),
            "Take must return None after full teardown when W2 never settles"
        );
        assert!(
            !runtime.pinned_sessions.lock().await.contains_key(seat_id),
            "pinned session must be removed on failed takeover"
        );
        assert!(
            !runtime.live_sessions.read().await.contains_key(seat_id),
            "live session must be torn down on failed takeover"
        );
        let store = daemon.store();
        let page = store
            .chat_history(
                &acr_core::policy::Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some(seat.seat_id.clone()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let w2_entries: Vec<_> = page
            .threads
            .iter()
            .flat_map(|t| t.entries.iter())
            .filter(|e| e.turn_id == "W2")
            .collect();
        assert_eq!(w2_entries.len(), 1, "W2 chat must be finalized cleanly on teardown");
        assert_eq!(
            w2_entries[0].turn_status,
            acr_core::sqlite::chat::ChatTurnStatus::Indeterminate
        );
    }

    struct HangingInterruptSession {
        inner: Arc<dyn DriverSession>,
        hang_turn: String,
        interrupted_turns: Arc<std::sync::Mutex<Vec<Option<String>>>>,
        kills: Arc<std::sync::atomic::AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl DriverSession for HangingInterruptSession {
        fn fence(&self) -> &SessionFence {
            self.inner.fence()
        }

        async fn send_fenced(
            &self,
            expected_fence: &SessionFence,
            request: DriverRequest,
        ) -> acr_drivers::DriverResult<()> {
            if let DriverRequest::InterruptTurn { turn_id, .. } = &request {
                self.interrupted_turns.lock().unwrap().push(turn_id.clone());
                if turn_id.as_deref() == Some(self.hang_turn.as_str()) {
                    std::future::pending::<()>().await;
                }
            }
            self.inner.send_fenced(expected_fence, request).await
        }

        async fn kill_process_tree(
            &self,
        ) -> acr_drivers::DriverResult<acr_drivers::ProcessTreeTerminationProof> {
            self.kills.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.inner.kill_process_tree().await
        }
    }

    #[tokio::test]
    async fn take_enforces_single_deadline_when_w1_interrupt_send_fenced_hangs() {
        let (daemon, mut res) = parked_fake().await;
        let interrupted_turns = Arc::new(std::sync::Mutex::new(Vec::new()));
        let kills = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        res.session = Arc::new(HangingInterruptSession {
            inner: Arc::clone(&res.session),
            hang_turn: "W1".into(),
            interrupted_turns: Arc::clone(&interrupted_turns),
            kills: Arc::clone(&kills),
        });
        let (seat, fence) = (res.seat.clone(), res.fence.clone());
        let runtime = Arc::clone(daemon.runtime());
        let seat_id = seat.seat_id.as_str();
        daemon
            .store()
            .record_harness_session(
                &fence.connection_id,
                &seat.seat_id,
                seat.harness,
                "1",
                "fixture",
                None,
                &res.cwd,
                seat.trust_profile,
                None,
                fence.conn_gen,
            )
            .await
            .unwrap();
        let (control_tx, control_rx) = mpsc::channel(16);
        res.channels.control = control_rx;
        let event = |event: DriverEvent| FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::AutonomousWake,
            emitted_at: Utc::now(),
            event,
        };
        let (_shutdown_tx, shutdown_rx) = broadcast::channel(1);
        runtime
            .apply_background_task_started(
                seat_id,
                "bg-hang-w1".into(),
                BackgroundTaskKind::Timer,
                "Watcher".into(),
                None,
                None,
                Utc::now(),
            )
            .await;
        runtime
            .park_pinned_session(res, shutdown_rx.resubscribe())
            .await;

        control_tx
            .send(event(DriverEvent::ApprovalRequested {
                payload: acr_drivers::protocol::ApprovalRequestPayload {
                    plan: None,
                    native_request_id: acr_core::ids::NativeRequestId::Str {
                        value: "w1-hang-appr".into(),
                    },
                    child_id: None,
                    thread_id: None,
                    turn_id: Some("W1".into()),
                    item_id: None,
                    title: "Approve W1".into(),
                    canonical_payload: "{}".into(),
                    cwd: None,
                    risk_class: ApprovalRiskClass::Low,
                    offered_choices: Vec::new(),
                    expires_at: None,
                },
            }))
            .await
            .unwrap();
        for _ in 0..100 {
            if let Some(live) = runtime.live_sessions.read().await.get(seat_id) {
                if live.active_turn_id.read().await.as_deref() == Some("W1") {
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }

        let started = tokio::time::Instant::now();
        let handoff = tokio::time::timeout(
            std::time::Duration::from_secs(6),
            runtime.take_pinned_session(seat_id),
        )
        .await
        .expect("Take must not hang waiting on W1 InterruptTurn send_fenced");
        let elapsed = started.elapsed();

        assert!(handoff.is_none(), "hung W1 interrupt must tear down and return None");
        assert!(
            elapsed >= std::time::Duration::from_millis(2800)
                && elapsed < std::time::Duration::from_millis(5000),
            "Take should fail-safe at the single 3s deadline, elapsed={elapsed:?}"
        );
        assert_eq!(
            interrupted_turns.lock().unwrap().as_slice(),
            &[Some("W1".to_string())]
        );
        assert_eq!(
            kills.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "full process-tree teardown must still complete after interrupt timeout"
        );
        assert!(!runtime.pinned_sessions.lock().await.contains_key(seat_id));
        assert!(!runtime.live_sessions.read().await.contains_key(seat_id));
        assert!(
            daemon
                .store()
                .list_pending_approvals(Some(seat_id))
                .await
                .unwrap()
                .is_empty(),
            "teardown must expire pending approvals on the killed connection"
        );
    }

    #[tokio::test]
    async fn take_enforces_same_deadline_when_w2_interrupt_send_fenced_hangs_and_saves_w2_indeterminate(
    ) {
        let (daemon, mut res) = parked_fake().await;
        let interrupted_turns = Arc::new(std::sync::Mutex::new(Vec::new()));
        let kills = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        res.session = Arc::new(HangingInterruptSession {
            inner: Arc::clone(&res.session),
            hang_turn: "W2".into(),
            interrupted_turns: Arc::clone(&interrupted_turns),
            kills: Arc::clone(&kills),
        });
        let (seat, fence) = (res.seat.clone(), res.fence.clone());
        let runtime = Arc::clone(daemon.runtime());
        let seat_id = seat.seat_id.as_str();
        daemon
            .store()
            .record_harness_session(
                &fence.connection_id,
                &seat.seat_id,
                seat.harness,
                "1",
                "fixture",
                None,
                &res.cwd,
                seat.trust_profile,
                None,
                fence.conn_gen,
            )
            .await
            .unwrap();
        let (control_tx, control_rx) = mpsc::channel(16);
        let (delta_tx, delta_rx) = mpsc::channel(16);
        res.channels.control = control_rx;
        res.channels.deltas = delta_rx;
        let event = |event: DriverEvent| FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::AutonomousWake,
            emitted_at: Utc::now(),
            event,
        };
        let (_shutdown_tx, shutdown_rx) = broadcast::channel(1);
        runtime
            .apply_background_task_started(
                seat_id,
                "bg-hang-w2".into(),
                BackgroundTaskKind::Timer,
                "Watcher".into(),
                None,
                None,
                Utc::now(),
            )
            .await;
        runtime
            .park_pinned_session(res, shutdown_rx.resubscribe())
            .await;

        control_tx
            .send(event(DriverEvent::ApprovalRequested {
                payload: acr_drivers::protocol::ApprovalRequestPayload {
                    plan: None,
                    native_request_id: acr_core::ids::NativeRequestId::Str {
                        value: "w1-then-w2-hang".into(),
                    },
                    child_id: None,
                    thread_id: None,
                    turn_id: Some("W1".into()),
                    item_id: None,
                    title: "Approve W1".into(),
                    canonical_payload: "{}".into(),
                    cwd: None,
                    risk_class: ApprovalRiskClass::Low,
                    offered_choices: Vec::new(),
                    expires_at: None,
                },
            }))
            .await
            .unwrap();
        for _ in 0..100 {
            if let Some(live) = runtime.live_sessions.read().await.get(seat_id) {
                if live.active_turn_id.read().await.as_deref() == Some("W1") {
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }

        let started = tokio::time::Instant::now();
        let taker = Arc::clone(&runtime);
        let owned_seat = seat.seat_id.clone();
        let take = tokio::spawn(async move { taker.take_pinned_session(&owned_seat).await });
        for _ in 0..100 {
            if !interrupted_turns.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }

        // Spend 600ms before W1 settles and W2 opens whose InterruptTurn hangs forever:
        // W2 must share the SAME 3s absolute deadline from Take start (total ~3.0s, not 3.6s+).
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        delta_tx
            .send(event(DriverEvent::AssistantDelta {
                turn_id: "W2".into(),
                child_id: None,
                item_id: Some("item-w2-hang-rpc".into()),
                text_delta: "partial W2 before hung interrupt".into(),
            }))
            .await
            .unwrap();
        control_tx
            .send(event(DriverEvent::TurnTerminal {
                turn_id: "W1".into(),
                outcome: TurnOutcome::Interrupted,
            }))
            .await
            .unwrap();

        let handoff = tokio::time::timeout(std::time::Duration::from_secs(6), take)
            .await
            .expect("Take must terminate at the shared 3s deadline when W2 InterruptTurn hangs")
            .unwrap();
        let elapsed = started.elapsed();

        assert!(handoff.is_none(), "hung W2 interrupt must not hand over busy session");
        assert!(
            elapsed >= std::time::Duration::from_millis(2800)
                && elapsed < std::time::Duration::from_millis(4500),
            "W2 interrupt hang must respect the original 3s absolute deadline, elapsed={elapsed:?}"
        );
        assert_eq!(
            interrupted_turns.lock().unwrap().as_slice(),
            &[Some("W1".to_string()), Some("W2".to_string())]
        );
        assert_eq!(
            kills.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "full process-tree teardown must complete after W2 interrupt timeout"
        );
        assert!(!runtime.pinned_sessions.lock().await.contains_key(seat_id));
        assert!(!runtime.live_sessions.read().await.contains_key(seat_id));

        let store = daemon.store();
        let page = store
            .chat_history(
                &acr_core::policy::Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: store.daemon_epoch(),
                    thread_key: Some(seat.seat_id.clone()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        let w2_entries: Vec<_> = page
            .threads
            .iter()
            .flat_map(|t| t.entries.iter())
            .filter(|e| e.turn_id == "W2")
            .collect();
        assert_eq!(w2_entries.len(), 1, "W2 chat must be persisted on teardown");
        assert_eq!(
            w2_entries[0].turn_status,
            acr_core::sqlite::chat::ChatTurnStatus::Indeterminate
        );
        assert!(matches!(
            &w2_entries[0].content,
            acr_core::sqlite::chat::ChatContent::Assistant { text, .. }
                if text == "partial W2 before hung interrupt"
        ));
    }
}
