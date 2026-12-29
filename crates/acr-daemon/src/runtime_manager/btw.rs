//! Ephemeral read-only `/btw` side-question runner.
//!
//! Runs completely out-of-band from the seat's main turn slot:
//! - Zero SQLite writes, zero `operations`, zero `chat_entries`, zero `WorkspaceWriterLease`.
//! - Safe to invoke concurrently while the seat is actively executing a turn.
//! - Cancels any prior in-flight `/btw` on the same seat and enforces a 120s wall-clock cap.

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use acr_core::btw::{BtwCancelResult, BtwPhase, BtwStartRequest, BtwStartResult};
use acr_core::domain::{HarnessKind, SeatInstance};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{DaemonEpoch, ProjectId, SeatId};
use acr_core::policy::Principal;
use acr_core::sqlite::seats::SeatWorkspaceLookup;
use acr_drivers::btw::{BtwDriverEvent, BtwSession, BtwSessionOpenRequest, BtwTurnRequest};
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

use super::*;

const DEFAULT_BTW_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_BTW_PROMPT_CHARS: usize = 32_768;

struct ActiveBtwTurn {
    turn_number: u32,
    cancel_tx: watch::Sender<bool>,
}

struct BtwTurnRuntime {
    turn_counter: u32,
    active_turn: Option<ActiveBtwTurn>,
    idle_timer: Option<tokio::task::JoinHandle<()>>,
    ephemeral_run_keys: Vec<String>,
    closed: bool,
}

/// Everything published about the newest question, so a client that missed events while its
/// connection was down can catch up.
struct BtwTurnView {
    turn: u32,
    phase: BtwPhase,
    entries: Vec<acr_core::sqlite::chat::ChatEntry>,
    error: Option<String>,
}

pub(super) struct ActiveBtw {
    pub(super) btw_id: String,
    pub(super) seat_id: SeatId,
    pub(super) project_id: ProjectId,
    pub(super) canonical_cwd: String,
    pub(super) daemon_epoch: DaemonEpoch,
    pub(super) turn_timeout: Duration,
    pub(super) attachment_support: acr_core::attachments::AttachmentSupport,
    pub(super) forked_from_session: AtomicBool,
    pub(super) seq_offset: AtomicI64,
    pub(super) driver_session: Arc<dyn BtwSession>,
    turn_done_notify: Arc<Notify>,
    state: Mutex<BtwTurnRuntime>,
    view: std::sync::Mutex<BtwTurnView>,
}

impl ActiveBtw {
    fn forked(&self) -> bool {
        self.forked_from_session.load(Ordering::Acquire)
    }

    /// Records one published update; `entries` holds only what changed.
    fn record(
        &self,
        turn: u32,
        phase: BtwPhase,
        entries: &[acr_core::sqlite::chat::ChatEntry],
        error: Option<&String>,
    ) {
        let mut view = self.view.lock().unwrap_or_else(|e| e.into_inner());
        if view.turn != turn {
            view.entries.clear();
        }
        view.turn = turn;
        view.phase = phase;
        view.error = error.cloned();
        for entry in entries {
            match view.entries.iter_mut().find(|known| known.id == entry.id) {
                Some(known) => known.clone_from(entry),
                None => view.entries.push(entry.clone()),
            }
        }
    }

    /// The newest question's state as one event.
    fn snapshot(&self) -> DaemonEvent {
        let view = self.view.lock().unwrap_or_else(|e| e.into_inner());
        DaemonEvent::BtwUpdated {
            daemon_epoch: self.daemon_epoch,
            btw_id: self.btw_id.clone(),
            seat_id: self.seat_id.clone(),
            phase: view.phase,
            turn: Some(view.turn),
            entries: view.entries.clone(),
            error: view.error.clone(),
            forked_from_session: self.forked(),
        }
    }
}

fn authorize_btw_resource_scope(
    principal: &Principal,
    project_id: &str,
    seat_id: &str,
) -> CoreResult<()> {
    if let Principal::RemoteDevice { .. } = principal {
        let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(principal);
        if let Some(allowed) = proj_allow {
            if !allowed.iter().any(|p| p == project_id) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "Companion device grant does not include target seat's project",
                ));
            }
        }
        if let Some(allowed) = seat_allow {
            if !allowed.iter().any(|s| s == seat_id) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "Companion device grant does not include target seat",
                ));
            }
        }
    }
    Ok(())
}

impl RuntimeManager {
    #[cfg(test)]
    pub(crate) fn set_test_btw_idle_timeout(&self, timeout: Duration) {
        *self
            .btw_idle_timeout
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = timeout;
    }

    #[cfg(test)]
    pub(crate) fn set_test_btw_turn_timeout(&self, timeout: Option<Duration>) {
        *self
            .btw_turn_timeout_override
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = timeout;
    }

    #[cfg(test)]
    pub(crate) fn set_test_btw_timeout_settle_grace(&self, grace: Duration) {
        *self
            .btw_timeout_settle_grace
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = grace;
    }

    fn effective_btw_idle_timeout(&self) -> Duration {
        *self
            .btw_idle_timeout
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn effective_btw_timeout_settle_grace(&self) -> Duration {
        *self
            .btw_timeout_settle_grace
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    async fn btw_attachment_support(
        &self,
        seat: &SeatInstance,
        model_slug: &str,
        use_live_main_session: bool,
    ) -> acr_core::attachments::AttachmentSupport {
        if use_live_main_session {
            if let Some(live) = self.live_sessions.read().await.get(&seat.seat_id) {
                if let Some(support) = live.session.prompt_attachment_support() {
                    return support;
                }
            }
        }
        let providers = self.provider_smart_health.read().await;
        crate::prompt_attachments::provider_attachment_support(
            providers.get(&seat.harness),
            seat.harness,
            model_slug,
        )
    }

    /// Starts an ephemeral, read-only `/btw` side chat on `seat`, or asks a follow-up question in
    /// the open side chat identified by `request.btw_id`, without touching SQLite chat/operation
    /// tables or acquiring a `WorkspaceWriterLease`.
    pub(crate) async fn start_btw_question(
        &self,
        principal: &Principal,
        seat: &SeatInstance,
        request: BtwStartRequest,
    ) -> CoreResult<BtwStartResult> {
        let trimmed = request.prompt.trim().to_owned();
        if trimmed.is_empty() && request.attachment_ids.is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Side question prompt or attachments cannot both be empty",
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

        // Follow-up in an existing open side chat.
        if let Some(existing_id) = request
            .btw_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            return self
                .ask_followup_btw(
                    principal,
                    seat,
                    existing_id,
                    trimmed,
                    request.attachment_ids,
                    request.mentions,
                )
                .await;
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

        let project = self.verified_side_project(&seat).await?;
        let trust_profile = launch_trust(seat.trust_profile, project.repo_trust_hash.as_deref());
        let canonical_cwd = self.resolve_side_workspace_cwd(&seat, &project).await?;

        if !request.mentions.is_empty() {
            crate::file_mentions::validate_paths(
                std::path::Path::new(&canonical_cwd),
                &request.mentions,
            )?;
        }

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

        let settings = self.store.load_guild_settings().await.ok();
        let max_attachments = settings
            .as_ref()
            .map(|s| {
                s.effective_u32("limits.attachmentsPerMessage", None)
                    .clamp(5, 100) as usize
            })
            .unwrap_or(acr_core::attachments::PROMPT_FILE_LIMIT);
        if request.attachment_ids.len() > max_attachments {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("at most {max_attachments} attachments may be sent in one message"),
            ));
        }
        let btw_model_override = settings
            .as_ref()
            .and_then(|s| s.effective_btw_model(seat.harness));
        let model_slug = btw_model_override
            .clone()
            .unwrap_or_else(|| seat.model_slug.clone());
        let effort = settings
            .as_ref()
            .and_then(|s| s.effective_btw_effort(seat.harness))
            .or_else(|| seat.effort.clone());
        #[cfg(test)]
        let test_timeout_override = *self
            .btw_turn_timeout_override
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        #[cfg(not(test))]
        let test_timeout_override: Option<Duration> = None;
        let turn_timeout = test_timeout_override.unwrap_or_else(|| {
            settings
                .as_ref()
                .map(|s| Duration::from_secs(s.effective_btw_timeout_secs(seat.harness).clamp(30, 600)))
                .unwrap_or(DEFAULT_BTW_TIMEOUT)
        });
        // Determine attachment support ONCE for the actual model this `/btw` fork will run on.
        // When `btw.model` is configured, resolve from provider capabilities for that model rather
        // than inheriting the main live session's model-specific limits.
        let attachment_support = self
            .btw_attachment_support(&seat, &model_slug, btw_model_override.is_none())
            .await;

        let btw_id = format!("btw-{}", Uuid::new_v4().simple());
        let run_key = format!("{btw_id}-t1");
        let staged_attachments = if request.attachment_ids.is_empty() {
            Vec::new()
        } else {
            let Some(store) = &self.attachment_store else {
                return Err(CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "Attachment store is unavailable",
                ));
            };
            store
                .stage_ephemeral(
                    &self.store,
                    principal,
                    &run_key,
                    &request.attachment_ids,
                    seat.harness,
                    &attachment_support,
                )
                .await?
        };

