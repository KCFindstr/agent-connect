use super::*;
use acr_core::runtime::{BackgroundTaskKind, BackgroundTaskStatus, BackgroundTaskSummary};
use tokio::sync::{mpsc, oneshot};

const MAX_BACKGROUND_TASKS_PER_SEAT: usize = 32;
/// Brief grace period after the last background task finishes so any final autonomous wake
/// message flushes cleanly before reaping the idle CLI process.
const PINNED_IDLE_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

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
}

pub(super) enum PinnedCommand {
    Take(oneshot::Sender<Option<PinnedSessionResources>>),
    Stop(oneshot::Sender<()>),
}

pub(super) struct PinnedSessionHandle {
    pub cmd_tx: mpsc::Sender<PinnedCommand>,
}

impl RuntimeManager {
    pub(super) async fn apply_background_task_started(
        &self,
        seat_id: &str,
        task_id: String,
        kind: BackgroundTaskKind,
        title: String,
        detail: Option<String>,
        schedule: Option<String>,
        emitted_at: chrono::DateTime<Utc>,
    ) {
        let tasks = {
            let mut snapshots = self.seats.write().await;
            let Some(runtime) = snapshots.get_mut(seat_id) else {
                return;
            };
            let initial_status = match kind {
                BackgroundTaskKind::Timer | BackgroundTaskKind::Schedule => {
                    BackgroundTaskStatus::Waiting
                }
                _ => BackgroundTaskStatus::Running,
            };
            if let Some(existing) = runtime
                .background_tasks
                .iter_mut()
                .find(|t| t.task_id == task_id)
            {
                existing.kind = kind;
                existing.title = title;
                existing.detail = detail;
                existing.schedule = schedule;
                existing.status = initial_status;
                existing.updated_at = emitted_at;
            } else {
                if runtime.background_tasks.len() >= MAX_BACKGROUND_TASKS_PER_SEAT {
                    // Evict oldest inactive entry first, else oldest entry.
                    if let Some(pos) = runtime
                        .background_tasks
                        .iter()
                        .position(|t| !t.status.is_active())
                    {
                        runtime.background_tasks.remove(pos);
                    } else {
                        runtime.background_tasks.remove(0);
                    }
                }
                runtime.background_tasks.push(BackgroundTaskSummary {
                    task_id,
                    kind,
                    title,
                    detail,
                    schedule,
                    status: initial_status,
                    started_at: emitted_at,
                    updated_at: emitted_at,
                });
            }
            runtime.background_tasks.clone()
        };
        let _ = self.events_tx.send(DaemonEvent::SeatBackgroundTasksUpdated {
            seat_id: seat_id.to_owned(),
            tasks,
        });
    }

    pub(super) async fn apply_background_task_updated(
        &self,
        seat_id: &str,
        task_id: &str,
        title: Option<String>,
        detail: Option<String>,
        status: BackgroundTaskStatus,
        emitted_at: chrono::DateTime<Utc>,
    ) {
        let tasks = {
            let mut snapshots = self.seats.write().await;
            let Some(runtime) = snapshots.get_mut(seat_id) else {
                return;
            };
            let Some(existing) = runtime
                .background_tasks
                .iter_mut()
                .find(|t| t.task_id == task_id)
            else {
                return;
            };
            if let Some(title) = title {
                existing.title = title;
            }
            if detail.is_some() {
                existing.detail = detail;
            }
            existing.status = status;
            existing.updated_at = emitted_at;
            runtime.background_tasks.clone()
        };
        let _ = self.events_tx.send(DaemonEvent::SeatBackgroundTasksUpdated {
            seat_id: seat_id.to_owned(),
            tasks,
        });
    }

    pub(super) async fn apply_background_task_ended(
        &self,
        seat_id: &str,
        task_id: &str,
        status: BackgroundTaskStatus,
        detail: Option<String>,
        emitted_at: chrono::DateTime<Utc>,
    ) {
        let tasks = {
            let mut snapshots = self.seats.write().await;
            let Some(runtime) = snapshots.get_mut(seat_id) else {
                return;
            };
            let Some(existing) = runtime
                .background_tasks
                .iter_mut()
                .find(|t| t.task_id == task_id)
            else {
                return;
            };
            existing.status = status;
            if detail.is_some() {
                existing.detail = detail;
            }
            existing.updated_at = emitted_at;
            // Remove ended items once no active tasks remain or keep briefly while others run.
            if !runtime.background_tasks.iter().any(|t| t.status.is_active()) {
                runtime.background_tasks.clear();
            } else {
                runtime.background_tasks.retain(|t| t.status.is_active());
            }
            runtime.background_tasks.clone()
        };
        let _ = self.events_tx.send(DaemonEvent::SeatBackgroundTasksUpdated {
            seat_id: seat_id.to_owned(),
            tasks,
        });
    }

