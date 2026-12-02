//! 5-Axis Seat Runtime Manager, Supervised Concurrent Dispatch Worker, Live Fenced Approval
//! Delivery, Driver Integration Point & OS Sleep/Resume Reconciliation (§5.1–§5.2).

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicU16, Ordering};
use std::sync::Arc;

use acr_core::activity::ActivityKind;
use acr_core::commands::{CommandCatalog, PromptInputEnvelope};
use acr_core::domain::{AutonomyMode, CollaborationMode, HarnessKind, SubagentSummary};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::SeatId;
use acr_core::policy::{ApprovalDecisionRequest, Principal};
use acr_core::prompt_templates::{
    render_crash_recovery_notice, render_project_talk_prompt, render_subagent_steer_relay,
    render_world_skill_prompt, DEFAULT_LOCALE,
};
use acr_core::runtime::{
    ApprovalChoice, ApprovalDecisionState, ApprovalDeliveryState, ApprovalRecord,
    ApprovalRiskClass, ApprovalState, AuthState, OperationKind, OperationRecord, OperationState,
    PendingRequestPayload, PendingRequestResolution, SeatRuntimeSnapshot, SessionBindingState,
    SessionFence, ThreadScope, TransportState, VendorResolutionState, WorkspaceWriterLease,
};
use acr_core::sqlite::operations::PersistedDispatchIntent;
use acr_core::sqlite::{
    OsReapMechanism, SeatWorkspaceLookup, SqliteStore, VerifiedProcessTreeDeath,
};
use acr_drivers::protocol::{
    DriverError, DriverEvent, DriverLaunchRequest, DriverRequest, FencedDriverEvent, ResumeBinding,
    SubagentEvent, TurnOutcome,
};
use acr_drivers::{
    AgentDriver, DriverEventChannels, DriverRegistry, DriverSession, FakeDriver,
    SchemaCompatibility,
};
use chrono::{Duration, Utc};
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, Mutex, Notify, RwLock};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::activity::record_and_broadcast_activity;
use crate::events::DaemonEvent;
use crate::ipc::LocalIpcAuthStore;

struct LiveSessionHandle {
    session: Arc<dyn DriverSession>,
    fence: SessionFence,
    active_turn_id: Arc<RwLock<Option<String>>>,
}

/// Coordinates live 5-axis runtime snapshots, account-level auth/rate-limit throttling,
/// driver compatibility probes, per-seat supervised durable dispatch, live fenced approval
/// delivery, and OS sleep/resume reconciliation.
pub struct RuntimeManager {
    store: SqliteStore,
    drivers: RwLock<DriverRegistry>,
    seats: RwLock<HashMap<SeatId, SeatRuntimeSnapshot>>,
    seat_locks: RwLock<HashMap<SeatId, Arc<Mutex<()>>>>,
    seat_port_bases: RwLock<HashMap<SeatId, u16>>,
    live_sessions: RwLock<HashMap<SeatId, LiveSessionHandle>>,
    resume_bindings: RwLock<HashMap<SeatId, ResumeBinding>>,
    account_auth: RwLock<HashMap<(String, String), AuthState>>,
    events_tx: broadcast::Sender<DaemonEvent>,
    dispatch_notify: Arc<Notify>,
    next_conn_gen: AtomicI64,
    next_port_slot: AtomicU16,
    ipc_bootstrap: RwLock<Option<(Arc<LocalIpcAuthStore>, PathBuf)>>,
    /// Shared seat command catalogs guarded against reserved `guild:` / `acr:` spoofing (#18).
    command_catalogs: RwLock<Option<Arc<RwLock<HashMap<SeatId, CommandCatalog>>>>>,
    /// Bounded in-memory idempotency cache for `interrupt_seat_turn` `clientRequestId` retries (FE-P0-07).
    recent_interrupts: RwLock<HashMap<String, (SeatId, Option<String>, bool)>>,
}

impl RuntimeManager {
    pub fn new(store: SqliteStore, events_tx: broadcast::Sender<DaemonEvent>) -> Self {
        Self {
            store,
            drivers: RwLock::new(DriverRegistry::new()),
            seats: RwLock::new(HashMap::new()),
            seat_locks: RwLock::new(HashMap::new()),
            seat_port_bases: RwLock::new(HashMap::new()),
            live_sessions: RwLock::new(HashMap::new()),
            resume_bindings: RwLock::new(HashMap::new()),
            account_auth: RwLock::new(HashMap::new()),
            events_tx,
            dispatch_notify: Arc::new(Notify::new()),
            next_conn_gen: AtomicI64::new(1),
            next_port_slot: AtomicU16::new(0),
            ipc_bootstrap: RwLock::new(None),
            command_catalogs: RwLock::new(None),
            recent_interrupts: RwLock::new(HashMap::new()),
        }
    }

    /// Returns a snapshot of currently active live `turn_id`s per seat for Companion snapshot hydration (FE-P0-07).
    pub async fn live_active_turn_ids(&self) -> HashMap<SeatId, String> {
        let handles: Vec<(SeatId, Arc<RwLock<Option<String>>>)> = {
            let guard = self.live_sessions.read().await;
            guard
                .iter()
                .map(|(sid, h)| (sid.clone(), Arc::clone(&h.active_turn_id)))
                .collect()
        };
        let mut out = HashMap::new();
        for (sid, lock) in handles {
            if let Some(tid) = lock.read().await.clone() {
                out.insert(sid, tid);
            }
        }
        out
    }

    /// Configures real per-session seat MCP bootstrap nonce + owner-only config file issuance (P0-08).
    pub async fn configure_ipc_bootstrap(
        &self,
        ipc_auth: Arc<LocalIpcAuthStore>,
        runtime_dir: PathBuf,
    ) {
        *self.ipc_bootstrap.write().await = Some((ipc_auth, runtime_dir));
    }

    /// Attaches the shared guarded command catalog map so live `CommandCatalogDiscovered` events
    /// flow through the exact same namespace filter as explicit catalog updates (#18).
    pub async fn configure_command_catalogs(
        &self,
        catalogs: Arc<RwLock<HashMap<SeatId, CommandCatalog>>>,
    ) {
        *self.command_catalogs.write().await = Some(catalogs);
    }