        let daemon_epoch = self.store.daemon_epoch();
        let port_base = match self.allocate_seat_port_base(&seat.seat_id).await {
            Ok(port) => port,
            Err(err) => {
                if !staged_attachments.is_empty() {
                    if let Some(store) = &self.attachment_store {
                        let _ = store.remove_ephemeral_run(&run_key).await;
                    }
                }
                return Err(err);
            }
        };
        let open_req = BtwSessionOpenRequest {
            btw_id: btw_id.clone(),
            seat_id: seat.seat_id.clone(),
            canonical_cwd: canonical_cwd.clone(),
            model_slug,
            effort,
            trust_profile,
            source_session_id,
            claude_resume_at,
            port_base,
            turn_timeout,
        };
        let driver_session = match driver.open_btw_session(open_req).await {
            Ok(session) => session,
            Err(err) => {
                if !staged_attachments.is_empty() {
                    if let Some(store) = &self.attachment_store {
                        let _ = store.remove_ephemeral_run(&run_key).await;
                    }
                }
                return Err(err.into());
            }
        };
        let initial_forked = driver_session.forked_from_session();
        let (cancel_tx, cancel_rx) = watch::channel(false);

        let session = Arc::new(ActiveBtw {
            btw_id: btw_id.clone(),
            seat_id: seat.seat_id.clone(),
            project_id: seat.project_id.clone(),
            canonical_cwd,
            daemon_epoch,
            turn_timeout,
            attachment_support,
            forked_from_session: AtomicBool::new(initial_forked),
            seq_offset: AtomicI64::new(0),
            driver_session,
            turn_done_notify: Arc::new(Notify::new()),
            state: Mutex::new(BtwTurnRuntime {
                turn_counter: 1,
                active_turn: Some(ActiveBtwTurn {
                    turn_number: 1,
                    cancel_tx: cancel_tx.clone(),
                }),
                idle_timer: None,
                ephemeral_run_keys: if staged_attachments.is_empty() {
                    Vec::new()
                } else {
                    vec![run_key]
                },
                closed: false,
            }),
            view: std::sync::Mutex::new(BtwTurnView {
                turn: 1,
                phase: BtwPhase::Starting,
                entries: Vec::new(),
                error: None,
            }),
        });

        // Atomically replace any prior open /btw for this seat and register the new one while
        // still holding the project policy lock so a concurrent trust revocation cannot miss it.
        let replaced = {
            let mut active = self.active_btws.lock().await;
            let stale_ids: Vec<String> = active
                .iter()
                .filter(|(_, entry)| entry.seat_id == seat.seat_id)
                .map(|(id, _)| id.clone())
                .collect();
            let mut removed = Vec::with_capacity(stale_ids.len());
            for stale_id in stale_ids {
                if let Some(prev) = active.remove(&stale_id) {
                    removed.push(prev);
                }
            }
            active.insert(btw_id.clone(), Arc::clone(&session));
            removed
        };
        drop(_policy_guard);

        for prev in replaced {
            self.teardown_btw_session(prev, true).await;
        }

        self.spawn_btw_turn(
            Arc::clone(&session),
            seat.clone(),
            1,
            btw_id.clone(),
            trimmed,
            staged_attachments,
            request.mentions,
            cancel_tx,
            cancel_rx,
        );

