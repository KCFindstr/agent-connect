//! Session-wide side effects shared by managed turns and parked sessions.
//! A change in ownership must not change the way a control event is projected.
use super::*;
use acr_core::domain::{ChildAddressHandle, SubagentInteractionTier, SubagentLifecycleState};
use acr_core::runtime::{BackgroundTaskKind, BackgroundTaskStatus, BackgroundTaskSummary};

const MAX_BACKGROUND_TASKS_PER_SEAT: usize = 32;
const MAX_SUBAGENTS_PER_SEAT: usize = 32;
pub(super) fn pending_approval_count_for_child(pending: &[ApprovalRecord], child_id: &str) -> u32 {
    pending
        .iter()
        .filter(|a| a.child_id.as_deref() == Some(child_id))
        .count()
        .try_into()
        .unwrap_or(u32::MAX)
}

fn evict_one_subagent_if_full(subagents: &mut Vec<SubagentSummary>) {
    if subagents.len() < MAX_SUBAGENTS_PER_SEAT {
        return;
    }
    if let Some(idle_idx) = subagents
        .iter()
        .position(|s| s.lifecycle_state == SubagentLifecycleState::Idle)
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
            runtime.background_tasks.retain(|t| t.status.is_active());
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

    pub(super) async fn apply_subagent_event(
        &self,
        seat_id: &str,
        event: &SubagentEvent,
    ) -> RosterChange {
        let (derived_animation, change) = {
            let mut snapshots = self.seats.write().await;
            let Some(runtime) = snapshots.get_mut(seat_id) else {
                return RosterChange::Unchanged;
            };
            let change = update_roster(
                &mut runtime.subagents,
                &runtime.pending_approvals,
                seat_id,
                event,
            );
            if change == RosterChange::Unchanged {
                return change;
            }
            runtime.updated_at = Utc::now();
            (runtime.derived_animation, change)
        };
        let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
            seat_id: seat_id.to_owned(),
            derived_animation,
        });
        change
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

    /// Consume only connection-wide signals. Turn-specific events, including approvals
    /// that can start a parked wake, stay with the caller.
    pub(super) async fn route_session_event(
        &self,
        seat: &SeatInstance,
        fence: &SessionFence,
        session: &Arc<dyn DriverSession>,
        envelope: FencedDriverEvent,
        chat: Option<&mut ChatCapture>,
        child_chat: Option<&mut ChatCapture>,
    ) -> Option<FencedDriverEvent> {
        if !envelope.belongs_to(fence) {
            return None;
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
                    &seat.seat_id,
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
                    &seat.seat_id,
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
                    &seat.seat_id,
                    &task_id,
                    status,
                    detail,
                    envelope.emitted_at,
                )
                .await;
            }

            DriverEvent::Subagent { event } => {
                let change = self.apply_subagent_event(&seat.seat_id, &event).await;
                if let SubagentEvent::Spawned {
                    child_id, nickname, ..
                } = &event
                {
                    for capture in chat.into_iter().chain(child_chat) {
                        capture.name_child(child_id, nickname);
                    }
                } else if let Some(capture) = child_chat {
                    // Background child chats have no managed parent terminal to flush them.
                    if let SubagentEvent::Updated {
                        child_id,
                        lifecycle_state: Some(SubagentLifecycleState::Idle),
                        ..
                    }
                    | SubagentEvent::Completed { child_id, .. } = &event
                    {
                        capture.settle_child(
                            child_id,
                            acr_core::sqlite::chat::ChatTurnStatus::Completed,
                        );
                        capture.flush_live();
                    }
                }
                if let Some((kind, title)) = change.activity() {
                    record_and_broadcast_activity(
                        &self.store,
                        &self.events_tx,
                        kind,
                        Some(&seat.project_id),
                        Some(&seat.seat_id),
                        title,
                        None,
                    )
                    .await;
                }
            }
            DriverEvent::UsageReported { mut sample } => {
                // Enforce owning seat_id fence before persisting usage into Ledger 2 (#4).
                sample.seat_id = seat.seat_id.clone();
                if self
                    .store
                    .record_usage_sample_before_deadline(
                        &sample,
                        Some(&fence.connection_id),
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
                metrics.seat_id = seat.seat_id.clone();
                metrics.daemon_epoch = fence.daemon_epoch;
                metrics.conn_gen = fence.conn_gen;
                if self.store.upsert_session_context(&metrics).await.is_ok() {
                    let _ = self.events_tx.send(DaemonEvent::LedgerUpdated {
                        ledger: "context".to_string(),
                    });
                }
            }
            DriverEvent::AuthStateChanged {
                provider,
                account_id,
                auth_state,
            } => {
                self.apply_auth_state_event(seat, session, provider, account_id, auth_state)
                    .await;
            }
            DriverEvent::AccountQuotaUpdated { quota } => {
                self.apply_account_quota_event(quota).await;
            }

            _ => return Some(envelope),
        }
        None
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum RosterChange {
    Spawned,
    Updated,
    Removed,
    Unchanged,
}

impl RosterChange {
    fn activity(self) -> Option<(ActivityKind, &'static str)> {
        match self {
            Self::Spawned => Some((ActivityKind::SubagentSpawned, "Subagent spawned")),
            Self::Removed => Some((ActivityKind::SubagentFinished, "Subagent finished")),
            Self::Updated | Self::Unchanged => None,
        }
    }
}

