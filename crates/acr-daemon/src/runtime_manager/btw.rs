//! Ephemeral read-only `/btw` side-question runner.
//!
//! Runs completely out-of-band from the seat's main turn slot:
//! - Zero SQLite writes, zero `operations`, zero `chat_entries`, zero `WorkspaceWriterLease`.
//! - Safe to invoke concurrently while the seat is actively executing a turn.
//! - Cancels any prior in-flight `/btw` on the same seat and enforces a 120s wall-clock cap.

use std::sync::Arc;
use std::time::Duration;

use acr_core::btw::{BtwCancelResult, BtwPhase, BtwStartResult};
use acr_core::domain::{HarnessKind, SeatInstance};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{ProjectId, SeatId};
use acr_core::policy::Principal;
use acr_core::sqlite::seats::SeatWorkspaceLookup;
use acr_drivers::btw::{BtwDriverEvent, BtwDriverRequest};
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

use super::*;

const BTW_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_BTW_PROMPT_CHARS: usize = 32_768;

pub(super) struct ActiveBtw {
    pub(super) seat_id: SeatId,
    pub(super) project_id: ProjectId,
    pub(super) cancel: watch::Sender<bool>,
}

impl RuntimeManager {
    /// Starts an ephemeral, read-only `/btw` side question on `seat` without touching SQLite
    /// chat/operation tables or acquiring a `WorkspaceWriterLease`.
    pub(crate) async fn start_btw_question(
        &self,
        seat: &SeatInstance,
        prompt: String,
    ) -> CoreResult<BtwStartResult> {
        let trimmed = prompt.trim();
        if trimmed.is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Side question prompt cannot be empty",
            ));
        }
        if trimmed.chars().count() > MAX_BTW_PROMPT_CHARS {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Side question prompt is too long",
            ));
        }
        if seat.harness == HarnessKind::Byok {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Ephemeral /btw side questions are not supported for BYOK seats",
            ));
        }
        if seat.harness == HarnessKind::Grok {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Grok ACP does not yet support read-only ephemeral /btw forks",
            ));
        }

        let driver = self
            .drivers
            .read()
            .await
            .get(seat.harness)
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "Harness driver is unavailable",
                )
            })?;

        let _policy_guard = self.lock_project_policy(&seat.project_id).await;
        let seat = self.store.get_seat(&seat.seat_id).await?;
        if seat.lifecycle_state != acr_core::domain::SeatLifecycleState::Active {
            return Err(CoreError::rejected(
                RejectionCode::SeatNotFound,
                "seat is retired",
            ));
        }

        let project = self.store.get_project(&seat.project_id).await?;
        if project
            .repo_trust_hash
            .as_deref()
            .is_some_and(acr_core::management::is_workspace_review_hash)
        {
            let identity = project.repo_path.as_deref().and_then(|path| {
                crate::workspaces::project_directory_identity(std::path::Path::new(path)).ok()
            });
            let Some(identity) = identity else {
                return Err(CoreError::rejected(
                    RejectionCode::WorkspaceUnreadable,
                    "project folder could not be read",
                ));
            };
            if !self
                .store
                .verify_project_trust_identity(&project, &identity)
                .await?
            {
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
                return Err(CoreError::rejected(
                    RejectionCode::UntrustedWorkspace,
                    "project folder identity changed",
                ));
            }
        }

        let trust_profile = launch_trust(
            seat.trust_profile,
            project.repo_trust_hash.as_deref(),
        );
        let canonical_cwd = self.resolve_btw_workspace_cwd(&seat, &project).await?;

        let path_matches = |a: &str, b: &str| {
            a == b
                || acr_core::sqlite::world::repo_paths_equal(
                    std::path::Path::new(a),
                    std::path::Path::new(b),
                )
        };

        let (mut source_session_id, mut claude_resume_at) = if seat.trust_profile == trust_profile {
            if let Some((conn_id, session, prev_cwd, prev_trust)) = self
                .store
                .load_latest_resume_tuple_with_connection(&seat.seat_id)
                .await?
            {
                let is_invalidated = self
                    .invalidated_resume_connections
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(&conn_id);
                if !is_invalidated
                    && path_matches(&prev_cwd, &canonical_cwd)
                    && prev_trust == trust_profile
                {
                    (Some(session), None)
                } else {
                    (None, None)
                }
            } else if let Some(previous) = self.store.load_seat_fork_origin(&seat.seat_id).await? {
                let mut origin_matches_workspace =
                    path_matches(&previous.canonical_cwd, &canonical_cwd)
                        || project
                            .repo_path
                            .as_deref()
                            .is_some_and(|root| path_matches(&previous.canonical_cwd, root));
                if !origin_matches_workspace {
                    if let Some(repo_root) = project.repo_path.as_deref() {
                        origin_matches_workspace = self
                            .store
                            .project_managed_worktree_matches_repo(
                                &seat.project_id,
                                repo_root,
                                &previous.canonical_cwd,
                            )
                            .await?;
                    }
                }
                if previous.trust_profile == trust_profile && origin_matches_workspace {
                    let session = if previous.resume_at.is_some() {
                        previous.source_session
                    } else {
                        previous.fork_id
                    };
                    (Some(session), previous.resume_at)
                } else {
                    (None, None)
                }
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };

        if source_session_id.is_none() && seat.trust_profile == trust_profile {
            if let Some(live) = self.live_sessions.read().await.get(&seat.seat_id) {
                let is_invalidated = self
                    .invalidated_resume_connections
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(&live.fence.connection_id);
                if !is_invalidated
                    && live.trust_profile == trust_profile
                    && path_matches(&live.canonical_cwd, &canonical_cwd)
                {
                    if let Some(sid) = live.fence.harness_session_id.clone() {
                        if !sid.trim().is_empty() {
                            source_session_id = Some(sid);
                        }
                    }
                }
            }
        }

        if seat.harness == HarnessKind::ClaudeCode {
            if let Some(ref sid) = source_session_id.clone() {
                if let Some(rewind) = self.store.pending_claude_rewind(&seat.seat_id).await? {
                    if &rewind.source_session == sid {
                        match rewind.resume_at {
                            Some(anchor) => claude_resume_at = Some(anchor),
                            None => {
                                source_session_id = None;
                                claude_resume_at = None;
                            }
                        }
                    }
                }
                if source_session_id.is_some() && claude_resume_at.is_none() {
                    claude_resume_at = driver.fork_checkpoint(sid).await;
                }
            }
        }

        let btw_id = format!("btw-{}", Uuid::new_v4().simple());
        let daemon_epoch = self.store.daemon_epoch();
        let initial_forked = source_session_id.is_some();
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let port_base = self.allocate_seat_port_base(&seat.seat_id).await?;

        // Atomically replace any prior active /btw for this seat and register the new one while
        // still holding the project policy lock so a concurrent trust revocation cannot miss it.
        {
            let mut active = self.active_btws.lock().await;
            let stale_ids: Vec<String> = active
                .iter()
                .filter(|(_, entry)| entry.seat_id == seat.seat_id)
                .map(|(id, _)| id.clone())
                .collect();
            for stale_id in stale_ids {
                if let Some(prev) = active.remove(&stale_id) {
                    let _ = prev.cancel.send(true);
                }
            }
            active.insert(
                btw_id.clone(),
                ActiveBtw {
                    seat_id: seat.seat_id.clone(),
                    project_id: seat.project_id.clone(),
                    cancel: cancel_tx,
                },
            );
        }
        drop(_policy_guard);

        let _ = self.events_tx.send(DaemonEvent::BtwUpdated {
            daemon_epoch,
            btw_id: btw_id.clone(),
            seat_id: seat.seat_id.clone(),
            phase: BtwPhase::Starting,
            delta_text: None,
            final_text: None,
            tool_activity: None,
            error: None,
            forked_from_session: initial_forked,
        });

        let req = BtwDriverRequest {
            btw_id: btw_id.clone(),
            seat_id: seat.seat_id.clone(),
            prompt: trimmed.to_string(),
            canonical_cwd,
            model_slug: seat.model_slug.clone(),
            effort: seat.effort.clone(),
            trust_profile,
            source_session_id,
            claude_resume_at,
            port_base,
        };

        let events_tx = self.events_tx.clone();
        let active_btws = Arc::clone(&self.active_btws);
        let task_btw_id = btw_id.clone();
        let task_seat_id = seat.seat_id.clone();

        tokio::spawn(async move {
            let (ev_tx, mut ev_rx) = mpsc::channel::<BtwDriverEvent>(128);
            let mut cancel_watch = cancel_rx.clone();
            let mut driver_fut = Box::pin(driver.run_btw(req, ev_tx, cancel_rx));

            let mut forked = initial_forked;
            let mut accumulated = String::new();
            let mut terminal_emitted = false;
            let deadline = tokio::time::Instant::now() + BTW_TIMEOUT;
            let sleep = tokio::time::sleep_until(deadline);
            tokio::pin!(sleep);

            let mut driver_done = false;
            let mut driver_err: Option<String> = None;

            loop {
                tokio::select! {
                    biased;
                    maybe_ev = ev_rx.recv() => {
                        match maybe_ev {
                            Some(BtwDriverEvent::Started { forked_from_session }) => {
                                forked = forked_from_session;
                                let _ = events_tx.send(DaemonEvent::BtwUpdated {
                                    daemon_epoch,
                                    btw_id: task_btw_id.clone(),
                                    seat_id: task_seat_id.clone(),
                                    phase: BtwPhase::Streaming,
                                    delta_text: None,
                                    final_text: None,
                                    tool_activity: None,
                                    error: None,
                                    forked_from_session: forked,
                                });
                            }
                            Some(BtwDriverEvent::Delta { text }) => {
                                accumulated.push_str(&text);
                                let _ = events_tx.send(DaemonEvent::BtwUpdated {
                                    daemon_epoch,
                                    btw_id: task_btw_id.clone(),
                                    seat_id: task_seat_id.clone(),
                                    phase: BtwPhase::Streaming,
                                    delta_text: Some(text),
                                    final_text: None,
                                    tool_activity: None,
                                    error: None,
                                    forked_from_session: forked,
                                });
                            }
                            Some(BtwDriverEvent::ToolActivity { label }) => {
                                let _ = events_tx.send(DaemonEvent::BtwUpdated {
                                    daemon_epoch,
                                    btw_id: task_btw_id.clone(),
                                    seat_id: task_seat_id.clone(),
                                    phase: BtwPhase::Streaming,
                                    delta_text: None,
                                    final_text: None,
                                    tool_activity: Some(label),
                                    error: None,
                                    forked_from_session: forked,
                                });
                            }
                            Some(BtwDriverEvent::Completed { final_text }) => {
                                let text = final_text
                                    .filter(|t| !t.is_empty())
                                    .or_else(|| (!accumulated.is_empty()).then(|| accumulated.clone()));
                                terminal_emitted = true;
                                let _ = events_tx.send(DaemonEvent::BtwUpdated {
                                    daemon_epoch,
                                    btw_id: task_btw_id.clone(),
                                    seat_id: task_seat_id.clone(),
                                    phase: BtwPhase::Completed,
                                    delta_text: None,
                                    final_text: text,
                                    tool_activity: None,
                                    error: None,
                                    forked_from_session: forked,
                                });
                            }
                            None if driver_done => break,
                            None => {}
                        }
                    }
                    res = &mut driver_fut, if !driver_done => {
                        driver_done = true;
                        if let Err(err) = res {
                            driver_err = Some(err.to_string());
                        }
                        if ev_rx.is_closed() && ev_rx.is_empty() {
                            break;
                        }
                    }
                    _ = &mut sleep => {
                        driver_err = Some("Side question timed out after 120s".to_string());
                        break;
                    }
                    _ = cancel_watch.changed(), if !*cancel_watch.borrow() => {}
                }
            }

            // Drain any remaining queued events before emitting terminal status.
            while let Ok(ev) = ev_rx.try_recv() {
                match ev {
                    BtwDriverEvent::Started { forked_from_session } => {
                        forked = forked_from_session;
                    }
                    BtwDriverEvent::Delta { text } => {
                        accumulated.push_str(&text);
                        let _ = events_tx.send(DaemonEvent::BtwUpdated {
                            daemon_epoch,
                            btw_id: task_btw_id.clone(),
                            seat_id: task_seat_id.clone(),
                            phase: BtwPhase::Streaming,
                            delta_text: Some(text),
                            final_text: None,
                            tool_activity: None,
                            error: None,
                            forked_from_session: forked,
                        });
                    }
                    BtwDriverEvent::ToolActivity { label } => {
                        let _ = events_tx.send(DaemonEvent::BtwUpdated {
                            daemon_epoch,
                            btw_id: task_btw_id.clone(),
                            seat_id: task_seat_id.clone(),
                            phase: BtwPhase::Streaming,
                            delta_text: None,
                            final_text: None,
                            tool_activity: Some(label),
                            error: None,
                            forked_from_session: forked,
                        });
                    }
                    BtwDriverEvent::Completed { final_text } => {
                        let text = final_text
                            .filter(|t| !t.is_empty())
                            .or_else(|| (!accumulated.is_empty()).then(|| accumulated.clone()));
                        terminal_emitted = true;
                        let _ = events_tx.send(DaemonEvent::BtwUpdated {
                            daemon_epoch,
                            btw_id: task_btw_id.clone(),
                            seat_id: task_seat_id.clone(),
                            phase: BtwPhase::Completed,
                            delta_text: None,
                            final_text: text,
                            tool_activity: None,
                            error: None,
                            forked_from_session: forked,
                        });
                    }
                }
            }

            active_btws.lock().await.remove(&task_btw_id);

            if !terminal_emitted {
                if *cancel_watch.borrow() {
                    let _ = events_tx.send(DaemonEvent::BtwUpdated {
                        daemon_epoch,
                        btw_id: task_btw_id,
                        seat_id: task_seat_id,
                        phase: BtwPhase::Cancelled,
                        delta_text: None,
                        final_text: (!accumulated.is_empty()).then_some(accumulated),
                        tool_activity: None,
                        error: None,
                        forked_from_session: forked,
                    });
                } else if let Some(err_msg) = driver_err {
                    let _ = events_tx.send(DaemonEvent::BtwUpdated {
                        daemon_epoch,
                        btw_id: task_btw_id,
                        seat_id: task_seat_id,
                        phase: BtwPhase::Failed,
                        delta_text: None,
                        final_text: (!accumulated.is_empty()).then_some(accumulated),
                        tool_activity: None,
                        error: Some(err_msg),
                        forked_from_session: forked,
                    });
                } else {
                    let _ = events_tx.send(DaemonEvent::BtwUpdated {
                        daemon_epoch,
                        btw_id: task_btw_id,
                        seat_id: task_seat_id,
                        phase: BtwPhase::Completed,
                        delta_text: None,
                        final_text: Some(accumulated),
                        tool_activity: None,
                        error: None,
                        forked_from_session: forked,
                    });
                }
            }
        });

        Ok(BtwStartResult {
            btw_id,
            seat_id: seat.seat_id.clone(),
            forked_from_session: initial_forked,
        })
    }

    /// Cancels an active `/btw` side question if present and authorized for `principal`.
    pub(crate) async fn cancel_btw_question(
        &self,
        principal: &Principal,
        btw_id: &str,
    ) -> CoreResult<BtwCancelResult> {
        let mut active = self.active_btws.lock().await;
        let Some(entry) = active.get(btw_id) else {
            return Ok(BtwCancelResult { cancelled: false });
        };
        if let Principal::RemoteDevice { .. } = principal {
            let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(principal);
            if let Some(allowed) = proj_allow {
                if !allowed.iter().any(|p| p == &entry.project_id) {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        "Companion device grant does not include target seat's project",
                    ));
                }
            }
            if let Some(allowed) = seat_allow {
                if !allowed.iter().any(|s| s == &entry.seat_id) {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        "Companion device grant does not include target seat",
                    ));
                }
            }
        }
        let removed = active.remove(btw_id).expect("entry present");
        let _ = removed.cancel.send(true);
        Ok(BtwCancelResult { cancelled: true })
    }

    pub(super) async fn cancel_btws_for_project(&self, project_id: &str) {
        let mut active = self.active_btws.lock().await;
        let ids: Vec<String> = active
            .iter()
            .filter(|(_, entry)| entry.project_id == project_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            if let Some(entry) = active.remove(&id) {
                let _ = entry.cancel.send(true);
            }
        }
    }

    pub(super) async fn cancel_btws_for_seat(&self, seat_id: &SeatId) {
        let mut active = self.active_btws.lock().await;
        let ids: Vec<String> = active
            .iter()
            .filter(|(_, entry)| entry.seat_id == *seat_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            if let Some(entry) = active.remove(&id) {
                let _ = entry.cancel.send(true);
            }
        }
    }

    async fn resolve_btw_workspace_cwd(
        &self,
        seat: &SeatInstance,
        project: &acr_core::domain::ProjectPod,
    ) -> CoreResult<String> {
        let bound = match self.store.lookup_seat_workspace(&seat.seat_id).await? {
            SeatWorkspaceLookup::ActiveWorktree(bound) => Some(bound),
            SeatWorkspaceLookup::NoBinding => None,
            SeatWorkspaceLookup::InactiveWorktree { state } => {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    format!("seat worktree binding is inactive (`{state}`)"),
                ));
            }
        };
        let Some(repo_path) = project.repo_path.as_deref() else {
            let path = self
                .worktrees
                .ensure_app_folder(&seat.project_id)
                .await?
                .to_string_lossy()
                .into_owned();
            let check_path = path.clone();
            tokio::task::spawn_blocking(move || {
                crate::workspaces::verify_shared_folder(std::path::Path::new(&check_path))
            })
            .await
            .map_err(|_| CoreError::Storage("workspace check task failed".into()))??;
            return Ok(path);
        };
        if let Some(bound) = bound {
            if let Some(worktree) = self
                .store
                .seat_managed_worktree(&seat.seat_id, &bound)
                .await?
                .filter(|wt| {
                    wt.repo_path == repo_path
                        || acr_core::sqlite::world::repo_paths_equal(
                            std::path::Path::new(&wt.repo_path),
                            std::path::Path::new(repo_path),
                        )
                })
            {
                if !self.worktrees.is_intact(&worktree) {
                    return Err(CoreError::rejected(
                        RejectionCode::Conflict,
                        "the seat's worktree no longer belongs to its repository",
                    ));
                }
                return Ok(worktree.worktree_path);
            }
        }
        let repo_owned = repo_path.to_owned();
        let check_path = repo_owned.clone();
        tokio::task::spawn_blocking(move || {
            crate::workspaces::verify_shared_folder(std::path::Path::new(&check_path))
        })
        .await
        .map_err(|_| CoreError::Storage("workspace check task failed".into()))??;
        Ok(repo_owned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonHandle;

    #[tokio::test]
    async fn btw_streams_ephemerally_cancels_cleanly_and_enforces_remote_scopes() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        let seat = seats
            .iter()
            .find(|s| s.harness != HarnessKind::Byok)
            .expect("seeded non-BYOK seat")
            .clone();
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        // 1) Command catalog exposes /btw at baseline and preserves it across live updates.
        let catalog = daemon.list_commands(&seat.seat_id).await.unwrap();
        assert!(catalog.entries.iter().any(|e| e.command_id == "btw"));
        daemon
            .set_seat_command_catalog(CommandCatalog {
                seat_id: seat.seat_id.clone(),
                catalog_revision: 2,
                scope: None,
                stale: false,
                cached: false,
                entries: vec![],
                updated_at: Utc::now(),
            })
            .await;
        let updated_catalog = daemon.list_commands(&seat.seat_id).await.unwrap();
        assert!(updated_catalog
            .entries
            .iter()
            .any(|e| e.command_id == "btw"));

        // 2) Streaming /btw writes zero chat entries and emits starting -> streaming -> completed.
        let chat_req = || acr_core::sqlite::chat::ChatHistoryRequest {
            thread_key: Some(seat.seat_id.clone()),
            before_seq: None,
            limit: Some(100),
            expected_daemon_epoch: daemon.daemon_epoch(),
        };
        let before_chat = daemon
            .store()
            .chat_history(&Principal::Desktop, chat_req())
            .await
            .unwrap();
        let before_count: usize = before_chat.threads.iter().map(|t| t.entries.len()).sum();
        let mut rx = daemon.subscribe_events();
        let started = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "What does this seat own?".into(),
                Some(daemon.daemon_epoch()),
            )
            .await
            .unwrap();
        assert_eq!(started.seat_id, seat.seat_id);

        let mut phases = Vec::new();
        let mut saw_tool = false;
        let mut final_reply = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated {
                btw_id,
                phase,
                final_text,
                tool_activity,
                ..
            })) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await
            {
                if btw_id != started.btw_id {
                    continue;
                }
                phases.push(phase);
                if tool_activity.is_some() {
                    saw_tool = true;
                }
                if phase == BtwPhase::Completed {
                    final_reply = final_text;
                    break;
                }
            }
        }
        assert!(phases.contains(&BtwPhase::Starting));
        assert!(phases.contains(&BtwPhase::Streaming));
        assert!(phases.contains(&BtwPhase::Completed));
        assert!(saw_tool);
        assert_eq!(
            final_reply.as_deref(),
            Some("fake-btw: What does this seat own?")
        );

        let after_chat = daemon
            .store()
            .chat_history(&Principal::Desktop, chat_req())
            .await
            .unwrap();
        let after_count: usize = after_chat.threads.iter().map(|t| t.entries.len()).sum();
        assert_eq!(before_count, after_count);

        // 3) Slow /btw can be cancelled cleanly and enforces RemoteDevice scope checks.
        let slow = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow: check something".into(),
                None,
            )
            .await
            .unwrap();

        let other_scopes = vec!["companion:write".into(), "seat:other-seat".into()];
        let other_device = Principal::RemoteDevice {
            device_id: "dev-other".into(),
            scopes: other_scopes.clone(),
        };
        // Register active device grant so revocation check passes and resource scope check triggers.
        daemon
            .store()
            .enroll_device(&"dev-other".into(), "Other", &other_scopes)
            .await
            .unwrap();
        assert_eq!(
            daemon
                .start_btw_question(&other_device, &seat.seat_id, "hi".into(), None)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );
        assert_eq!(
            daemon
                .cancel_btw_question(&other_device, &slow.btw_id)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );

        let cancel_res = daemon
            .cancel_btw_question(&Principal::Desktop, &slow.btw_id)
            .await
            .unwrap();
        assert!(cancel_res.cancelled);

        let mut saw_cancelled = false;
        let cancel_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < cancel_deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated { btw_id, phase, .. })) =
                tokio::time::timeout(Duration::from_millis(400), rx.recv()).await
            {
                if btw_id == slow.btw_id && phase == BtwPhase::Cancelled {
                    saw_cancelled = true;
                    break;
                }
            }
        }
        assert!(saw_cancelled);
    }

    #[tokio::test]
    async fn btw_cancels_on_trust_revocation_and_seat_retirement_and_rejects_retired_seat() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        let seat = seats
            .iter()
            .find(|s| s.harness != HarnessKind::Byok)
            .expect("seeded non-BYOK seat")
            .clone();
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let mut rx = daemon.subscribe_events();

        // 1) Active /btw is cancelled when project trust is revoked (`interrupt_project_for_trust`).
        let slow_trust = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow: trust revoke test".into(),
                None,
            )
            .await
            .unwrap();
        daemon
            .runtime()
            .interrupt_project_for_trust(&seat.project_id)
            .await
            .unwrap();
        let mut saw_trust_cancel = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated { btw_id, phase, .. })) =
                tokio::time::timeout(Duration::from_millis(400), rx.recv()).await
            {
                if btw_id == slow_trust.btw_id && phase == BtwPhase::Cancelled {
                    saw_trust_cancel = true;
                    break;
                }
            }
        }
        assert!(saw_trust_cancel, "interrupt_project_for_trust must cancel active /btw");

        // 2) Active /btw is cancelled on seat retirement, and retired seats reject new /btw.
        let slow_retire = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow: retire test".into(),
                None,
            )
            .await
            .unwrap();
        daemon
            .runtime()
            .retire_managed_seat(&seat.seat_id)
            .await
            .unwrap();
        let mut saw_retire_cancel = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated { btw_id, phase, .. })) =
                tokio::time::timeout(Duration::from_millis(400), rx.recv()).await
            {
                if btw_id == slow_retire.btw_id && phase == BtwPhase::Cancelled {
                    saw_retire_cancel = true;
                    break;
                }
            }
        }
        assert!(saw_retire_cancel, "retiring a seat must cancel its active /btw");

        let retired_err = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "after retirement".into(),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(
            retired_err.to_wire_rejection().code,
            RejectionCode::SeatNotFound
        );
    }

    #[tokio::test]
    async fn btw_uses_current_workspace_and_drops_mismatched_trust_or_cwd_resume() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        let seat = seats
            .iter()
            .find(|s| s.harness != HarnessKind::Byok)
            .expect("seeded non-BYOK seat")
            .clone();
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        // Record a prior harness session pointing at a different directory AND mismatched trust.
        let foreign_dir = std::env::temp_dir().join(format!("acr-btw-foreign-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&foreign_dir).unwrap();
        daemon
            .store()
            .record_harness_session(
                &"conn-btw-foreign".into(),
                &seat.seat_id,
                seat.harness,
                "1.0.0",
                "schema",
                None,
                &foreign_dir.to_string_lossy(),
                acr_core::domain::TrustProfile::UserTrusted,
                None,
                1,
            )
            .await
            .unwrap();
        daemon
            .store()
            .bind_harness_session_id(&"conn-btw-foreign".into(), "sess-foreign")
            .await
            .unwrap();

        // Starter project is untrusted (no review hash), so `launch_trust` resolves to Untrusted
        // and the current workspace differs from `foreign_dir`; the stale session MUST NOT be
        // reused as `source_session_id`.
        let started = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "Check trust boundary".into(),
                None,
            )
            .await
            .unwrap();
        assert!(
            !started.forked_from_session,
            "mismatched trust/cwd resume session must not be passed as source_session_id"
        );
        let _ = std::fs::remove_dir_all(&foreign_dir);
    }

    #[tokio::test]
    async fn btw_rejects_invalidated_live_session_and_cancels_on_project_rebind() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        let seat = seats
            .iter()
            .find(|s| s.harness != HarnessKind::Byok)
            .expect("seeded non-BYOK seat")
            .clone();
        let fake_driver = Arc::new(acr_drivers::FakeDriver::new(seat.harness));
        let _ = daemon.runtime().register_driver(fake_driver.clone()).await;

        let current_cwd = daemon
            .runtime()
            .worktrees
            .ensure_app_folder(&seat.project_id)
            .await
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let plan = fake_driver
            .prepare_launch(acr_drivers::protocol::DriverLaunchRequest {
                connection_id: "conn-live-invalid".into(),
                seat_id: seat.seat_id.clone(),
                harness: seat.harness,
                daemon_epoch: daemon.daemon_epoch(),
                conn_gen: 1,
                canonical_cwd: current_cwd.clone(),
                model_slug: seat.model_slug.clone(),
                effort: seat.effort.clone(),
                approval_mode: seat.approval_mode,
                autonomy_mode: seat.autonomy_mode,
                collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
                trust_profile: acr_core::domain::TrustProfile::Untrusted,
                resume_binding: None,
                mcp_config_path: None,
                world_skill_dir: None,
                port_base: 43200,
                env_allowlist: std::collections::BTreeMap::new(),
            })
            .await
            .unwrap();
        let (session, _channels) = fake_driver.spawn_session(plan).await.unwrap();
        let mut live_fence = session.fence().clone();
        live_fence.harness_session_id = Some("live-sess-123".into());
        let briefing = daemon
            .runtime()
            .seat_briefing(&seat.seat_id)
            .await
            .unwrap()
            .next_launch;
        daemon.runtime().live_sessions.write().await.insert(
            seat.seat_id.clone(),
            LiveSessionHandle {
                session: session.into(),
                fence: live_fence.clone(),
                operation_id: None,
                canonical_cwd: current_cwd.clone(),
                trust_profile: acr_core::domain::TrustProfile::Untrusted,
                active_turn_id: Arc::new(RwLock::new(None)),
                steer_inflight: Arc::new(Mutex::new(())),
                steer_boundary_tx: None,
                briefing,
                isolate_project_config: true,
                policy_stop: Arc::new(Notify::new()),
            },
        );

        // 1) Valid live-only session (no persisted harness_sessions row yet) is eligible for /btw fork.
        let valid_started = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "Valid live fork".into(),
                None,
            )
            .await
            .unwrap();
        assert!(
            valid_started.forked_from_session,
            "matching non-invalidated live-only session should be reused for /btw"
        );

        // 2) Persist & bind the same connection in `harness_sessions`, then mark it invalidated:
        //    invalidation must block BOTH the persisted resume tuple AND the live-session fallback.
        daemon
            .store()
            .record_harness_session(
                &live_fence.connection_id,
                &seat.seat_id,
                seat.harness,
                "1.0.0",
                "schema",
                None,
                &current_cwd,
                acr_core::domain::TrustProfile::Untrusted,
                None,
                live_fence.conn_gen,
            )
            .await
            .unwrap();
        daemon
            .store()
            .bind_harness_session_id(&live_fence.connection_id, "live-sess-123")
            .await
            .unwrap();
        daemon
            .runtime()
            .invalidated_resume_connections
            .lock()
            .unwrap()
            .insert(live_fence.connection_id.clone(), std::time::Instant::now());
        let invalidated_started = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "After invalidation".into(),
                None,
            )
            .await
            .unwrap();
        assert!(
            !invalidated_started.forked_from_session,
            "invalidated live and persisted session must not be reused for /btw"
        );
        daemon.runtime().live_sessions.write().await.remove(&seat.seat_id);

        // 3) Rebinding the project (`invalidate_project_resume_bindings`) cancels active /btw.
        let mut rx = daemon.subscribe_events();
        let slow = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow: rebind test".into(),
                None,
            )
            .await
            .unwrap();
        daemon
            .runtime()
            .invalidate_project_resume_bindings(&seat.project_id)
            .await;
        let mut saw_cancelled = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated { btw_id, phase, .. })) =
                tokio::time::timeout(Duration::from_millis(400), rx.recv()).await
            {
                if btw_id == slow.btw_id && phase == BtwPhase::Cancelled {
                    saw_cancelled = true;
                    break;
                }
            }
        }
        assert!(
            saw_cancelled,
            "project rebind (invalidate_project_resume_bindings) must cancel active /btw"
        );

        // 4) Managed worktree matching helper accepts worktrees from the current repo and
        //    rejects worktrees from a previously bound repo.
        let repo_a = std::env::temp_dir().join(format!("acr-btw-repo-a-{}", Uuid::new_v4()));
        let wt_a = std::env::temp_dir().join(format!("acr-btw-wt-a-{}", Uuid::new_v4()));
        let repo_b = std::env::temp_dir().join(format!("acr-btw-repo-b-{}", Uuid::new_v4()));
        daemon
            .store()
            .record_managed_worktree(&acr_core::sqlite::ManagedWorktree {
                worktree_id: "wt-btw-1".into(),
                project_id: seat.project_id.clone(),
                seat_id: seat.seat_id.clone(),
                repo_path: repo_a.to_string_lossy().into_owned(),
                repo_common_dir: repo_a.join(".git").to_string_lossy().into_owned(),
                worktree_path: wt_a.to_string_lossy().into_owned(),
                branch_ref: "refs/heads/acr/wt-btw-1".into(),
                base_oid: "0123456789abcdef0123456789abcdef01234567".into(),
                created_at: Utc::now().to_rfc3339(),
            })
            .await
            .unwrap();
        assert!(daemon
            .store()
            .project_managed_worktree_matches_repo(
                &seat.project_id,
                &repo_a.to_string_lossy(),
                &wt_a.to_string_lossy(),
            )
            .await
            .unwrap());
        assert!(!daemon
            .store()
            .project_managed_worktree_matches_repo(
                &seat.project_id,
                &repo_b.to_string_lossy(),
                &wt_a.to_string_lossy(),
            )
            .await
            .unwrap());
    }
}