        Ok(BtwStartResult {
            btw_id,
            seat_id: seat.seat_id,
            forked_from_session: initial_forked,
            turn: Some(1),
        })
    }

    async fn ask_followup_btw(
        &self,
        principal: &Principal,
        seat: &SeatInstance,
        btw_id: &str,
        prompt: String,
        attachment_ids: Vec<String>,
        mentions: Vec<acr_core::policy::FileMention>,
    ) -> CoreResult<BtwStartResult> {
        let session = {
            let active = self.active_btws.lock().await;
            active.get(btw_id).cloned()
        }
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::NotFound,
                "Side chat has ended; start a new /btw",
            )
        })?;
        if session.seat_id != seat.seat_id || session.project_id != seat.project_id {
            return Err(CoreError::rejected(
                RejectionCode::NotFound,
                "Side chat does not belong to target seat",
            ));
        }
        authorize_btw_resource_scope(principal, &session.project_id, &session.seat_id)?;

        // If the previous turn is still finishing cancellation, wait for it to settle cleanly
        // (outside the project policy lock) instead of failing with Conflict.
        let stop_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            let notified = session.turn_done_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let waiting_for_stop = {
                let state = session.state.lock().await;
                if state.closed {
                    return Err(CoreError::rejected(
                        RejectionCode::NotFound,
                        "Side chat has ended; start a new /btw",
                    ));
                }
                match &state.active_turn {
                    Some(active) if *active.cancel_tx.borrow() => true,
                    Some(_) => {
                        return Err(CoreError::rejected(
                            RejectionCode::Conflict,
                            "A side question is already running in this side chat",
                        ));
                    }
                    None => false,
                }
            };
            if !waiting_for_stop {
                break;
            }
            if tokio::time::timeout_at(stop_deadline, notified)
                .await
                .is_err()
            {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "Previous side question is still stopping",
                ));
            }
        }

        let _policy_guard = self.lock_project_policy(&seat.project_id).await;
        let seat = self.store.get_seat(&seat.seat_id).await?;
        if seat.lifecycle_state != acr_core::domain::SeatLifecycleState::Active {
            return Err(CoreError::rejected(
                RejectionCode::SeatNotFound,
                "seat is retired",
            ));
        }
        let _ = self.verified_side_project(&seat).await?;

        let settings = self.store.load_guild_settings().await.ok();
        let max_attachments = settings
            .as_ref()
            .map(|s| {
                s.effective_u32("limits.attachmentsPerMessage", None)
                    .clamp(5, 100) as usize
            })
            .unwrap_or(acr_core::attachments::PROMPT_FILE_LIMIT);
        if attachment_ids.len() > max_attachments {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("at most {max_attachments} attachments may be sent in one message"),
            ));
        }

        if !mentions.is_empty() {
            crate::file_mentions::validate_paths(
                std::path::Path::new(&session.canonical_cwd),
                &mentions,
            )?;
        }

        // Peek the next turn number WITHOUT aborting `idle_timer` yet: if staging attachments or
        // any check fails before the new turn is committed, the existing idle timer MUST keep
        // running so the idle session still expires on schedule.
        let (turn_number, cancel_rx, run_key) = {
            let state = session.state.lock().await;
            if state.closed {
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    "Side chat has ended; start a new /btw",
                ));
            }
            if state.active_turn.is_some() {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "A side question is already running in this side chat",
                ));
            }
            let next_turn = state.turn_counter.saturating_add(1);
            let run_key = format!("{btw_id}-t{next_turn}");
            (next_turn, watch::channel(false), run_key)
        };
        let (cancel_tx, cancel_rx) = cancel_rx;

        let staged_attachments = if attachment_ids.is_empty() {
            Vec::new()
        } else {
            let Some(store) = &self.attachment_store else {
                return Err(CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "Attachment store is unavailable",
                ));
            };
            store
                .stage_ephemeral(
                    &self.store,
                    principal,
                    &run_key,
                    &attachment_ids,
                    seat.harness,
                    &session.attachment_support,
                )
                .await?
        };

        {
            let mut state = session.state.lock().await;
            if state.closed {
                if !staged_attachments.is_empty() {
                    if let Some(store) = &self.attachment_store {
                        let _ = store.remove_ephemeral_run(&run_key).await;
                    }
                }
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    "Side chat has ended; start a new /btw",
                ));
            }
            if state.active_turn.is_some() {
                if !staged_attachments.is_empty() {
                    if let Some(store) = &self.attachment_store {
                        let _ = store.remove_ephemeral_run(&run_key).await;
                    }
                }
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "A side question is already running in this side chat",
                ));
            }
            // Only abort the idle timer now that the follow-up turn is atomically committed.
            if let Some(timer) = state.idle_timer.take() {
                timer.abort();
            }
            state.turn_counter = turn_number;
            state.active_turn = Some(ActiveBtwTurn {
                turn_number,
                cancel_tx: cancel_tx.clone(),
            });
            if !staged_attachments.is_empty() {
                state.ephemeral_run_keys.push(run_key.clone());
            }
        }
        drop(_policy_guard);

        let turn_key = format!("{btw_id}-t{turn_number}");
        self.spawn_btw_turn(
            Arc::clone(&session),
            seat.clone(),
            turn_number,
            turn_key,
            prompt,
            staged_attachments,
            mentions,
            cancel_tx,
            cancel_rx,
        );

        Ok(BtwStartResult {
            btw_id: session.btw_id.clone(),
            seat_id: seat.seat_id,
            forked_from_session: session.forked(),
            turn: Some(turn_number),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_btw_turn(
        &self,
        session: Arc<ActiveBtw>,
        seat: SeatInstance,
        turn_number: u32,
        turn_key: String,
        prompt: String,
        attachments: Vec<acr_drivers::PromptFile>,
        mentions: Vec<acr_core::policy::FileMention>,
        cancel_tx: watch::Sender<bool>,
        cancel_rx: watch::Receiver<bool>,
    ) {
        let daemon_epoch = session.daemon_epoch;
        let initial_forked = session.forked();
        session.record(turn_number, BtwPhase::Starting, &[], None);
        let _ = self.events_tx.send(DaemonEvent::BtwUpdated {
            daemon_epoch,
            btw_id: session.btw_id.clone(),
            seat_id: session.seat_id.clone(),
            phase: BtwPhase::Starting,
            turn: Some(turn_number),
            entries: Vec::new(),
            error: None,
            forked_from_session: initial_forked,
        });

        let events_tx = self.events_tx.clone();
        let active_btws = Arc::clone(&self.active_btws);
        let attachment_store = self.attachment_store.clone();
        let idle_timeout = self.effective_btw_idle_timeout();
        let settle_grace = self.effective_btw_timeout_settle_grace();

        tokio::spawn(async move {
            use acr_core::sqlite::chat::ChatTurnStatus;
            let (ev_tx, mut ev_rx) = mpsc::channel::<BtwDriverEvent>(128);
            let cancel_watch = cancel_rx.clone();
            let turn_req = BtwTurnRequest {
                turn_key: turn_key.clone(),
                turn_number,
                prompt,
                attachments,
                mentions,
            };

            let base_seq = session.seq_offset.load(Ordering::Acquire);
            let mut max_seq = base_seq;
            let mut transcript = crate::chat::ChatTranscript::new(&seat);
            let mut forked = initial_forked;
            let publish = |phase, mut entries: Vec<acr_core::sqlite::chat::ChatEntry>, error: Option<String>, forked_from_session, max_seq: &mut i64| {
                for entry in &mut entries {
                    entry.seq += base_seq;
                    if entry.seq > *max_seq {
                        *max_seq = entry.seq;
                    }
                }
                session.record(turn_number, phase, &entries, error.as_ref());
                let _ = events_tx.send(DaemonEvent::BtwUpdated {
                    daemon_epoch,
                    btw_id: session.btw_id.clone(),
                    seat_id: session.seat_id.clone(),
                    phase,
                    turn: Some(turn_number),
                    entries,
                    error,
                    forked_from_session,
                });
            };

            let mut completed = false;
            let mut timed_out = false;
            let mut transport_closed = false;

            // Keep `driver_fut` inside this dedicated scope so it is ALWAYS dropped (releasing any
            // internal driver session mutex held by `ask`) BEFORE `publish` and BEFORE calling
            // `driver_session.close().await`!
            let error = {
                let driver_session = Arc::clone(&session.driver_session);
                let driver_fut = driver_session.ask(turn_req, ev_tx, cancel_rx);
                tokio::pin!(driver_fut);

                let mut tick = tokio::time::interval(Duration::from_millis(50));
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                let mut dirty = false;
                let mut driver_result = None;
                let mut receive = true;
                let timeout_secs = session.turn_timeout.as_secs();
                let timeout = tokio::time::sleep(session.turn_timeout);
                tokio::pin!(timeout);

                let loop_err = loop {
                    if !receive {
                        if let Some(error) = driver_result.take() {
                            break error;
                        }
                    }
                    tokio::select! {
                        biased;
                        _ = &mut timeout => {
                            timed_out = true;
                            break Some(format!("Side question timed out after {timeout_secs}s"));
                        }
                        _ = tick.tick(), if dirty => {
                            let batch = transcript.side_question_batch(None);
                            if !batch.is_empty() {
                                publish(BtwPhase::Streaming, batch, None, forked, &mut max_seq);
                            }
                            dirty = false;
                        }
                        event = ev_rx.recv(), if receive => match event {
                            Some(BtwDriverEvent::Started { forked_from_session }) => {
                                forked = forked_from_session;
                                session
                                    .forked_from_session
                                    .store(forked_from_session, Ordering::Release);
                                publish(BtwPhase::Streaming, Vec::new(), None, forked, &mut max_seq);
                            }
                            Some(BtwDriverEvent::Chat(event)) => {
                                transcript.push_side_question(&turn_key, *event);
                                dirty = true;
                            }
                            Some(BtwDriverEvent::Completed) => completed = true,
                            None => receive = false,
                        },
                        result = &mut driver_fut, if driver_result.is_none() => {
                            ev_rx.close();
                            if matches!(result, Err(acr_drivers::DriverError::Closed)) {
                                transport_closed = true;
                            }
                            driver_result = Some(result.err().map(|err| {
                                acr_core::redaction::redact_sensitive_text(&err.to_string())
                            }));
                        }
                    }
                };

                if timed_out && driver_result.is_none() {
                    // Close `ev_rx` first so the driver cannot block on a full channel while
                    // interrupting, signal cancellation, and give the driver bounded time (> its
                    // internal 5s settle window) to drain the interrupted turn cleanly.
                    ev_rx.close();
                    let _ = cancel_tx.send(true);
                    match tokio::time::timeout(settle_grace, &mut driver_fut).await {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => {
                            if matches!(err, acr_drivers::DriverError::Closed) {
                                transport_closed = true;
                            }
                        }
                        Err(_) => {
                            // Driver failed to settle within grace window: drop `driver_fut` on
                            // scope exit and end the session so follow-ups cannot read stale output.
                            transport_closed = true;
                        }
                    }
                }
                loop_err
            };

            if session.driver_session.is_closed() {
                transport_closed = true;
            }

            let (phase, status, error) = if timed_out {
                (BtwPhase::Failed, ChatTurnStatus::Failed, error)
            } else if *cancel_watch.borrow() {
                (BtwPhase::Cancelled, ChatTurnStatus::Interrupted, None)
            } else if !completed && error.is_some() {
                (BtwPhase::Failed, ChatTurnStatus::Failed, error)
            } else {
                (BtwPhase::Completed, ChatTurnStatus::Completed, None)
            };
            publish(
                phase,
                transcript.side_question_batch(Some(status)),
                error,
                forked,
                &mut max_seq,
            );
            session.seq_offset.store(max_seq, Ordering::Release);

            // Clear active turn slot; if session is still open, schedule the idle timeout.
            // If the underlying transport died or timed out without settling, end the session cleanly.
            let should_end_now = {
                let mut state = session.state.lock().await;
                state.active_turn = None;
                let ended = if state.closed {
                    false
                } else if transport_closed {
                    state.closed = true;
                    true
                } else {
                    if let Some(prev_timer) = state.idle_timer.take() {
                        prev_timer.abort();
                    }
                    let idle_session = Arc::clone(&session);
                    let idle_btws = Arc::clone(&active_btws);
                    let idle_events = events_tx.clone();
                    let idle_attachments = attachment_store.clone();
                    state.idle_timer = Some(tokio::spawn(async move {
                        tokio::time::sleep(idle_timeout).await;
                        // Claim expiry under `state` FIRST (only when still open and idle) so a
                        // racing follow-up can never commit a turn on an already-removed session.
                        // Never hold `state` and `active_btws` simultaneously.
                        let run_keys = {
                            let mut st = idle_session.state.lock().await;
                            if st.closed || st.active_turn.is_some() {
                                return;
                            }
                            st.closed = true;
                            st.idle_timer = None;
                            std::mem::take(&mut st.ephemeral_run_keys)
                        };
                        {
                            let mut active = idle_btws.lock().await;
                            if active
                                .get(&idle_session.btw_id)
                                .is_some_and(|cur| Arc::ptr_eq(cur, &idle_session))
                            {
                                active.remove(&idle_session.btw_id);
                            }
                        }
                        idle_session.turn_done_notify.notify_waiters();
                        idle_session.driver_session.close().await;
                        if let Some(store) = idle_attachments {
                            for key in run_keys {
                                let _ = store.remove_ephemeral_run(&key).await;
                            }
                        }
                        let _ = idle_events.send(DaemonEvent::BtwUpdated {
                            daemon_epoch: idle_session.daemon_epoch,
                            btw_id: idle_session.btw_id.clone(),
                            seat_id: idle_session.seat_id.clone(),
                            phase: BtwPhase::Ended,
                            turn: None,
                            entries: Vec::new(),
                            error: None,
                            forked_from_session: idle_session.forked(),
                        });
                    }));
                    false
                };
                ended
            };
            session.turn_done_notify.notify_waiters();

            if should_end_now {
                let removed = active_btws.lock().await.remove(&session.btw_id);
                let target = removed.unwrap_or(session);
                let run_keys = {
                    let mut st = target.state.lock().await;
                    std::mem::take(&mut st.ephemeral_run_keys)
                };
                target.driver_session.close().await;
                if let Some(store) = attachment_store {
                    for key in run_keys {
                        let _ = store.remove_ephemeral_run(&key).await;
                    }
                }
                let _ = events_tx.send(DaemonEvent::BtwUpdated {
                    daemon_epoch: target.daemon_epoch,
                    btw_id: target.btw_id.clone(),
                    seat_id: target.seat_id.clone(),
                    phase: BtwPhase::Ended,
                    turn: None,
                    entries: Vec::new(),
                    error: None,
                    forked_from_session: target.forked(),
                });
            }
        });
    }

    async fn teardown_btw_session(&self, session: Arc<ActiveBtw>, emit_ended: bool) {
        let run_keys = {
            let mut state = session.state.lock().await;
            state.closed = true;
            if let Some(timer) = state.idle_timer.take() {
                timer.abort();
            }
            if let Some(active_turn) = state.active_turn.take() {
                let _ = active_turn.cancel_tx.send(true);
            }
            std::mem::take(&mut state.ephemeral_run_keys)
        };
        session.turn_done_notify.notify_waiters();
        session.driver_session.close().await;
        if let Some(store) = &self.attachment_store {
            for key in run_keys {
                let _ = store.remove_ephemeral_run(&key).await;
            }
        }
        if emit_ended {
            let _ = self.events_tx.send(DaemonEvent::BtwUpdated {
                daemon_epoch: session.daemon_epoch,
                btw_id: session.btw_id.clone(),
                seat_id: session.seat_id.clone(),
                phase: BtwPhase::Ended,
                turn: None,
                entries: Vec::new(),
                error: None,
                forked_from_session: session.forked(),
            });
        }
    }

    /// Cancels ONLY the currently running answer turn in `btw_id`. The side chat fork stays open
    /// for follow-up questions until explicitly closed (`close_btw`) or idle-expired.
    /// When `expected_turn` is `Some(n)`, compares the active turn number and extracts the cancel
    /// handle atomically under one lock so a late stop for turn `n-1` never stops turn `n`.
    pub(crate) async fn cancel_btw_question(
        &self,
        principal: &Principal,
        btw_id: &str,
        expected_turn: Option<u32>,
    ) -> CoreResult<BtwCancelResult> {
        let entry = {
            let active = self.active_btws.lock().await;
            active.get(btw_id).cloned()
        };
        let Some(entry) = entry else {
            return Ok(BtwCancelResult { cancelled: false });
        };
        authorize_btw_resource_scope(principal, &entry.project_id, &entry.seat_id)?;
        let cancel_tx = {
            let state = entry.state.lock().await;
            match &state.active_turn {
                Some(active)
                    if expected_turn.is_none_or(|wanted| wanted == active.turn_number) =>
                {
                    Some(active.cancel_tx.clone())
                }
                _ => None,
            }
        };
        if let Some(tx) = cancel_tx {
            let _ = tx.send(true);
            Ok(BtwCancelResult { cancelled: true })
        } else {
            Ok(BtwCancelResult { cancelled: false })
        }
    }

    /// The newest question of an open side chat, for a client that missed its events.
    pub(crate) async fn read_btw(
        &self,
        principal: &Principal,
        btw_id: &str,
    ) -> CoreResult<DaemonEvent> {
        let entry = {
            let active = self.active_btws.lock().await;
            active.get(btw_id).cloned()
        }
        .ok_or_else(|| CoreError::rejected(RejectionCode::NotFound, "Side chat has ended"))?;
        authorize_btw_resource_scope(principal, &entry.project_id, &entry.seat_id)?;
        Ok(entry.snapshot())
    }

    /// Permanently ends an open `/btw` side chat, tearing down its fork and cleaning up any
    /// temporary session data or staged attachments.
    pub(crate) async fn close_btw(
        &self,
        principal: &Principal,
        btw_id: &str,
    ) -> CoreResult<()> {
        let entry = {
            let active = self.active_btws.lock().await;
            active.get(btw_id).cloned()
        };
        let Some(entry) = entry else {
            return Ok(());
        };
        authorize_btw_resource_scope(principal, &entry.project_id, &entry.seat_id)?;
        let removed = self.active_btws.lock().await.remove(btw_id);
        if let Some(session) = removed {
            self.teardown_btw_session(session, true).await;
        }
        Ok(())
    }

    pub(super) async fn cancel_btws_for_project(&self, project_id: &str) {
        let removed: Vec<Arc<ActiveBtw>> = {
            let mut active = self.active_btws.lock().await;
            let ids: Vec<String> = active
                .iter()
                .filter(|(_, entry)| entry.project_id == project_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter().filter_map(|id| active.remove(&id)).collect()
        };
        for session in removed {
            self.teardown_btw_session(session, true).await;
        }
    }

    pub(super) async fn cancel_btws_for_seat(&self, seat_id: &SeatId) {
        let removed: Vec<Arc<ActiveBtw>> = {
            let mut active = self.active_btws.lock().await;
            let ids: Vec<String> = active
                .iter()
                .filter(|(_, entry)| entry.seat_id == *seat_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter().filter_map(|id| active.remove(&id)).collect()
        };
        for session in removed {
            self.teardown_btw_session(session, true).await;
        }
    }

    pub(super) async fn close_all_btws(&self) {
        let removed: Vec<Arc<ActiveBtw>> = {
            let mut active = self.active_btws.lock().await;
            active.drain().map(|(_, s)| s).collect()
        };
        for session in removed {
            self.teardown_btw_session(session, false).await;
        }
    }

    /// Under the project policy lock, apply the same identity checks to every
    /// read-only side request as to a regular launch.
    pub(super) async fn verified_side_project(
        &self,
        seat: &SeatInstance,
    ) -> CoreResult<acr_core::domain::ProjectPod> {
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

        Ok(project)
    }

    pub(super) async fn resolve_side_workspace_cwd(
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
                entries,
                ..
            })) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await
            {
                if btw_id != started.btw_id {
                    continue;
                }
                phases.push(phase);
                for entry in entries {
                    use acr_core::sqlite::chat::ChatContent;
                    assert_eq!(entry.turn_id, started.btw_id);
                    assert!(entry.seq > 0, "wire entries require a positive sequence");
                    match entry.content {
                        ChatContent::ToolCall {
                            tool_name,
                            succeeded: Some(true),
                            ..
                        } => {
                            assert_eq!(tool_name, "Read");
                            saw_tool = true;
                        }
                        ChatContent::Assistant { text, .. } if phase == BtwPhase::Completed => {
                            final_reply = Some(text)
                        }
                        _ => {}
                    }
                }
                if phase == BtwPhase::Completed {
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
                .cancel_btw_question(&other_device, &slow.btw_id, None)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );

        assert_eq!(
            daemon
                .read_btw(&other_device, &slow.btw_id)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );

        let cancel_res = daemon
            .cancel_btw_question(&Principal::Desktop, &slow.btw_id, None)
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
                target_thread: acr_core::runtime::ThreadScope::Lead,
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
                branch_created_by_app: true,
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

    #[tokio::test]
    async fn btw_multi_turn_cancel_keepalive_attachments_close_and_idle_expiry() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        let seat = seats
            .iter()
            .find(|s| s.harness == HarnessKind::Grok)
            .or_else(|| seats.iter().find(|s| s.harness != HarnessKind::Byok))
            .expect("seeded non-BYOK seat")
            .clone();
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        // Grok baseline catalog now exposes /btw too.
        let grok_catalog = daemon.list_commands(&seat.seat_id).await.unwrap();
        assert!(grok_catalog.entries.iter().any(|e| e.command_id == "btw"));

        // Prepare one uploaded attachment and one real file in the seat's workspace for @mention.
        let project = daemon.store().get_project(&seat.project_id).await.unwrap();
        let ws = daemon
            .runtime()
            .resolve_side_workspace_cwd(&seat, &project)
            .await
            .unwrap();
        std::fs::write(std::path::Path::new(&ws).join("notes.txt"), "hello").unwrap();
        let uploaded = daemon
            .add_prompt_attachment(
                &Principal::Desktop,
                daemon.daemon_epoch(),
                "sample.txt",
                b"attachment body".to_vec(),
            )
            .await
            .unwrap();

        let mut rx = daemon.subscribe_events();

        // Turn 1: start side chat with attachment + @mention.
        let t1 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "First question".into(),
                    btw_id: None,
                    attachment_ids: vec![uploaded.attachment_id.clone()],
                    mentions: vec![acr_core::policy::FileMention {
                        path: "notes.txt".into(),
                    }],
                    artifact_mentions: vec![],
                    expected_daemon_epoch: Some(daemon.daemon_epoch()),
                },
            )
            .await
            .unwrap();
        assert_eq!(t1.turn, Some(1));

        async fn wait_terminal(
            rx: &mut tokio::sync::broadcast::Receiver<DaemonEvent>,
            target_id: &str,
            target_turn: Option<u32>,
            target_phase: BtwPhase,
        ) -> (bool, Option<String>, i64) {
            let mut last_reply = None;
            let mut max_seq = 0;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
            while tokio::time::Instant::now() < deadline {
                if let Ok(Ok(DaemonEvent::BtwUpdated {
                    btw_id,
                    phase,
                    turn,
                    entries,
                    ..
                })) = tokio::time::timeout(Duration::from_millis(400), rx.recv()).await
                {
                    if btw_id != target_id {
                        continue;
                    }
                    for entry in entries {
                        max_seq = max_seq.max(entry.seq);
                        if let acr_core::sqlite::chat::ChatContent::Assistant { text, .. } =
                            entry.content
                        {
                            last_reply = Some(text);
                        }
                    }
                    if phase == target_phase && (target_turn.is_none() || turn == target_turn) {
                        return (true, last_reply, max_seq);
                    }
                }
            }
            (false, last_reply, max_seq)
        }

        let (ok1, reply1, seq1) =
            wait_terminal(&mut rx, &t1.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(ok1, "turn 1 must complete");
        assert_eq!(
            reply1.as_deref(),
            Some("fake-btw: First question (files=[sample.txt]; mentions=[notes.txt])")
        );
        assert!(seq1 > 0);

        // A client whose connection was down reads the whole answer at once.
        let missed = daemon
            .read_btw(&Principal::Desktop, &t1.btw_id)
            .await
            .unwrap();
        let DaemonEvent::BtwUpdated {
            phase,
            turn,
            entries,
            error,
            ..
        } = missed
        else {
            panic!("expected BtwUpdated");
        };
        assert_eq!((phase, turn, error), (BtwPhase::Completed, Some(1), None));
        assert!(entries.iter().any(|entry| matches!(
            &entry.content,
            acr_core::sqlite::chat::ChatContent::Assistant { text, .. } if Some(text) == reply1.as_ref()
        )));

        // Turn 2: slow follow-up -> cancel ONLY the turn, then IMMEDIATELY ask turn 3 without
        // waiting for the Cancelled event so we verify follow-ups wait cleanly for stop!
        let t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "slow: second question".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    attachment_ids: vec![],
                    mentions: vec![],
                    artifact_mentions: vec![],
                    expected_daemon_epoch: Some(daemon.daemon_epoch()),
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.btw_id, t1.btw_id);
        assert_eq!(t2.turn, Some(2));
        let cancel_res = daemon
            .cancel_btw_question(&Principal::Desktop, &t1.btw_id, Some(2))
            .await
            .unwrap();
        assert!(cancel_res.cancelled);

        // Turn 3: follow-up on the SAME fork waits for turn 2 stop and succeeds!
        let t3 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "Third question after cancel".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    attachment_ids: vec![],
                    mentions: vec![],
                    artifact_mentions: vec![],
                    expected_daemon_epoch: Some(daemon.daemon_epoch()),
                },
            )
            .await
            .unwrap();
        assert_eq!(t3.btw_id, t1.btw_id);
        assert_eq!(t3.turn, Some(3));
        let (ok3, reply3, seq3) =
            wait_terminal(&mut rx, &t1.btw_id, Some(3), BtwPhase::Completed).await;
        assert!(ok3, "turn 3 must complete on same fork");
        let DaemonEvent::BtwUpdated { turn, entries, .. } = daemon
            .read_btw(&Principal::Desktop, &t1.btw_id)
            .await
            .unwrap()
        else {
            panic!("expected BtwUpdated");
        };
        assert_eq!(turn, Some(3));
        assert!(
            entries.iter().all(|entry| entry.turn_id.ends_with("-t3")),
            "only the newest question is kept"
        );
        assert_eq!(
            reply3.as_deref(),
            Some("fake-btw(t3, prev=1): Third question after cancel")
        );
        assert!(seq3 > seq1, "seq must increase monotonically across turns");

        // Explicit close emits BtwPhase::Ended and rejects further follow-ups with NotFound.
        daemon
            .close_btw(&Principal::Desktop, &t1.btw_id)
            .await
            .unwrap();
        let (ended, _, _) = wait_terminal(&mut rx, &t1.btw_id, None, BtwPhase::Ended).await;
        assert!(ended, "close_btw must emit BtwPhase::Ended");

        let after_close = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "Too late".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            after_close.to_wire_rejection().code,
            RejectionCode::NotFound
        );

        // Idle timeout closes an untouched side chat and emits BtwPhase::Ended.
        daemon
            .runtime()
            .set_test_btw_idle_timeout(Duration::from_millis(80));
        let expiring = daemon
            .start_btw_question(&Principal::Desktop, &seat.seat_id, "Short lived".into(), None)
            .await
            .unwrap();
        let (done_exp, _, _) =
            wait_terminal(&mut rx, &expiring.btw_id, Some(1), BtwPhase::Completed).await;
        assert!(done_exp);
        let (idle_ended, _, _) =
            wait_terminal(&mut rx, &expiring.btw_id, None, BtwPhase::Ended).await;
        assert!(idle_ended, "idle timeout must emit BtwPhase::Ended");

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_timeout_clean_settle_keeps_session_and_hung_driver_ends_without_deadlock() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        daemon
            .runtime()
            .set_test_btw_turn_timeout(Some(Duration::from_millis(80)));
        daemon
            .runtime()
            .set_test_btw_timeout_settle_grace(Duration::from_millis(300));
        let mut rx = daemon.subscribe_events();

        async fn wait_phase(
            rx: &mut tokio::sync::broadcast::Receiver<DaemonEvent>,
            target_id: &str,
            target_phase: BtwPhase,
        ) -> (bool, Option<String>, Option<String>) {
            let mut reply = None;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while tokio::time::Instant::now() < deadline {
                if let Ok(Ok(DaemonEvent::BtwUpdated {
                    btw_id,
                    phase,
                    entries,
                    error,
                    ..
                })) = tokio::time::timeout(Duration::from_millis(300), rx.recv()).await
                {
                    if btw_id != target_id {
                        continue;
                    }
                    for entry in entries {
                        if let acr_core::sqlite::chat::ChatContent::Assistant { text, .. } =
                            entry.content
                        {
                            reply = Some(text);
                        }
                    }
                    if phase == target_phase {
                        return (true, reply, error);
                    }
                }
            }
            (false, reply, None)
        }

        // Case A: Turn 1 times out, driver settles cleanly within grace -> emits Failed (NOT
        // Cancelled) with timeout message, session remains usable, Turn 2 gets the NEW reply!
        let s1 = daemon
            .start_btw_question(
                &Principal::Desktop,
                &seat.seat_id,
                "slow_settle: old question".into(),
                None,
            )
            .await
            .unwrap();
        let (failed1, _, err1) = wait_phase(&mut rx, &s1.btw_id, BtwPhase::Failed).await;
        assert!(failed1, "timeout must emit Failed, not Cancelled");
        assert!(
            err1.as_deref()
                .is_some_and(|e| e.to_ascii_lowercase().contains("timed out")),
            "timeout failure must report timeout reason: {err1:?}"
        );

        daemon
            .runtime()
            .set_test_btw_turn_timeout(Some(Duration::from_secs(5)));
        let t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "brand new followup".into(),
                    btw_id: Some(s1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.turn, Some(2));
        let (ok2, reply2, _) = wait_phase(&mut rx, &s1.btw_id, BtwPhase::Completed).await;
        assert!(ok2);
        assert_eq!(
            reply2.as_deref(),
            Some("fake-btw(t2, prev=0): brand new followup")
        );

        // Case B: Driver ignores cancel and hangs while holding its own lock -> must emit Failed,
        // drop `driver_fut` BEFORE `close()` (no deadlock!), emit Ended, and reject follow-ups.
        daemon
            .runtime()
            .set_test_btw_turn_timeout(Some(Duration::from_millis(60)));
        daemon
            .runtime()
            .set_test_btw_timeout_settle_grace(Duration::from_millis(80));
        let t3 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "hang: never settles".into(),
                    btw_id: Some(s1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t3.turn, Some(3));
        let (failed3, _, err3) = wait_phase(&mut rx, &s1.btw_id, BtwPhase::Failed).await;
        assert!(failed3, "hung turn timeout must emit Failed");
        assert!(err3
            .as_deref()
            .is_some_and(|e| e.to_ascii_lowercase().contains("timed out")));
        let (ended3, _, _) = wait_phase(&mut rx, &s1.btw_id, BtwPhase::Ended).await;
        assert!(
            ended3,
            "hung driver must drop ask future before close() and emit BtwPhase::Ended without deadlock"
        );
        let after_hang = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "after ended".into(),
                    btw_id: Some(s1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            after_hang.to_wire_rejection().code,
            RejectionCode::NotFound
        );

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_followup_attachment_failure_preserves_idle_timer_and_reaps_session() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        daemon
            .runtime()
            .set_test_btw_idle_timeout(Duration::from_millis(180));
        let mut rx = daemon.subscribe_events();

        let s1 = daemon
            .start_btw_question(&Principal::Desktop, &seat.seat_id, "first".into(), None)
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated { btw_id, phase, .. })) =
                tokio::time::timeout(Duration::from_millis(200), rx.recv()).await
            {
                if btw_id == s1.btw_id && phase == BtwPhase::Completed {
                    break;
                }
            }
        }

        // Follow-up fails during `stage_ephemeral` with a nonexistent attachment id.
        let err = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "bad attachment".into(),
                    btw_id: Some(s1.btw_id.clone()),
                    attachment_ids: vec!["att-does-not-exist".into()],
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_ne!(err.to_wire_rejection().code, RejectionCode::Conflict);

        // Idle timer armed after Turn 1 must STILL fire and end the session!
        let mut saw_ended = false;
        let end_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < end_deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated { btw_id, phase, .. })) =
                tokio::time::timeout(Duration::from_millis(200), rx.recv()).await
            {
                if btw_id == s1.btw_id && phase == BtwPhase::Ended {
                    saw_ended = true;
                    break;
                }
            }
        }
        assert!(
            saw_ended,
            "failed follow-up staging must not abort the existing idle timer"
        );
        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_cancel_with_stale_turn_does_not_stop_active_turn_across_daemon_and_http() {
        use axum::body::Body;
        use axum::http::{header, Method, Request, StatusCode};
        use tower::ServiceExt;

        let temp_dir =
            std::env::temp_dir().join(format!("acr-btw-cancel-http-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let mut config = crate::DaemonConfig::for_data_dir(temp_dir.clone());
        config.in_memory_db = true;
        config.secret_vault = crate::config::SecretVaultKind::Memory;
        config.seed_starter_campus = true;
        config.companion.transport_mode = acr_core::policy::CompanionTransportMode::LanHttps;
        config.companion.allowed_origin = Some("https://acr.example.test".into());
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let mut rx = daemon.subscribe_events();
        let t1 = daemon
            .start_btw_question(&Principal::Desktop, &seat.seat_id, "quick t1".into(), None)
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated { btw_id, phase, .. })) =
                tokio::time::timeout(Duration::from_millis(200), rx.recv()).await
            {
                if btw_id == t1.btw_id && phase == BtwPhase::Completed {
                    break;
                }
            }
        }

        // Start slow turn 2.
        let t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "slow: active turn 2".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.turn, Some(2));

        // Stale stop for turn 1 must NOT stop turn 2!
        let stale = daemon
            .cancel_btw_question(&Principal::Desktop, &t1.btw_id, Some(1))
            .await
            .unwrap();
        assert!(!stale.cancelled);

        // Verify HTTP endpoint `/api/v1/btw/{id}/cancel` with stale `{ turn: 1 }` and empty `{}`.
        let scopes = vec!["companion:read".into(), "companion:write".into()];
        daemon
            .store()
            .enroll_device(&"dev-btw-cancel".into(), "Phone", &scopes)
            .await
            .unwrap();
        let sess = daemon
            .companion_auth()
            .issue_session_for_device("dev-btw-cancel")
            .unwrap();
        let router = crate::companion::build_companion_router(
            daemon.clone(),
            daemon.companion_auth().clone(),
            daemon.ws_registry().clone(),
        )
        .unwrap();
        let stale_http = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/btw/{}/cancel", t1.btw_id))
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", sess.session_cookie_value),
                    )
                    .header(header::ORIGIN, "https://acr.example.test")
                    .header("x-acr-csrf", &sess.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"turn":1}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stale_http.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(stale_http.into_body(), 4096)
            .await
            .unwrap();
        let body: BtwCancelResult = serde_json::from_slice(&bytes).unwrap();
        assert!(!body.cancelled);

        // Turn 2 is STILL running; sending `{}` (no turn filter) cancels it cleanly.
        let stop_http = router
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/btw/{}/cancel", t1.btw_id))
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", sess.session_cookie_value),
                    )
                    .header(header::ORIGIN, "https://acr.example.test")
                    .header("x-acr-csrf", &sess.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stop_http.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(stop_http.into_body(), 4096)
            .await
            .unwrap();
        let body: BtwCancelResult = serde_json::from_slice(&bytes).unwrap();
        assert!(body.cancelled);

        daemon.graceful_shutdown().await.unwrap();
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn btw_model_override_locks_attachment_support_for_first_turn_and_followups() {
        use acr_core::attachments::HandedOver;
        use acr_core::policy::AttachmentKind;
        use acr_core::runtime::AttachmentMode;
        use acr_core::harness_health::{
            HarnessAuth, HarnessHealth, HarnessInstallState, HarnessModelOption, ModelInput,
        };
        use acr_core::setting_specs::{PatchSettingsRequest, SettingValue};

        // Custom fake driver capturing the actual `PromptFile` handed over on each `/btw` turn.
        struct CapturingBtwDriver {
            inner: acr_drivers::FakeDriver,
            captured: Arc<std::sync::Mutex<Vec<Vec<HandedOver>>>>,
        }
        struct CapturingBtwSession {
            captured: Arc<std::sync::Mutex<Vec<Vec<HandedOver>>>>,
        }
        #[async_trait::async_trait]
        impl BtwSession for CapturingBtwSession {
            fn forked_from_session(&self) -> bool {
                false
            }
            async fn ask(
                &self,
                turn: BtwTurnRequest,
                events: mpsc::Sender<BtwDriverEvent>,
                _cancel: watch::Receiver<bool>,
            ) -> acr_drivers::DriverResult<()> {
                self.captured
                    .lock()
                    .unwrap()
                    .push(turn.attachments.iter().map(|a| a.handed_over).collect());
                let _ = events
                    .send(BtwDriverEvent::Started {
                        forked_from_session: false,
                    })
                    .await;
                let _ = events.send(BtwDriverEvent::Completed).await;
                Ok(())
            }
            async fn close(&self) {}
        }
        #[async_trait::async_trait]
        impl acr_drivers::AgentDriver for CapturingBtwDriver {
            fn manifest(&self) -> &acr_drivers::DriverManifest {
                self.inner.manifest()
            }
            async fn prepare_launch(
                &self,
                request: acr_drivers::DriverLaunchRequest,
            ) -> acr_drivers::DriverResult<acr_drivers::VerifiedLaunchPlan> {
                self.inner.prepare_launch(request).await
            }
            async fn spawn_session(
                &self,
                plan: acr_drivers::VerifiedLaunchPlan,
            ) -> acr_drivers::DriverResult<(
                Box<dyn acr_drivers::DriverSession>,
                acr_drivers::DriverEventChannels,
            )> {
                self.inner.spawn_session(plan).await
            }
            async fn open_btw_session(
                &self,
                _req: BtwSessionOpenRequest,
            ) -> acr_drivers::DriverResult<Arc<dyn BtwSession>> {
                Ok(Arc::new(CapturingBtwSession {
                    captured: Arc::clone(&self.captured),
                }))
            }
        }

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::Codex)
            .expect("codex seat");
        let captured = Arc::new(std::sync::Mutex::new(Vec::<Vec<HandedOver>>::new()));
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(CapturingBtwDriver {
                inner: acr_drivers::FakeDriver::new(seat.harness),
                captured: Arc::clone(&captured),
            }))
            .await;

        // Provider health advertises main seat model WITH native image support, and
        // `text-only-btw` WITHOUT image support (Path fallback only).
        let mut health = HarnessHealth::new(HarnessKind::Codex, HarnessInstallState::Ready);
        health.auth = HarnessAuth::SignedIn;
        health.models = vec![
            HarnessModelOption {
                id: seat.model_slug.clone(),
                label: "Main Model".into(),
                description: None,
                is_default: true,
                efforts: vec![],
                efforts_unverified: false,
                default_effort: None,
                inputs: Some(vec![ModelInput::Text, ModelInput::Image]),
                quota_model_slug: None,
                smart_approval: None,
                attachment_support: None,
            },
            HarnessModelOption {
                id: "text-only-btw".into(),
                label: "Text Only".into(),
                description: None,
                is_default: false,
                efforts: vec![],
                efforts_unverified: false,
                default_effort: None,
                inputs: Some(vec![ModelInput::Text]),
                quota_model_slug: None,
                smart_approval: None,
                attachment_support: None,
            },
        ];
        daemon
            .runtime()
            .provider_smart_health
            .write()
            .await
            .insert(HarnessKind::Codex, health);

        daemon
            .patch_settings(
                &Principal::Desktop,
                PatchSettingsRequest {
                    harness: Some(HarnessKind::Codex),
                    set: [("btw.model".into(), SettingValue::text("text-only-btw"))].into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();

        let img = daemon
            .add_prompt_attachment(
                &Principal::Desktop,
                daemon.daemon_epoch(),
                "pic.png",
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde".to_vec(),
            )
            .await
            .unwrap();

        let mut rx = daemon.subscribe_events();
        let t1 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "turn 1 with image".into(),
                    attachment_ids: vec![img.attachment_id.clone()],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(DaemonEvent::BtwUpdated { btw_id, phase, .. })) =
                tokio::time::timeout(Duration::from_millis(200), rx.recv()).await
            {
                if btw_id == t1.btw_id && phase == BtwPhase::Completed {
                    break;
                }
            }
        }

        let stored_support = daemon
            .runtime()
            .active_btws
            .lock()
            .await
            .get(&t1.btw_id)
            .expect("active btw")
            .attachment_support
            .clone();
        assert_eq!(
            stored_support.get(&AttachmentKind::Image),
            Some(&AttachmentMode::Path),
            "ActiveBtw must lock attachment support for `btw.model` (Path), not main seat model (Native)"
        );

        // Follow-up turn must reuse `ActiveBtw.attachment_support` (Path), never falling back to
        // `seat.model_slug` (Native)!
        let _t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "turn 2 with image".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    attachment_ids: vec![img.attachment_id],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline2 {
            if let Ok(Ok(DaemonEvent::BtwUpdated {
                btw_id,
                phase,
                turn,
                ..
            })) = tokio::time::timeout(Duration::from_millis(200), rx.recv()).await
            {
                if btw_id == t1.btw_id && turn == Some(2) && phase == BtwPhase::Completed {
                    break;
                }
            }
        }

        assert_eq!(
            *captured.lock().unwrap(),
            vec![vec![HandedOver::Path], vec![HandedOver::Path]],
            "both first turn and follow-up must stage attachments using `btw.model`'s capability (Path), not main seat's Native"
        );

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn btw_allows_attachment_only_first_turn_followup_and_artifact_mentions_while_rejecting_empty() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.harness == HarnessKind::ClaudeCode)
            .expect("claude seat");
        let _ = daemon
            .runtime()
            .register_driver(Arc::new(acr_drivers::FakeDriver::new(seat.harness)))
            .await;

        let att1 = daemon
            .add_prompt_attachment(
                &Principal::Desktop,
                daemon.daemon_epoch(),
                "diagram.png",
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde".to_vec(),
            )
            .await
            .unwrap();
        let att2 = daemon
            .add_prompt_attachment(
                &Principal::Desktop,
                daemon.daemon_epoch(),
                "notes.txt",
                b"attachment only followup".to_vec(),
            )
            .await
            .unwrap();
        let artifact = daemon
            .store()
            .pin_whiteboard_artifact(
                &seat.project_id,
                "Design Spec",
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                42,
                "text/markdown",
                acr_core::whiteboard::ArtifactProvenance::Generated {
                    producer: "test".into(),
                    rel_path: "spec.md".into(),
                },
                "artifacts/spec.md",
                None,
            )
            .await
            .unwrap();

        // Both text and attachment_ids empty -> rejected (even if artifact_mentions is present).
        let empty_err = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "   ".into(),
                    attachment_ids: vec![],
                    artifact_mentions: vec![acr_core::policy::ArtifactMention {
                        artifact_id: artifact.artifact_id.clone(),
                    }],
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            empty_err,
            CoreError::Rejected {
                code: RejectionCode::InvalidInput,
                ..
            }
        ));

        async fn wait_reply(
            rx: &mut tokio::sync::broadcast::Receiver<DaemonEvent>,
            target_id: &str,
            target_turn: u32,
        ) -> String {
            let mut reply = None;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while tokio::time::Instant::now() < deadline {
                if let Ok(Ok(DaemonEvent::BtwUpdated {
                    btw_id,
                    phase,
                    turn,
                    entries,
                    ..
                })) = tokio::time::timeout(Duration::from_millis(300), rx.recv()).await
                {
                    if btw_id != target_id {
                        continue;
                    }
                    for entry in entries {
                        if let acr_core::sqlite::chat::ChatContent::Assistant { text, .. } =
                            entry.content
                        {
                            reply = Some(text);
                        }
                    }
                    if phase == BtwPhase::Completed && turn == Some(target_turn) {
                        return reply.expect("assistant reply on completion");
                    }
                }
            }
            panic!("timed out waiting for btw turn {target_turn} completion");
        }

        let mut rx = daemon.subscribe_events();

        // Turn 1: attachment-only (empty text) succeeds.
        let t1 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: String::new(),
                    attachment_ids: vec![att1.attachment_id.clone()],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t1.turn, Some(1));
        let reply1 = wait_reply(&mut rx, &t1.btw_id, 1).await;
        assert_eq!(reply1, "fake-btw:  (files=[diagram.png])");

        // Follow-up with both text and attachments empty is still rejected.
        let empty_followup = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "  ".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    attachment_ids: vec![],
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            empty_followup,
            CoreError::Rejected {
                code: RejectionCode::InvalidInput,
                ..
            }
        ));

        // Turn 2: attachment-only follow-up succeeds.
        let t2 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: "   ".into(),
                    btw_id: Some(t1.btw_id.clone()),
                    attachment_ids: vec![att2.attachment_id.clone()],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.turn, Some(2));
        let reply2 = wait_reply(&mut rx, &t1.btw_id, 2).await;
        assert_eq!(reply2, "fake-btw(t2, prev=1):  (files=[notes.txt])");

        // Turn 3: empty text + attachment + artifact_mentions composes attributedData cleanly.
        let t3 = daemon
            .start_btw(
                &Principal::Desktop,
                &seat.seat_id,
                BtwStartRequest {
                    prompt: String::new(),
                    btw_id: Some(t1.btw_id.clone()),
                    attachment_ids: vec![att2.attachment_id],
                    artifact_mentions: vec![acr_core::policy::ArtifactMention {
                        artifact_id: artifact.artifact_id.clone(),
                    }],
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(t3.turn, Some(3));
        let reply3 = wait_reply(&mut rx, &t1.btw_id, 3).await;
        assert!(
            reply3.contains("\"attributedData\"")
                && reply3.contains(&artifact.artifact_id)
                && reply3.contains("files=[notes.txt]"),
            "expected attributedData artifact envelope and attachment on empty-text turn 3, got: {reply3}"
        );

        daemon.graceful_shutdown().await.unwrap();
    }
}