/// Reduce one lifecycle event under the seat lock. Some adapters can report
/// status before metadata, so a later spawn upgrades the same row in place.
fn update_roster(
    children: &mut Vec<SubagentSummary>,
    approvals: &[ApprovalRecord],
    seat_id: &str,
    event: &SubagentEvent,
) -> RosterChange {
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
            let pending_approval_count = pending_approval_count_for_child(approvals, child_id);

            let row = SubagentSummary {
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
                lifecycle_state: SubagentLifecycleState::Running,
            };
            if let Some(existing) = children.iter_mut().find(|s| s.child_id == *child_id) {
                // A late metadata frame must not wake a parked child or erase a running tool.
                let mut row = row;
                row.status_label.clone_from(&existing.status_label);
                row.active_tool.clone_from(&existing.active_tool);
                row.lifecycle_state = existing.lifecycle_state;
                if *existing == row {
                    return RosterChange::Unchanged;
                }
                *existing = row;
                RosterChange::Updated
            } else {
                evict_one_subagent_if_full(children);
                children.push(row);
                RosterChange::Spawned
            }
        }
        SubagentEvent::Updated {
            child_id,
            status_label,
            active_tool,
            lifecycle_state,
        } => {
            let pending_approval_count = pending_approval_count_for_child(approvals, child_id);
            let inferred_state = |fallback: SubagentLifecycleState| {
                lifecycle_state.unwrap_or_else(|| {
                    if status_label.eq_ignore_ascii_case("idle") {
                        SubagentLifecycleState::Idle
                    } else if active_tool.is_some() {
                        SubagentLifecycleState::Running
                    } else {
                        fallback
                    }
                })
            };
            if let Some(existing) = children.iter_mut().find(|s| s.child_id == *child_id) {
                let state = inferred_state(existing.lifecycle_state);
                if existing.status_label == *status_label
                    && existing.active_tool == *active_tool
                    && existing.pending_approval_count == pending_approval_count
                    && existing.lifecycle_state == state
                {
                    return RosterChange::Unchanged;
                }
                existing.status_label = status_label.clone();
                existing.active_tool = active_tool.clone();
                existing.pending_approval_count = pending_approval_count;
                existing.lifecycle_state = state;
            } else {
                evict_one_subagent_if_full(children);
                children.push(SubagentSummary {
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
                    lifecycle_state: inferred_state(SubagentLifecycleState::Running),
                });
            }

            RosterChange::Updated
        }
        SubagentEvent::Completed { child_id, .. } => {
            let before = children.len();
            let mut retired: std::collections::HashSet<String> =
                std::collections::HashSet::from([child_id.clone()]);
            loop {
                let prev = retired.len();
                for s in children.iter() {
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
            children.retain(|s| !retired.contains(&s.child_id));

            if children.len() == before {
                RosterChange::Unchanged
            } else {
                RosterChange::Removed
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use RosterChange::*;
    use SubagentLifecycleState::{Idle, Running};

    fn spawn(id: &str, parent: Option<&str>) -> SubagentEvent {
        SubagentEvent::Spawned {
            child_id: id.into(),
            parent_child_id: parent.map(str::to_owned),
            nickname: format!("Scout {id}"),
            role_label: "scout".into(),
            native_thread_id: Some(format!("thread-{id}")),
            address_handle: ChildAddressHandle::ParentRelayOnly {
                tool_use_id: id.into(),
            },
            interaction_tier: SubagentInteractionTier::SteerViaLead,
            supported_actions: Vec::new(),
            depth: if parent.is_some() { 2 } else { 1 },
        }
    }

    fn state(id: &str, lifecycle: SubagentLifecycleState) -> SubagentEvent {
        SubagentEvent::Updated {
            child_id: id.into(),
            status_label: format!("{lifecycle:?}"),
            active_tool: None,
            lifecycle_state: Some(lifecycle),
        }
    }

    #[test]
    fn metadata_refresh_and_idle_reuse_are_not_new_spawns() {
        let mut rows = Vec::new();
        assert_eq!(
            update_roster(&mut rows, &[], "s", &state("c", Idle)),
            Updated
        );
        assert_eq!(
            update_roster(&mut rows, &[], "s", &spawn("c", None)),
            Updated
        );
        assert_eq!(rows[0].nickname, "Scout c");
        assert_eq!(rows[0].lifecycle_state, Idle);
        assert_eq!(
            update_roster(&mut rows, &[], "s", &spawn("c", None)),
            Unchanged
        );
        assert_eq!(
            update_roster(&mut rows, &[], "s", &state("c", Running)),
            Updated
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].lifecycle_state, Running);
    }

    #[test]
    fn retirement_removes_descendants_once_even_in_reverse_order() {
        let mut rows = Vec::new();
        for (id, parent) in [("c", Some("b")), ("b", Some("a")), ("a", None), ("d", None)] {
            assert_eq!(
                update_roster(&mut rows, &[], "s", &spawn(id, parent)),
                Spawned
            );
        }
        let done = SubagentEvent::Completed {
            child_id: "a".into(),
            summary: None,
        };
        assert_eq!(update_roster(&mut rows, &[], "s", &done), Removed);
        assert_eq!(update_roster(&mut rows, &[], "s", &done), Unchanged);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].child_id, "d");
    }

    #[test]
    fn roster_pressure_prefers_evicting_an_idle_child() {
        let mut rows = Vec::new();
        for n in 0..MAX_SUBAGENTS_PER_SEAT {
            update_roster(&mut rows, &[], "s", &spawn(&n.to_string(), None));
        }
        update_roster(&mut rows, &[], "s", &state("1", Idle));
        update_roster(&mut rows, &[], "s", &spawn("new", None));
        assert_eq!(rows.len(), MAX_SUBAGENTS_PER_SEAT);
        assert_eq!(rows[0].child_id, "0");
        assert!(!rows.iter().any(|row| row.child_id == "1"));
    }
}
