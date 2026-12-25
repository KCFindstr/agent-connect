use super::*;
use acr_core::domain::{ChildAddressHandle, SubagentInteractionTier, SubagentLifecycleState};
use acr_core::runtime::{BackgroundTaskKind, BackgroundTaskStatus, BackgroundTaskSummary};
use std::collections::VecDeque;
use tokio::sync::{mpsc, oneshot};

const MAX_BACKGROUND_TASKS_PER_SEAT: usize = 32;
const MAX_SUBAGENTS_PER_SEAT: usize = 32;
/// Brief grace period after the last background task or subagent finishes so any final autonomous
/// wake message flushes cleanly before reaping the idle CLI process.
const PINNED_IDLE_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// Settled wake ids kept per pinned session; late output arrives within moments.
const MAX_SETTLED_WAKES: usize = 32;

/// The turn a chat event of an autonomous wake belongs to.
fn wake_event_turn_id(event: &DriverEvent) -> Option<&str> {
    match event {
        DriverEvent::AssistantDelta { turn_id, .. }
        | DriverEvent::AssistantSnapshot { turn_id, .. }
        | DriverEvent::Thinking { turn_id, .. }
        | DriverEvent::TurnActivity { turn_id, .. }
        | DriverEvent::TaskSummary { turn_id, .. }
        | DriverEvent::ChildPrompt { turn_id, .. }
        | DriverEvent::ToolStarted { turn_id, .. }
        | DriverEvent::ToolCompleted { turn_id, .. }
        | DriverEvent::DiffUpdated { turn_id, .. }
        | DriverEvent::FileEdited { turn_id, .. }
        | DriverEvent::PlanUpdated { turn_id, .. } => Some(turn_id.as_str()),
        _ => None,
    }
}

/// The most next-wake events held back while an earlier wake is still open.
const MAX_DEFERRED_WAKE_EVENTS: usize = 4096;