    pub(super) async fn clear_background_tasks(&self, seat_id: &str) {
        let had_any = {
            let mut snapshots = self.seats.write().await;
            snapshots.get_mut(seat_id).is_some_and(|runtime| {
                let non_empty = !runtime.background_tasks.is_empty();
                runtime.background_tasks.clear();
                non_empty
            })
        };
        if had_any {
            let _ = self.events_tx.send(DaemonEvent::SeatBackgroundTasksUpdated {
                seat_id: seat_id.to_owned(),
                tasks: Vec::new(),
            });
        }
    }

    pub(super) async fn has_active_background_tasks(&self, seat_id: &str) -> bool {
        self.seats
            .read()
            .await
            .get(seat_id)
            .is_some_and(|r| r.background_tasks.iter().any(|t| t.status.is_active()))
    }

    /// Takes ownership of a parked pinned session for `seat_id` so the next turn reuses the live
    /// CLI process (preserving in-process timers, schedules, and background commands).
    pub(super) async fn take_pinned_session(&self, seat_id: &str) -> Option<PinnedSessionResources> {
        let handle = self.pinned_sessions.lock().await.remove(seat_id)?;
        let (tx, rx) = oneshot::channel();
        if handle.cmd_tx.send(PinnedCommand::Take(tx)).await.is_err() {
            return None;
        }
        rx.await.ok().flatten()
    }