    /// Invalidates cached in-memory resume bindings for every seat belonging to `project_id`
    /// when the project's `repoPath` is rebound or cleared (#6).
    pub async fn invalidate_project_resume_bindings(&self, project_id: &str) {
        let seat_ids: Vec<SeatId> = self
            .store
            .list_seats()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|s| s.project_id == project_id)
            .map(|s| s.seat_id)
            .collect();
        let mut guard = self.resume_bindings.write().await;
        for sid in seat_ids {
            guard.remove(&sid);
        }
    }

    async fn seat_supervisor_lock(&self, seat_id: &SeatId) -> Arc<Mutex<()>> {
        if let Some(lock) = self.seat_locks.read().await.get(seat_id) {
            return Arc::clone(lock);
        }
        let mut guard = self.seat_locks.write().await;
        Arc::clone(
            guard
                .entry(seat_id.clone())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    /// Allocates a distinct non-colliding `port_base` range (stride 16) per seat using a CAS
    /// `fetch_update` loop so exhausted allocations NEVER advance or wrap the counter (P0-01).
    pub async fn allocate_seat_port_base(&self, seat_id: &SeatId) -> CoreResult<u16> {
        const PORT_BASE_START: u16 = 43000;
        const PORT_STRIDE: u16 = 16;
        const MAX_PORT_BASE: u16 = 65500;
        const MAX_PORT_SLOT: u16 = (MAX_PORT_BASE - PORT_BASE_START) / PORT_STRIDE;

        if let Some(&port) = self.seat_port_bases.read().await.get(seat_id) {
            return Ok(port);
        }
        let mut guard = self.seat_port_bases.write().await;
        if let Some(&port) = guard.get(seat_id) {
            return Ok(port);
        }
        let slot = self
            .next_port_slot
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |cur| {
                if cur <= MAX_PORT_SLOT {
                    cur.checked_add(1)
                } else {
                    None
                }
            })
            .map_err(|_| {
                CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "per-seat port_base allocator exhausted",
                )
            })?;
        let port = PORT_BASE_START + slot * PORT_STRIDE;
        guard.insert(seat_id.clone(), port);
        Ok(port)
    }

    /// Wakes the supervised durable dispatch worker whenever a queued operation may be runnable (P0-01).
    pub fn notify_dispatch(&self) {
        self.dispatch_notify.notify_one();
    }

    /// Sends a fenced `InterruptTurn` signal to a seat's currently active live session, verifying
    /// `expected_turn_id` and deduplicating `client_request_id` retries so delayed retries can
    /// never cancel a newer turn (FE-P0-07).
    pub async fn interrupt_seat_turn(
        &self,
        seat_id: &SeatId,
        target_thread: acr_core::runtime::ThreadScope,
        expected_turn_id: Option<String>,
        client_request_id: Option<String>,
    ) -> CoreResult<bool> {
        let dedup_key = client_request_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if let Some(ref key) = dedup_key {
            if let Some((prev_seat, prev_turn, prev_res)) =
                self.recent_interrupts.read().await.get(key).cloned()
            {
                if prev_seat == *seat_id && prev_turn == expected_turn_id {
                    return Ok(prev_res);
                }
                return Err(CoreError::rejected(
                    RejectionCode::IdempotencyConflict,
                    "interrupt clientRequestId already used for a different seat or expectedTurnId",
                ));
            }
        }

        let maybe_live = {
            let guard = self.live_sessions.read().await;
            guard.get(seat_id).map(|h| {
                (
                    Arc::clone(&h.session),
                    h.fence.clone(),
                    Arc::clone(&h.active_turn_id),
                )
            })
        };
        let Some((session, fence, active_turn_lock)) = maybe_live else {
            if expected_turn_id.is_some() {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "expected turn is no longer active on this seat",
                ));
            }
            if let Some(key) = dedup_key {
                let mut cache = self.recent_interrupts.write().await;
                if cache.len() >= 2048 {
                    cache.clear();
                }
                cache.insert(key, (seat_id.clone(), expected_turn_id, false));
            }
            return Ok(false);
        };

        let live_turn_id = active_turn_lock.read().await.clone();
        if let Some(ref expected) = expected_turn_id {
            if live_turn_id.as_deref() != Some(expected.as_str()) {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "expected_turn_id does not match seat's currently active turn",
                ));
            }
        }

        let correlation_id = dedup_key
            .clone()
            .unwrap_or_else(|| format!("int-{}", Uuid::new_v4().simple()));
        let req = DriverRequest::InterruptTurn {
            correlation_id: Some(correlation_id),
            turn_id: expected_turn_id.clone().or(live_turn_id),
            target_thread,
            child_thread_lineage: Vec::new(),
        };
        match tokio::time::timeout(
            std::time::Duration::from_secs(5),
            session.send_fenced(&fence, req),
        )
        .await
        {
            Ok(Ok(())) => {
                if let Some(key) = dedup_key {
                    let mut cache = self.recent_interrupts.write().await;
                    if cache.len() >= 2048 {
                        cache.clear();
                    }
                    cache.insert(key, (seat_id.clone(), expected_turn_id, true));
                }
                Ok(true)
            }
            Ok(Err(_)) | Err(_) => Err(CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "failed sending fenced interrupt to live driver session",
            )),
        }
    }

    /// Persists `Indeterminate` on any live in-flight operations BEFORE shutdown cancellation,
    /// bounding each driver shutdown send so a wedged child cannot stall shutdown (P1-17).
    pub async fn persist_shutdown_uncertainty(&self) {
        let _ = self.store.mark_inflight_ops_indeterminate_on_sleep().await;
        let live: Vec<(Arc<dyn DriverSession>, SessionFence)> = {
            let guard = self.live_sessions.read().await;
            guard
                .values()
                .map(|h| (Arc::clone(&h.session), h.fence.clone()))
                .collect()
        };
        for (session, fence) in live {
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                session.send_fenced(&fence, DriverRequest::Shutdown),
            )
            .await;
        }
    }

    /// Delivers a committed approval decision to the live fenced `DriverSession` matching
    /// `(seat_id, connection_id, conn_gen)` by spawning the cancellation-independent supervision
    /// task BEFORE awaiting `claim_approval_delivery` (with live remote-grant verification),
    /// ensuring HTTP client cancellation can NEVER strand a claimed approval in `not_sent`
    /// (P0-04, P0-07, P1-14).
    pub async fn deliver_approval_decision(
        &self,
        principal: &Principal,
        approval: &ApprovalRecord,
        request: &ApprovalDecisionRequest,
    ) -> CoreResult<bool> {
        if approval.delivery_state == ApprovalDeliveryState::DispatchedToDriver {
            return Ok(true);
        }

        let maybe_live = {
            let guard = self.live_sessions.read().await;
            guard.get(&approval.seat_id).and_then(|live| {
                if live.fence.connection_id == approval.connection_id
                    && live.fence.conn_gen == approval.conn_gen
                    && live.fence.daemon_epoch == approval.daemon_epoch
                {
                    Some((Arc::clone(&live.session), live.fence.clone()))
                } else {
                    None
                }
            })
        };

        let Some((session, fence)) = maybe_live else {
            return Ok(false);
        };

        // Derive secrecy strictly from stored questions rather than client flag (P0-04, P1-14).
        let stored_contains_secret = approval.questions.iter().any(|q| q.is_secret);
        let driver_req = match &request.resolution {
            Some(PendingRequestResolution::UserInput { answers, .. }) => {
                DriverRequest::SubmitUserInput {
                    native_request_id: approval.native_request_key.clone(),
                    answers: answers.clone(),
                    contains_secret: stored_contains_secret,
                }
            }
            Some(PendingRequestResolution::Approval { choice_id, choice }) => {
                DriverRequest::ResolveApproval {
                    native_request_id: approval.native_request_key.clone(),
                    choice_id: choice_id.clone(),
                    choice: *choice,
                }
            }
            None => DriverRequest::ResolveApproval {
                native_request_id: approval.native_request_key.clone(),
                choice_id: None,
                choice: request.choice,
            },
        };

        // Spawn the cancellation-independent task BEFORE calling `claim_approval_delivery` so
        // an HTTP client drop at ANY boundary (even mid-claim) still runs `send_fenced` + final
        // SQLite state transition cleanly (P0-04).
        let store = self.store.clone();
        let principal_owned = principal.clone();
        let approval_id = approval.approval_id.clone();
        let handoff = tokio::spawn(async move {
            let won_claim = store
                .claim_approval_delivery(
                    &principal_owned,
                    &approval_id,
                    &fence.connection_id,
                    fence.conn_gen,
                )
                .await?;
            if !won_claim {
                // Another concurrent retry already claimed or completed delivery; never double-send.
                let already_sent = store
                    .get_approval(&approval_id)
                    .await?
                    .map(|a| a.delivery_state == ApprovalDeliveryState::DispatchedToDriver)
                    .unwrap_or(false);
                return Ok(already_sent);
            }

            match tokio::time::timeout(
                std::time::Duration::from_secs(10),
                session.send_fenced(&fence, driver_req),
            )
            .await
            {
                Ok(Ok(())) => {
                    store
                        .mark_approval_delivered(&approval_id, &fence.connection_id, fence.conn_gen)
                        .await?;
                    Ok(true)
                }
                Ok(Err(err)) => {
                    tracing::warn!(approval_id = %approval_id, error = %err, "fenced approval delivery failed");
                    let _ = store.mark_approval_delivery_failed(&approval_id).await;
                    // Sanitize internal driver diagnostics before surfacing on wire (P1-14).
                    Err(CoreError::rejected(
                        RejectionCode::ServiceUnavailable,
                        "fenced approval delivery to driver failed",
                    ))
                }
                Err(_) => {
                    tracing::warn!(approval_id = %approval_id, "fenced approval delivery timed out");
                    let _ = store.mark_approval_delivery_failed(&approval_id).await;
                    Err(CoreError::rejected(
                        RejectionCode::ServiceUnavailable,
                        "fenced approval delivery to driver timed out",
                    ))
                }
            }
        });

        let delivered = handoff.await.map_err(|_| {
            CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "approval delivery supervisor task aborted",
            )
        })??;
        if delivered {
            self.refresh_seat_pending_approvals(&approval.seat_id).await;
        }
        Ok(delivered)
    }

    async fn refresh_seat_pending_approvals(&self, seat_id: &SeatId) {
        if let Ok(pending) = self.store.list_pending_approvals(Some(seat_id)).await {
            let mut guard = self.seats.write().await;
            if let Some(snap) = guard.get_mut(seat_id) {
                snap.pending_approvals = pending;
            }
        }
    }

    /// Spawns the supervised durable dispatch coordinator that claims committed `queued` operations
    /// from SQLite (both at startup recovery and on live admission wakes) and dispatches each seat's
    /// turn concurrently in a supervised `JoinSet`, awaiting all in-flight tasks on shutdown (P0-01, P1-17).
    pub fn start_dispatch_worker(
        self: &Arc<Self>,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) -> tokio::task::JoinHandle<()> {
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            let mut active_turns: JoinSet<Option<String>> = JoinSet::new();
            let mut sweep_interval = tokio::time::interval(std::time::Duration::from_secs(2));
            sweep_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            loop {
                // Reap any completed turn tasks and log any task panics explicitly (P0-01).
                while let Some(res) = active_turns.try_join_next() {
                    if let Err(join_err) = res {
                        tracing::error!(error = %join_err, "supervised turn task panicked or aborted");
                    }
                }

                // Drain all currently runnable durable queued operations concurrently across seats.
                loop {
                    if shutdown_rx.try_recv().is_ok() {
                        // Await all supervised in-flight turns before exiting (P1-17).
                        while let Some(res) = active_turns.join_next().await {
                            if let Err(join_err) = res {
                                tracing::error!(error = %join_err, "turn task failed during shutdown drain");
                            }
                        }
                        return;
                    }
                    match manager.store.claim_next_queued_operation().await {
                        Ok(Some((op, intent))) => {
                            let mgr = Arc::clone(&manager);
                            let op_id = op.op_id.clone();
                            let turn_shutdown = shutdown_rx.resubscribe();
                            active_turns.spawn(async move {
                                mgr.dispatch_one_operation(op, intent, turn_shutdown).await;
                                // Re-wake coordinator to claim next queued op for this seat!
                                mgr.notify_dispatch();
                                Some(op_id)
                            });
                        }
                        Ok(None) => break,
                        Err(err) => {
                            tracing::warn!(error = %err, "dispatch coordinator failed claiming queued op");
                            break;
                        }
                    }
                }

                tokio::select! {
                    _ = shutdown_rx.recv() => {
                        while let Some(res) = active_turns.join_next().await {
                            if let Err(join_err) = res {
                                tracing::error!(error = %join_err, "turn task failed during shutdown drain");
                            }
                        }
                        break;
                    }
                    _ = manager.dispatch_notify.notified() => {}
                    _ = sweep_interval.tick() => {}
                    Some(res) = active_turns.join_next(), if !active_turns.is_empty() => {
                        if let Err(join_err) = res {
                            tracing::error!(error = %join_err, "supervised turn task failed");
                        }
                    }
                }
            }
        })
    }

    /// Settles a pre-send failure so a claimed `Dispatching` operation is NEVER stranded (P0-01, P0-03).
    async fn settle_pre_send_failure(&self, op_id: &str, reason: &str) {
        tracing::warn!(op_id, reason, "settling pre-send dispatch failure");
        if let Err(err) = self.store.settle_pre_send_failure(&op_id.to_string()).await {
            tracing::error!(op_id, error = %err, "pre-send settlement failed; falling back to Indeterminate recovery");
            let _ = self
                .store
                .mark_operation_indeterminate_recovery(&op_id.to_string())
                .await;
        }
    }

    async fn dispatch_one_operation(
        &self,
        op: OperationRecord,
        intent: PersistedDispatchIntent,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) {
        // Acquire per-seat supervisor lock for the entire session lifecycle through cleanup (P0-01).
        let seat_lock = self.seat_supervisor_lock(&op.seat_id).await;
        let _seat_guard = seat_lock.lock_owned().await;

        let seat = match self.store.get_seat(&op.seat_id).await {
            Ok(s) => s,
            Err(err) => {
                self.settle_pre_send_failure(&op.op_id, &format!("seat lookup failed: {err}"))
                    .await;
                return;
            }
        };
        let project = match self.store.get_project(&seat.project_id).await {
            Ok(p) => p,
            Err(err) => {
                self.settle_pre_send_failure(&op.op_id, &format!("project lookup failed: {err}"))
                    .await;
                return;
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
                return;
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
            return;
        }

        // Resolve seat workspace strictly: refuse inactive/quarantined worktrees (P0-09).
        let (cwd, active_worktree) = match self.store.lookup_seat_workspace(&seat.seat_id).await {
            Ok(SeatWorkspaceLookup::ActiveWorktree(wt)) => (wt.clone(), Some(wt)),
            Ok(SeatWorkspaceLookup::InactiveWorktree { state }) => {
                self.settle_pre_send_failure(
                    &op.op_id,
                    &format!("seat worktree binding is inactive (`{state}`)"),
                )
                .await;
                return;
            }
            Ok(SeatWorkspaceLookup::NoBinding) => match project.repo_path.clone() {
                Some(repo) => {
                    // Direct repository checkout ALSO takes a pre-spawn writer lease so two
                    // seats can never concurrently write to the same checkout (P0-03).
                    (repo.clone(), Some(repo))
                }
                None => (std::env::temp_dir().to_string_lossy().to_string(), None),
            },
            Err(err) => {
                self.settle_pre_send_failure(&op.op_id, &format!("worktree lookup failed: {err}"))
                    .await;
                return;
            }
        };

        let driver = self.drivers.read().await.get(seat.harness);
        let Some(driver) = driver else {
            self.settle_pre_send_failure(&op.op_id, "no driver registered for seat harness")
                .await;
            return;
        };

        let conn_gen = self.next_conn_gen.fetch_add(1, Ordering::SeqCst);
        let connection_id = format!("conn-{}-{}", seat.seat_id, Uuid::new_v4().simple());
        let daemon_epoch = self.store.daemon_epoch();
        let port_base = match self.allocate_seat_port_base(&seat.seat_id).await {
            Ok(p) => p,
            Err(err) => {
                self.settle_pre_send_failure(&op.op_id, &format!("port allocation failed: {err}"))
                    .await;
                return;
            }
        };

        // Drop the read lock BEFORE acquiring the write lock on cache miss or stale eviction (P0-01, #6).
        // Always verify cached binding against the resolved `cwd` and current `repo_trust_hash` so an
        // in-flight repo rebind can never race with asynchronous cache invalidation.
        let expected_trust_hash = project.repo_trust_hash.as_deref().unwrap_or("");
        let cached_resume = self
            .resume_bindings
            .read()
            .await
            .get(&seat.seat_id)
            .cloned();
        let prior_resume = match cached_resume {
            Some(b) if b.canonical_cwd == cwd && b.trust_settings_hash == expected_trust_hash => {
                Some(b)
            }
            stale_or_none => {
                if stale_or_none.is_some() {
                    self.resume_bindings.write().await.remove(&seat.seat_id);
                }
                match self.store.load_latest_resume_tuple(&seat.seat_id).await {
                    Ok(Some((sid, prev_cwd, prev_hash)))
                        if prev_cwd == cwd
                            && prev_hash.as_deref().unwrap_or("") == expected_trust_hash =>
                    {
                        let b = ResumeBinding {
                            harness_session_id: sid,
                            canonical_cwd: prev_cwd,
                            trust_settings_hash: prev_hash.unwrap_or_default(),
                        };
                        self.resume_bindings
                            .write()
                            .await
                            .insert(seat.seat_id.clone(), b.clone());
                        Some(b)
                    }
                    _ => None,
                }
            }
        };

        // Load persisted GuildSettings.locale for localized World Skill, Project-Talk & relay prompts (#11).
        let locale = self
            .store
            .load_guild_settings()
            .await
            .map(|s| s.locale)
            .unwrap_or_else(|_| DEFAULT_LOCALE.to_string());

        // Issue a real per-session seat MCP bootstrap nonce + owner-only config file (P0-08)
        // and localized out-of-repo World Skill directory (`world_prompt.txt`).
        let mcp_config_path = self
            .provision_seat_mcp_config(&seat.seat_id, &connection_id, daemon_epoch, conn_gen)
            .await;
        let world_skill_dir = self
            .provision_world_skill_dir(
                &connection_id,
                &locale,
                project.collaboration_mode,
                seat.autonomy_mode,
            )
            .await;

        let launch_req = DriverLaunchRequest {
            connection_id: connection_id.clone(),
            seat_id: seat.seat_id.clone(),
            harness: seat.harness,
            daemon_epoch,
            conn_gen,
            canonical_cwd: cwd.clone(),
            model_slug: seat.model_slug.clone(),
            approval_mode: seat.approval_mode,
            autonomy_mode: seat.autonomy_mode,
            collaboration_mode: project.collaboration_mode,
            trust_profile: seat.trust_profile,
            approved_trust_settings_hash: project.repo_trust_hash.clone(),
            resume_binding: prior_resume,
            mcp_config_path: mcp_config_path
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
            world_skill_dir: world_skill_dir
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
            port_base,
            env_allowlist: BTreeMap::new(),
        };

        let plan = match driver.prepare_launch(launch_req).await {
            Ok(p) => p,
            Err(err) => {
                cleanup_temp_mcp_config(mcp_config_path.as_deref());
                cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
                self.settle_pre_send_failure(
                    &op.op_id,
                    &format!("driver prepare_launch failed: {err}"),
                )
                .await;
                return;
            }
        };

        // Record the open harness_sessions row & acquire the workspace writer lease BEFORE
        // `spawn_session` executes ANY child process in the worktree (P0-03).
        if let Err(err) = self
            .store
            .record_harness_session(
                &connection_id,
                &seat.seat_id,
                seat.harness,
                &driver.manifest().pinned_cli_version,
                &driver.manifest().schema_hash,
                None,
                &cwd,
                seat.trust_profile,
                project.repo_trust_hash.as_deref(),
                conn_gen,
            )
            .await
        {
            cleanup_temp_mcp_config(mcp_config_path.as_deref());
            cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
            self.settle_pre_send_failure(
                &op.op_id,
                &format!("failed recording harness session: {err}"),
            )
            .await;
            return;
        }

        let pre_spawn_marker = format!("pre-spawn:{connection_id}");
        let leased_worktree = if let Some(ref wt_path) = active_worktree {
            if let Err(err) = self
                .store
                .acquire_worktree_lease(
                    &seat.seat_id,
                    wt_path,
                    wt_path,
                    &format!("refs/heads/acr/{}", seat.seat_id),
                    "HEAD",
                    &connection_id,
                    Some(&pre_spawn_marker),
                )
                .await
            {
                let _ = self.store.close_harness_session(&connection_id).await;
                cleanup_temp_mcp_config(mcp_config_path.as_deref());
                cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
                self.settle_pre_send_failure(
                    &op.op_id,
                    &format!("failed acquiring workspace writer lease before spawn: {err}"),
                )
                .await;
                return;
            }
            true
        } else {
            false
        };

        let (session_box, mut channels) = match driver.spawn_session(plan).await {
            Ok(pair) => pair,
            Err(DriverError::PostSpawnFailed {
                reason,
                termination_proof,
            }) => {
                // R8 P1 #4: A child process WAS spawned before failure - NEVER fabricate
                // `PreSpawnNoProcess`! Only release a workspace lease with a verified OS reap
                // proof carrying a real `process_tree_id`; otherwise keep the lease AND op
                // fenced as `Indeterminate` so no second writer can enter while the tree may live!
                let mut lease_released_cleanly = !leased_worktree;
                let mut reap_verified_dead = false;
                if let Some(ref proof) = termination_proof {
                    if proof.verified_dead {
                        reap_verified_dead = true;
                        let fence_ok = proof.connection_id == connection_id
                            && proof
                                .fence
                                .as_ref()
                                .map(|f| f.conn_gen == conn_gen && f.daemon_epoch == daemon_epoch)
                                .unwrap_or(true);
                        if leased_worktree && fence_ok {
                            if let Some(real_tree_id) = proof.process_tree_id.as_deref() {
                                if let Ok(sealed) = VerifiedProcessTreeDeath::from_verified_reap(
                                    connection_id.clone(),
                                    conn_gen,
                                    real_tree_id,
                                    OsReapMechanism::DriverSessionReap,
                                ) {
                                    if self
                                        .store
                                        .release_worktree_lease(&seat.seat_id, &sealed)
                                        .await
                                        .is_ok()
                                    {
                                        lease_released_cleanly = true;
                                    }
                                }
                            }
                        }
                    }
                }
                let _ = self.store.close_harness_session(&connection_id).await;
                cleanup_temp_mcp_config(mcp_config_path.as_deref());
                cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
                if reap_verified_dead && lease_released_cleanly {
                    self.settle_pre_send_failure(
                        &op.op_id,
                        &format!("driver post-spawn bootstrap failed (reaped): {reason}"),
                    )
                    .await;
                } else {
                    tracing::error!(
                        op_id = %op.op_id,
                        seat_id = %seat.seat_id,
                        reap_verified_dead,
                        lease_released_cleanly,
                        reason = %reason,
                        "post-spawn teardown unverified; holding lease and marking op Indeterminate"
                    );
                    let _ = self
                        .store
                        .mark_operation_indeterminate_recovery(&op.op_id)
                        .await;
                    if let Ok(updated) = self.store.get_operation(&op.op_id).await {
                        let held_lease = active_worktree.as_ref().map(|wt| WorkspaceWriterLease {
                            worktree_path: wt.clone(),
                            holder_seat_id: seat.seat_id.clone(),
                            holder_connection_id: connection_id.clone(),
                            lease_epoch: daemon_epoch,
                            process_tree_id: Some(pre_spawn_marker.clone()),
                            process_tree_verified_dead: false,
                            acquired_at: Utc::now(),
                            released_at: None,
                        });
                        self.update_seat_axes_with_fence(
                            &seat.seat_id,
                            TransportState::Faulted,
                            SessionBindingState::Unbound,
                            None,
                            Some(updated),
                            self.store
                                .list_pending_approvals(Some(&seat.seat_id))
                                .await
                                .unwrap_or_default(),
                            held_lease,
                            Vec::new(),
                        )
                        .await;
                    }
                }
                return;
            }
            Err(err) => {
                if leased_worktree {
                    if let Ok(proof) = VerifiedProcessTreeDeath::from_verified_reap(
                        connection_id.clone(),
                        conn_gen,
                        pre_spawn_marker.clone(),
                        OsReapMechanism::PreSpawnNoProcess,
                    ) {
                        let _ = self
                            .store
                            .release_worktree_lease(&seat.seat_id, &proof)
                            .await;
                    }
                }
                let _ = self.store.close_harness_session(&connection_id).await;
                cleanup_temp_mcp_config(mcp_config_path.as_deref());
                cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
                self.settle_pre_send_failure(
                    &op.op_id,
                    &format!("driver spawn_session failed: {err}"),
                )
                .await;
                return;
            }
        };
        let session: Arc<dyn DriverSession> = Arc::from(session_box);
        let fence = session.fence().clone();
        if let Some(ref native_sid) = fence.harness_session_id {
            let _ = self
                .store
                .bind_harness_session_id(&fence.connection_id, native_sid)
                .await;
        }

        // Register live session so concurrent approval decisions and turn interrupts route
        // directly to this DriverSession with exact turn fencing (P0-04, FE-P0-07).
        let live_turn_id = Arc::new(RwLock::new(None));
        self.live_sessions.write().await.insert(
            seat.seat_id.clone(),
            LiveSessionHandle {
                session: Arc::clone(&session),
                fence: fence.clone(),
                active_turn_id: Arc::clone(&live_turn_id),
            },
        );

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

        // Build typed DriverRequest preserving child_handle, attributed context, expected_turn_id,
        // RegistryCommand dispatch semantics, and localized Project-Talk / subagent relay framing (P1-03, P1-04, #11).
        let raw_prompt = intent.prompt_text();
        let localized_prompt = match op.kind {
            OperationKind::ProjectTalk => {
                render_project_talk_prompt(&locale, &project.name, &raw_prompt)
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
                render_subagent_steer_relay(&locale, child_label, &raw_prompt)
            }
            _ => raw_prompt,
        };
        let driver_req = match (&intent.input, &intent.expected_turn_id) {
            (PromptInputEnvelope::RegistryCommand { request }, _) => {
                DriverRequest::InvokeMappedRpc {
                    command_id: request.command_id.clone(),
                    args: request.args.clone(),
                    client_request_id: op.client_request_id.clone(),
                }
            }
            (_, Some(expected_turn_id)) => DriverRequest::SteerTurn {
                client_request_id: op.client_request_id.clone(),
                expected_turn_id: expected_turn_id.clone(),
                input_text: localized_prompt,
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

        let mut current_state = OperationState::Dispatching;
        let mut active_turn_id: Option<String> = intent.expected_turn_id.clone();
        let mut final_target_state: Option<OperationState> = None;

        // Poll `send_fenced`, `channels.control.recv()`, AND the persistent out-of-band `channels.fault`
        // signal concurrently so startup bursts drain cleanly while `send_fenced` is in flight AND
        // a saturated control queue can NEVER mask a publisher/transport fault (R6/R8 P1 #1, #2).
        {
            let mut send_fut = Box::pin(session.send_fenced(&fence, driver_req));
            let mut send_pending = true;

            loop {
                let envelope = tokio::select! {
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
                        let trust_hash = project.repo_trust_hash.as_deref().unwrap_or("");
                        self.drain_startup_controls_bounded(
                            &mut channels,
                            &fence,
                            &seat.seat_id,
                            trust_hash,
                        )
                        .await;
                        tracing::warn!(op_id = %op.op_id, reason = %fault_reason, "out-of-band session fault signaled");
                        if !current_state.is_terminal() {
                            final_target_state = Some(OperationState::Indeterminate);
                        }
                        break;
                    }
                    send_res = &mut send_fut, if send_pending => {
                        send_pending = false;
                        if let Err(err) = send_res {
                            // R10 P1 #2: `send_fenced` can fail (e.g. `DriverError::Closed` after
                            // live overflow closes the writer) while `StartupFlush` is still
                            // actively publishing >128 startup events. Drain until `startup_done`
                            // (bounded 1.5s) before tearing down so no startup quota/session events
                            // are dropped!
                            let trust_hash = project.repo_trust_hash.as_deref().unwrap_or("");
                            self.drain_startup_controls_bounded(
                                &mut channels,
                                &fence,
                                &seat.seat_id,
                                trust_hash,
                            )
                            .await;
                            tracing::warn!(op_id = %op.op_id, error = %err, "send_fenced failed; marking Indeterminate");
                            if !current_state.is_terminal() {
                                final_target_state = Some(OperationState::Indeterminate);
                            }
                            break;
                        }
                        continue;
                    }
                    maybe_ev = channels.control.recv() => match maybe_ev {
                        Some(ev) => ev,
                        None => break,
                    }
                };

                if envelope.fence.daemon_epoch != fence.daemon_epoch
                    || envelope.fence.seat_id != fence.seat_id
                    || envelope.fence.connection_id != fence.connection_id
                    || envelope.fence.conn_gen != fence.conn_gen
                {
                    continue;
                }

                match envelope.event {
                    DriverEvent::SessionBound {
                        harness_session_id,
                        canonical_cwd,
                        ..
                    } => {
                        let _ = self
                            .store
                            .bind_harness_session_id(&fence.connection_id, &harness_session_id)
                            .await;
                        self.resume_bindings.write().await.insert(
                            seat.seat_id.clone(),
                            ResumeBinding {
                                harness_session_id,
                                canonical_cwd,
                                trust_settings_hash: project
                                    .repo_trust_hash
                                    .clone()
                                    .unwrap_or_default(),
                            },
                        );
                    }
                    DriverEvent::ApprovalRequested { payload } => {
                        let mut hasher = Sha256::new();
                        hasher.update(payload.canonical_payload.as_bytes());
                        let digest = hex::encode(hasher.finalize());
                        let payload_len =
                            u32::try_from(payload.canonical_payload.len()).unwrap_or(u32::MAX);
                        let allowed_choices: Vec<ApprovalChoice> =
                            if payload.offered_choices.is_empty() {
                                vec![ApprovalChoice::AllowOnce, ApprovalChoice::RejectOnce]
                            } else {
                                payload
                                    .offered_choices
                                    .iter()
                                    .map(|o| o.normalized_choice)
                                    .collect()
                            };
                        let app_id = format!("app-{}", Uuid::new_v4().simple());
                        let now = Utc::now();
                        let record = ApprovalRecord {
                            approval_id: app_id.clone(),
                            connection_id: fence.connection_id.clone(),
                            seat_id: seat.seat_id.clone(),
                            child_id: payload.child_id.clone(),
                            daemon_epoch: fence.daemon_epoch,
                            conn_gen: fence.conn_gen,
                            native_request_id: match &payload.native_request_id {
                                acr_core::ids::NativeRequestId::Int { value } => value.to_string(),
                                acr_core::ids::NativeRequestId::Str { value } => value.clone(),
                            },
                            native_request_key: payload.native_request_id.clone(),
                            thread_id: payload.thread_id.clone(),
                            turn_id: payload.turn_id.clone(),
                            item_id: payload.item_id.clone(),
                            title: payload.title.clone(),
                            canonical_payload: payload.canonical_payload.clone(),
                            payload_byte_len: payload_len,
                            canonical_action_digest: digest.clone(),
                            cwd: payload.cwd.clone(),
                            risk_class: payload.risk_class,
                            allowed_choices,
                            offered_choices: payload.offered_choices.clone(),
                            questions: Vec::new(),
                            request_payload: PendingRequestPayload::ToolApproval {
                                canonical_payload: payload.canonical_payload,
                                payload_byte_len: payload_len,
                                canonical_action_digest: digest,
                                cwd: payload.cwd,
                                risk_class: payload.risk_class,
                                offered_choices: payload.offered_choices,
                            },
                            decision_state: ApprovalDecisionState::Pending,
                            delivery_state: ApprovalDeliveryState::NotSent,
                            vendor_resolution: VendorResolutionState::Open,
                            state: ApprovalState::Pending,
                            chosen: None,
                            decided_by: None,
                            created_at: now,
                            expires_at: payload.expires_at.unwrap_or(now + Duration::minutes(10)),
                        };
                        if self.store.record_pending_approval(&record).await.is_ok() {
                            self.refresh_seat_pending_approvals(&seat.seat_id).await;
                            record_and_broadcast_activity(
                                &self.store,
                                &self.events_tx,
                                ActivityKind::ApprovalRequested,
                                Some(&seat.project_id),
                                Some(&seat.seat_id),
                                "Approval requested",
                                Some(app_id.clone()),
                            )
                            .await;
                            let _ = self.events_tx.send(DaemonEvent::ApprovalRequested {
                                approval_id: app_id,
                                seat_id: seat.seat_id.clone(),
                                title: payload.title,
                            });
                        }
                    }
                    DriverEvent::ApprovalResolvedExternally { native_request_id } => {
                        if let Ok(resolved_ids) = self
                            .store
                            .mark_approval_resolved_by_vendor(
                                &fence.connection_id,
                                &native_request_id,
                            )
                            .await
                        {
                            if !resolved_ids.is_empty() {
                                self.refresh_seat_pending_approvals(&seat.seat_id).await;
                                // Publish each stored application `approval_id` (not native ID, P0-04).
                                for app_id in resolved_ids {
                                    record_and_broadcast_activity(
                                        &self.store,
                                        &self.events_tx,
                                        ActivityKind::ApprovalResolved,
                                        Some(&seat.project_id),
                                        Some(&seat.seat_id),
                                        "Approval resolved by harness",
                                        Some(app_id.clone()),
                                    )
                                    .await;
                                    let _ = self.events_tx.send(DaemonEvent::ApprovalResolved {
                                        approval_id: app_id,
                                        seat_id: seat.seat_id.clone(),
                                    });
                                }
                            }
                        }
                    }
                    DriverEvent::UserInputRequested { payload } => {
                        let canonical =
                            serde_json::to_string(&payload.questions).unwrap_or_default();
                        let mut hasher = Sha256::new();
                        hasher.update(canonical.as_bytes());
                        let digest = hex::encode(hasher.finalize());
                        let app_id = format!("inp-{}", Uuid::new_v4().simple());
                        let now = Utc::now();
                        let record = ApprovalRecord {
                            approval_id: app_id.clone(),
                            connection_id: fence.connection_id.clone(),
                            seat_id: seat.seat_id.clone(),
                            child_id: payload.child_id.clone(),
                            daemon_epoch: fence.daemon_epoch,
                            conn_gen: fence.conn_gen,
                            native_request_id: match &payload.native_request_id {
                                acr_core::ids::NativeRequestId::Int { value } => value.to_string(),
                                acr_core::ids::NativeRequestId::Str { value } => value.clone(),
                            },
                            native_request_key: payload.native_request_id.clone(),
                            thread_id: payload.thread_id.clone(),
                            turn_id: payload.turn_id.clone(),
                            item_id: None,
                            title: payload.title.clone(),
                            canonical_payload: canonical.clone(),
                            payload_byte_len: u32::try_from(canonical.len()).unwrap_or(u32::MAX),
                            canonical_action_digest: digest,
                            cwd: None,
                            risk_class: ApprovalRiskClass::Low,
                            allowed_choices: vec![
                                ApprovalChoice::AllowOnce,
                                ApprovalChoice::Cancel,
                            ],
                            offered_choices: Vec::new(),
                            questions: payload.questions.clone(),
                            request_payload: PendingRequestPayload::UserInputQuestions {
                                questions: payload.questions,
                            },
                            decision_state: ApprovalDecisionState::Pending,
                            delivery_state: ApprovalDeliveryState::NotSent,
                            vendor_resolution: VendorResolutionState::Open,
                            state: ApprovalState::Pending,
                            chosen: None,
                            decided_by: None,
                            created_at: now,
                            expires_at: payload.deadline_at.unwrap_or(now + Duration::minutes(10)),
                        };
                        if self.store.record_pending_approval(&record).await.is_ok() {
                            self.refresh_seat_pending_approvals(&seat.seat_id).await;
                            record_and_broadcast_activity(
                                &self.store,
                                &self.events_tx,
                                ActivityKind::ApprovalRequested,
                                Some(&seat.project_id),
                                Some(&seat.seat_id),
                                "Approval requested",
                                Some(app_id.clone()),
                            )
                            .await;
                            let _ = self.events_tx.send(DaemonEvent::ApprovalRequested {
                                approval_id: app_id,
                                seat_id: seat.seat_id.clone(),
                                title: payload.title,
                            });
                        }
                    }
                    DriverEvent::TurnAcknowledged {
                        client_request_id,
                        turn_id,
                        ..
                    } => {
                        // R8 P1 #1: Correlate strictly by target thread AND `client_request_id`
                        // (or pre-established `expected_turn_id` on steer) so unrelated/stale turns
                        // on a resumed session or child thread can NEVER hijack this operation!
                        let req_matches = client_request_id.as_deref()
                            == Some(op.client_request_id.as_str())
                            || (client_request_id.is_none()
                                && active_turn_id.as_deref() == Some(turn_id.as_str()));
                        if !thread_scope_matches(&op.target_thread, &envelope.thread_scope)
                            || !req_matches
                        {
                            continue;
                        }
                        active_turn_id = Some(turn_id.clone());
                        *live_turn_id.write().await = Some(turn_id.clone());
                        if current_state == OperationState::Dispatching {
                            if let Ok(updated) = self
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
                                current_state = OperationState::Accepted;
                                record_and_broadcast_activity(
                                    &self.store,
                                    &self.events_tx,
                                    ActivityKind::TurnStarted,
                                    Some(&seat.project_id),
                                    Some(&seat.seat_id),
                                    "Turn started",
                                    Some(op.op_id.clone()),
                                )
                                .await;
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
                    }
                    DriverEvent::TurnStarted { turn_id } => {
                        if !thread_scope_matches(&op.target_thread, &envelope.thread_scope)
                            || active_turn_id.as_deref() != Some(turn_id.as_str())
                        {
                            continue;
                        }
                        *live_turn_id.write().await = Some(turn_id.clone());
                        if current_state == OperationState::Dispatching {
                            if let Ok(updated) = self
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
                                current_state = OperationState::Accepted;
                                record_and_broadcast_activity(
                                    &self.store,
                                    &self.events_tx,
                                    ActivityKind::TurnStarted,
                                    Some(&seat.project_id),
                                    Some(&seat.seat_id),
                                    "Turn started",
                                    Some(op.op_id.clone()),
                                )
                                .await;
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
                    }
                    DriverEvent::TurnTerminal { turn_id, outcome } => {
                        // R8 P1 #1: Ignore unrelated child or stale/pre-dispatch turn completions!
                        if !thread_scope_matches(&op.target_thread, &envelope.thread_scope)
                            || active_turn_id.as_deref() != Some(turn_id.as_str())
                        {
                            continue;
                        }
                        *live_turn_id.write().await = None;
                        let target = match outcome {
                            TurnOutcome::Completed => OperationState::Completed,
                            TurnOutcome::Interrupted | TurnOutcome::Cancelled => {
                                OperationState::Interrupted
                            }
                            TurnOutcome::Failed { .. } => OperationState::Failed,
                        };
                        if let TurnOutcome::Failed { ref error_message } = outcome {
                            tracing::warn!(op_id = %op.op_id, error = %error_message, "turn failed");
                        }
                        final_target_state = Some(target);
                        break;
                    }
                    DriverEvent::Subagent { event } => {
                        let (kind, title) = match event {
                            SubagentEvent::Spawned { .. } => {
                                (ActivityKind::SubagentSpawned, "Subagent spawned")
                            }
                            SubagentEvent::Completed { .. } => {
                                (ActivityKind::SubagentFinished, "Subagent finished")
                            }
                            SubagentEvent::Updated { .. } => continue,
                        };
                        // Never persist external harness-supplied child_id/task_id into activity_log.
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
                    DriverEvent::UsageReported { mut sample } => {
                        // Enforce owning seat_id fence before persisting usage into Ledger 2 (#4).
                        sample.seat_id = seat.seat_id.clone();
                        if self.store.record_usage_sample(&sample).await.is_ok() {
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
                    DriverEvent::AccountQuotaUpdated { quota } => {
                        if self.store.upsert_account_quota(&quota).await.is_ok() {
                            let _ = self.events_tx.send(DaemonEvent::LedgerUpdated {
                                ledger: "account_quotas".to_string(),
                            });
                        }
                    }
                    DriverEvent::CommandCatalogDiscovered { entries } => {
                        if let Some(catalogs_arc) = self.command_catalogs.read().await.clone() {
                            let mut guard = catalogs_arc.write().await;
                            let next_rev = guard
                                .get(&seat.seat_id)
                                .map(|c| c.catalog_revision.saturating_add(1))
                                .unwrap_or(1);
                            let mut merged = acr_core::command_registry::builtin_guild_commands();
                            merged.extend(entries);
                            crate::state::filter_and_insert_command_catalog(
                                &mut guard,
                                CommandCatalog {
                                    seat_id: seat.seat_id.clone(),
                                    catalog_revision: next_rev,
                                    scope: None,
                                    stale: false,
                                    cached: false,
                                    entries: merged,
                                    updated_at: Utc::now(),
                                },
                            );
                        }
                    }
                    DriverEvent::TransportFaulted { reason, .. } => {
                        tracing::warn!(op_id = %op.op_id, reason = %reason, "transport faulted");
                        final_target_state = Some(OperationState::Indeterminate);
                        break;
                    }
                    _ => {}
                }
            }
        }

        // Orderly teardown BEFORE releasing the SQLite operation slot so no subsequent claim can
        // race teardown, worktree release, or session cleanup (P0-01, P0-03).
        let target = final_target_state.or_else(|| {
            if !current_state.is_terminal() && current_state != OperationState::Indeterminate {
                Some(OperationState::Indeterminate)
            } else {
                None
            }
        });
        self.teardown_and_finalize(
            &seat.seat_id,
            &op.op_id,
            current_state,
            target,
            active_turn_id.as_deref(),
            &session,
            &fence,
            leased_worktree,
            mcp_config_path.as_deref(),
            world_skill_dir.as_deref(),
        )
        .await;
    }

    /// Persists a single fenced startup/ledger control event strictly before `deadline`, checking
    /// `Instant::now() >= deadline` right before every SQLite submission so expired work is never
    /// submitted (R13 P1 #3).
    async fn persist_startup_ledger_event(
        &self,
        buffered: FencedDriverEvent,
        fence: &SessionFence,
        seat_id: &SeatId,
        trust_settings_hash: &str,
        deadline: tokio::time::Instant,
    ) {
        if buffered.fence.daemon_epoch != fence.daemon_epoch
            || buffered.fence.seat_id != fence.seat_id
            || buffered.fence.connection_id != fence.connection_id
            || buffered.fence.conn_gen != fence.conn_gen
            || tokio::time::Instant::now() >= deadline
        {
            return;
        }
        match buffered.event {
            DriverEvent::SessionBound {
                harness_session_id,
                canonical_cwd,
                ..
            } => {
                if tokio::time::Instant::now() >= deadline {
                    return;
                }
                let _ = self
                    .store
                    .bind_harness_session_id_before_deadline(
                        &fence.connection_id,
                        &harness_session_id,
                        Some(deadline),
                    )
                    .await;
                if tokio::time::Instant::now() >= deadline {
                    return;
                }
                self.resume_bindings.write().await.insert(
                    seat_id.clone(),
                    ResumeBinding {
                        harness_session_id,
                        canonical_cwd,
                        trust_settings_hash: trust_settings_hash.to_string(),
                    },
                );
            }
            DriverEvent::AccountQuotaUpdated { quota } => {
                if tokio::time::Instant::now() >= deadline {
                    return;
                }
                let tx = self.events_tx.clone();
                let _ = self
                    .store
                    .upsert_account_quota_before_deadline(
                        &quota,
                        Some(deadline),
                        Some(Box::new(move || {
                            let _ = tx.send(DaemonEvent::LedgerUpdated {
                                ledger: "account_quotas".to_string(),
                            });
                        })),
                    )
                    .await;
            }
            DriverEvent::UsageReported { mut sample } => {
                if tokio::time::Instant::now() >= deadline {
                    return;
                }
                sample.seat_id = seat_id.clone();
                let tx = self.events_tx.clone();
                let _ = self
                    .store
                    .record_usage_sample_before_deadline(
                        &sample,
                        Some(deadline),
                        Some(Box::new(move || {
                            let _ = tx.send(DaemonEvent::LedgerUpdated {
                                ledger: "usage".to_string(),
                            });
                        })),
                    )
                    .await;
            }
            DriverEvent::ContextMetricsUpdated { mut metrics } => {
                if tokio::time::Instant::now() >= deadline {
                    return;
                }
                metrics.seat_id = seat_id.clone();
                metrics.daemon_epoch = fence.daemon_epoch;
                metrics.conn_gen = fence.conn_gen;
                let tx = self.events_tx.clone();
                let _ = self
                    .store
                    .upsert_session_context_before_deadline(
                        &metrics,
                        Some(deadline),
                        Some(Box::new(move || {
                            let _ = tx.send(DaemonEvent::LedgerUpdated {
                                ledger: "context".to_string(),
                            });
                        })),
                    )
                    .await;
            }
            DriverEvent::CommandCatalogDiscovered { entries } => {
                if tokio::time::Instant::now() >= deadline {
                    return;
                }
                if let Some(catalogs_arc) = self.command_catalogs.read().await.clone() {
                    if tokio::time::Instant::now() >= deadline {
                        return;
                    }
                    let mut guard = catalogs_arc.write().await;
                    let next_rev = guard
                        .get(seat_id)
                        .map(|c| c.catalog_revision.saturating_add(1))
                        .unwrap_or(1);
                    let mut merged = acr_core::command_registry::builtin_guild_commands();
                    merged.extend(entries);
                    crate::state::filter_and_insert_command_catalog(
                        &mut guard,
                        CommandCatalog {
                            seat_id: seat_id.clone(),
                            catalog_revision: next_rev,
                            scope: None,
                            stale: false,
                            cached: false,
                            entries: merged,
                            updated_at: Utc::now(),
                        },
                    );
                }
            }
            _ => {}
        }
    }

    /// Deadline-first persistence wrapper used by ALL THREE startup-drain paths (`R13 P1 #3`):
    /// Checks `Instant::now() >= deadline` before polling AND uses `biased; select!` with
    /// `sleep_until(deadline)` FIRST (unlike `timeout_at`, which polls the inner future once even
    /// after expiry!). Returns `false` if `deadline` elapsed.
    async fn persist_startup_event_before_deadline(
        &self,
        buffered: FencedDriverEvent,
        fence: &SessionFence,
        seat_id: &SeatId,
        trust_settings_hash: &str,
        deadline: tokio::time::Instant,
    ) -> bool {
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::select! {
            biased;
            _ = tokio::time::sleep_until(deadline) => false,
            _ = self.persist_startup_ledger_event(
                buffered,
                fence,
                seat_id,
                trust_settings_hash,
                deadline,
            ) => true,
        }
    }

    /// Drains startup/ledger control events from `channels.control` until `channels.startup_done`
    /// transitions to `true` under ONE absolute 1.5s wall-clock deadline covering BOTH collection
    /// and deadline-first persistence, followed by a capped final `try_recv()` snapshot (`<= 256`)
    /// under that same deadline (R9/R10/R11/R13 P1 #3).
    async fn drain_startup_controls_bounded(
        &self,
        channels: &mut DriverEventChannels,
        fence: &SessionFence,
        seat_id: &SeatId,
        trust_settings_hash: &str,
    ) {
        const MAX_STARTUP_DRAIN_EVENTS: usize = 512;
        const MAX_FINAL_SWEEP_EVENTS: usize = 256;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(1500);
        let mut drained = 0usize;

        while !*channels.startup_done.borrow() && drained < MAX_STARTUP_DRAIN_EVENTS {
            // Pull a bounded burst of already-queued events and persist each strictly before `deadline`.
            while drained < MAX_STARTUP_DRAIN_EVENTS {
                if tokio::time::Instant::now() >= deadline {
                    return;
                }
                let Ok(buffered) = channels.control.try_recv() else {
                    break;
                };
                drained += 1;
                if !self
                    .persist_startup_event_before_deadline(
                        buffered,
                        fence,
                        seat_id,
                        trust_settings_hash,
                        deadline,
                    )
                    .await
                {
                    return;
                }
            }
            if *channels.startup_done.borrow()
                || drained >= MAX_STARTUP_DRAIN_EVENTS
                || tokio::time::Instant::now() >= deadline
            {
                break;
            }
            tokio::select! {
                biased;
                _ = tokio::time::sleep_until(deadline) => return,
                maybe_ev = channels.control.recv() => match maybe_ev {
                    Some(ev) => {
                        drained += 1;
                        if !self
                            .persist_startup_event_before_deadline(
                                ev,
                                fence,
                                seat_id,
                                trust_settings_hash,
                                deadline,
                            )
                            .await
                        {
                            return;
                        }
                    }
                    None => break,
                },
                res = channels.startup_done.changed() => {
                    if res.is_err() || *channels.startup_done.borrow() {
                        break;
                    }
                }
            }
        }
        // Final synchronous snapshot capped at `MAX_FINAL_SWEEP_EVENTS` (so a live producer cannot
        // feed the loop indefinitely), checking `Instant::now() >= deadline` BEFORE every dequeue
        // AND routing persistence through `persist_startup_event_before_deadline` (R12/R13 P1 #3).
        let mut final_snapshot = Vec::new();
        while final_snapshot.len() < MAX_FINAL_SWEEP_EVENTS {
            if tokio::time::Instant::now() >= deadline {
                return;
            }
            match channels.control.try_recv() {
                Ok(buffered) => final_snapshot.push(buffered),
                Err(_) => break,
            }
        }
        for buffered in final_snapshot {
            if !self
                .persist_startup_event_before_deadline(
                    buffered,
                    fence,
                    seat_id,
                    trust_settings_hash,
                    deadline,
                )
                .await
            {
                return;
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn teardown_and_finalize(
        &self,
        seat_id: &SeatId,
        op_id: &str,
        mut current_state: OperationState,
        target_state: Option<OperationState>,
        active_turn_id: Option<&str>,
        session: &Arc<dyn DriverSession>,
        fence: &SessionFence,
        leased_worktree: bool,
        mcp_config_path: Option<&std::path::Path>,
        world_skill_dir: Option<&std::path::Path>,
    ) {
        // 1. Remove from live_sessions ONLY if the registered entry matches THIS exact connection_id (P0-01).
        {
            let mut guard = self.live_sessions.write().await;
            if guard
                .get(seat_id)
                .map(|h| h.fence.connection_id == fence.connection_id)
                .unwrap_or(false)
            {
                guard.remove(seat_id);
            }
        }

        // 2. Gracefully stop and OS-reap the child process tree FIRST.
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            session.send_fenced(fence, DriverRequest::Shutdown),
        )
        .await;
        let mut reap_verified_dead = false;
        let mut lease_released_cleanly = !leased_worktree;
        if let Ok(term_proof) = session.kill_process_tree().await {
            if term_proof.verified_dead {
                reap_verified_dead = true;
            }
            if leased_worktree && term_proof.verified_dead {
                // Require non-empty OS process_tree_id AND matching connection/fence - NEVER fabricate one (P0-03).
                let fence_ok = term_proof.connection_id == fence.connection_id
                    && term_proof
                        .fence
                        .as_ref()
                        .map(|f| {
                            f.conn_gen == fence.conn_gen && f.daemon_epoch == fence.daemon_epoch
                        })
                        .unwrap_or(true);
                if fence_ok {
                    if let Some(real_tree_id) = term_proof.process_tree_id.as_deref() {
                        if let Ok(sealed) = VerifiedProcessTreeDeath::from_verified_reap(
                            fence.connection_id.clone(),
                            fence.conn_gen,
                            real_tree_id,
                            OsReapMechanism::DriverSessionReap,
                        ) {
                            if self
                                .store
                                .release_worktree_lease(seat_id, &sealed)
                                .await
                                .is_ok()
                            {
                                lease_released_cleanly = true;
                            }
                        }
                    }
                }
            }
        }

        // 3. Expire stale approvals for this connection before publishing terminal op slot.
        let _ = self
            .store
            .expire_approvals_for_connection(&fence.connection_id)
            .await;

        // 4. If OS process-tree reap failed (even without a workspace lease!) OR a leased
        //    workspace failed lease release, keep the SQLite operation slot `Indeterminate`
        //    rather than freeing it while an un-reaped child may still be running (P0-03)!
        let effective_target = if !reap_verified_dead || !lease_released_cleanly {
            tracing::error!(
                op_id,
                seat_id = %seat_id,
                reap_verified_dead,
                lease_released_cleanly,
                "process-tree reap or workspace lease release failed; holding slot as Indeterminate"
            );
            Some(OperationState::Indeterminate)
        } else {
            target_state
        };

        if let Some(target) = effective_target {
            if current_state == OperationState::Dispatching && target == OperationState::Completed {
                if self
                    .store
                    .transition_operation(
                        &op_id.to_string(),
                        Some(OperationState::Dispatching),
                        OperationState::Accepted,
                        Some(&fence.connection_id),
                        Some(fence.conn_gen),
                        fence.harness_session_id.as_deref(),
                        active_turn_id,
                    )
                    .await
                    .is_ok()
                {
                    current_state = OperationState::Accepted;
                    record_and_broadcast_activity(
                        &self.store,
                        &self.events_tx,
                        ActivityKind::TurnStarted,
                        None,
                        Some(seat_id),
                        "Turn started",
                        Some(op_id.to_owned()),
                    )
                    .await;
                }
            }
            if let Err(err) = self
                .store
                .transition_operation(
                    &op_id.to_string(),
                    Some(current_state),
                    target,
                    Some(&fence.connection_id),
                    Some(fence.conn_gen),
                    fence.harness_session_id.as_deref(),
                    active_turn_id,
                )
                .await
            {
                tracing::error!(op_id, error = %err, "failed persisting terminal op state; falling back to Indeterminate recovery");
                let _ = self
                    .store
                    .mark_operation_indeterminate_recovery(&op_id.to_string())
                    .await;
            } else if current_state == OperationState::Accepted && target.is_terminal() {
                record_and_broadcast_activity(
                    &self.store,
                    &self.events_tx,
                    ActivityKind::TurnCompleted,
                    None,
                    Some(seat_id),
                    "Turn finished",
                    Some(format!("{op_id}: {target:?}")),
                )
                .await;
            }
        }

        // 5. Close harness session & remove temp MCP bootstrap config / world skill dir.
        let _ = self.store.close_harness_session(&fence.connection_id).await;
        cleanup_temp_mcp_config(mcp_config_path);
        cleanup_temp_world_skill_dir(world_skill_dir);

        self.update_seat_axes_with_fence(
            seat_id,
            TransportState::Stopped,
            SessionBindingState::Unbound,
            Some(fence.clone()),
            None,
            Vec::new(),
            None,
            Vec::new(),
        )
        .await;
    }

    async fn provision_seat_mcp_config(
        &self,
        seat_id: &SeatId,
        connection_id: &str,
        daemon_epoch: acr_core::ids::DaemonEpoch,
        conn_gen: acr_core::ids::ConnGen,
    ) -> Option<PathBuf> {
        let Some(acr_bin) = resolve_verified_acr_binary() else {
            tracing::warn!(
                seat_id = %seat_id,
                "verified native `acr` executable not found; skipping acr_world MCP config provisioning"
            );
            return None;
        };
        self.provision_seat_mcp_config_with_binary(
            seat_id,
            connection_id,
            daemon_epoch,
            conn_gen,
            &acr_bin,
        )
        .await
    }

    /// Provisions an owner-restricted per-session `acr_world` MCP config referencing a verified
    /// canonical absolute native `acr` executable path (#2, #3).
    pub async fn provision_seat_mcp_config_with_binary(
        &self,
        seat_id: &SeatId,
        connection_id: &str,
        daemon_epoch: acr_core::ids::DaemonEpoch,
        conn_gen: acr_core::ids::ConnGen,
        acr_binary: &std::path::Path,
    ) -> Option<PathBuf> {
        let verified_canon =
            acr_drivers::discovery::validate_verified_native_binary(acr_binary).ok()?;
        let bin_str = verified_canon.to_str()?;

        let (ipc_auth, run_dir) = self.ipc_bootstrap.read().await.clone()?;
        acr_core::artifact_fs::reject_symlink_or_reparse_ancestors(&run_dir).ok()?;
        let policy_revision = self
            .store
            .get_seat(seat_id)
            .await
            .ok()
            .and_then(|s| Some(s.project_id))
            .map(|pid| async move {
                self.store
                    .get_project(&pid)
                    .await
                    .map(|p| p.policy_revision)
                    .unwrap_or(1)
            });
        let pol_rev = match policy_revision {
            Some(fut) => fut.await,
            None => 1,
        };
        // Bind minted nonce to this daemon's OS process tree so unrelated local processes
        // cannot consume a supervised seat's bootstrap nonce (P0-08).
        let nonce = ipc_auth
            .mint_seat_nonce(
                seat_id.clone(),
                connection_id.to_string(),
                conn_gen,
                pol_rev,
                Some(std::process::id()),
                300,
            )
            .ok()?;
        let cfg_path = run_dir.join(format!("mcp-{}-{}.json", seat_id, conn_gen));
        let payload = serde_json::json!({
            "mcpServers": {
                "acr_world": {
                    "command": bin_str,
                    "args": ["mcp", "serve", "--seat-id", seat_id],
                    "env": {
                        "ACR_SEAT_ID": seat_id,
                        "ACR_CONNECTION_ID": connection_id,
                        "ACR_MCP_BOOTSTRAP_NONCE": nonce.expose_secret(),
                        "ACR_DAEMON_EPOCH": daemon_epoch.to_string(),
                        "ACR_CONN_GEN": conn_gen.to_string()
                    }
                }
            }
        });
        let json_bytes = serde_json::to_string_pretty(&payload).ok()?;
        let _ = acr_core::artifact_fs::ensure_owner_dir(&run_dir);
        if crate::state::write_atomic_owner_file(&cfg_path, &json_bytes).is_ok() {
            Some(cfg_path)
        } else {
            None
        }
    }

    /// Provisions an exclusive, unique per-connection out-of-repo localized World Skill directory
    /// containing `world_prompt.txt` rendered in the persisted `GuildSettings.locale` (#11, #16).
    /// Rejects symlinked/reparse `run_dir` ancestors BEFORE creating or chmodding anything.
    async fn provision_world_skill_dir(
        &self,
        connection_id: &str,
        locale: &str,
        collaboration_mode: CollaborationMode,
        autonomy_mode: AutonomyMode,
    ) -> Option<PathBuf> {
        let (_, run_dir) = self.ipc_bootstrap.read().await.clone()?;
        if acr_core::artifact_fs::reject_symlink_or_reparse_ancestors(&run_dir).is_err() {
            return None;
        }
        if acr_core::artifact_fs::ensure_owner_dir(&run_dir).is_err() {
            return None;
        }
        let run_meta = std::fs::symlink_metadata(&run_dir).ok()?;
        if acr_core::artifact_fs::is_symlink_or_reparse(&run_meta) || !run_meta.is_dir() {
            return None;
        }
        let skill_dir = run_dir.join(format!("world-skill-{connection_id}"));
        // Exclusive directory creation (`create_dir` fails if path already exists or is a symlink/reparse point).
        if std::fs::create_dir(&skill_dir).is_err() {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if std::fs::set_permissions(&skill_dir, std::fs::Permissions::from_mode(0o700)).is_err()
            {
                let _ = std::fs::remove_dir_all(&skill_dir);
                return None;
            }
        }
        let prompt_text = render_world_skill_prompt(locale, collaboration_mode, autonomy_mode);
        let prompt_path = skill_dir.join("world_prompt.txt");
        if crate::state::write_atomic_owner_file(&prompt_path, &prompt_text).is_ok() {
            Some(skill_dir)
        } else {
            let _ = std::fs::remove_dir_all(&skill_dir);
            None
        }
    }

    /// Renders a localized crash/sleep recovery notice matching the persisted `GuildSettings.locale`.
    pub async fn crash_recovery_notice(&self, last_tool: Option<&str>) -> String {
        let locale = self
            .store
            .load_guild_settings()
            .await
            .map(|s| s.locale)
            .unwrap_or_else(|_| DEFAULT_LOCALE.to_string());
        render_crash_recovery_notice(&locale, last_tool)
    }

    /// Registers a concrete `AgentDriver` adapter (Codex, Claude Code, ACP, BYOK, or FakeDriver).
    pub async fn register_driver(&self, driver: Arc<dyn AgentDriver>) -> CoreResult<()> {
        self.drivers
            .write()
            .await
            .register(driver)
            .map_err(|e| CoreError::rejected(RejectionCode::Conflict, e.to_string()))
    }

    /// Registers all 4 built-in production harness drivers (`CodexDriver`, `ClaudeCodeDriver`,
    /// `GenericAcpDriver`, `ByokApiDriver`) from `acr-drivers`.
    pub async fn register_builtin_drivers(&self) -> CoreResult<()> {
        let mut reg = self.drivers.write().await;
        acr_drivers::register_builtin_drivers(&mut reg)
    }

    /// Registers deterministic `FakeDriver` adapters for headless M0/chaos testing.
    pub async fn register_default_fake_drivers(&self) -> CoreResult<()> {
        for harness in [
            HarnessKind::Codex,
            HarnessKind::ClaudeCode,
            HarnessKind::Acp,
            HarnessKind::Byok,
        ] {
            let _ = self
                .register_driver(Arc::new(FakeDriver::new(harness)))
                .await;
        }
        Ok(())
    }

    pub async fn probe_driver_compatibility(
        &self,
        harness: HarnessKind,
    ) -> CoreResult<SchemaCompatibility> {
        let driver = self
            .drivers
            .read()
            .await
            .get(harness)
            .ok_or_else(|| CoreError::NotFound(format!("driver for `{harness:?}`")))?;
        driver
            .probe_compatibility()
            .await
            .map_err(|e| CoreError::rejected(RejectionCode::ServiceUnavailable, e.to_string()))
    }

    pub async fn list_driver_manifests(&self) -> Vec<acr_drivers::DriverManifest> {
        self.drivers.read().await.list_manifests()
    }

    /// Hydrates initial 5-axis runtime snapshots for all active seats from SQLite.
    pub async fn hydrate_from_store(&self) -> CoreResult<()> {
        let seats = self.store.list_seats().await?;
        let pending = self.store.list_pending_approvals(None).await?;
        let indeterminate = self.store.list_indeterminate_operations().await?;
        let recovery_notice = self.crash_recovery_notice(None).await;
        let epoch = self.store.daemon_epoch();
        let now = Utc::now();

        let mut map = self.seats.write().await;
        for seat in seats {
            let seat_approvals: Vec<ApprovalRecord> = pending
                .iter()
                .filter(|a| a.seat_id == seat.seat_id)
                .cloned()
                .collect();
            let active_op: Option<OperationRecord> = indeterminate
                .iter()
                .find(|o| o.seat_id == seat.seat_id)
                .cloned()
                .map(|mut op| {
                    if op.summary.is_none() {
                        op.summary = Some(recovery_notice.clone());
                    }
                    op
                });
            let derived = SeatRuntimeSnapshot::compute_derived_animation(
                TransportState::Stopped,
                active_op.as_ref(),
                &seat_approvals,
            );
            map.insert(
                seat.seat_id.clone(),
                SeatRuntimeSnapshot {
                    seat_id: seat.seat_id.clone(),
                    transport: TransportState::Stopped,
                    binding: SessionBindingState::Unbound,
                    fence: SessionFence {
                        connection_id: format!("idle-{}", seat.seat_id),
                        seat_id: seat.seat_id.clone(),
                        daemon_epoch: epoch,
                        conn_gen: 0,
                        harness_session_id: None,
                    },
                    user_paused: seat.user_paused,
                    active_operation: active_op,
                    pending_approvals: seat_approvals,
                    writer_lease: None,
                    auth_state: AuthState::Unknown,
                    subagents: Vec::new(),
                    derived_animation: derived,
                    updated_at: now,
                },
            );
        }
        Ok(())
    }

    pub async fn all_snapshots(&self) -> Vec<SeatRuntimeSnapshot> {
        self.seats.read().await.values().cloned().collect()
    }

    pub async fn get_snapshot(&self, seat_id: &str) -> Option<SeatRuntimeSnapshot> {
        self.seats.read().await.get(seat_id).cloned()
    }

    /// Updates a seat's runtime snapshot axes (preserving the actual live `SessionFence`, P2-03).
    #[allow(clippy::too_many_arguments)]
    pub async fn update_seat_axes(
        &self,
        seat_id: &str,
        transport: TransportState,
        binding: SessionBindingState,
        active_operation: Option<OperationRecord>,
        pending_approvals: Vec<ApprovalRecord>,
        writer_lease: Option<WorkspaceWriterLease>,
        subagents: Vec<SubagentSummary>,
    ) {
        self.update_seat_axes_with_fence(
            seat_id,
            transport,
            binding,
            None,
            active_operation,
            pending_approvals,
            writer_lease,
            subagents,
        )
        .await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn update_seat_axes_with_fence(
        &self,
        seat_id: &str,
        transport: TransportState,
        binding: SessionBindingState,
        live_fence: Option<SessionFence>,
        active_operation: Option<OperationRecord>,
        pending_approvals: Vec<ApprovalRecord>,
        writer_lease: Option<WorkspaceWriterLease>,
        subagents: Vec<SubagentSummary>,
    ) {
        let mut map = self.seats.write().await;
        let epoch = self.store.daemon_epoch();
        let derived = SeatRuntimeSnapshot::compute_derived_animation(
            transport,
            active_operation.as_ref(),
            &pending_approvals,
        );
        let default_fence = live_fence.clone().unwrap_or_else(|| SessionFence {
            connection_id: format!("idle-{seat_id}"),
            seat_id: seat_id.to_string(),
            daemon_epoch: epoch,
            conn_gen: 0,
            harness_session_id: None,
        });
        let entry = map
            .entry(seat_id.to_string())
            .or_insert_with(|| SeatRuntimeSnapshot {
                seat_id: seat_id.to_string(),
                transport,
                binding,
                fence: default_fence,
                user_paused: false,
                active_operation: None,
                pending_approvals: Vec::new(),
                writer_lease: None,
                auth_state: AuthState::Ok,
                subagents: Vec::new(),
                derived_animation: derived,
                updated_at: Utc::now(),
            });
        entry.transport = transport;
        entry.binding = binding;
        if let Some(f) = live_fence {
            entry.fence = f;
        }
        entry.active_operation = active_operation;
        entry.pending_approvals = pending_approvals;
        entry.writer_lease = writer_lease;
        entry.subagents = subagents;
        entry.derived_animation = derived;
        entry.updated_at = Utc::now();

        let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
            seat_id: seat_id.to_string(),
            derived_animation: derived,
        });
    }

    /// Account-level `AuthState` throttling (propagates `RateLimited`/`QuotaExhausted`/`Expired`
    /// across all seats sharing `(provider, account_id)`, §5.1, §6.4).
    pub async fn set_account_auth_state(
        &self,
        provider: String,
        account_id: String,
        auth_state: AuthState,
    ) {
        self.account_auth
            .write()
            .await
            .insert((provider, account_id), auth_state);
    }

    pub async fn is_account_throttled(&self, provider: &str, account_id: &str) -> bool {
        let guard = self.account_auth.read().await;
        matches!(
            guard.get(&(provider.to_string(), account_id.to_string())),
            Some(
                AuthState::Expired { .. }
                    | AuthState::RateLimited { .. }
                    | AuthState::QuotaExhausted { .. }
            )
        )
    }

    /// OS wake-from-sleep soft-crash recovery (§5.2, G3):
    /// Expires all pending approvals from live connections, marks all in-flight operations
    /// `Indeterminate` (never blind-retrying), and re-hydrates seat snapshots.
    pub async fn handle_os_sleep_resume(&self) -> CoreResult<(u64, u64)> {
        let expired_approvals = self
            .store
            .expire_approvals_before_epoch(self.store.daemon_epoch() + 1)
            .await?;
        let marked_indeterminate = self
            .store
            .mark_inflight_ops_indeterminate_on_sleep()
            .await?;
        self.hydrate_from_store().await?;
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.store.daemon_epoch(),
            reason: "os_sleep_resume_reconciled".to_string(),
        });
        Ok((expired_approvals, marked_indeterminate))
    }
}

fn cleanup_temp_mcp_config(path: Option<&std::path::Path>) {
    if let Some(p) = path {
        let _ = std::fs::remove_file(p);
    }
}

fn cleanup_temp_world_skill_dir(path: Option<&std::path::Path>) {
    if let Some(p) = path {
        let _ = std::fs::remove_dir_all(p);
    }
}

/// Selects the first candidate passing the shared native-binary validator (absolute, non-shim,
/// zero symlink/reparse ancestors, verified OS native executable magic, `#3`).
pub fn resolve_verified_acr_binary_from_candidates<I>(candidates: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = PathBuf>,
{
    for candidate in candidates {
        if let Ok(canon) = acr_drivers::discovery::validate_verified_native_binary(&candidate) {
            return Some(canon);
        }
    }
    None
}

/// Resolves an existing, verified canonical absolute native `acr` CLI binary path
/// (checking sibling executable beside `current_exe`, `ACR_CLI_BIN`, then `PATH`, `#2`, `#3`).
fn resolve_verified_acr_binary() -> Option<PathBuf> {
    let exe_name = if cfg!(windows) { "acr.exe" } else { "acr" };
    let mut candidates = Vec::new();
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            candidates.push(dir.join(exe_name));
        }
    }
    if let Ok(explicit) = std::env::var("ACR_CLI_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Some(path_os) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_os) {
            candidates.push(dir.join(exe_name));
        }
    }
    resolve_verified_acr_binary_from_candidates(candidates)
}

/// Strict thread-scope correlation helper ensuring child/unrelated turns can never settle a
/// lead operation or vice versa (R8 P1 #1).
fn thread_scope_matches(expected: &ThreadScope, actual: &ThreadScope) -> bool {
    match (expected, actual) {
        (ThreadScope::Lead, ThreadScope::Lead) => true,
        (
            ThreadScope::Child {
                child_id: e_id,
                native_thread_id: e_tid,
            },
            ThreadScope::Child {
                child_id: a_id,
                native_thread_id: a_tid,
            },
        ) => {
            e_id == a_id
                && match (e_tid, a_tid) {
                    (Some(et), Some(at)) => et == at,
                    _ => true,
                }
        }
        _ => false,
    }
}

/// Awaits the persistent out-of-band driver fault channel (`DriverEventChannels.fault`).
/// Returns immediately if a fault was already published; parks quietly if the sender was dropped
/// with `None` (for drivers that signal EOF only via `control`), so a full control queue can never
/// strand an active operation (R8 P1 #2).
async fn wait_for_channel_fault(rx: &mut tokio::sync::watch::Receiver<Option<String>>) -> String {
    loop {
        if let Some(reason) = rx.borrow().clone() {
            return reason;
        }
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}