/// What a pinned session remembers about its autonomous wakes between driver events.
#[derive(Default)]
struct WakeLedger {
    /// Wakes that already ended, so their late buffered output never revives them.
    settled: VecDeque<String>,
    /// Output of a later wake that won the race against the open wake's terminal event (it rides
    /// another lane): held in arrival order and replayed once the open wake settles.
    deferred: Vec<FencedDriverEvent>,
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

pub(super) fn pending_approval_count_for_child(pending: &[ApprovalRecord], child_id: &str) -> u32 {
    pending
        .iter()
        .filter(|a| a.child_id.as_deref() == Some(child_id))
        .count()
        .try_into()
        .unwrap_or(u32::MAX)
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
}

pub(super) enum PinnedCommand {
    Take(oneshot::Sender<Option<PinnedSessionResources>>),
    Stop(oneshot::Sender<()>),
}

pub(super) struct PinnedSessionHandle {
    pub cmd_tx: mpsc::Sender<PinnedCommand>,
    pub cwd: String,
    pub connection_id: String,
}

fn evict_one_subagent_if_full(subagents: &mut Vec<SubagentSummary>) {
    if subagents.len() < MAX_SUBAGENTS_PER_SEAT {
        return;
    }
    if let Some(idle_idx) = subagents
        .iter()
        .position(|s| s.lifecycle_state == acr_core::domain::SubagentLifecycleState::Idle)
    {
        subagents.remove(idle_idx);
    } else if !subagents.is_empty() {
        subagents.remove(0);
    }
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
        let _ = self
            .events_tx
            .send(DaemonEvent::SeatBackgroundTasksUpdated {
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
        let _ = self
            .events_tx
            .send(DaemonEvent::SeatBackgroundTasksUpdated {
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
            if !runtime
                .background_tasks
                .iter()
                .any(|t| t.status.is_active())
            {
                runtime.background_tasks.clear();
            } else {
                runtime.background_tasks.retain(|t| t.status.is_active());
            }
            runtime.background_tasks.clone()
        };
        let _ = self
            .events_tx
            .send(DaemonEvent::SeatBackgroundTasksUpdated {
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
            let _ = self
                .events_tx
                .send(DaemonEvent::SeatBackgroundTasksUpdated {
                    seat_id: seat_id.to_owned(),
                    tasks: Vec::new(),
                });
        }
    }

    pub(super) async fn apply_subagent_event(&self, seat_id: &str, event: &SubagentEvent) {
        let derived = {
            let mut snapshots = self.seats.write().await;
            let Some(runtime) = snapshots.get_mut(seat_id) else {
                return;
            };
            match event {
                SubagentEvent::Spawned {
                    child_id,
                    parent_child_id,
                    nickname,
                    role_label,
                    native_thread_id,
                    address_handle,
                    interaction_tier,
                    supported_actions,
                    depth,
                } => {
                    let pending_approval_count =
                        pending_approval_count_for_child(&runtime.pending_approvals, child_id);
                    if let Some(existing) = runtime
                        .subagents
                        .iter_mut()
                        .find(|s| s.child_id == *child_id)
                    {
                        existing.parent_child_id = parent_child_id.clone();
                        existing.nickname = nickname.clone();
                        existing.role_label = role_label.clone();
                        existing.native_thread_id = native_thread_id.clone();
                        existing.address_handle = address_handle.clone();
                        existing.interaction_tier = *interaction_tier;
                        existing.supported_actions = supported_actions.clone();
                        existing.depth = *depth;
                        existing.status_label = "Running".to_owned();
                        existing.active_tool = None;
                        existing.pending_approval_count = pending_approval_count;
                        existing.lifecycle_state = acr_core::domain::SubagentLifecycleState::Running;
                    } else {
                        evict_one_subagent_if_full(&mut runtime.subagents);
                        runtime.subagents.push(SubagentSummary {
                            child_id: child_id.clone(),
                            parent_seat_id: seat_id.to_owned(),
                            parent_child_id: parent_child_id.clone(),
                            nickname: nickname.clone(),
                            role_label: role_label.clone(),
                            native_thread_id: native_thread_id.clone(),
                            address_handle: address_handle.clone(),
                            interaction_tier: *interaction_tier,
                            supported_actions: supported_actions.clone(),
                            depth: *depth,
                            status_label: "Running".to_owned(),
                            active_tool: None,
                            pending_approval_count,
                            lifecycle_state: acr_core::domain::SubagentLifecycleState::Running,
                        });
                    }
                    runtime.updated_at = Utc::now();
                    Some(runtime.derived_animation)
                }
                SubagentEvent::Updated {
                    child_id,
                    status_label,
                    active_tool,
                    lifecycle_state,
                } => {
                    let pending_approval_count =
                        pending_approval_count_for_child(&runtime.pending_approvals, child_id);
                    let inferred_state = |fallback: acr_core::domain::SubagentLifecycleState| {
                        lifecycle_state.unwrap_or_else(|| {
                            if status_label.eq_ignore_ascii_case("idle") {
                                acr_core::domain::SubagentLifecycleState::Idle
                            } else if active_tool.is_some() {
                                acr_core::domain::SubagentLifecycleState::Running
                            } else {
                                fallback
                            }
                        })
                    };
                    if let Some(existing) = runtime
                        .subagents
                        .iter_mut()
                        .find(|s| s.child_id == *child_id)
                    {
                        existing.status_label = status_label.clone();
                        existing.active_tool = active_tool.clone();
                        existing.pending_approval_count = pending_approval_count;
                        existing.lifecycle_state = inferred_state(existing.lifecycle_state);
                    } else {
                        evict_one_subagent_if_full(&mut runtime.subagents);
                        runtime.subagents.push(SubagentSummary {
                            child_id: child_id.clone(),
                            parent_seat_id: seat_id.to_owned(),
                            parent_child_id: None,
                            nickname: child_id.clone(),
                            role_label: "Subagent".to_owned(),
                            native_thread_id: None,
                            address_handle: ChildAddressHandle::ParentRelayOnly {
                                tool_use_id: child_id.clone(),
                            },
                            interaction_tier: SubagentInteractionTier::ApprovalAndCancel,
                            supported_actions: Vec::new(),
                            depth: 1,
                            status_label: status_label.clone(),
                            active_tool: active_tool.clone(),
                            pending_approval_count,
                            lifecycle_state: inferred_state(
                                acr_core::domain::SubagentLifecycleState::Running,
                            ),
                        });
                    }
                    runtime.updated_at = Utc::now();
                    Some(runtime.derived_animation)
                }
                SubagentEvent::Completed { child_id, .. } => {
                    let before = runtime.subagents.len();
                    let mut retired: std::collections::HashSet<String> =
                        std::collections::HashSet::from([child_id.clone()]);
                    loop {
                        let prev = retired.len();
                        for s in &runtime.subagents {
                            if s.parent_child_id
                                .as_deref()
                                .is_some_and(|parent| retired.contains(parent))
                            {
                                retired.insert(s.child_id.clone());
                            }
                        }
                        if retired.len() == prev {
                            break;
                        }
                    }
                    runtime.subagents.retain(|s| !retired.contains(&s.child_id));
                    if runtime.subagents.len() != before {
                        runtime.updated_at = Utc::now();
                        Some(runtime.derived_animation)
                    } else {
                        None
                    }
                }
            }
        };
        if let Some(derived_animation) = derived {
            let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
                seat_id: seat_id.to_owned(),
                derived_animation,
            });
        }
    }

    /// Clears live subagents ONLY on session teardown/stop/fault, never on normal turn transitions
    /// or pinning.
    pub(super) async fn clear_seat_subagents(&self, seat_id: &str) {
        let derived = {
            let mut snapshots = self.seats.write().await;
            snapshots.get_mut(seat_id).and_then(|runtime| {
                if runtime.subagents.is_empty() {
                    return None;
                }
                runtime.subagents.clear();
                runtime.updated_at = Utc::now();
                Some(runtime.derived_animation)
            })
        };
        if let Some(derived_animation) = derived {
            let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
                seat_id: seat_id.to_owned(),
                derived_animation,
            });
        }
    }