    /// Stops and reaps any parked pinned session for `seat_id` and clears its background tasks.
    pub async fn stop_pinned_session(&self, seat_id: &str) {
        let handle = self.pinned_sessions.lock().await.remove(seat_id);
        if let Some(handle) = handle {
            let (tx, rx) = oneshot::channel();
            if handle.cmd_tx.send(PinnedCommand::Stop(tx)).await.is_ok() {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), rx).await;
            }
        }
        self.clear_background_tasks(seat_id).await;
    }

    /// Gracefully stops and reaps every parked pinned session (used on daemon shutdown).
    pub async fn shutdown_all_pinned_sessions(&self) {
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

    pub(super) async fn teardown_pinned_resources(&self, res: PinnedSessionResources) {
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
        if let Ok(term_proof) = res.session.kill_process_tree().await {
            if res.leased_worktree && term_proof.verified_dead {
                let fence_ok = term_proof.connection_id == res.fence.connection_id
                    && term_proof
                        .fence
                        .as_ref()
                        .map(|f| {
                            f.conn_gen == res.fence.conn_gen
                                && f.daemon_epoch == res.fence.daemon_epoch
                        })
                        .unwrap_or(true);
                if fence_ok {
                    if let Some(real_tree_id) = term_proof.process_tree_id.as_deref() {
                        if let Ok(sealed) = VerifiedProcessTreeDeath::from_verified_reap(
                            res.fence.connection_id.clone(),
                            res.fence.conn_gen,
                            real_tree_id,
                            OsReapMechanism::DriverSessionReap,
                        ) {
                            let _ = self.store.release_worktree_lease(&seat_id, &sealed).await;
                        }
                    }
                }
            }
        }
        let _ = self
            .store
            .expire_approvals_for_connection(&res.fence.connection_id)
            .await;
        let _ = self
            .store
            .close_harness_session(&res.fence.connection_id)
            .await;
        cleanup_temp_mcp_config(res.mcp_config_path.as_deref());
        cleanup_temp_world_skill_dir(res.world_skill_dir.as_deref());
        self.clear_background_tasks(&seat_id).await;
        self.last_awake_at
            .write()
            .await
            .insert(seat_id.clone(), Utc::now());
        self.update_seat_axes_with_fence(
            &seat_id,
            TransportState::Stopped,
            SessionBindingState::Unbound,
            Some(res.fence),
            None,
            Vec::new(),
            None,
            Vec::new(),
        )
        .await;
        self.notify_dispatch();
    }

    pub(super) async fn park_pinned_session(
        self: &Arc<Self>,
        res: PinnedSessionResources,
        shutdown_rx: broadcast::Receiver<()>,
    ) {
        let seat_id = res.seat.seat_id.clone();
        // Ensure no stale pinned session exists for the same seat.
        self.stop_pinned_session(&seat_id).await;
        let (cmd_tx, cmd_rx) = mpsc::channel(4);
        self.pinned_sessions
            .lock()
            .await
            .insert(seat_id.clone(), PinnedSessionHandle { cmd_tx });
        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            mgr.run_pinned_session_loop(res, cmd_rx, shutdown_rx).await;
        });
    }

    async fn run_pinned_session_loop(
        self: Arc<Self>,
        mut res: PinnedSessionResources,
        mut cmd_rx: mpsc::Receiver<PinnedCommand>,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) {
        let seat_id = res.seat.seat_id.clone();
        let live_turn_id = Arc::new(RwLock::new(None));
        let policy_stop = Arc::new(Notify::new());
        self.live_sessions.write().await.insert(
            seat_id.clone(),
            LiveSessionHandle {
                session: Arc::clone(&res.session),
                fence: res.fence.clone(),
                active_turn_id: Arc::clone(&live_turn_id),
                steer_inflight: Arc::new(Mutex::new(())),
                briefing: res.briefing.clone(),
                isolate_project_config: res.isolate_project_config,
                policy_stop: Arc::clone(&policy_stop),
            },
        );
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
        let mut idle_deadline: Option<tokio::time::Instant> =
            if self.has_active_background_tasks(&seat_id).await {
                None
            } else {
                Some(tokio::time::Instant::now() + PINNED_IDLE_GRACE)
            };
        let mut deltas_open = true;
        let mut snapshots_open = true;
        let mut stop_reply: Option<oneshot::Sender<()>> = None;

        loop {
            let sleep_fut = async {
                if let Some(deadline) = idle_deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            tokio::select! {
                cmd = cmd_rx.recv() => {
                    match cmd {
                        Some(PinnedCommand::Take(reply)) => {
                            if let Some((wake_id, chat)) = wake_chat.take() {
                                chat.finish(
                                    acr_core::sqlite::chat::ChatTurnStatus::Completed,
                                    Some(&wake_id),
                                ).await;
                            }
                            let _ = reply.send(Some(res));
                            return;
                        }
                        Some(PinnedCommand::Stop(done)) => {
                            stop_reply = Some(done);
                            break;
                        }
                        None => break,
                    }
                }
                _ = shutdown_rx.recv() => break,
                _ = policy_stop.notified() => break,
                _ = sleep_fut, if idle_deadline.is_some() => break,
                _ = wait_for_channel_fault(&mut res.channels.fault) => break,
                delta = res.channels.deltas.recv(), if deltas_open => {
                    match delta {
                        Some(ev) => {
                            self.ingest_pinned_wake_chat(&res, &mut wake_chat, ev).await;
                        }
                        None => deltas_open = false,
                    }
                }
                snap = res.channels.snapshots.recv(), if snapshots_open => {
                    match snap {
                        Some(ev) => {
                            self.ingest_pinned_wake_chat(&res, &mut wake_chat, ev).await;
                        }
                        None => snapshots_open = false,
                    }
                }
                control = res.channels.control.recv() => {
                    let Some(envelope) = control else {
                        break;
                    };
                    if envelope.fence.daemon_epoch != res.fence.daemon_epoch
                        || envelope.fence.seat_id != res.fence.seat_id
                        || envelope.fence.connection_id != res.fence.connection_id
                        || envelope.fence.conn_gen != res.fence.conn_gen
                    {
                        continue;
                    }
                    match envelope.event {
                        DriverEvent::BackgroundTaskStarted {
                            task_id,
                            task_kind,
                            title,
                            detail,
                            schedule,
                        } => {
                            self.apply_background_task_started(
                                &seat_id,
                                task_id,
                                task_kind,
                                title,
                                detail,
                                schedule,
                                envelope.emitted_at,
                            )
                            .await;
                            idle_deadline = None;
                        }
                        DriverEvent::BackgroundTaskUpdated {
                            task_id,
                            title,
                            detail,
                            status,
                        } => {
                            self.apply_background_task_updated(
                                &seat_id,
                                &task_id,
                                title,
                                detail,
                                status,
                                envelope.emitted_at,
                            )
                            .await;
                        }
                        DriverEvent::BackgroundTaskEnded {
                            task_id,
                            status,
                            detail,
                        } => {
                            self.apply_background_task_ended(
                                &seat_id,
                                &task_id,
                                status,
                                detail,
                                envelope.emitted_at,
                            )
                            .await;
                            if !self.has_active_background_tasks(&seat_id).await
                                && wake_chat.is_none()
                            {
                                idle_deadline =
                                    Some(tokio::time::Instant::now() + PINNED_IDLE_GRACE);
                            }
                        }
                        DriverEvent::TurnTerminal { turn_id, outcome } => {
                            if let Some((wake_id, mut chat)) = wake_chat.take() {
                                chat.settle_turn(
                                    &envelope.thread_scope,
                                    envelope.origin,
                                    &turn_id,
                                    &outcome,
                                );
                                chat.finish(
                                    match outcome {
                                        TurnOutcome::Completed => {
                                            acr_core::sqlite::chat::ChatTurnStatus::Completed
                                        }
                                        TurnOutcome::Interrupted | TurnOutcome::Cancelled => {
                                            acr_core::sqlite::chat::ChatTurnStatus::Interrupted
                                        }
                                        TurnOutcome::Failed { .. } => {
                                            acr_core::sqlite::chat::ChatTurnStatus::Failed
                                        }
                                    },
                                    Some(&wake_id),
                                )
                                .await;
                            }
                            *live_turn_id.write().await = None;
                            self.last_awake_at
                                .write()
                                .await
                                .insert(seat_id.clone(), Utc::now());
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
                            if !self.has_active_background_tasks(&seat_id).await {
                                idle_deadline =
                                    Some(tokio::time::Instant::now() + PINNED_IDLE_GRACE);
                            }
                        }
                        DriverEvent::UsageReported { mut sample } => {
                            sample.seat_id = seat_id.clone();
                            if self
                                .store
                                .record_usage_sample_before_deadline(
                                    &sample,
                                    Some(&res.fence.connection_id),
                                    None,
                                    None,
                                )
                                .await
                                .is_ok()
                            {
                                let _ = self.events_tx.send(DaemonEvent::LedgerUpdated {
                                    ledger: "usage".to_string(),
                                });
                            }
                        }
                        DriverEvent::ContextMetricsUpdated { mut metrics } => {
                            metrics.seat_id = seat_id.clone();
                            metrics.daemon_epoch = res.fence.daemon_epoch;
                            metrics.conn_gen = res.fence.conn_gen;
                            if self.store.upsert_session_context(&metrics).await.is_ok() {
                                let _ = self.events_tx.send(DaemonEvent::LedgerUpdated {
                                    ledger: "context".to_string(),
                                });
                            }
                        }
                        DriverEvent::TransportFaulted { .. } => break,
                        other => {
                            let rebuilt = FencedDriverEvent {
                                fence: envelope.fence,
                                thread_scope: envelope.thread_scope,
                                origin: envelope.origin,
                                emitted_at: envelope.emitted_at,
                                event: other,
                            };
                            if matches!(rebuilt.origin, EventOrigin::AutonomousWake) {
                                self.ingest_pinned_wake_chat(&res, &mut wake_chat, rebuilt).await;
                            }
                        }
                    }
                }
            }
        }

        if let Some((wake_id, chat)) = wake_chat.take() {
            chat.finish(
                acr_core::sqlite::chat::ChatTurnStatus::Completed,
                Some(&wake_id),
            )
            .await;
        }
        // Remove ourselves from `pinned_sessions` if still registered.
        self.pinned_sessions.lock().await.remove(&seat_id);
        self.teardown_pinned_resources(res).await;
        if let Some(done) = stop_reply {
            let _ = done.send(());
        }
    }

    async fn ingest_pinned_wake_chat(
        &self,
        res: &PinnedSessionResources,
        wake_chat: &mut Option<(String, ChatCapture)>,
        envelope: FencedDriverEvent,
    ) {
        if envelope.origin != EventOrigin::AutonomousWake {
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
        if wake_chat.is_none() {
            let chat = ChatCapture::new_wake(
                self.store.clone(),
                self.events_tx.clone(),
                res.fence.clone(),
                &res.seat,
                format!("wake-{}", Uuid::new_v4().simple()),
                &res.cwd,
            );
            *wake_chat = Some((turn_id.clone(), chat));
            // Briefly show the character actively working while the autonomous wake runs.
            let mut map = self.seats.write().await;
            if let Some(entry) = map.get_mut(&res.seat.seat_id) {
                if entry.derived_animation != DerivedAnimationState::RunningTurn {
                    entry.derived_animation = DerivedAnimationState::RunningTurn;
                    entry.updated_at = Utc::now();
                    let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
                        seat_id: res.seat.seat_id.clone(),
                        derived_animation: DerivedAnimationState::RunningTurn,
                    });
                }
            }
        }
        if let Some((wake_id, chat)) = wake_chat.as_mut() {
            chat.ingest(envelope, Some(wake_id.as_str()));
        }
    }
}