    #[cfg(test)]
    pub(super) async fn has_active_background_tasks(&self, seat_id: &str) -> bool {
        self.seats
            .read()
            .await
            .get(seat_id)
            .is_some_and(|r| r.background_tasks.iter().any(|t| t.status.is_active()))
    }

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
        self.seats.read().await.get(seat_id).is_some_and(|r| {
            r.background_tasks.iter().any(|t| t.status.is_active()) || !r.subagents.is_empty()
        })
    }

    /// Returns true if any parked pinned session (background task, timer, or autonomous wake)
    /// is currently alive in `folder`.
    pub(super) async fn has_pinned_session_in_folder(&self, folder: &std::path::Path) -> bool {
        let canonical_target =
            std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
        let cwds: Vec<String> = self
            .pinned_sessions
            .lock()
            .await
            .values()
            .map(|h| h.cwd.clone())
            .collect();
        cwds.into_iter().any(|cwd| {
            let candidate = std::fs::canonicalize(&cwd).unwrap_or_else(|_| PathBuf::from(&cwd));
            candidate == canonical_target
        })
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
    async fn stop_pinned_handle_only(&self, seat_id: &str) -> bool {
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
        self.stop_pinned_handle_only(seat_id).await;
        self.clear_background_tasks(seat_id).await;
        self.clear_seat_subagents(seat_id).await;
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
        self.clear_seat_subagents(&seat_id).await;
        self.on_seat_turn_finished(&seat_id, Utc::now()).await;
        self.finalize_stopped_seat_axes(&seat_id, res.fence).await;
        self.notify_dispatch();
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
        let (cmd_tx, cmd_rx) = mpsc::channel(4);
        let my_cmd_tx = cmd_tx.clone();
        self.pinned_sessions.lock().await.insert(
            seat_id.clone(),
            PinnedSessionHandle {
                cmd_tx,
                cwd: res.cwd.clone(),
                connection_id: res.fence.connection_id.clone(),
            },
        );
        let mgr = Arc::clone(self);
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
        let policy_stop = Arc::new(Notify::new());
        self.live_sessions.write().await.insert(
            seat_id.clone(),
            LiveSessionHandle {
                session: Arc::clone(&res.session),
                fence: res.fence.clone(),
                canonical_cwd: res.cwd.clone(),
                trust_profile: res.trust_profile,
                active_turn_id: Arc::clone(&live_turn_id),
                steer_inflight: Arc::new(Mutex::new(())),
                steer_boundary_tx: None,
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
        let mut wakes = WakeLedger::default();
        let mut child_chat: Option<ChatCapture> = None;
        let mut chat_tick = tokio::time::interval(std::time::Duration::from_millis(120));
        chat_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut idle_deadline: Option<tokio::time::Instant> =
            if self.should_keep_pinned(&seat_id).await {
                None
            } else {
                Some(tokio::time::Instant::now() + PINNED_IDLE_GRACE)
            };
        let mut deltas_open = true;
        let mut snapshots_open = true;
        let mut stop_reply: Option<oneshot::Sender<()>> = None;
        let mut take_fail_reply: Option<oneshot::Sender<Option<PinnedSessionResources>>> = None;
        // A prompt waiting for the running wake to end on its own.
        let mut waiting_take: Option<oneshot::Sender<Option<PinnedSessionResources>>> = None;

        loop {
            if wake_chat.is_none() {
                if let Some(reply) = waiting_take.take() {
                    if let Some(chat) = child_chat.take() {
                        chat.finish_preserving_streaming().await;
                    }
                    let _ = reply.send(Some(res));
                    return;
                }
            }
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
                        // Claude's interrupt also kills every background subagent, so while some
                        // run, the prompt waits for this wake to end instead.
                        Some(PinnedCommand::Take(reply))
                            if wake_chat.is_some() && self.has_running_subagents(&seat_id).await =>
                        {
                            waiting_take = Some(reply);
                        }
                        Some(PinnedCommand::Take(reply)) => {
                            // If a self-started autonomous wake turn is currently mid-flight,
                            // interrupt it and wait briefly for `TurnTerminal` before handing
                            // over the live CLI session so the next prompt never collides with
                            // an active turn.
                            let mut handoff_ok = true;
                            if wake_chat.is_some() {
                                let active_wake_turn = live_turn_id.read().await.clone();
                                let _ = res
                                    .session
                                    .send_fenced(
                                        &res.fence,
                                        DriverRequest::InterruptTurn {
                                            correlation_id: Some(format!(
                                                "pinned-takeover-{}",
                                                Uuid::new_v4().simple()
                                            )),
                                            turn_id: active_wake_turn,
                                            target_thread: ThreadScope::Lead,
                                            child_thread_lineage: Vec::new(),
                                        },
                                    )
                                    .await;
                                let settle_deadline = tokio::time::Instant::now()
                                    + std::time::Duration::from_secs(3);
                                handoff_ok = false;
                                loop {
                                    tokio::select! {
                                        _ = tokio::time::sleep_until(settle_deadline) => break,
                                        _ = wait_for_channel_fault(&mut res.channels.fault) => break,
                                        delta = res.channels.deltas.recv(), if deltas_open => {
                                            match delta {
                                                Some(ev) => self.ingest_pinned_chat(&res, &mut wake_chat, &mut child_chat, &live_turn_id, &mut wakes, ev).await,
                                                None => deltas_open = false,
                                            }
                                        }
                                        snap = res.channels.snapshots.recv(), if snapshots_open => {
                                            match snap {
                                                Some(ev) => self.ingest_pinned_chat(&res, &mut wake_chat, &mut child_chat, &live_turn_id, &mut wakes, ev).await,
                                                None => snapshots_open = false,
                                            }
                                        }
                                        control = res.channels.control.recv() => {
                                            let Some(envelope) = control else { break };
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
                                                }
                                                DriverEvent::Subagent { event } => {
                                                    self.apply_subagent_event(&seat_id, &event)
                                                        .await;
                                                    match &event {
                                                        SubagentEvent::Spawned {
                                                            child_id,
                                                            nickname,
                                                            ..
                                                        } => {
                                                            if let Some((_, chat)) = wake_chat.as_mut() {
                                                                chat.name_child(child_id, nickname);
                                                            }
                                                            if let Some(chat) = child_chat.as_mut() {
                                                                chat.name_child(child_id, nickname);
                                                            }
                                                        }
                                                        SubagentEvent::Updated {
                                                            child_id,
                                                            lifecycle_state:
                                                                Some(acr_core::domain::SubagentLifecycleState::Idle),
                                                            ..
                                                        }
                                                        | SubagentEvent::Completed { child_id, .. } => {
                                                            if let Some(chat) = child_chat.as_mut() {
                                                                chat.settle_child(
                                                                    child_id,
                                                                    acr_core::sqlite::chat::ChatTurnStatus::Completed,
                                                                );
                                                                chat.flush_live();
                                                            }
                                                        }
                                                        _ => {}
                                                    }
                                                }
                                                DriverEvent::TurnTerminal { turn_id, outcome } => {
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
                                                    handoff_ok = true;
                                                    break;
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
                                                        ).await;
                                                    }
                                                    break;
                                                }
                                                DriverEvent::AuthStateChanged {
                                                    provider,
                                                    account_id,
                                                    auth_state,
                                                } => {
                                                    self.apply_auth_state_event(
                                                        &res.seat,
                                                        &res.session,
                                                        provider,
                                                        account_id,
                                                        auth_state,
                                                    )
                                                    .await;
                                                }
                                                DriverEvent::AccountQuotaUpdated { quota } => {
                                                    self.apply_account_quota_event(quota).await;
                                                }
                                                event @ (DriverEvent::ApprovalRequested { .. }
                                                | DriverEvent::ApprovalResolvedExternally { .. }
                                                | DriverEvent::UserInputRequested { .. }) => {
                                                    self.apply_approval_event(&res.seat, &res.fence, event).await;
                                                }
                                                other => {
                                                    let rebuilt = FencedDriverEvent {
                                                        fence: envelope.fence,
                                                        thread_scope: envelope.thread_scope,
                                                        origin: envelope.origin,
                                                        emitted_at: envelope.emitted_at,
                                                        event: other,
                                                    };
                                                    if matches!(rebuilt.origin, EventOrigin::AutonomousWake)
                                                        || (rebuilt.origin == EventOrigin::LiveTurn
                                                            && matches!(
                                                                rebuilt.thread_scope,
                                                                ThreadScope::Child { .. }
                                                            ))
                                                    {
                                                        self.ingest_pinned_chat(
                                                            &res,
                                                            &mut wake_chat,
                                                            &mut child_chat,
                                                            &live_turn_id,
                                                            &mut wakes,
                                                            rebuilt,
                                                        )
                                                        .await;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            if handoff_ok {
                                if let Some(chat) = child_chat.take() {
                                    chat.finish_preserving_streaming().await;
                                }
                                let _ = reply.send(Some(res));
                                return;
                            }
                            // Wake turn did not settle cleanly: finish full teardown BEFORE
                            // replying `None` so dispatch never spawns a replacement session while
                            // this CLI process is still alive.
                            take_fail_reply = Some(reply);
                            break;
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
                            if !self.should_keep_pinned(&seat_id).await
                                && wake_chat.is_none()
                            {
                                idle_deadline =
                                    Some(tokio::time::Instant::now() + PINNED_IDLE_GRACE);
                            }
                        }
                        DriverEvent::Subagent { event } => {
                            self.apply_subagent_event(&seat_id, &event).await;
                            match &event {
                                SubagentEvent::Spawned {
                                    child_id, nickname, ..
                                } => {
                                    idle_deadline = None;
                                    if let Some((_, chat)) = wake_chat.as_mut() {
                                        chat.name_child(child_id, nickname);
                                    }
                                    if let Some(chat) = child_chat.as_mut() {
                                        chat.name_child(child_id, nickname);
                                    }
                                    record_and_broadcast_activity(
                                        &self.store,
                                        &self.events_tx,
                                        ActivityKind::SubagentSpawned,
                                        Some(&res.seat.project_id),
                                        Some(&seat_id),
                                        "Subagent spawned",
                                        None,
                                    )
                                    .await;
                                }
                                SubagentEvent::Updated {
                                    child_id,
                                    lifecycle_state,
                                    ..
                                } => {
                                    idle_deadline = None;
                                    if matches!(
                                        lifecycle_state,
                                        Some(acr_core::domain::SubagentLifecycleState::Idle)
                                    ) {
                                        if let Some(chat) = child_chat.as_mut() {
                                            chat.settle_child(
                                                child_id,
                                                acr_core::sqlite::chat::ChatTurnStatus::Completed,
                                            );
                                            chat.flush_live();
                                        }
                                    }
                                }
                                SubagentEvent::Completed { child_id, .. } => {
                                    if let Some(chat) = child_chat.as_mut() {
                                        chat.settle_child(
                                            child_id,
                                            acr_core::sqlite::chat::ChatTurnStatus::Completed,
                                        );
                                        chat.flush_live();
                                    }
                                    record_and_broadcast_activity(
                                        &self.store,
                                        &self.events_tx,
                                        ActivityKind::SubagentFinished,
                                        Some(&res.seat.project_id),
                                        Some(&seat_id),
                                        "Subagent finished",
                                        None,
                                    )
                                    .await;
                                    if !self.should_keep_pinned(&seat_id).await
                                        && wake_chat.is_none()
                                    {
                                        idle_deadline = Some(
                                            tokio::time::Instant::now() + PINNED_IDLE_GRACE,
                                        );
                                    }
                                }
                            }
                        }
                        DriverEvent::TurnTerminal { turn_id, outcome } => {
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
                            if !self.should_keep_pinned(&seat_id).await {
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
                            break;
                        }
                        DriverEvent::AuthStateChanged {
                            provider,
                            account_id,
                            auth_state,
                        } => {
                            self.apply_auth_state_event(
                                &res.seat,
                                &res.session,
                                provider,
                                account_id,
                                auth_state,
                            )
                            .await;
                        }
                        DriverEvent::AccountQuotaUpdated { quota } => {
                            self.apply_account_quota_event(quota).await;
                        }
                        event @ (DriverEvent::ApprovalRequested { .. }
                        | DriverEvent::ApprovalResolvedExternally { .. }
                        | DriverEvent::UserInputRequested { .. }) => {
                            self.apply_approval_event(&res.seat, &res.fence, event).await;
                        }
                        other => {
                            let rebuilt = FencedDriverEvent {
                                fence: envelope.fence,
                                thread_scope: envelope.thread_scope,
                                origin: envelope.origin,
                                emitted_at: envelope.emitted_at,
                                event: other,
                            };
                            if matches!(rebuilt.origin, EventOrigin::AutonomousWake)
                                || (rebuilt.origin == EventOrigin::LiveTurn
                                    && matches!(rebuilt.thread_scope, ThreadScope::Child { .. }))
                            {
                                self.ingest_pinned_chat(
                                    &res,
                                    &mut wake_chat,
                                    &mut child_chat,
                                    &live_turn_id,
                                    &mut wakes,
                                    rebuilt,
                                )
                                .await;
                            }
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
        self.teardown_pinned_resources(res).await;
        for reply in [take_fail_reply, waiting_take].into_iter().flatten() {
            let _ = reply.send(None);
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
        let mut backlog = Vec::new();
        let mut next_wakes = Vec::new();
        for lane in [&mut res.channels.deltas, &mut res.channels.snapshots] {
            for _ in 0..lane.len() {
                let Ok(event) = lane.try_recv() else { break };
                let other_wake = event.origin == EventOrigin::AutonomousWake
                    && wake_event_turn_id(&event.event).is_some_and(|id| id != turn_id);
                if other_wake {
                    next_wakes.push(event);
                } else {
                    backlog.push(event);
                }
            }
        }
        for event in backlog {
            self.ingest_pinned_chat(res, wake_chat, child_chat, live_turn_id, wakes, event)
                .await;
        }
        let seat_id = res.seat.seat_id.clone();
        // A wake that opened before this one's terminal (this one showed nothing) stays open.
        let other_wake_open = origin == EventOrigin::AutonomousWake
            && wake_chat.as_ref().is_some_and(|(id, _)| id != turn_id);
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
                    TurnOutcome::Failed { .. } => acr_core::sqlite::chat::ChatTurnStatus::Failed,
                },
                Some(&wake_id),
            )
            .await;
            remember_settled_wake(&mut wakes.settled, wake_id);
        }
        remember_settled_wake(&mut wakes.settled, turn_id.to_owned());
        *live_turn_id.write().await = None;
        if *outcome == TurnOutcome::Completed && matches!(thread_scope, ThreadScope::Lead) {
            self.record_cli_turn_completed(&res.seat).await;
            self.notify_coin_turn_completed(&seat_id, turn_id);
        }
        // Next-wake output held back while this wake was open came first, then what was queued.
        let mut replay = std::mem::take(&mut wakes.deferred);
        replay.extend(next_wakes);
        for event in replay {
            self.ingest_pinned_chat(res, wake_chat, child_chat, live_turn_id, wakes, event)
                .await;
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
        let is_chat_event = matches!(
            &envelope.event,
            DriverEvent::AssistantDelta { .. }
                | DriverEvent::AssistantSnapshot { .. }
                | DriverEvent::Thinking { .. }
                | DriverEvent::TurnActivity { .. }
                | DriverEvent::TaskSummary { .. }
                | DriverEvent::ChildPrompt { .. }
                | DriverEvent::ToolStarted { .. }
                | DriverEvent::ToolCompleted { .. }
                | DriverEvent::DiffUpdated { .. }
                | DriverEvent::FileEdited { .. }
                | DriverEvent::PlanUpdated { .. }
        );
        if !is_chat_event {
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
                .then(|| wake_event_turn_id(&envelope.event).map(str::to_owned))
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
        let Some(turn_id) = wake_event_turn_id(&envelope.event).map(str::to_owned) else {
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
        if wake_chat.as_ref().is_some_and(|(open, _)| *open != turn_id) {
            if wakes.deferred.len() < MAX_DEFERRED_WAKE_EVENTS {
                wakes.deferred.push(envelope);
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
        };
        (daemon, res)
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
}
