//! 5-Axis Seat Runtime Manager, Supervised Concurrent Dispatch Worker, Live Fenced Approval
//! Delivery, Driver Integration Point & OS Sleep/Resume Reconciliation (§5.1–§5.2).

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicU16, Ordering};
use std::sync::Arc;

use crate::state::SeatCommandCatalog;
use acr_core::activity::ActivityKind;
use acr_core::commands::{CommandCatalog, PromptInputEnvelope};
use acr_core::domain::{HarnessKind, SeatInstance, SubagentSummary};
use acr_core::error::{CoreError, CoreRejection, CoreResult, RejectionCode};
use acr_core::ids::SeatId;
use acr_core::policy::{ApprovalDecisionRequest, Principal};
use acr_core::prompt_templates::{
    render_crash_recovery_notice, render_project_talk_prompt, render_subagent_steer_relay,
    DEFAULT_LOCALE,
};
use acr_core::runtime::{
    ApprovalChoice, ApprovalDecisionState, ApprovalDeliveryState, ApprovalRecord,
    ApprovalRiskClass, ApprovalState, AuthState, DerivedAnimationState, OperationKind,
    OperationRecord, OperationState, PendingRequestPayload, PendingRequestResolution,
    SeatRuntimeSnapshot, SessionBindingState, SessionFence, ThreadScope, TransportState,
    VendorResolutionState, WorkspaceWriterLease,
};
use acr_core::sqlite::operations::PersistedDispatchIntent;
use acr_core::sqlite::{OsReapMechanism, SqliteStore, VerifiedProcessTreeDeath};
use acr_core::store::HealthProblem;
use acr_drivers::protocol::{
    DriverError, DriverEvent, DriverLaunchRequest, DriverRequest, EventOrigin, FencedDriverEvent,
    ResumeBinding, SubagentEvent, TurnOutcome,
};
use acr_drivers::{AgentDriver, DriverEventChannels, DriverRegistry, DriverSession, FakeDriver};
use chrono::{Duration, Utc};
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, mpsc, oneshot, Mutex, Notify, RwLock};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::activity::record_and_broadcast_activity;
use crate::chat::{broadcast_entry, ChatCapture};
use crate::events::DaemonEvent;
use crate::ipc::LocalIpcAuthStore;

mod approvals;
mod auto_wake;
mod btw;
mod forks;
mod inbox;
mod pinned;

struct LiveSessionHandle {
    session: Arc<dyn DriverSession>,
    fence: SessionFence,
    canonical_cwd: String,
    trust_profile: acr_core::domain::TrustProfile,
    active_turn_id: Arc<RwLock<Option<String>>>,
    steer_inflight: Arc<Mutex<()>>,
    /// Synchronizes the running turn's `ChatCapture` at a mid-turn steer boundary so pre-steer
    /// entries flush and lock in lower `seq`s before the steered user message is repositioned.
    steer_boundary_tx: Option<mpsc::UnboundedSender<oneshot::Sender<()>>>,
    briefing: acr_core::briefing::SeatBriefingSnapshot,
    isolate_project_config: bool,
    policy_stop: Arc<Notify>,
}

/// Maximum time to wait for a live CLI session to confirm or reject a queued mid-turn steer
/// before reporting `Indeterminate`. Waiting does not hold the driver's dispatch permit or block
/// the active turn's event stream, and finishes immediately on handoff, rejection, or interrupt.
const QUEUED_STEER_CONFIRM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// How long a failed start may keep saving the events it already received.
const STARTUP_DRAIN_LIMIT: std::time::Duration = std::time::Duration::from_millis(1500);
const PROJECT_CONFIG_VERIFICATION_FAILED: &str =
    "Project configuration isolation could not be verified";

/// Produces a concise, redacted single-line activity summary for a started turn instead of exposing
/// internal `op_id` UUIDs in the Activity feed.
fn activity_turn_detail(summary: Option<&str>) -> Option<String> {
    let raw = summary?;
    let single_line = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean = acr_core::redaction::redact_sensitive_text(&single_line);
    if clean.is_empty() {
        return None;
    }
    let mut out = String::new();
    for ch in clean.chars().take(120) {
        out.push(ch);
    }
    if clean.chars().count() > 120 {
        out.push('…');
    }
    Some(out)
}

struct InterruptResult {
    target: ThreadScope,
    seat_id: SeatId,
    expected_turn_id: Option<String>,
    attempted_turn_id: Option<String>,
    result: Result<bool, CoreRejection>,
}

struct InterruptCacheEntry {
    gate: Arc<Mutex<()>>,
    last: Option<InterruptResult>,
}

/// Coordinates live 5-axis runtime snapshots, account-level auth/rate-limit throttling,
/// driver compatibility probes, per-seat supervised durable dispatch, live fenced approval
/// delivery, and OS sleep/resume reconciliation.
pub struct RuntimeManager {
    store: SqliteStore,
    attachment_store: Option<Arc<crate::prompt_attachments::AttachmentStore>>,
    drivers: RwLock<DriverRegistry>,
    seats: RwLock<HashMap<SeatId, SeatRuntimeSnapshot>>,
    seat_locks: RwLock<HashMap<SeatId, Arc<Mutex<()>>>>,
    retirement_signals: Mutex<HashMap<SeatId, Arc<Notify>>>,
    project_policy_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    seat_port_bases: RwLock<HashMap<SeatId, u16>>,
    live_sessions: RwLock<HashMap<SeatId, LiveSessionHandle>>,
    resume_bindings: RwLock<HashMap<SeatId, ResumeBinding>>,
    account_auth: RwLock<HashMap<(String, String), AuthState>>,
    events_tx: broadcast::Sender<DaemonEvent>,
    dispatch_notify: Arc<Notify>,
    inbox_readiness: Mutex<HashMap<HarnessKind, inbox::InboxReadiness>>,
    provider_smart_health: RwLock<HashMap<HarnessKind, acr_core::harness_health::HarnessHealth>>,
    seat_smart_availability:
        RwLock<HashMap<SeatId, (String, acr_core::approval_modes::SmartApproval)>>,
    inbox_launch_retry: Mutex<HashMap<SeatId, inbox::InboxLaunchRetry>>,
    next_conn_gen: AtomicI64,
    next_port_slot: AtomicU16,
    ipc_bootstrap: RwLock<Option<(Arc<LocalIpcAuthStore>, PathBuf)>>,
    health_problems: std::sync::OnceLock<Vec<HealthProblem>>,
    /// Shared seat command catalogs guarded against reserved `guild:` / `acr:` spoofing (#18).
    command_catalogs: RwLock<Option<Arc<RwLock<HashMap<SeatId, SeatCommandCatalog>>>>>,
    /// Bounded in-memory idempotency cache for `interrupt_seat_turn` `clientRequestId` retries (FE-P0-07).
    recent_interrupts: Mutex<HashMap<(String, String), InterruptCacheEntry>>,
    queue_publication: Mutex<()>,
    startup_drain_limit: std::sync::Mutex<std::time::Duration>,
    worktrees: Arc<crate::worktree::WorktreeManager>,
    /// Visual stay-awake timestamps per seat (recorded when a turn finishes or the user wakes a seat).
    last_awake_at: RwLock<HashMap<SeatId, chrono::DateTime<Utc>>>,
    /// Cached `GuildSettings.stay_awake_minutes` (`None` = always stay awake, `Some(0)` = sleep immediately).
    stay_awake_minutes: RwLock<Option<u32>>,
    /// Tracks `seat.user_asleep` so stay-awake never overrides an explicit Sleep click.
    seat_user_asleep: RwLock<HashMap<SeatId, bool>>,
    /// Live CLI sessions kept parked between turns while timers, schedules, or background tasks run.
    pinned_sessions: Mutex<HashMap<SeatId, pinned::PinnedSessionHandle>>,
    /// Connection IDs whose resumable session identity was invalidated while running or parked
    /// (e.g. project trust revoked or repoPath rebound). Always locked strictly inside
    /// `self.seats.write()` so invalidation registration and teardown finalization serialize
    /// without any concurrency window.
    invalidated_resume_connections: std::sync::Mutex<HashMap<String, std::time::Instant>>,
    /// Single-flight + cooldown gate preventing burst poll-based quota requests (`agy`, `grok`).
    poll_quota_refresh: Arc<std::sync::Mutex<HashMap<HarnessKind, PollQuotaRefreshState>>>,
    /// In-memory fast-path gate avoiding DB work in `sweep_scheduled_wakes` when idle or off.
    scheduled_wake_gate: RwLock<auto_wake::ScheduledWakeGate>,
    /// Serializes full scheduled-wake passes (sweep, recompute all) so two passes never settle
    /// the gate from the same generation.
    scheduled_wake_pass: Mutex<()>,
    /// Active ephemeral read-only `/btw` side questions keyed by `btw_id`.
    active_btws: Arc<Mutex<HashMap<String, btw::ActiveBtw>>>,
    /// Shared live peer read-only access registry consulted by Claude/ACP drivers (Issue #3).
    peer_read_access: acr_drivers::peer_access::PeerReadAccessRegistry,
    /// Serializes peer snapshot resolution & publication so stale refreshes cannot revert
    /// restrictive `scope_agents_to_projects` updates.
    peer_refresh_lock: Mutex<()>,
    /// Tells the coin engine when a turn starts (outings yield) or a lead turn completes
    /// (pocket money, long-turn outings, flush).
    coin_signals_tx: std::sync::OnceLock<mpsc::UnboundedSender<crate::coins::CoinSignal>>,
}

#[derive(Default)]
struct PollQuotaRefreshState {
    in_flight: bool,
    last_attempt: Option<std::time::Instant>,
    consecutive_failures: u32,
}

const POLL_QUOTA_REFRESH_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(300);

fn poll_quota_cooldown(consecutive_failures: u32) -> std::time::Duration {
    if consecutive_failures == 0 {
        return POLL_QUOTA_REFRESH_COOLDOWN;
    }
    let shift = consecutive_failures.saturating_sub(1).min(3);
    let secs = 120u64.saturating_mul(1u64 << shift).min(900);
    std::time::Duration::from_secs(secs)
}

/// Maps a health-probe `HarnessQuotaWindow` label onto the canonical `account_quotas.limit_bucket`
/// name used by live turns and `read_provider_usage` (e.g. Codex `primary`/`secondary` slots ->
/// `codex:five_hour`/`codex:seven_day`).
fn canonical_probe_quota_bucket(
    harness: HarnessKind,
    window: &acr_core::harness_health::HarnessQuotaWindow,
) -> String {
    if harness != HarnessKind::Codex {
        return window.label.clone();
    }
    let (prefix, slot) = match window.label.rsplit_once(':') {
        Some((head, tail)) if !head.is_empty() => (head, tail),
        _ => ("codex", window.label.as_str()),
    };
    match window.window_minutes {
        Some(300) => format!("{prefix}:five_hour"),
        Some(10080) => format!("{prefix}:seven_day"),
        Some(mins) => format!("{prefix}:{mins}m"),
        None => format!("{prefix}:{slot}"),
    }
}

fn quota_holds_at(state: &AuthState, now: chrono::DateTime<Utc>) -> bool {
    match state {
        AuthState::RateLimited { reset_at, .. } | AuthState::QuotaExhausted { reset_at, .. } => {
            reset_at.is_none_or(|at| at > now)
        }
        _ => false,
    }
}

fn quota_holds(state: &AuthState) -> bool {
    quota_holds_at(state, Utc::now())
}

impl RuntimeManager {
    pub fn new(
        store: SqliteStore,
        events_tx: broadcast::Sender<DaemonEvent>,
        worktrees: Arc<crate::worktree::WorktreeManager>,
    ) -> Self {
        Self {
            store,
            attachment_store: None,
            drivers: RwLock::new(DriverRegistry::new()),
            seats: RwLock::new(HashMap::new()),
            seat_locks: RwLock::new(HashMap::new()),
            retirement_signals: Mutex::new(HashMap::new()),
            project_policy_locks: Mutex::new(HashMap::new()),
            seat_port_bases: RwLock::new(HashMap::new()),
            live_sessions: RwLock::new(HashMap::new()),
            resume_bindings: RwLock::new(HashMap::new()),
            account_auth: RwLock::new(HashMap::new()),
            events_tx,
            dispatch_notify: Arc::new(Notify::new()),
            inbox_readiness: Mutex::new(HashMap::new()),
            provider_smart_health: RwLock::new(HashMap::new()),
            seat_smart_availability: RwLock::new(HashMap::new()),
            inbox_launch_retry: Mutex::new(HashMap::new()),
            next_conn_gen: AtomicI64::new(1),
            next_port_slot: AtomicU16::new(0),
            ipc_bootstrap: RwLock::new(None),
            health_problems: std::sync::OnceLock::new(),
            command_catalogs: RwLock::new(None),
            recent_interrupts: Mutex::new(HashMap::new()),
            queue_publication: Mutex::new(()),
            startup_drain_limit: std::sync::Mutex::new(STARTUP_DRAIN_LIMIT),
            worktrees,
            last_awake_at: RwLock::new(HashMap::new()),
            stay_awake_minutes: RwLock::new(Some(acr_core::settings::DEFAULT_STAY_AWAKE_MINUTES)),
            seat_user_asleep: RwLock::new(HashMap::new()),
            pinned_sessions: Mutex::new(HashMap::new()),
            invalidated_resume_connections: std::sync::Mutex::new(HashMap::new()),
            poll_quota_refresh: Arc::new(std::sync::Mutex::new(HashMap::new())),
            scheduled_wake_gate: RwLock::new(auto_wake::ScheduledWakeGate::dirty()),
            scheduled_wake_pass: Mutex::new(()),
            active_btws: Arc::new(Mutex::new(HashMap::new())),
            peer_read_access: acr_drivers::peer_access::PeerReadAccessRegistry::default(),
            peer_refresh_lock: Mutex::new(()),
            coin_signals_tx: std::sync::OnceLock::new(),
        }
    }

    /// Routes turn starts and completed lead turns to the coin engine. Set once at bootstrap.
    pub(crate) fn set_coin_signal_listener(
        &self,
        tx: mpsc::UnboundedSender<crate::coins::CoinSignal>,
    ) {
        let _ = self.coin_signals_tx.set(tx);
    }

    fn send_coin_signal(&self, signal: crate::coins::CoinSignal) {
        if let Some(tx) = self.coin_signals_tx.get() {
            let _ = tx.send(signal);
        }
    }

    /// A turn started on `seat_id`: work comes first, so its outing yields at once.
    pub(super) fn notify_coin_turn_started(&self, seat_id: &str) {
        self.send_coin_signal(crate::coins::CoinSignal::TurnStarted {
            seat_id: seat_id.to_owned(),
        });
    }

    /// A lead turn genuinely completed; `turn_key` names it so a repeat is ignored.
    pub(super) fn notify_coin_turn_completed(&self, seat_id: &str, turn_key: &str) {
        self.send_coin_signal(crate::coins::CoinSignal::TurnCompleted {
            seat_id: seat_id.to_owned(),
            turn_key: turn_key.to_owned(),
        });
    }

    /// What each seat is doing right now, for minting and outings. Reads memory only. The lead
    /// and every subagent count on their own: one waiting for its approval stops only itself.
    pub(crate) async fn coin_activity(&self) -> Vec<crate::coins::SeatActivity> {
        self.seats
            .read()
            .await
            .values()
            .map(|snapshot| {
                let awaiting = |child_id: Option<&str>| {
                    snapshot.pending_approvals.iter().any(|approval| {
                        approval.decision_state == acr_core::runtime::ApprovalDecisionState::Pending
                            && approval.child_id.as_deref() == child_id
                    })
                };
                let running_op = snapshot
                    .active_operation
                    .as_ref()
                    .filter(|op| op.state.is_actively_running());
                // A turn sent straight to a subagent is that subagent's work, not the lead's.
                let direct_child = running_op.and_then(|op| match &op.target_thread {
                    ThreadScope::Child { child_id, .. } => Some(child_id.as_str()),
                    ThreadScope::Lead => None,
                });
                // Pinned wake turns (scheduled check-ins) run without an active operation but
                // show `RunningTurn` while the wake is live, so they mint too.
                let turn_active = running_op.is_some()
                    || snapshot.derived_animation == DerivedAnimationState::RunningTurn;
                let lead_active = turn_active && direct_child.is_none();
                let mut running_children: Vec<String> = snapshot
                    .subagents
                    .iter()
                    .filter(|child| {
                        child.lifecycle_state == acr_core::domain::SubagentLifecycleState::Running
                    })
                    .map(|child| child.child_id.clone())
                    .collect();
                if let Some(child_id) = direct_child {
                    if !running_children.iter().any(|id| id == child_id) {
                        running_children.push(child_id.to_owned());
                    }
                }
                running_children.retain(|child_id| !awaiting(Some(child_id.as_str())));
                crate::coins::SeatActivity {
                    seat_id: snapshot.seat_id.clone(),
                    turn_running: lead_active && !awaiting(None),
                    busy: turn_active
                        || matches!(
                            snapshot.derived_animation,
                            DerivedAnimationState::RunningTurn
                                | DerivedAnimationState::AwaitingApproval
                        ),
                    running_children,
                }
            })
            .collect()
    }

    pub(crate) fn with_attachment_store(
        mut self,
        store: Arc<crate::prompt_attachments::AttachmentStore>,
    ) -> Self {
        self.attachment_store = Some(store);
        self
    }

    pub(crate) fn with_peer_read_access(
        mut self,
        registry: acr_drivers::peer_access::PeerReadAccessRegistry,
    ) -> Self {
        self.peer_read_access = registry;
        self
    }

    #[cfg(test)]
    pub(crate) fn peer_read_access(&self) -> &acr_drivers::peer_access::PeerReadAccessRegistry {
        &self.peer_read_access
    }

    /// Resolves validated read-only `workspacePath` and `sessionPath` for all active seats and
    /// synchronizes the shared `PeerReadAccessRegistry` used by Claude and ACP drivers (Issue #3).
    pub(crate) async fn resolve_and_sync_peer_paths(
        &self,
        scope_agents_to_projects: bool,
        seats: &[SeatInstance],
        projects: &HashMap<String, acr_core::domain::ProjectPod>,
    ) -> CoreResult<HashMap<SeatId, crate::workspaces::ResolvedPeerPaths>> {
        let _refresh_guard = self.peer_refresh_lock.lock().await;
        let authoritative_scope = self
            .store
            .load_guild_settings()
            .await
            .map(|s| s.scope_agents_to_projects)
            .unwrap_or(scope_agents_to_projects);
        self.resolve_and_sync_peer_paths_locked(authoritative_scope, seats, projects)
            .await
    }

    async fn resolve_and_sync_peer_paths_locked(
        &self,
        scope_agents_to_projects: bool,
        seats: &[SeatInstance],
        projects: &HashMap<String, acr_core::domain::ProjectPod>,
    ) -> CoreResult<HashMap<SeatId, crate::workspaces::ResolvedPeerPaths>> {
        let invalidated: std::collections::HashSet<String> = self
            .invalidated_resume_connections
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect();
        let live_sessions: HashMap<SeatId, (String, String, acr_core::domain::TrustProfile)> = self
            .live_sessions
            .read()
            .await
            .iter()
            .filter_map(|(seat_id, handle)| {
                if invalidated.contains(&handle.fence.connection_id) {
                    return None;
                }
                let sid = handle.fence.harness_session_id.as_ref()?;
                if sid.trim().is_empty() {
                    return None;
                }
                Some((
                    seat_id.clone(),
                    (
                        sid.clone(),
                        handle.canonical_cwd.clone(),
                        handle.trust_profile,
                    ),
                ))
            })
            .collect();
        let resolved = crate::workspaces::resolve_active_peer_paths(
            &self.store,
            Some(&self.worktrees),
            seats,
            projects,
            &live_sessions,
            &invalidated,
        )
        .await?;
        let entries = seats
            .iter()
            .map(|seat| {
                let paths = resolved.get(&seat.seat_id);
                acr_drivers::peer_access::PeerReadAccessEntry {
                    seat_id: seat.seat_id.clone(),
                    project_id: seat.project_id.clone(),
                    workspace_path: paths
                        .and_then(|p| p.workspace_path.as_deref())
                        .map(std::path::PathBuf::from),
                    session_path: paths
                        .and_then(|p| p.session_path.as_deref())
                        .map(std::path::PathBuf::from),
                }
            })
            .collect();
        self.peer_read_access
            .update(scope_agents_to_projects, entries);
        Ok(resolved)
    }

    /// Immediately enforces the authoritative `scope_agents_to_projects` setting under
    /// `peer_refresh_lock` (reloaded from the store so an older concurrent settings save can never
    /// reopen cross-project access, even if subsequent path resolution fails), then refreshes
    /// active peer entries.
    pub(crate) async fn apply_peer_scope_setting(&self, fallback_scope: bool) {
        let _refresh_guard = self.peer_refresh_lock.lock().await;
        let authoritative_scope = self
            .store
            .load_guild_settings()
            .await
            .map(|s| s.scope_agents_to_projects)
            .unwrap_or(fallback_scope);
        self.peer_read_access
            .set_scope_agents_to_projects(authoritative_scope);
        let Ok(seats) = self.store.list_seats().await else {
            return;
        };
        let active_seats: Vec<SeatInstance> = seats
            .into_iter()
            .filter(|s| s.lifecycle_state == acr_core::domain::SeatLifecycleState::Active)
            .collect();
        let Ok(projects) = self.store.list_projects().await else {
            return;
        };
        let project_map: HashMap<String, acr_core::domain::ProjectPod> =
            projects.into_iter().map(|p| (p.id.clone(), p)).collect();
        let _ = self
            .resolve_and_sync_peer_paths_locked(
                authoritative_scope,
                &active_seats,
                &project_map,
            )
            .await;
    }

    pub(crate) async fn refresh_peer_read_access(&self) {
        let _refresh_guard = self.peer_refresh_lock.lock().await;
        let Ok(settings) = self.store.load_guild_settings().await else {
            return;
        };
        self.peer_read_access
            .set_scope_agents_to_projects(settings.scope_agents_to_projects);
        let Ok(seats) = self.store.list_seats().await else {
            return;
        };
        let active_seats: Vec<SeatInstance> = seats
            .into_iter()
            .filter(|s| s.lifecycle_state == acr_core::domain::SeatLifecycleState::Active)
            .collect();
        let Ok(projects) = self.store.list_projects().await else {
            return;
        };
        let project_map: HashMap<String, acr_core::domain::ProjectPod> =
            projects.into_iter().map(|p| (p.id.clone(), p)).collect();
        let _ = self
            .resolve_and_sync_peer_paths_locked(
                settings.scope_agents_to_projects,
                &active_seats,
                &project_map,
            )
            .await;
    }

    pub(crate) async fn attachment_support_for_admission(
        &self,
    ) -> impl FnOnce(HarnessKind, &str, &str) -> acr_core::attachments::AttachmentSupport {
        let providers = self.provider_smart_health.read().await.clone();
        let live: HashMap<_, _> = self
            .live_sessions
            .read()
            .await
            .iter()
            .filter_map(|(seat, handle)| {
                handle
                    .session
                    .prompt_attachment_support()
                    .map(|support| (seat.clone(), support))
            })
            .collect();
        move |harness, model, seat| {
            live.get(seat).cloned().unwrap_or_else(|| {
                crate::prompt_attachments::provider_attachment_support(
                    providers.get(&harness),
                    harness,
                    model,
                )
            })
        }
    }

    async fn stage_prompt_files(
        &self,
        operation_id: &str,
    ) -> CoreResult<Vec<acr_drivers::PromptFile>> {
        match &self.attachment_store {
            Some(files) => files.stage(&self.store, operation_id).await,
            None => Ok(Vec::new()),
        }
    }

    /// How long a failed start may keep saving the events it already received. Gates that check
    /// which events are saved raise it, so a slow disk cannot decide their result.
    pub fn set_startup_drain_limit(&self, limit: std::time::Duration) {
        *self
            .startup_drain_limit
            .lock()
            .expect("startup drain limit") = limit;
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
    pub(crate) async fn configure_command_catalogs(
        &self,
        catalogs: Arc<RwLock<HashMap<SeatId, SeatCommandCatalog>>>,
    ) {
        *self.command_catalogs.write().await = Some(catalogs);
    }

    async fn mark_seats_resume_invalidated(&self, seat_ids: &[SeatId]) {
        if seat_ids.is_empty() {
            return;
        }
        let mut active_conns: HashMap<SeatId, Vec<String>> = HashMap::new();
        {
            let sessions = self.live_sessions.read().await;
            for sid in seat_ids {
                if let Some(handle) = sessions.get(sid) {
                    active_conns
                        .entry(sid.clone())
                        .or_default()
                        .push(handle.fence.connection_id.clone());
                }
            }
        }
        {
            let pinned = self.pinned_sessions.lock().await;
            for sid in seat_ids {
                if let Some(handle) = pinned.get(sid) {
                    active_conns
                        .entry(sid.clone())
                        .or_default()
                        .push(handle.connection_id.clone());
                }
            }
        }
        let mut guard = self.resume_bindings.write().await;
        for sid in seat_ids {
            guard.remove(sid);
        }
        drop(guard);
        let mut updated = Vec::new();
        {
            // Strict lock order: acquire `self.seats.write()` BEFORE locking
            // `invalidated_resume_connections` (matching `finalize_stopped_seat_axes`) so an
            // in-flight natural teardown and trust revocation serialize with zero window.
            let mut seats = self.seats.write().await;
            let now_instant = std::time::Instant::now();
            let mut invalid = self
                .invalidated_resume_connections
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if invalid.len() > 4096 {
                let stale_cutoff = std::time::Duration::from_secs(3600);
                invalid.retain(|cid, recorded_at| {
                    let still_referenced_by_seat = seats.values().any(|snap| {
                        snap.transport != TransportState::Stopped
                            && snap.fence.connection_id == *cid
                    });
                    still_referenced_by_seat
                        || now_instant.saturating_duration_since(*recorded_at) < stale_cutoff
                });
            }
            for sid in seat_ids {
                let mut stopped_conn_id: Option<String> = None;
                if let Some(snapshot) = seats.get_mut(sid) {
                    if snapshot.transport == TransportState::Stopped
                        && snapshot.binding == SessionBindingState::Unbound
                    {
                        stopped_conn_id = Some(snapshot.fence.connection_id.clone());
                        invalid.remove(&snapshot.fence.connection_id);
                        if snapshot.fence.harness_session_id.is_some() {
                            snapshot.fence.harness_session_id = None;
                            snapshot.updated_at = Utc::now();
                            updated.push((sid.clone(), snapshot.derived_animation));
                        }
                    } else if !snapshot.fence.connection_id.is_empty() {
                        invalid.insert(snapshot.fence.connection_id.clone(), now_instant);
                    }
                }
                if let Some(cids) = active_conns.get(sid) {
                    for cid in cids {
                        if !cid.is_empty() && stopped_conn_id.as_deref() != Some(cid.as_str()) {
                            invalid.insert(cid.clone(), now_instant);
                        }
                    }
                }
            }
        }
        for (seat_id, derived_animation) in updated {
            let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
                seat_id,
                derived_animation,
            });
        }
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
        self.mark_seats_resume_invalidated(&seat_ids).await;
        self.cancel_btws_for_project(project_id).await;
        self.refresh_peer_read_access().await;
    }

    /// Clears a single seat's cached resume binding and stopped snapshot session ID after its
    /// managed worktree at `removed_cwd` is removed or pruned, without touching other seats or
    /// seats that have already switched to a different workspace/session.
    pub(crate) async fn invalidate_seat_resume_binding_for_cwd(
        &self,
        seat_id: &str,
        removed_cwd: &str,
    ) {
        let removed_path = std::path::Path::new(removed_cwd);
        let paths_match = |candidate: &str| {
            candidate == removed_cwd
                || acr_core::sqlite::world::repo_paths_equal(
                    std::path::Path::new(candidate),
                    removed_path,
                )
        };
        let mut matched_session_id: Option<String> = None;
        let mut binding_matched = false;
        {
            let mut guard = self.resume_bindings.write().await;
            if let Some(binding) = guard.get(seat_id) {
                if paths_match(&binding.canonical_cwd) {
                    binding_matched = true;
                    matched_session_id = Some(binding.harness_session_id.clone());
                    guard.remove(seat_id);
                }
            }
        }
        // After a daemon restart, `resume_bindings` can be empty while `seats[seat_id].fence`
        // was hydrated from the latest persisted session in SQLite; check the persisted tuple
        // only when no live in-memory binding contradicted `removed_cwd`.
        let persisted_matched = if binding_matched {
            true
        } else if self.resume_bindings.read().await.contains_key(seat_id) {
            false
        } else if let Ok(Some((conn_id, sid, prior_cwd, _))) = self
            .store
            .load_latest_resume_tuple_with_connection(&seat_id.to_owned())
            .await
        {
            if paths_match(&prior_cwd) {
                self.invalidated_resume_connections
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(conn_id, std::time::Instant::now());
                matched_session_id = Some(sid);
                true
            } else {
                false
            }
        } else {
            false
        };
        if !persisted_matched {
            self.refresh_peer_read_access().await;
            return;
        }
        let broadcast = {
            let mut seats = self.seats.write().await;
            seats.get_mut(seat_id).and_then(|snapshot| {
                let sid_matches = match (&matched_session_id, &snapshot.fence.harness_session_id) {
                    (Some(expected), Some(current)) => expected == current,
                    (None, Some(_)) => true,
                    _ => false,
                };
                if snapshot.transport == TransportState::Stopped
                    && snapshot.binding == SessionBindingState::Unbound
                    && sid_matches
                {
                    snapshot.fence.harness_session_id = None;
                    snapshot.updated_at = Utc::now();
                    Some(snapshot.derived_animation)
                } else {
                    None
                }
            })
        };
        if let Some(derived_animation) = broadcast {
            let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
                seat_id: seat_id.to_string(),
                derived_animation,
            });
        }
        self.refresh_peer_read_access().await;
    }

    pub(crate) async fn lock_project_policy(
        &self,
        project_id: &str,
    ) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = Arc::clone(
            self.project_policy_locks
                .lock()
                .await
                .entry(project_id.to_owned())
                .or_default(),
        );
        lock.lock_owned().await
    }

    pub(crate) async fn apply_live_approval_mode(
        &self,
        seat_id: &str,
        previous_mode: acr_core::domain::ApprovalMode,
        mode: acr_core::domain::ApprovalMode,
    ) -> acr_core::policy::ApprovalModeAppliesFrom {
        use acr_core::domain::ApprovalMode;
        use acr_core::policy::ApprovalModeAppliesFrom;
        let live = self.live_sessions.read().await.get(seat_id).map(|handle| {
            (
                Arc::clone(&handle.session),
                handle.fence.clone(),
                handle.briefing.approval_mode,
                Arc::clone(&handle.policy_stop),
            )
        });
        let Some((session, fence, current, stop)) = live else {
            return ApprovalModeAppliesFrom::Now;
        };
        if mode == current {
            return ApprovalModeAppliesFrom::Now;
        }
        if mode.rank() > previous_mode.rank() || mode.rank() > current.rank() {
            return ApprovalModeAppliesFrom::NextTurn;
        }
        let applied_live = session.can_downgrade_live(current)
            && tokio::time::timeout(
                std::time::Duration::from_secs(5),
                session.send_fenced(
                    &fence,
                    DriverRequest::SetApprovalMode {
                        approval_mode: mode,
                    },
                ),
            )
            .await
            .is_ok_and(|result| result.is_ok());
        if current == ApprovalMode::FullControl && !applied_live {
            self.signal_policy_stop(&fence, &stop, RejectionCode::ApprovalModeDowngraded);
            return ApprovalModeAppliesFrom::TurnInterrupted;
        }
        if !applied_live {
            return ApprovalModeAppliesFrom::NextTurn;
        }
        if let Some(handle) = self
            .live_sessions
            .write()
            .await
            .get_mut(seat_id)
            .filter(|handle| handle.fence == fence)
        {
            handle.briefing.approval_mode = mode;
        }
        ApprovalModeAppliesFrom::Now
    }

    fn signal_policy_stop(&self, fence: &SessionFence, signal: &Notify, reason: RejectionCode) {
        signal.notify_one();
        let _ = self.events_tx.send(DaemonEvent::TurnPolicyInterrupted {
            daemon_epoch: fence.daemon_epoch,
            seat_id: fence.seat_id.clone(),
            connection_id: fence.connection_id.clone(),
            reason,
        });
    }

    pub(crate) async fn interrupt_project_for_trust(&self, project_id: &str) -> CoreResult<()> {
        let seat_ids = self
            .store
            .list_seats()
            .await?
            .into_iter()
            .filter(|seat| seat.project_id == project_id)
            .map(|seat| seat.seat_id)
            .collect::<Vec<_>>();
        // Record every currently live/parked connection as resume-invalidated BEFORE signalling
        // async stops so their teardown finalization clears `harness_session_id` even if teardown
        // finishes after this call returns.
        self.mark_seats_resume_invalidated(&seat_ids).await;
        self.cancel_btws_for_project(project_id).await;
        let sessions = self.live_sessions.read().await;
        for seat_id in &seat_ids {
            if let Some(handle) = sessions.get(seat_id) {
                self.signal_policy_stop(
                    &handle.fence,
                    &handle.policy_stop,
                    RejectionCode::UntrustedWorkspace,
                );
            }
        }
        drop(sessions);
        let pinned_handles: Vec<pinned::PinnedSessionHandle> = {
            let mut pinned = self.pinned_sessions.lock().await;
            seat_ids
                .iter()
                .filter_map(|seat_id| pinned.remove(seat_id))
                .collect()
        };
        for handle in pinned_handles {
            let (tx, _rx) = tokio::sync::oneshot::channel();
            if let Err(tokio::sync::mpsc::error::TrySendError::Full(cmd)) =
                handle.cmd_tx.try_send(pinned::PinnedCommand::Stop(tx))
            {
                let cmd_tx = handle.cmd_tx;
                tokio::spawn(async move {
                    let _ = cmd_tx.send(cmd).await;
                });
            }
        }
        Ok(())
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

    /// The seat's supervisor lock when no turn of it is being started, run or cleaned up.
    pub(crate) async fn try_seat_supervisor_lock(
        &self,
        seat_id: &SeatId,
    ) -> Option<tokio::sync::OwnedMutexGuard<()>> {
        self.seat_supervisor_lock(seat_id)
            .await
            .try_lock_owned()
            .ok()
    }

    pub(crate) async fn reflect_managed_seat(&self, seat: &SeatInstance) {
        let auth = self
            .account_auth
            .read()
            .await
            .get(&(
                "local_cli".into(),
                crate::harness_health::local_auth_key(seat.harness).into(),
            ))
            .cloned();
        if seat.lifecycle_state == acr_core::domain::SeatLifecycleState::Retired {
            self.seats.write().await.remove(&seat.seat_id);
            self.last_awake_at.write().await.remove(&seat.seat_id);
            self.seat_user_asleep.write().await.remove(&seat.seat_id);
            return;
        }
        // Update auxiliary maps and compute stay-awake BEFORE acquiring `self.seats.write()`
        // so lock ordering matches `sweep_stay_awake_windows` and can never deadlock.
        self.seat_user_asleep
            .write()
            .await
            .insert(seat.seat_id.clone(), seat.user_asleep);
        let now = Utc::now();
        let stay_awake = self
            .is_stay_awake_active(&seat.seat_id, seat.user_paused, seat.user_asleep, now)
            .await;
        let mut seats = self.seats.write().await;
        let snapshot = seats
            .entry(seat.seat_id.clone())
            .or_insert_with(|| SeatRuntimeSnapshot {
                seat_id: seat.seat_id.clone(),
                transport: TransportState::Stopped,
                binding: SessionBindingState::Unbound,
                fence: SessionFence {
                    connection_id: format!("idle-{}", seat.seat_id),
                    seat_id: seat.seat_id.clone(),
                    daemon_epoch: self.store.daemon_epoch(),
                    conn_gen: 0,
                    harness_session_id: None,
                },
                user_paused: seat.user_paused,
                prompt_options: None,
                rewind: None,
                model_change: acr_core::runtime::ModelChange::NextTurn,
                active_task_list: None,
                background_tasks: Vec::new(),
                active_operation: None,
                active_autonomous_turn_id: None,
                pending_approvals: Vec::new(),
                writer_lease: None,
                auth_state: auth.unwrap_or_default(),
                subagents: Vec::new(),
                derived_animation: SeatRuntimeSnapshot::compute_derived_animation_with_stay_awake(
                    TransportState::Stopped,
                    None,
                    &[],
                    stay_awake,
                ),
                updated_at: now,
                workspace: None,
                next_scheduled_wake_at: None,
            });
        snapshot.user_paused = seat.user_paused;
        snapshot.derived_animation = SeatRuntimeSnapshot::compute_derived_animation_with_stay_awake(
            snapshot.transport,
            snapshot.active_operation.as_ref(),
            &snapshot.pending_approvals,
            stay_awake,
        );
        snapshot.updated_at = now;
        let derived_animation = snapshot.derived_animation;
        drop(seats);
        let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
            seat_id: seat.seat_id.clone(),
            derived_animation,
        });
        self.refresh_peer_read_access().await;
    }

    async fn is_stay_awake_active(
        &self,
        seat_id: &str,
        user_paused: bool,
        user_asleep: bool,
        now: chrono::DateTime<Utc>,
    ) -> bool {
        if user_paused || user_asleep {
            return false;
        }
        match *self.stay_awake_minutes.read().await {
            None => true,
            Some(0) => false,
            Some(minutes) => self
                .last_awake_at
                .read()
                .await
                .get(seat_id)
                .is_some_and(|at| {
                    now.signed_duration_since(*at) < chrono::Duration::minutes(i64::from(minutes))
                }),
        }
    }

    pub async fn set_seat_awake_state(&self, seat_id: &str, awake: bool, user_paused: bool) {
        let now = Utc::now();
        self.seat_user_asleep
            .write()
            .await
            .insert(seat_id.to_owned(), !awake);
        if awake {
            self.last_awake_at
                .write()
                .await
                .insert(seat_id.to_owned(), now);
        } else {
            self.last_awake_at.write().await.remove(seat_id);
            self.stop_pinned_session(seat_id).await;
        }
        let stay_awake = self
            .is_stay_awake_active(seat_id, user_paused, !awake, now)
            .await;
        let changed = {
            let mut map = self.seats.write().await;
            map.get_mut(seat_id).and_then(|entry| {
                entry.user_paused = user_paused;
                let derived = SeatRuntimeSnapshot::compute_derived_animation_with_stay_awake(
                    entry.transport,
                    entry.active_operation.as_ref(),
                    &entry.pending_approvals,
                    stay_awake,
                );
                if entry.derived_animation != derived {
                    entry.derived_animation = derived;
                    entry.updated_at = now;
                    Some(derived)
                } else {
                    None
                }
            })
        };
        if let Some(derived_animation) = changed {
            let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
                seat_id: seat_id.to_owned(),
                derived_animation,
            });
        }
    }

    /// Returns true if any active turn or parked pinned session is currently running inside `folder`.
    pub async fn has_active_turn_in_folder(&self, folder: &std::path::Path) -> bool {
        if self.has_pinned_session_in_folder(folder).await {
            return true;
        }
        let canonical_target =
            std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
        let active_seats: Vec<(SeatId, Option<String>)> = {
            let map = self.seats.read().await;
            map.iter()
                .filter(|(_, snap)| snap.active_operation.is_some())
                .map(|(seat_id, snap)| {
                    (
                        seat_id.clone(),
                        snap.writer_lease
                            .as_ref()
                            .map(|lease| lease.worktree_path.clone()),
                    )
                })
                .collect()
        };
        for (seat_id, leased_path) in active_seats {
            if let Some(path_str) = leased_path {
                let candidate =
                    std::fs::canonicalize(&path_str).unwrap_or_else(|_| PathBuf::from(&path_str));
                if candidate == canonical_target {
                    return true;
                }
                continue;
            }
            if let Ok(seat) = self.store.get_seat(&seat_id).await {
                if let Ok(project) = self.store.get_project(&seat.project_id).await {
                    if let Some(repo) = project.repo_path {
                        let candidate =
                            std::fs::canonicalize(&repo).unwrap_or_else(|_| PathBuf::from(&repo));
                        if candidate == canonical_target {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }

    async fn record_fork_fallback_notice(&self, seat: &SeatInstance, op_id: &str, locale: &str) {
        let text = if locale.starts_with("zh") {
            "无法继承会话，消息未发送。请重试或新建伙伴。"
        } else {
            "History unavailable. Message not sent. Retry or add a new agent."
        };
        self.record_fork_notice(seat, op_id, locale, text.to_owned())
            .await;
    }

    async fn record_fork_trust_changed_notice(
        &self,
        seat: &SeatInstance,
        op_id: &str,
        locale: &str,
    ) {
        let text = if locale.starts_with("zh") {
            "Fork 后项目信任状态已变更，消息未发送。请恢复先前的信任设置，或新建伙伴。"
        } else {
            "Project trust changed since the fork. Message not sent. Restore the previous trust setting or add a new agent."
        };
        self.record_fork_notice(seat, op_id, locale, text.to_owned())
            .await;
    }

    /// A system line in a forked seat's chat (shown as Guildhouse, not as the agent).
    pub(crate) async fn record_fork_notice(
        &self,
        seat: &SeatInstance,
        op_id: &str,
        locale: &str,
        text: String,
    ) {
        use acr_core::sqlite::chat::{ChatContent, ChatEntry, ChatTurnStatus};
        let now = Utc::now();
        let author_label = if locale.starts_with("zh") {
            "公会系统".to_string()
        } else {
            "Guildhouse".to_string()
        };
        let mut batch = vec![ChatEntry {
            id: format!("fork-handoff-{}", Uuid::new_v4().simple()),
            seq: 0,
            seat_id: seat.seat_id.clone(),
            project_id: seat.project_id.clone(),
            thread_key: seat.seat_id.clone(),
            turn_id: op_id.to_owned(),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            attachments: Vec::new(),
            content: ChatContent::Assistant { text, author_label },
        }];
        if self.store.write_chat_batch(op_id, &mut batch).await.is_ok() {
            if let Some(entry) = batch.into_iter().next() {
                broadcast_entry(&self.events_tx, self.store.daemon_epoch(), entry);
            }
        }
    }

    pub async fn apply_stay_awake_setting(&self, minutes: Option<u32>) {
        *self.stay_awake_minutes.write().await = minutes;
        self.sweep_stay_awake_windows().await;
    }

    pub async fn sweep_stay_awake_windows(&self) {
        let now = Utc::now();
        let minutes = *self.stay_awake_minutes.read().await;
        let awake_map = self.last_awake_at.read().await;
        let asleep_map = self.seat_user_asleep.read().await;
        let mut updates = Vec::new();
        {
            let mut map = self.seats.write().await;
            for (seat_id, entry) in map.iter_mut() {
                if entry.transport != TransportState::Stopped {
                    continue;
                }
                let user_asleep = asleep_map.get(seat_id).copied().unwrap_or(false);
                let stay_awake = if entry.user_paused || user_asleep {
                    false
                } else {
                    match minutes {
                        None => true,
                        Some(0) => false,
                        Some(mins) => awake_map.get(seat_id).is_some_and(|at| {
                            now.signed_duration_since(*at)
                                < chrono::Duration::minutes(i64::from(mins))
                        }),
                    }
                };
                let derived = SeatRuntimeSnapshot::compute_derived_animation_with_stay_awake(
                    entry.transport,
                    entry.active_operation.as_ref(),
                    &entry.pending_approvals,
                    stay_awake,
                );
                if entry.derived_animation != derived {
                    entry.derived_animation = derived;
                    entry.updated_at = now;
                    updates.push((seat_id.clone(), derived));
                }
            }
        }
        drop(asleep_map);
        drop(awake_map);
        for (seat_id, derived_animation) in updates {
            let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
                seat_id,
                derived_animation,
            });
        }
    }

    async fn retirement_signal(&self, seat_id: &str) -> Arc<Notify> {
        self.retirement_signals
            .lock()
            .await
            .entry(seat_id.to_owned())
            .or_default()
            .clone()
    }

    pub(crate) async fn retire_managed_seat(&self, seat_id: &SeatId) -> CoreResult<SeatInstance> {
        let existing = self.store.get_seat(seat_id).await?;
        if existing.lifecycle_state == acr_core::domain::SeatLifecycleState::Retired {
            return Ok(existing);
        }
        let paused = self
            .store
            .set_managed_seat_availability(seat_id, Some(true), None)
            .await?;
        self.reflect_managed_seat(&paused).await;
        let signal = self.retirement_signal(seat_id).await;
        signal.notify_one();
        self.cancel_btws_for_seat(seat_id).await;
        self.stop_pinned_session(seat_id).await;
        let lock = self.seat_supervisor_lock(seat_id).await;
        let _guard = lock.lock_owned().await;
        self.retirement_signals.lock().await.remove(seat_id);
        let _policy_guard = self.lock_project_policy(&existing.project_id).await;
        let (seat, promoted) = self.store.finish_managed_seat_retirement(seat_id).await?;
        self.cancel_btws_for_seat(seat_id).await;
        drop(_policy_guard);
        self.resume_bindings.write().await.remove(seat_id);
        self.reflect_managed_seat(&seat).await;
        if let Some(promoted) = promoted {
            self.reflect_managed_seat(&promoted).await;
        }
        self.refresh_peer_read_access().await;
        Ok(seat)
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
    pub(crate) fn dispatch_notifier(&self) -> Arc<Notify> {
        Arc::clone(&self.dispatch_notify)
    }

    pub fn notify_dispatch(&self) {
        self.dispatch_notify.notify_one();
    }

    /// Sends a fenced `InterruptTurn` signal to a seat's currently active live session, verifying
    /// `expected_turn_id` and deduplicating `client_request_id` retries so delayed retries can
    /// never cancel a newer turn (FE-P0-07).
    pub async fn interrupt_seat_turn(
        &self,
        principal: &acr_core::policy::Principal,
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
        let Some(key) = dedup_key else {
            return self
                .interrupt_once(
                    principal,
                    seat_id,
                    target_thread,
                    expected_turn_id,
                    None,
                    &mut None,
                )
                .await;
        };
        let cache_key = (principal.canonical_id(), key.clone());
        let gate = {
            let mut cache = self.recent_interrupts.lock().await;
            if cache.len() >= 2048 {
                cache.retain(|_, entry| Arc::strong_count(&entry.gate) > 1);
            }
            Arc::clone(
                &cache
                    .entry(cache_key.clone())
                    .or_insert_with(|| InterruptCacheEntry {
                        gate: Arc::new(Mutex::new(())),
                        last: None,
                    })
                    .gate,
            )
        };
        let _req_guard = gate.lock().await;
        let mut attempted_turn_id = None;
        let mut target_turn_id = expected_turn_id.clone();
        {
            let cache = self.recent_interrupts.lock().await;
            if let Some(previous) = cache.get(&cache_key).and_then(|entry| entry.last.as_ref()) {
                if &previous.seat_id != seat_id
                    || previous.target != target_thread
                    || previous.expected_turn_id != expected_turn_id
                {
                    return Err(CoreError::rejected(
                        RejectionCode::IdempotencyConflict,
                        "interrupt clientRequestId already used for a different seat or expectedTurnId",
                    ));
                }
                if previous.attempted_turn_id.is_none() || previous.result.is_ok() {
                    return previous
                        .result
                        .clone()
                        .map_err(|err| CoreError::rejected(err.code, err.message));
                }
                attempted_turn_id.clone_from(&previous.attempted_turn_id);
                target_turn_id.clone_from(&attempted_turn_id);
            }
        }
        let result = self
            .interrupt_once(
                principal,
                seat_id,
                target_thread.clone(),
                target_turn_id,
                Some(key.clone()),
                &mut attempted_turn_id,
            )
            .await;
        {
            let mut cache = self.recent_interrupts.lock().await;
            if cache.len() >= 2048 {
                cache.retain(|_, entry| Arc::strong_count(&entry.gate) > 1);
            }
            let entry = cache
                .entry(cache_key)
                .or_insert_with(|| InterruptCacheEntry {
                    gate: Arc::clone(&gate),
                    last: None,
                });
            entry.last = Some(InterruptResult {
                target: target_thread,
                seat_id: seat_id.clone(),
                expected_turn_id,
                attempted_turn_id,
                result: result
                    .as_ref()
                    .copied()
                    .map_err(CoreError::to_wire_rejection),
            });
        }
        result
    }

    async fn interrupt_once(
        &self,
        principal: &acr_core::policy::Principal,
        seat_id: &SeatId,
        target_thread: ThreadScope,
        expected_turn_id: Option<String>,
        client_request_id: Option<String>,
        attempted_turn_id: &mut Option<String>,
    ) -> CoreResult<bool> {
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
            return Ok(false);
        };

        // Child work may outlive the lead. Never read or mark the lead operation for it.
        if matches!(target_thread, ThreadScope::Child { .. }) {
            self.store.authorize_child_stop(principal, seat_id).await?;
            let Some(turn_id) = session
                .child_turn_id(&target_thread)
                .await
                .map_err(|err| CoreError::rejected(RejectionCode::Conflict, err.to_string()))?
            else {
                return Ok(false);
            };
            if expected_turn_id
                .as_ref()
                .is_some_and(|expected| expected != &turn_id)
            {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "Subagent turn changed",
                ));
            }
            *attempted_turn_id = Some(turn_id.clone());
            tokio::time::timeout(
                std::time::Duration::from_secs(5),
                session.send_fenced(
                    &fence,
                    DriverRequest::InterruptTurn {
                        correlation_id: client_request_id,
                        turn_id: Some(turn_id),
                        target_thread,
                        child_thread_lineage: Vec::new(),
                    },
                ),
            )
            .await
            .map_err(|_| {
                CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "timed out sending fenced interrupt to live driver session",
                )
            })?
            .map_err(|err| {
                CoreError::rejected(RejectionCode::ServiceUnavailable, err.to_string())
            })?;
            return Ok(true);
        }

        let live_turn = active_turn_lock.read().await;
        let live_turn_id = live_turn.clone();
        if let Some(ref expected) = expected_turn_id {
            if live_turn_id.as_deref() != Some(expected.as_str()) {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "expected_turn_id does not match seat's currently active turn",
                ));
            }
        }

        let correlation_id =
            client_request_id.unwrap_or_else(|| format!("int-{}", Uuid::new_v4().simple()));
        let Some(turn_id) = live_turn_id else {
            return Ok(false);
        };
        let mut authorized = self
            .store
            .request_user_stop(principal, &fence, &turn_id, &correlation_id)
            .await?;
        if !authorized {
            let is_pinned = self
                .pinned_sessions
                .lock()
                .await
                .get(seat_id)
                .is_some_and(|handle| handle.connection_id == fence.connection_id);
            if is_pinned {
                authorized = self
                    .store
                    .request_pinned_user_stop(principal, &fence)
                    .await?;
            }
        }
        if !authorized {
            return Ok(false);
        }
        *attempted_turn_id = Some(turn_id.clone());
        let req = DriverRequest::InterruptTurn {
            correlation_id: Some(correlation_id),
            turn_id: Some(turn_id),
            target_thread,
            child_thread_lineage: Vec::new(),
        };
        let send = tokio::spawn(async move {
            tokio::time::timeout(
                std::time::Duration::from_secs(5),
                session.send_fenced(&fence, req),
            )
            .await
        });
        drop(live_turn);
        self.refresh_prompt_queue(seat_id).await;
        match send.await {
            Ok(Ok(Ok(()))) => Ok(true),
            _ => Err(CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "failed sending fenced interrupt to live driver session",
            )),
        }
    }

    pub(crate) async fn refresh_prompt_queue(&self, seat_id: &str) {
        let _publication = self.queue_publication.lock().await;
        if let Ok(seat) = self.store.get_seat(seat_id).await {
            self.reflect_managed_seat(&seat).await;
        }
        if let Ok(prompts) = self
            .list_queued_prompts(&acr_core::policy::Principal::Desktop, seat_id)
            .await
        {
            let _ = self.events_tx.send(DaemonEvent::PromptQueueUpdated {
                daemon_epoch: self.store.daemon_epoch(),
                seat_id: seat_id.to_owned(),
                prompts,
            });
        }
    }

    pub(crate) async fn list_queued_prompts(
        &self,
        principal: &acr_core::policy::Principal,
        seat_id: &str,
    ) -> CoreResult<Vec<acr_core::policy::QueuedPrompt>> {
        let mut prompts = self.store.list_queued_prompts(principal, seat_id).await?;
        if self.is_seat_quota_held(seat_id).await {
            for prompt in &mut prompts {
                if prompt.held.is_none() {
                    prompt.held = Some(acr_core::policy::PromptHold::UsageLimit);
                }
            }
        }
        Ok(prompts)
    }

    pub(crate) async fn steer_queued_prompt(
        self: &Arc<Self>,
        principal: &acr_core::policy::Principal,
        operation_id: &str,
    ) -> CoreResult<acr_core::policy::PromptQueueOutcome> {
        let manager = Arc::clone(self);
        let principal = principal.clone();
        let operation_id = operation_id.to_owned();
        tokio::spawn(async move { manager.steer_prompt_once(&principal, &operation_id).await })
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?
    }

    async fn steer_prompt_once(
        &self,
        principal: &acr_core::policy::Principal,
        operation_id: &str,
    ) -> CoreResult<acr_core::policy::PromptQueueOutcome> {
        use acr_core::policy::PromptQueueOutcome as Outcome;
        use acr_core::sqlite::prompt_queue::PromptSteerClaim;
        let seat = self
            .store
            .queued_prompt_seat(principal, operation_id)
            .await?;
        let live = self.live_sessions.read().await.get(&seat).map(|handle| {
            (
                handle.session.clone(),
                handle.fence.clone(),
                handle.active_turn_id.clone(),
                handle.steer_inflight.clone(),
                handle.steer_boundary_tx.clone(),
            )
        });
        let _guard = match &live {
            Some((_, _, _, inflight, _)) => Some(inflight.clone().lock_owned().await),
            None => None,
        };
        let turn_id = match &live {
            Some((_, _, active, _, _)) => active.read().await.clone(),
            None => None,
        };
        let fence = live.as_ref().map(|(_, fence, _, _, _)| fence);
        let target = fence.zip(turn_id.as_deref());
        self.sweep_expired_quota_holds_for_seat(&seat).await;
        let quota_held = self.is_seat_quota_held(&seat).await;
        // When no turn is live and the user explicitly retries a quota-held queued prompt (e.g.
        // after using a reset card or enabling overage), allow a manual dispatch attempt if
        // nothing else blocks the seat. Mid-turn steering still refuses while quota-held.
        let manual_quota_retry = target.is_none() && quota_held;
        let held = if manual_quota_retry {
            false
        } else {
            quota_held
        };
        let files_steerable = live
            .as_ref()
            .is_some_and(|(session, _, _, _, _)| session.prompt_steer_options().files);
        let (_, claim) = self
            .store
            .claim_prompt_steer_with_files(principal, operation_id, target, held, files_steerable)
            .await?;
        if manual_quota_retry && matches!(claim, PromptSteerClaim::Report(Outcome::Started)) {
            self.reflect_auth_state(&seat, &AuthState::Ok).await;
        }
        let result: CoreResult<Outcome> = match (claim, live, turn_id) {
            (PromptSteerClaim::Report(outcome), _, _) => Ok(outcome),
            (
                PromptSteerClaim::Send(intent),
                Some((session, fence, _, _, boundary_tx)),
                Some(turn),
            ) => {
                self.refresh_prompt_queue(&seat).await;
                if !intent.mentions.is_empty() {
                    let binding = self.resume_bindings.read().await.get(&seat).cloned();
                    if !binding.is_some_and(|binding| {
                        crate::file_mentions::validate_paths(
                            std::path::Path::new(&binding.canonical_cwd),
                            &intent.mentions,
                        )
                        .is_ok()
                    }) {
                        self.store
                            .settle_prompt_steer(operation_id, Some(Outcome::Requeued))
                            .await?;
                        self.refresh_prompt_queue(&seat).await;
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            "A mentioned workspace path is no longer available",
                        ));
                    }
                }
                let files = match self.stage_prompt_files(operation_id).await {
                    Ok(files) => files,
                    Err(error) => {
                        self.store
                            .settle_prompt_steer(operation_id, Some(Outcome::Requeued))
                            .await?;
                        self.refresh_prompt_queue(&seat).await;
                        return Err(error);
                    }
                };
                // Flush and seal pre-steer turn output before advancing this user prompt's `seq`
                // so the steered prompt lands exactly where the agent receives it.
                if let Some(boundary_tx) = boundary_tx {
                    let (ack_tx, ack_rx) = oneshot::channel();
                    if boundary_tx.send(ack_tx).is_ok() {
                        let _ =
                            tokio::time::timeout(std::time::Duration::from_secs(2), ack_rx).await;
                    }
                }
                let _ = self
                    .store
                    .reposition_queued_user_chat_entry(operation_id)
                    .await;
                if let Ok(Some(entry)) = self.store.chat_user_entry(operation_id).await {
                    broadcast_entry(&self.events_tx, self.store.daemon_epoch(), entry);
                }
                let request = DriverRequest::SteerTurn {
                    client_request_id: operation_id.to_owned(),
                    expected_turn_id: turn,
                    input_text: intent.prompt_text(),
                    attributed_context: intent.attributed_context_json(),
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                };
                let (settled_outcome, rejection, result) = match tokio::time::timeout(
                    QUEUED_STEER_CONFIRM_TIMEOUT,
                    session.send_queued_steer_with_files(&fence, request, &intent.mentions, &files),
                )
                .await
                {
                    Ok(Ok(())) => (Some(Outcome::Steered), None, Ok(Outcome::Steered)),
                    Ok(Err(
                        DriverError::StaleTurn { .. }
                        | DriverError::FenceMismatch(_)
                        | DriverError::Unsupported(_),
                    )) => (Some(Outcome::Requeued), None, Ok(Outcome::Requeued)),
                    Ok(Err(
                        err @ (DriverError::Protocol(_)
                        | DriverError::PolicyViolation(_)
                        | DriverError::AuthRequired
                        | DriverError::VerificationFailed(_)
                        | DriverError::ApprovalRejected(_)
                        | DriverError::InvalidApprovalChoice(_)
                        | DriverError::HarnessRejected(_)),
                    )) => {
                        let (code, raw_detail) = match &err {
                            DriverError::Protocol(msg) => {
                                (RejectionCode::ServiceUnavailable, msg.as_str())
                            }
                            DriverError::PolicyViolation(msg) => {
                                (RejectionCode::PolicyDenied, msg.as_str())
                            }
                            DriverError::AuthRequired => {
                                (RejectionCode::HarnessSignedOut, "Harness requires sign-in")
                            }
                            DriverError::HarnessRejected(code) => {
                                (*code, "The CLI rejected the steer request")
                            }
                            DriverError::VerificationFailed(msg)
                            | DriverError::ApprovalRejected(msg)
                            | DriverError::InvalidApprovalChoice(msg) => {
                                (RejectionCode::ServiceUnavailable, msg.as_str())
                            }
                            _ => (RejectionCode::ServiceUnavailable, ""),
                        };
                        let detail = acr_core::redaction::redact_sensitive_text(raw_detail.trim());
                        let message = if detail.is_empty() {
                            "The CLI rejected the steer request".to_string()
                        } else {
                            detail
                        };
                        (None, Some(code), Err(CoreError::rejected(code, message)))
                    }
                    _ => (
                        None,
                        Some(RejectionCode::Indeterminate),
                        Err(CoreError::rejected(
                            RejectionCode::Indeterminate,
                            "The steer outcome is unknown",
                        )),
                    ),
                };
                self.store
                    .settle_prompt_steer_with_error(operation_id, settled_outcome, rejection)
                    .await?;
                if let Ok(Some(entry)) = self.store.chat_user_entry(operation_id).await {
                    broadcast_entry(&self.events_tx, self.store.daemon_epoch(), entry);
                }
                result
            }
            _ => {
                return Err(CoreError::Storage(
                    "queued steer lost its fenced turn".into(),
                ))
            }
        };
        self.refresh_prompt_queue(&seat).await;
        self.notify_dispatch();
        result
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
                    note: request.note.clone(),
                }
            }
            None => DriverRequest::ResolveApproval {
                native_request_id: approval.native_request_key.clone(),
                choice_id: None,
                choice: request.choice,
                note: request.note.clone(),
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
            drop(guard);
            self.refresh_prompt_queue(seat_id).await;
        }
    }

    async fn seat_quota_applies(
        &self,
        seat_id: &str,
        auth: &AuthState,
        now: chrono::DateTime<Utc>,
    ) -> bool {
        if !quota_holds_at(auth, now) {
            return false;
        }
        let (AuthState::RateLimited { bucket, .. } | AuthState::QuotaExhausted { bucket, .. }) =
            auth
        else {
            return false;
        };
        if !bucket.starts_with("model/") {
            return true;
        }
        let Ok(seat) = self.store.get_seat(seat_id).await else {
            return true;
        };
        let health = self.provider_smart_health.read().await;
        let model = health
            .get(&seat.harness)
            .and_then(|h| h.quota_model(&seat.model_slug))
            .or_else(|| (!seat.model_slug.is_empty()).then_some(seat.model_slug.as_str()));
        model.is_none_or(|m| acr_core::harness_health::quota_bucket_applies(bucket, Some(m)))
    }

    pub(crate) async fn is_seat_quota_held(&self, seat_id: &str) -> bool {
        let auth = self.seat_auth_state(seat_id).await;
        self.seat_quota_applies(seat_id, &auth, Utc::now()).await
    }

    pub(crate) async fn quota_held_seats(&self) -> Vec<SeatId> {
        let now = Utc::now();
        let candidates: Vec<(SeatId, AuthState)> = self
            .seats
            .read()
            .await
            .values()
            .filter(|runtime| quota_holds_at(&runtime.auth_state, now))
            .map(|runtime| (runtime.seat_id.clone(), runtime.auth_state.clone()))
            .collect();
        let mut held = Vec::with_capacity(candidates.len());
        for (seat_id, auth) in candidates {
            if self.seat_quota_applies(&seat_id, &auth, now).await {
                held.push(seat_id);
            }
        }
        held
    }

    pub(crate) async fn sweep_expired_quota_holds_for_seat(&self, seat_id: &str) {
        let now = Utc::now();
        let expired = matches!(
            self.seat_auth_state(seat_id).await,
            AuthState::RateLimited {
                reset_at: Some(at),
                ..
            } | AuthState::QuotaExhausted {
                reset_at: Some(at),
                ..
            } if at <= now
        );
        if expired {
            self.reflect_auth_state(seat_id, &AuthState::Ok).await;
        }
    }

    pub(crate) async fn reconcile_seat_model_auth(&self, seat_id: &str) {
        let auth = self.seat_auth_state(seat_id).await;
        if let AuthState::RateLimited { bucket, .. } | AuthState::QuotaExhausted { bucket, .. } =
            &auth
        {
            if bucket.starts_with("model/")
                && !self.seat_quota_applies(seat_id, &auth, Utc::now()).await
            {
                self.reflect_auth_state(seat_id, &AuthState::Ok).await;
            }
        }
    }

    /// Clears seats whose `RateLimited` / `QuotaExhausted` `reset_at` has elapsed, schedules a
    /// backed-off health probe for any queued seat held without a known reset timestamp, and
    /// returns the earliest upcoming quota wake deadline in epoch milliseconds.
    async fn sweep_expired_quota_holds(self: &Arc<Self>) -> Option<i64> {
        let now = Utc::now();
        let mut expired = Vec::new();
        let mut unbounded = Vec::new();
        let mut next_due: Option<i64> = None;
        {
            let snapshots = self.seats.read().await;
            for runtime in snapshots.values() {
                match &runtime.auth_state {
                    AuthState::RateLimited {
                        reset_at: Some(at), ..
                    }
                    | AuthState::QuotaExhausted {
                        reset_at: Some(at), ..
                    } => {
                        if *at <= now {
                            expired.push(runtime.seat_id.clone());
                        } else {
                            let ms = at.timestamp_millis();
                            next_due = Some(next_due.map_or(ms, |old| old.min(ms)));
                        }
                    }
                    AuthState::RateLimited { reset_at: None, .. }
                    | AuthState::QuotaExhausted { reset_at: None, .. } => {
                        unbounded.push(runtime.seat_id.clone());
                    }
                    _ => {}
                }
            }
        }
        for seat_id in expired {
            self.reflect_auth_state(&seat_id, &AuthState::Ok).await;
        }
        for seat_id in unbounded {
            let has_queued = self
                .store
                .list_queued_prompts(&acr_core::policy::Principal::Desktop, &seat_id)
                .await
                .is_ok_and(|prompts| !prompts.is_empty());
            if !has_queued {
                continue;
            }
            let Ok(seat) = self.store.get_seat(&seat_id).await else {
                continue;
            };
            let Some(driver) = self.drivers.read().await.get(seat.harness) else {
                continue;
            };
            let mut states = self.inbox_readiness.lock().await;
            let probe = states.entry(seat.harness).or_default();
            if !probe.checking && probe.next_probe.is_none_or(|at| at <= now) {
                probe.checking = true;
                let manager = Arc::downgrade(self);
                tokio::spawn(async move {
                    let health = driver.probe_health().await;
                    if let Some(manager) = manager.upgrade() {
                        manager.update_inbox_readiness(&health).await;
                    }
                });
            }
            if let Some(at) = probe.next_probe.filter(|at| *at > now) {
                let ms = at.timestamp_millis();
                next_due = Some(next_due.map_or(ms, |old| old.min(ms)));
            }
        }
        next_due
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

                // Clear any elapsed quota holds before claiming runnable queued prompts so prompts
                // waiting on a reset resume immediately.
                let next_quota = manager.sweep_expired_quota_holds().await;

                // Drain all currently runnable durable queued operations concurrently across seats.
                loop {
                    if shutdown_rx.try_recv().is_ok() {
                        // Await all supervised in-flight turns before exiting (P1-17).
                        while let Some(res) = active_turns.join_next().await {
                            if let Err(join_err) = res {
                                tracing::error!(error = %join_err, "turn task failed during shutdown drain");
                            }
                        }
                        manager.shutdown_all_pinned_sessions().await;
                        return;
                    }
                    let quota_held = manager.quota_held_seats().await;
                    match manager.store.claim_next_ready_operation(&quota_held).await {
                        Ok(Some((op, intent))) => {
                            let mgr = Arc::clone(&manager);
                            let op_id = op.op_id.clone();
                            let turn_shutdown = shutdown_rx.resubscribe();
                            active_turns.spawn(async move {
                                if let Ok(Some(entry)) = mgr.store.chat_user_entry(&op.op_id).await
                                {
                                    broadcast_entry(
                                        &mgr.events_tx,
                                        mgr.store.daemon_epoch(),
                                        entry,
                                    );
                                }
                                mgr.refresh_prompt_queue(&op.seat_id).await;
                                let seat_id = op.seat_id.clone();
                                mgr.dispatch_one_operation(op, intent, turn_shutdown).await;
                                mgr.refresh_prompt_queue(&seat_id).await;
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

                manager.sweep_stay_awake_windows().await;
                let next_inbox = match manager.sweep_inbox().await {
                    Ok(next) => next,
                    Err(error) => {
                        tracing::warn!(%error, "inbox scheduling failed");
                        None
                    }
                };
                let next_scheduled = match manager.sweep_scheduled_wakes().await {
                    Ok(next) => next,
                    Err(error) => {
                        tracing::warn!(%error, "scheduled wake sweep failed");
                        None
                    }
                };
                let next_due = [next_quota, next_inbox, next_scheduled]
                    .into_iter()
                    .flatten()
                    .min();
                let sleep_ms = next_due
                    .map(|at| {
                        at.saturating_sub(Utc::now().timestamp_millis())
                            .clamp(1, 2_000) as u64
                    })
                    .unwrap_or(2_000);
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_millis(sleep_ms)) => {}
                    _ = shutdown_rx.recv() => {
                        while let Some(res) = active_turns.join_next().await {
                            if let Err(join_err) = res {
                                tracing::error!(error = %join_err, "turn task failed during shutdown drain");
                            }
                        }
                        manager.shutdown_all_pinned_sessions().await;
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
        self.settle_pre_send_rejection(op_id, reason, RejectionCode::ServiceUnavailable)
            .await;
    }

    async fn settle_pre_send_rejection(&self, op_id: &str, reason: &str, code: RejectionCode) {
        tracing::warn!(op_id, reason, "settling pre-send dispatch failure");
        if let Err(err) = self
            .store
            .settle_pre_send_failure_with_code(&op_id.to_owned(), code)
            .await
        {
            tracing::error!(op_id, error = %err, "pre-send settlement failed; falling back to Indeterminate recovery");
            let _ = self
                .store
                .mark_operation_indeterminate_recovery(&op_id.to_string())
                .await;
        }
        if let Ok(Some(entry)) = self.store.chat_user_entry(op_id).await {
            broadcast_entry(&self.events_tx, self.store.daemon_epoch(), entry);
        }
    }

    async fn handle_lease_acquisition_failure(&self, op: &OperationRecord, err: CoreError) {
        if matches!(
            err,
            CoreError::Rejected {
                code: RejectionCode::OwnWriterLeaseHeld,
                ..
            }
        ) {
            self.refuse_launch(op, err).await;
        } else {
            self.settle_pre_send_failure(
                &op.op_id,
                &format!("failed acquiring workspace writer lease before spawn: {err}"),
            )
            .await;
        }
    }

    /// A launch the user has to do something about.
    async fn refuse_launch(&self, op: &OperationRecord, err: CoreError) {
        let rejection = err.to_wire_rejection();
        let code = rejection.code;
        let _ = self.events_tx.send(DaemonEvent::HarnessLaunchRejected {
            daemon_epoch: self.store.daemon_epoch(),
            seat_id: op.seat_id.clone(),
            rejection,
        });
        self.settle_pre_send_rejection(&op.op_id, &format!("launch refused: {err}"), code)
            .await;
    }

    async fn dispatch_one_operation(
        self: &Arc<Self>,
        op: OperationRecord,
        intent: PersistedDispatchIntent,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) {
        // Acquire per-seat supervisor lock for the entire session lifecycle through cleanup (P0-01).
        let seat_lock = self.seat_supervisor_lock(&op.seat_id).await;
        let _seat_guard = seat_lock.lock_owned().await;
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
        let seat = match self.store.get_seat(&op.seat_id).await {
            Ok(seat) => seat,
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
                    return;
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
                    return;
                }
                Err(err) => {
                    self.refuse_launch(&op, err).await;
                    return;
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
                return;
            }
        };

        let trust_profile = launch_trust(seat.trust_profile, project.repo_trust_hash.as_deref());
        // Load persisted GuildSettings.locale for localized World Skill, Project-Talk & relay prompts (#11).
        let locale = self
            .store
            .load_guild_settings()
            .await
            .map(|s| s.locale)
            .unwrap_or_else(|_| DEFAULT_LOCALE.to_string());
        let canonical_locale = acr_core::prompt_templates::normalize_locale(&locale);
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

        // If this seat already has a live pinned session (holding timers/schedules/background
        // tasks), reuse it when config and project policy_revision still match so running
        // background jobs stay alive without carrying a stale SeatMcp fence.
        let reused_pinned = if let Some(pinned) = self.take_pinned_session(&seat.seat_id).await {
            if is_pinned_session_compatible(
                &pinned,
                &seat,
                trust_profile,
                canonical_locale,
                project.policy_revision,
            ) {
                Some(pinned)
            } else {
                self.teardown_pinned_resources(pinned).await;
                None
            }
        } else {
            None
        };

        let (
            session,
            mut channels,
            fence,
            cwd,
            leased_worktree,
            mcp_config_path,
            world_skill_dir,
            current_briefing,
            isolate_project_config,
            pre_spawn_marker,
            active_worktree,
            resumed_session,
            session_policy_revision,
        ) = if let Some(pinned) = reused_pinned {
            if !intent.mentions.is_empty() {
                if let Err(err) = crate::file_mentions::validate_paths(
                    std::path::Path::new(&pinned.cwd),
                    &intent.mentions,
                ) {
                    self.park_pinned_session(pinned, shutdown_rx.resubscribe())
                        .await;
                    self.refuse_launch(&op, err).await;
                    return;
                }
            }
            if matches!(&intent.input, PromptInputEnvelope::RegistryCommand { request } if acr_core::command_registry::skill_name(&request.command_id).is_some())
            {
                let scoped = if let Some(catalogs) = self.command_catalogs.read().await.clone() {
                    catalogs
                        .read()
                        .await
                        .get(&seat.seat_id)
                        .is_some_and(|catalog| catalog.native_trust == Some(trust_profile))
                } else {
                    false
                };
                if !scoped {
                    self.park_pinned_session(pinned, shutdown_rx.resubscribe())
                        .await;
                    self.settle_pre_send_rejection(
                        &op.op_id,
                        "Skill trust changed before dispatch",
                        RejectionCode::UntrustedWorkspace,
                    )
                    .await;
                    return;
                }
            }
            let _ = self
                .store
                .note_turn_options(&op.op_id, &seat.model_slug, seat.effort.as_deref())
                .await;
            let resumed = pinned
                .conversation
                .clone()
                .or_else(|| pinned.fence.harness_session_id.clone());
            (
                pinned.session,
                pinned.channels,
                pinned.fence,
                pinned.cwd,
                pinned.leased_worktree,
                pinned.mcp_config_path,
                pinned.world_skill_dir,
                pinned.briefing,
                pinned.isolate_project_config,
                pinned.pre_spawn_marker,
                pinned.active_worktree,
                resumed,
                pinned.policy_revision,
            )
        } else {
            let workspace = match crate::workspaces::choose_workspace(
                &self.store,
                &self.worktrees,
                &seat,
                &project,
            )
            .await
            {
                Ok(workspace) => workspace,
                Err(err) => {
                    self.refuse_launch(&op, err).await;
                    return;
                }
            };
            let cwd = workspace.path.clone();
            let active_worktree = Some(cwd.clone());
            if !intent.mentions.is_empty() {
                if let Err(err) = crate::file_mentions::validate_paths(
                    std::path::Path::new(&cwd),
                    &intent.mentions,
                ) {
                    self.refuse_launch(&op, err).await;
                    return;
                }
            }

            if matches!(&intent.input, PromptInputEnvelope::RegistryCommand { request } if acr_core::command_registry::skill_name(&request.command_id).is_some())
            {
                let scoped = if let Some(catalogs) = self.command_catalogs.read().await.clone() {
                    catalogs
                        .read()
                        .await
                        .get(&seat.seat_id)
                        .is_some_and(|catalog| catalog.native_trust == Some(trust_profile))
                } else {
                    false
                };
                if !scoped {
                    self.settle_pre_send_rejection(
                        &op.op_id,
                        "Skill trust changed before dispatch",
                        RejectionCode::UntrustedWorkspace,
                    )
                    .await;
                    return;
                }
            }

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
                    self.settle_pre_send_failure(
                        &op.op_id,
                        &format!("port allocation failed: {err}"),
                    )
                    .await;
                    return;
                }
            };

            // A native session is bound to its working folder and trust profile.
            let cached_resume = self
                .resume_bindings
                .read()
                .await
                .get(&seat.seat_id)
                .cloned();
            let mut prior_resume = if seat.trust_profile != trust_profile {
                self.resume_bindings.write().await.remove(&seat.seat_id);
                None
            } else {
                match cached_resume {
                    Some(b) if b.canonical_cwd == cwd && b.trust_profile == trust_profile => {
                        Some(b)
                    }
                    stale_or_none => {
                        if stale_or_none.is_some() {
                            self.resume_bindings.write().await.remove(&seat.seat_id);
                        }
                        match self.store.load_latest_resume_tuple(&seat.seat_id).await {
                            Ok(Some((sid, prev_cwd, prev_profile)))
                                if prev_cwd == cwd && prev_profile == trust_profile =>
                            {
                                let b = ResumeBinding {
                                    claude_fork: None,
                                    harness_session_id: sid,
                                    canonical_cwd: prev_cwd,
                                    trust_profile: prev_profile,
                                    fork_session: false,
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
                }
            };

            if prior_resume.is_none() {
                match self.store.load_seat_fork_origin(&seat.seat_id).await {
                    Ok(Some(fork)) => {
                        if fork.trust_profile == trust_profile {
                            prior_resume = Some(forks::binding(fork, &cwd));
                        } else {
                            self.record_fork_trust_changed_notice(&seat, &op.op_id, &locale)
                                .await;
                            self.settle_pre_send_rejection(
                                &op.op_id,
                                "Project trust changed since the fork. Restore the previous trust setting or add a new agent.",
                                RejectionCode::UntrustedWorkspace,
                            )
                            .await;
                            return;
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        self.settle_pre_send_failure(
                            &op.op_id,
                            &format!("Could not read native fork: {error}"),
                        )
                        .await;
                        return;
                    }
                }
            }

            if seat.harness == HarnessKind::ClaudeCode {
                match self.store.pending_claude_rewind(&seat.seat_id).await {
                    Ok(Some(rewind)) => {
                        if prior_resume.as_ref().is_some_and(|binding| {
                            binding.harness_session_id == rewind.source_session
                        }) {
                            prior_resume = match (prior_resume, rewind.resume_at) {
                                (Some(mut binding), Some(resume_at)) => {
                                    binding.claude_fork = Some(acr_drivers::protocol::ClaudeFork {
                                        resume_at: Some(resume_at),
                                        session_id: rewind.fork_id,
                                    });
                                    Some(binding)
                                }
                                _ => None,
                            };
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        self.settle_pre_send_failure(
                            &op.op_id,
                            &format!("Could not read native conversation binding: {error}"),
                        )
                        .await;
                        return;
                    }
                }
            }

            // Issue a real per-session seat MCP bootstrap nonce + owner-only config file (P0-08)
            // and localized out-of-repo World Skill directory (`world_prompt.txt`).
            let (mcp_config_path, session_policy_revision) = self
                .provision_seat_mcp_config(
                    &seat.seat_id,
                    &connection_id,
                    daemon_epoch,
                    conn_gen,
                    project.policy_revision,
                )
                .await;
            let launch_prompt = crate::briefing::world_prompt(
                &locale,
                project.collaboration_mode,
                seat.autonomy_mode,
                persona_section.as_deref(),
                Some(&cwd),
                (workspace.kind == acr_core::runtime::WorkspaceKind::Worktree)
                    .then_some((&workspace.branch_ref, &workspace.base_oid)),
            );
            let world_skill_dir = self
                .provision_world_skill_dir(&connection_id, &launch_prompt)
                .await;
            let resumed_session = prior_resume
                .as_ref()
                .map(|resume| resume.harness_session_id.clone());

            let launch_req = DriverLaunchRequest {
                connection_id: connection_id.clone(),
                seat_id: seat.seat_id.clone(),
                harness: seat.harness,
                daemon_epoch,
                conn_gen,
                canonical_cwd: cwd.clone(),
                model_slug: seat.model_slug.clone(),
                effort: seat.effort.clone(),
                approval_mode: if seat.trust_profile == trust_profile {
                    seat.approval_mode
                } else {
                    acr_core::domain::ApprovalMode::Manual
                },
                autonomy_mode: seat.autonomy_mode,
                collaboration_mode: project.collaboration_mode,
                trust_profile,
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

            let _ = self
                .store
                .note_turn_options(
                    &op.op_id,
                    &launch_req.model_slug,
                    launch_req.effort.as_deref(),
                )
                .await;
            let mut current_briefing = crate::briefing::snapshot(
                &launch_req,
                persona_section.as_deref(),
                world_skill_dir.as_ref().map(|_| launch_prompt.as_str()),
                Vec::new(),
            );
            let launch_tools = crate::briefing::world_tools(&launch_req, true);
            let plan = match driver.prepare_launch(launch_req).await {
                Ok(p) => p,
                Err(err) => {
                    self.back_off_wake_launch(&op).await;
                    if matches!(err, DriverError::AuthRequired) {
                        self.record_cli_sign_out(&seat).await;
                    }
                    cleanup_temp_mcp_config(mcp_config_path.as_deref());
                    cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
                    tracing::debug!(op_id = %op.op_id, error = %err, "could not prepare harness launch");
                    self.refuse_launch(&op, err.to_core_error()).await;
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
                    plan.verified_cli_version(),
                    &driver.manifest().schema_hash,
                    None,
                    &cwd,
                    trust_profile,
                    None,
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
                        &workspace.repo_common_dir,
                        wt_path,
                        &workspace.branch_ref,
                        &workspace.base_oid,
                        &connection_id,
                        Some(&pre_spawn_marker),
                    )
                    .await
                {
                    let _ = self.store.close_harness_session(&connection_id).await;
                    cleanup_temp_mcp_config(mcp_config_path.as_deref());
                    cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
                    self.handle_lease_acquisition_failure(&op, err).await;
                    return;
                }
                true
            } else {
                false
            };

            let project_settings_change = crate::project_settings::change_for_launch(
                &self.store,
                &project,
                seat.harness,
                trust_profile,
                &cwd,
            )
            .await;
            // Project settings changes are visual notices only: never isolate or restrict native
            // harness MCPs, skills, hooks, plugins, or settings.
            let isolate_project_config = false;
            let (session_box, mut channels) = match driver.spawn_session(plan).await {
                Ok(pair) => pair,
                Err(DriverError::PostSpawnFailed {
                    reason,
                    rejection_code,
                    termination_proof,
                }) => {
                    self.back_off_wake_launch(&op).await;
                    if reason == DriverError::AuthRequired.to_string() {
                        self.record_cli_sign_out(&seat).await;
                    }
                    let unsupported_model = reason
                        == DriverError::HarnessRejected(RejectionCode::UnsupportedModel)
                            .to_string();
                    if let Some(code) = rejection_code {
                        let _ = self.events_tx.send(DaemonEvent::HarnessLaunchRejected {
                            daemon_epoch,
                            seat_id: seat.seat_id.clone(),
                            rejection: CoreError::rejected(
                                code,
                                PROJECT_CONFIG_VERIFICATION_FAILED,
                            )
                            .to_wire_rejection(),
                        });
                    } else if unsupported_model {
                        let _ = self.events_tx.send(DaemonEvent::HarnessLaunchRejected {
                            daemon_epoch,
                            seat_id: seat.seat_id.clone(),
                            rejection: CoreError::rejected(
                                RejectionCode::UnsupportedModel,
                                format!("The CLI rejected model {}.", seat.model_slug),
                            )
                            .to_wire_rejection(),
                        });
                    }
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
                                    .map(|f| {
                                        f.conn_gen == conn_gen && f.daemon_epoch == daemon_epoch
                                    })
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
                        if let Some(code) = rejection_code {
                            self.settle_pre_send_rejection(
                                &op.op_id,
                                PROJECT_CONFIG_VERIFICATION_FAILED,
                                code,
                            )
                            .await;
                            return;
                        }
                        if unsupported_model {
                            self.update_seat_axes_with_fence(
                                &seat.seat_id,
                                TransportState::Faulted,
                                SessionBindingState::Unbound,
                                None,
                                None,
                                Vec::new(),
                                None,
                                Vec::new(),
                            )
                            .await;
                            self.settle_pre_send_rejection(
                                &op.op_id,
                                &format!("The CLI rejected model {}.", seat.model_slug),
                                RejectionCode::UnsupportedModel,
                            )
                            .await;
                            return;
                        }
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
                            let held_lease =
                                active_worktree.as_ref().map(|wt| WorkspaceWriterLease {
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
                    self.back_off_wake_launch(&op).await;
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
                    if let DriverError::HarnessRejected(
                        code @ (RejectionCode::CodexProjectConfigActive
                        | RejectionCode::UnsupportedModel),
                    ) = err
                    {
                        let reason = if code == RejectionCode::UnsupportedModel {
                            format!("The CLI rejected model {}.", seat.model_slug)
                        } else {
                            PROJECT_CONFIG_VERIFICATION_FAILED.to_owned()
                        };
                        let rejection = CoreError::rejected(code, &reason);
                        let _ = self.events_tx.send(DaemonEvent::HarnessLaunchRejected {
                            daemon_epoch,
                            seat_id: seat.seat_id.clone(),
                            rejection: rejection.to_wire_rejection(),
                        });
                        self.settle_pre_send_rejection(&op.op_id, &reason, code)
                            .await;
                    } else {
                        self.settle_pre_send_failure(
                            &op.op_id,
                            &format!("driver spawn_session failed: {err}"),
                        )
                        .await;
                    }
                    return;
                }
            };
            let session: Arc<dyn DriverSession> = Arc::from(session_box);
            if session.fork_fell_back() {
                self.record_fork_fallback_notice(&seat, &op.op_id, &locale)
                    .await;
                // Do not send the prompt to an empty fallback. Preserve the fork for retry.
                self.teardown_and_finalize(
                    &seat.seat_id,
                    &op.op_id,
                    OperationState::Dispatching,
                    Some(OperationState::Failed),
                    None,
                    None,
                    &session,
                    session.fence(),
                    leased_worktree,
                    mcp_config_path.as_deref(),
                    world_skill_dir.as_deref(),
                )
                .await;
                return;
            }
            let fence = session.fence().clone();
            if let Some(snapshot) = self.seats.write().await.get_mut(&seat.seat_id) {
                snapshot.rewind = Some(rewind_support(seat.harness));
            }
            if let Some(ref native_sid) = fence.harness_session_id {
                if self
                    .store
                    .bind_harness_session_id(&fence.connection_id, native_sid)
                    .await
                    .is_ok()
                {
                    let _ = self.store.clear_seat_fork_origin(&seat.seat_id).await;
                }
            }

            // Register live session so concurrent approval decisions and turn interrupts route
            // directly to this DriverSession with exact turn fencing (P0-04, FE-P0-07).
            current_briefing.launch = channels.launch_details.take().unwrap_or_default();
            self.record_launch_notices(
                &seat,
                &fence,
                &mut current_briefing,
                project_settings_change,
            )
            .await;
            current_briefing.native_session_id = fence.harness_session_id.clone();
            current_briefing.actual_model = session.reported_model().await;
            current_briefing.actual_effort = session.reported_effort();
            if channels.world_tools_available {
                current_briefing.tools = launch_tools;
            }
            (
                session,
                channels,
                fence,
                cwd,
                leased_worktree,
                mcp_config_path,
                world_skill_dir,
                current_briefing,
                isolate_project_config,
                pre_spawn_marker,
                active_worktree,
                resumed_session,
                session_policy_revision,
            )
        };
        let live_turn_id = Arc::new(RwLock::new(None));
        let policy_stop = Arc::new(Notify::new());
        let (steer_boundary_tx, mut steer_boundary_rx) =
            mpsc::unbounded_channel::<oneshot::Sender<()>>();
        self.live_sessions.write().await.insert(
            seat.seat_id.clone(),
            LiveSessionHandle {
                session: Arc::clone(&session),
                fence: fence.clone(),
                canonical_cwd: cwd.clone(),
                trust_profile,
                active_turn_id: Arc::clone(&live_turn_id),
                steer_inflight: Arc::new(Mutex::new(())),
                steer_boundary_tx: Some(steer_boundary_tx),
                briefing: current_briefing.clone(),
                isolate_project_config,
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

        // Build typed DriverRequest preserving child_handle, attributed context, expected_turn_id,
        // RegistryCommand dispatch semantics, and localized Project-Talk / subagent relay framing (P1-03, P1-04, #11).
        let wake = op.kind == OperationKind::AgentWake;
        let scheduled_wake = op.kind == OperationKind::ScheduledWake;
        let mut peer_items = Vec::new();
        let starts_turn = op.kind != OperationKind::SlashCommand
            && intent.expected_turn_id.is_none()
            && op.target_thread == ThreadScope::Lead;
        if starts_turn {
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
                    self.teardown_and_finalize(
                        &seat.seat_id,
                        &op.op_id,
                        OperationState::Dispatching,
                        Some(if scheduled_wake {
                            OperationState::Interrupted
                        } else {
                            OperationState::Failed
                        }),
                        None,
                        None,
                        &session,
                        &fence,
                        leased_worktree,
                        mcp_config_path.as_deref(),
                        world_skill_dir.as_deref(),
                    )
                    .await;
                    return;
                }
            }
        }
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
        // A conversation learns its persona and language from the instructions of its first launch.
        // Later changes reach it once, in front of the next prompt, because a CLI may keep the
        // instructions it started with. The stored prompt stays what the user typed.
        let mut persona_note = None;
        let mut language_note = None;
        let mut persona_delivery = None;
        let known_locale = match &resumed_session {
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
        if let Some(record) = &persona {
            let wanted = acr_core::sqlite::PersonaDelivery {
                revision: record.revision,
                active: persona_section.is_some(),
            };
            match &resumed_session {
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
                    if let Some(section) = &persona_section {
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
            &peer_items,
            project.custom_instructions_md.as_deref(),
            &locale,
        );
        let mut conversation = fence.harness_session_id.clone();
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

        let mut current_state = OperationState::Dispatching;
        let mut active_turn_id: Option<String> = intent.expected_turn_id.clone();
        let mut pre_ack_task_list: Option<acr_core::runtime::LiveTaskList> = None;
        let mut final_target_state: Option<OperationState> = None;
        let mut terminal_error_detail: Option<String> = None;
        let mut chat = ChatCapture::new(
            self.store.clone(),
            self.events_tx.clone(),
            fence.clone(),
            &seat,
            &op,
            &cwd,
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
        {
            let mut send_fut = Box::pin(session.send_prompt_with_files(
                &fence,
                driver_req,
                &intent.mentions,
                &prompt_files,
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
                            &mut channels,
                            &fence,
                            &seat.seat_id,
                            trust_profile,
                            &cwd,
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
                                    active_turn_id.as_deref(),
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
                            if matches!(err, DriverError::AuthRequired) { self.record_cli_sign_out(&seat).await; }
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
                                &mut channels,
                                &fence,
                                &seat.seat_id,
                                trust_profile,
                                &cwd,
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
                                        active_turn_id.as_deref(),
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
                            Some(delta) => chat.ingest(delta, active_turn_id.as_deref()),
                            None => deltas_open = false,
                        }
                        continue;
                    }
                    snapshot = channels.snapshots.recv(), if snapshots_open => {
                        match snapshot {
                            Some(snapshot) => {
                                drain_chat_lane(&mut chat, &mut channels.deltas, active_turn_id.as_deref());
                                chat.ingest(snapshot, active_turn_id.as_deref());
                            }
                            None => snapshots_open = false,
                        }
                        continue;
                    }
                    Some(ack_tx) = steer_boundary_rx.recv() => {
                        drain_chat_lane(&mut chat, &mut channels.deltas, active_turn_id.as_deref());
                        drain_chat_lane(
                            &mut chat,
                            &mut channels.snapshots,
                            active_turn_id.as_deref(),
                        );
                        chat.flush_and_seal_for_steer(active_turn_id.as_deref()).await;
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

                if envelope.fence.daemon_epoch != fence.daemon_epoch
                    || envelope.fence.seat_id != fence.seat_id
                    || envelope.fence.connection_id != fence.connection_id
                    || envelope.fence.conn_gen != fence.conn_gen
                {
                    continue;
                }

                if matches!(
                    envelope.event,
                    DriverEvent::AssistantSnapshot { .. } | DriverEvent::TurnTerminal { .. }
                ) {
                    // Drain the bounded display backlog preceding terminal control.
                    drain_chat_lane(&mut chat, &mut channels.deltas, active_turn_id.as_deref());
                    drain_chat_lane(
                        &mut chat,
                        &mut channels.snapshots,
                        active_turn_id.as_deref(),
                    );
                }
                if matches!(
                    envelope.event,
                    DriverEvent::AssistantSnapshot { .. }
                        | DriverEvent::Thinking { .. }
                        | DriverEvent::TurnActivity { .. }
                        | DriverEvent::TaskSummary { .. }
                        | DriverEvent::ChildPrompt { .. }
                        | DriverEvent::ToolStarted { .. }
                        | DriverEvent::ToolCompleted { .. }
                        | DriverEvent::DiffUpdated { .. }
                        | DriverEvent::FileEdited { .. }
                        | DriverEvent::PlanUpdated { .. }
                ) {
                    chat.ingest(envelope, active_turn_id.as_deref());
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
                            .record_cli_review(&fence, &review, envelope.emitted_at)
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
                            && active_turn_id.as_deref() == Some(turn_id.as_str())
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
                        self.apply_approval_event(&seat, &fence, event).await;
                    }
                    DriverEvent::TurnAcknowledged {
                        client_request_id,
                        turn_id,
                        queued,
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
                        chat.acknowledge(&turn_id);
                        if let Some(list) = pre_ack_task_list
                            .take()
                            .filter(|list| list.turn_id == turn_id)
                        {
                            self.update_live_task_list(&seat, list).await;
                        }
                        *live_turn_id.write().await = Some(turn_id.clone());
                        self.notify_dispatch();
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
                                    self.note_agent_wake_started(&seat, &op).await;
                                } else if scheduled_wake {
                                    self.note_scheduled_wake_started(
                                        &seat,
                                        &updated,
                                        intent.wake_prompt_key,
                                    )
                                    .await;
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
                                    &fence,
                                    &envelope.thread_scope,
                                    &turn_id,
                                    envelope.emitted_at,
                                )
                                .await;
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
                        let _ = self
                            .store
                            .note_turn_started(
                                &op.op_id,
                                &fence,
                                &envelope.thread_scope,
                                &turn_id,
                                envelope.emitted_at,
                            )
                            .await;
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
                            if active_turn_id.as_deref() == Some(list.turn_id.as_str()) {
                                self.update_live_task_list(&seat, list).await;
                            } else if active_turn_id.is_none() {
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
                        // R8 P1 #1: Ignore unrelated child or stale/pre-dispatch turn completions!
                        if !thread_scope_matches(&op.target_thread, &envelope.thread_scope)
                            || active_turn_id.as_deref() != Some(turn_id.as_str())
                        {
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
                                            tracing::warn!("session locale was not recorded: {err}");
                                        }
                                    }
                                }
                                self.record_cli_turn_completed(&seat).await;
                                OperationState::Completed
                            }
                            TurnOutcome::Interrupted | TurnOutcome::Cancelled => {
                                OperationState::Interrupted
                            }
                            TurnOutcome::Failed { .. } => OperationState::Failed,
                        };
                        if let TurnOutcome::Failed { ref error_message } = outcome {
                            tracing::warn!(op_id = %op.op_id, error = %error_message, "turn failed");
                            let safe_err =
                                acr_core::redaction::redact_sensitive_text(error_message.trim());
                            if !safe_err.is_empty() {
                                terminal_error_detail = Some(safe_err);
                            }
                        }
                        final_target_state = Some(target);
                        break;
                    }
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
                        self.apply_subagent_event(&seat.seat_id, &event).await;
                        if let SubagentEvent::Spawned {
                            child_id, nickname, ..
                        } = &event
                        {
                            chat.name_child(child_id, nickname);
                        }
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
                    DriverEvent::TurnModelReported {
                        turn_id,
                        actual_model,
                    } => {
                        if matches!(envelope.thread_scope, ThreadScope::Lead)
                            && active_turn_id.as_deref() == Some(turn_id.as_str())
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
                                &fence,
                                &envelope.thread_scope,
                                &turn_id,
                                &actual_model,
                                None,
                            )
                            .await;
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
                        self.apply_auth_state_event(
                            &seat,
                            &session,
                            provider,
                            account_id,
                            auth_state,
                        )
                        .await;
                    }
                    DriverEvent::AccountQuotaUpdated { quota } => {
                        self.apply_account_quota_event(quota).await;
                    }
                    DriverEvent::CommandCatalogDiscovered { entries } => {
                        self.update_cli_catalog(&seat.seat_id, trust_profile, &cwd, entries)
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
                                active_turn_id.as_deref(),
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

        // Orderly teardown BEFORE releasing the SQLite operation slot so no subsequent claim can
        // race teardown, worktree release, or session cleanup (P0-01, P0-03).
        let target = final_target_state.or_else(|| {
            if !current_state.is_terminal() && current_state != OperationState::Indeterminate {
                Some(OperationState::Indeterminate)
            } else {
                None
            }
        });
        drain_chat_lane(&mut chat, &mut channels.deltas, active_turn_id.as_deref());
        drain_chat_lane(
            &mut chat,
            &mut channels.snapshots,
            active_turn_id.as_deref(),
        );
        if channels.delta_loss.swap(false, Ordering::AcqRel) {
            chat.note_loss();
        }
        chat.finish(
            target.unwrap_or(OperationState::Indeterminate).into(),
            active_turn_id.as_deref(),
        )
        .await;
        if matches!(op.target_thread, ThreadScope::Lead) {
            self.clear_live_task_list(&seat.seat_id, active_turn_id.as_deref())
                .await;
        }
        let keep_pinned = target == Some(OperationState::Completed)
            && self.should_keep_pinned(&seat.seat_id).await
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
                        active_turn_id.as_deref(),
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
                    active_turn_id.as_deref(),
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
            if seat.harness == HarnessKind::ClaudeCode && active_turn_id.is_some() {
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
            self.on_seat_turn_finished(&seat.seat_id, Utc::now()).await;
            if matches!(op.target_thread, ThreadScope::Lead) {
                self.notify_coin_turn_completed(
                    &seat.seat_id,
                    active_turn_id.as_deref().unwrap_or(&op.op_id),
                );
            }
            self.park_pinned_session(
                pinned::PinnedSessionResources {
                    seat,
                    session,
                    fence,
                    channels,
                    cwd,
                    trust_profile,
                    leased_worktree,
                    mcp_config_path,
                    world_skill_dir,
                    briefing: current_briefing,
                    isolate_project_config,
                    pre_spawn_marker,
                    active_worktree,
                    conversation,
                    locale: canonical_locale.to_owned(),
                    policy_revision: session_policy_revision,
                },
                shutdown_rx,
            )
            .await;
            return;
        }
        self.clear_background_tasks(&seat.seat_id).await;
        self.clear_seat_subagents(&seat.seat_id).await;
        let completed = self
            .teardown_and_finalize(
                &seat.seat_id,
                &op.op_id,
                current_state,
                target,
                active_turn_id.as_deref(),
                terminal_error_detail.as_deref(),
                &session,
                &fence,
                leased_worktree,
                mcp_config_path.as_deref(),
                world_skill_dir.as_deref(),
            )
            .await;
        if completed && matches!(op.target_thread, ThreadScope::Lead) {
            self.notify_coin_turn_completed(
                &seat.seat_id,
                active_turn_id.as_deref().unwrap_or(&op.op_id),
            );
        }
        if seat.harness == HarnessKind::ClaudeCode && active_turn_id.is_some() {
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
    }

    async fn update_live_task_list(
        &self,
        seat: &SeatInstance,
        task_list: acr_core::runtime::LiveTaskList,
    ) {
        if task_list.items.is_empty() {
            self.clear_live_task_list(&seat.seat_id, Some(&task_list.turn_id))
                .await;
            return;
        }
        {
            let mut snapshots = self.seats.write().await;
            let Some(runtime) = snapshots.get_mut(&seat.seat_id) else {
                return;
            };
            if runtime.active_task_list.as_ref().is_some_and(|current| {
                current.turn_id == task_list.turn_id
                    && current.source_label == task_list.source_label
                    && (current.items == task_list.items
                        || current.updated_at > task_list.updated_at)
            }) {
                return;
            }
            runtime.active_task_list = Some(task_list.clone());
        }
        let _ = self.events_tx.send(DaemonEvent::SeatTaskListUpdated {
            seat_id: seat.seat_id.clone(),
            task_list: Some(task_list.clone()),
        });
        use acr_core::runtime::TaskListItemStatus::*;
        let markdown = task_list
            .items
            .iter()
            .map(|item| {
                let check = if item.status == Completed { "x" } else { " " };
                // Older readers still see these marked lines as unchecked steps.
                let active = match item.status {
                    InProgress => "**(in progress)** ",
                    Failed => "**(failed)** ",
                    Pending | Completed => "",
                };
                let mut content = String::new();
                for ch in item.content.chars() {
                    if matches!(
                        ch,
                        '\\' | '<' | '>' | '`' | '*' | '_' | '[' | ']' | '!' | '~'
                    ) {
                        content.push('\\');
                    }
                    content.push(ch);
                }
                // Older builds marked a failed step with a bare ` (failed)` suffix, which readers
                // still honour on old posts. Escape a literal one so it stays part of the text.
                if content.ends_with(" (failed)") {
                    content.insert(content.len() - "(failed)".len(), '\\');
                }
                format!("- [{check}] {active}{content}")
            })
            .collect::<Vec<_>>()
            .join("\n");
        let id = format!("tasklist:{}:{}", seat.seat_id, task_list.turn_id);
        match self
            .store
            .upsert_native_projection(
                &seat.project_id,
                &seat.seat_id,
                &id,
                &task_list.updated_at.timestamp_micros().to_string(),
                &task_list.source_label,
                &markdown,
            )
            .await
        {
            Ok(()) => {
                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                    project_id: seat.project_id.clone(),
                });
            }
            Err(error) => {
                tracing::warn!(seat_id = %seat.seat_id, %error, "could not mirror live task list")
            }
        }
    }

    async fn clear_live_task_list(&self, seat_id: &str, turn_id: Option<&str>) {
        let mut snapshots = self.seats.write().await;
        if let Some(runtime) = snapshots.get_mut(seat_id) {
            if runtime
                .active_task_list
                .as_ref()
                .is_some_and(|list| Some(list.turn_id.as_str()) == turn_id)
            {
                runtime.active_task_list = None;
                let _ = self.events_tx.send(DaemonEvent::SeatTaskListUpdated {
                    seat_id: seat_id.to_owned(),
                    task_list: None,
                });
            }
        }
    }

    fn schedule_approval_deadline(self: &Arc<Self>, approval: &ApprovalRecord) {
        let Some(deadline) = approval.expires_at else {
            return;
        };
        let runtime = Arc::downgrade(self);
        let approval_id = approval.approval_id.clone();
        let seat_id = approval.seat_id.clone();
        let epoch = approval.daemon_epoch;
        tokio::spawn(async move {
            while let Ok(delay) = (deadline - Utc::now()).to_std() {
                if delay.is_zero() {
                    break;
                }
                tokio::time::sleep(delay.min(std::time::Duration::from_secs(3600))).await;
            }
            let Some(runtime) = runtime.upgrade() else {
                return;
            };
            if runtime
                .store
                .expire_due_approval(&approval_id, epoch)
                .await
                .is_ok_and(|expired| expired)
            {
                runtime.refresh_seat_pending_approvals(&seat_id).await;
                let _ = runtime.events_tx.send(DaemonEvent::ApprovalResolved {
                    approval_id,
                    seat_id,
                });
            }
        });
    }

    /// Persists a single fenced startup/ledger control event strictly before `deadline`, checking
    /// `Instant::now() >= deadline` right before every SQLite submission so expired work is never
    /// submitted (R13 P1 #3).
    async fn update_cli_catalog(
        &self,
        seat_id: &SeatId,
        trust: acr_core::domain::TrustProfile,
        cwd: &str,
        entries: Vec<acr_core::commands::CommandEntry>,
    ) {
        let Some(catalogs) = self.command_catalogs.read().await.clone() else {
            return;
        };
        let revision = {
            let mut guard = catalogs.write().await;
            let revision = guard.get(seat_id).map_or(1, |current| {
                current.visible.catalog_revision.saturating_add(1)
            });
            crate::state::filter_and_insert_command_catalog(
                &mut guard,
                CommandCatalog {
                    seat_id: seat_id.clone(),
                    catalog_revision: revision,
                    scope: None,
                    stale: false,
                    cached: false,
                    entries,
                    updated_at: Utc::now(),
                },
            );
            if let Some(current) = guard.get_mut(seat_id) {
                current.native_trust = Some(trust);
            }
            revision
        };
        if let (Some(catalog), Ok(trust)) = (
            catalogs
                .read()
                .await
                .get(seat_id)
                .map(|item| item.visible.clone()),
            serde_json::to_string(&trust),
        ) {
            if !cwd.is_empty() {
                let _ = self
                    .store
                    .save_seat_cli_catalog(&catalog, &trust, cwd)
                    .await;
            }
        }
        let _ = self.events_tx.send(DaemonEvent::CommandCatalogUpdated {
            daemon_epoch: self.store.daemon_epoch(),
            seat_id: seat_id.clone(),
            catalog_revision: revision,
        });
    }

    async fn persist_startup_ledger_event(
        &self,
        buffered: FencedDriverEvent,
        fence: &SessionFence,
        seat_id: &SeatId,
        trust_profile: acr_core::domain::TrustProfile,
        fallback_cwd: &str,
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
                if self
                    .store
                    .bind_harness_session_id_before_deadline(
                        &fence.connection_id,
                        &harness_session_id,
                        Some(deadline),
                    )
                    .await
                    .is_ok()
                {
                    let _ = self.store.clear_seat_fork_origin(&seat_id).await;
                }
                if tokio::time::Instant::now() >= deadline {
                    return;
                }
                self.resume_bindings.write().await.insert(
                    seat_id.clone(),
                    ResumeBinding {
                        claude_fork: None,
                        harness_session_id,
                        canonical_cwd,
                        trust_profile,
                        fork_session: false,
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
            DriverEvent::TurnModelReported {
                turn_id,
                actual_model,
            } => {
                let _ = self
                    .store
                    .record_turn_model(
                        fence,
                        &buffered.thread_scope,
                        &turn_id,
                        &actual_model,
                        Some(deadline),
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
                        Some(&fence.connection_id),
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
                if tokio::time::Instant::now() < deadline {
                    let cwd = self
                        .resume_bindings
                        .read()
                        .await
                        .get(seat_id)
                        .map(|b| b.canonical_cwd.clone())
                        .filter(|path| !path.is_empty())
                        .unwrap_or_else(|| fallback_cwd.to_owned());
                    self.update_cli_catalog(seat_id, trust_profile, &cwd, entries)
                        .await;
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
        trust_profile: acr_core::domain::TrustProfile,
        fallback_cwd: &str,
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
                trust_profile,
                fallback_cwd,
                deadline,
            ) => true,
        }
    }

    /// Drains startup/ledger control events from `channels.control` until `channels.startup_done`
    /// transitions to `true` under ONE absolute wall-clock deadline (1.5s) covering BOTH collection
    /// and deadline-first persistence, followed by a capped final `try_recv()` snapshot (`<= 256`)
    /// under that same deadline (R9/R10/R11/R13 P1 #3).
    async fn drain_startup_controls_bounded(
        &self,
        channels: &mut DriverEventChannels,
        fence: &SessionFence,
        seat_id: &SeatId,
        trust_profile: acr_core::domain::TrustProfile,
        fallback_cwd: &str,
    ) {
        const MAX_STARTUP_DRAIN_EVENTS: usize = 512;
        const MAX_FINAL_SWEEP_EVENTS: usize = 256;
        let limit = *self
            .startup_drain_limit
            .lock()
            .expect("startup drain limit");
        let deadline = tokio::time::Instant::now() + limit;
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
                        trust_profile,
                        fallback_cwd,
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
                                trust_profile,
                                fallback_cwd,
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
                    trust_profile,
                    fallback_cwd,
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
        error_detail: Option<&str>,
        session: &Arc<dyn DriverSession>,
        fence: &SessionFence,
        leased_worktree: bool,
        mcp_config_path: Option<&std::path::Path>,
        world_skill_dir: Option<&std::path::Path>,
    ) -> bool {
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

        let mut completed = false;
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
                        None,
                    )
                    .await;
                    self.notify_coin_turn_started(seat_id);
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
            } else if current_state == OperationState::Accepted
                && (target.is_terminal() || target == OperationState::Indeterminate)
            {
                completed = target == OperationState::Completed;
                let clean_error = error_detail
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| acr_core::sqlite::chat::bounded_chat_text(s, 512).0)
                    .filter(|s| !s.trim().is_empty());
                let (title, detail) = match target {
                    OperationState::Completed => ("Turn finished", "completed".to_owned()),
                    OperationState::Interrupted => ("Turn interrupted", "interrupted".to_owned()),
                    OperationState::Failed => (
                        "Turn failed",
                        clean_error.unwrap_or_else(|| "failed".to_owned()),
                    ),
                    OperationState::Indeterminate => (
                        "Turn stopped unexpectedly",
                        clean_error.unwrap_or_else(|| "indeterminate".to_owned()),
                    ),
                    _ => ("Turn finished", "completed".to_owned()),
                };
                record_and_broadcast_activity(
                    &self.store,
                    &self.events_tx,
                    ActivityKind::TurnCompleted,
                    None,
                    Some(seat_id),
                    title,
                    Some(detail),
                )
                .await;
            }
        }

        // An unknown outcome then no longer blocks the seat.
        if reap_verified_dead && lease_released_cleanly {
            let _ = self.store.mark_operation_process_ended(op_id).await;
        }

        if let Some(binding) = self.resume_bindings.read().await.get(seat_id) {
            crate::file_mentions::invalidate(std::path::Path::new(&binding.canonical_cwd));
        }
        // 5. Close harness session & remove temp MCP bootstrap config / world skill dir.
        let _ = self.store.close_harness_session(&fence.connection_id).await;
        cleanup_temp_mcp_config(mcp_config_path);
        cleanup_temp_world_skill_dir(world_skill_dir);

        // Only count as work ("Stay awake after work") and reset auto-wake timers when a turn
        // actually started (`Accepted`). Claim-time rejections / pre-send failures must not trigger
        // stay-awake or reset the wake schedule.
        if current_state == OperationState::Accepted {
            self.on_seat_turn_finished(seat_id, Utc::now()).await;
        } else {
            self.mark_scheduled_wake_dirty().await;
        }

        self.finalize_stopped_seat_axes(seat_id, fence.clone())
            .await;
        completed
    }

    async fn provision_seat_mcp_config(
        &self,
        seat_id: &SeatId,
        connection_id: &str,
        daemon_epoch: acr_core::ids::DaemonEpoch,
        conn_gen: acr_core::ids::ConnGen,
        fallback_policy_revision: acr_core::ids::PolicyRevision,
    ) -> (Option<PathBuf>, acr_core::ids::PolicyRevision) {
        let Some(acr_bin) = resolve_verified_acr_binary() else {
            tracing::warn!(
                seat_id = %seat_id,
                "verified native `acr` executable not found; skipping acr_world MCP config provisioning"
            );
            return (None, fallback_policy_revision);
        };
        match self
            .provision_seat_mcp_config_inner(
                seat_id,
                connection_id,
                daemon_epoch,
                conn_gen,
                &acr_bin,
            )
            .await
        {
            Some((path, pol_rev)) => (Some(path), pol_rev),
            None => (None, fallback_policy_revision),
        }
    }

    /// Provisions an owner-restricted per-session `acr_world` MCP config referencing a validated
    /// canonical absolute `acr` executable path.
    pub async fn provision_seat_mcp_config_with_binary(
        &self,
        seat_id: &SeatId,
        connection_id: &str,
        daemon_epoch: acr_core::ids::DaemonEpoch,
        conn_gen: acr_core::ids::ConnGen,
        acr_binary: &std::path::Path,
    ) -> Option<PathBuf> {
        let resolved = acr_drivers::discovery::validate_executable(acr_binary).ok()?;
        self.provision_seat_mcp_config_inner(
            seat_id,
            connection_id,
            daemon_epoch,
            conn_gen,
            &resolved.canonical_path,
        )
        .await
        .map(|(path, _)| path)
    }

    async fn provision_seat_mcp_config_inner(
        &self,
        seat_id: &SeatId,
        connection_id: &str,
        daemon_epoch: acr_core::ids::DaemonEpoch,
        conn_gen: acr_core::ids::ConnGen,
        verified_canon: &std::path::Path,
    ) -> Option<(PathBuf, acr_core::ids::PolicyRevision)> {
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
        let fallback_questions = self.store.get_seat(seat_id).await.is_ok_and(|seat| {
            seat.harness.asks_questions() != acr_core::domain::AsksQuestions::Native
        });
        let cfg_path = run_dir.join(format!("mcp-{}-{}.json", seat_id, conn_gen));
        let mut mcp_env = serde_json::json!({
            "ACR_SEAT_ID": seat_id,
            "ACR_CONNECTION_ID": connection_id,
            "ACR_MCP_BOOTSTRAP_NONCE": nonce.expose_secret(),
            "ACR_DAEMON_EPOCH": daemon_epoch.to_string(),
            "ACR_CONN_GEN": conn_gen.to_string(),
            "ACR_MCP_FALLBACK_QUESTIONS": if fallback_questions { "1" } else { "0" }
        });
        if let Some(data_dir_str) = run_dir.parent().and_then(|p| p.to_str()) {
            if let Some(obj) = mcp_env.as_object_mut() {
                obj.insert(
                    "ACR_DATA_DIR".to_string(),
                    serde_json::Value::String(data_dir_str.to_string()),
                );
            }
        }
        let payload = serde_json::json!({
            "mcpServers": {
                "acr_world": {
                    "command": bin_str,
                    "args": ["mcp", "serve", "--seat-id", seat_id],
                    "env": mcp_env
                }
            }
        });
        let json_bytes = serde_json::to_string_pretty(&payload).ok()?;
        let _ = acr_core::artifact_fs::ensure_owner_dir(&run_dir);
        if crate::state::write_atomic_owner_file(&cfg_path, &json_bytes).is_ok() {
            Some((cfg_path, pol_rev))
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
        prompt_text: &str,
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
        let prompt_path = skill_dir.join("world_prompt.txt");
        if crate::state::write_atomic_owner_file(&prompt_path, prompt_text).is_ok() {
            Some(skill_dir)
        } else {
            let _ = std::fs::remove_dir_all(&skill_dir);
            None
        }
    }

    /// Looks for the parts an installation needs, once per start.
    pub fn health_problems(&self) -> Vec<HealthProblem> {
        self.health_problems
            .get_or_init(|| {
                let problems = health_problems_for(resolve_verified_acr_binary().as_deref());
                if !problems.is_empty() {
                    tracing::warn!("this installation has problems: {problems:?}");
                }
                problems
            })
            .clone()
    }

    /// Remembers the persona revision after a completed turn.
    async fn record_persona_delivery(
        &self,
        seat_id: &str,
        conversation: Option<&str>,
        delivery: Option<acr_core::sqlite::PersonaDelivery>,
    ) {
        let (Some(conversation), Some(wanted)) = (conversation, delivery) else {
            return;
        };
        if let Err(err) = self
            .store
            .record_persona_delivery(seat_id, conversation, wanted)
            .await
        {
            tracing::warn!("persona delivery was not recorded: {err}");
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
        let peer_access = Some(self.peer_read_access.clone());
        let mut overrides = Vec::new();
        for harness in crate::harness_health::HARNESSES {
            if let Some(path) = self.store.harness_executable(harness).await? {
                overrides.push(acr_drivers::builtin_driver_with_peer_access(
                    harness,
                    Some(path.into()),
                    peer_access.clone(),
                ));
            }
        }
        let mut reg = self.drivers.write().await;
        acr_drivers::register_builtin_drivers_with_peer_access(&mut reg, peer_access)?;
        for driver in overrides {
            reg.replace(driver);
        }
        Ok(())
    }

    pub(crate) async fn replace_harness_driver(&self, harness: HarnessKind, path: Option<String>) {
        self.drivers.write().await.replace(
            acr_drivers::builtin_driver_with_peer_access(
                harness,
                path.map(Into::into),
                Some(self.peer_read_access.clone()),
            ),
        );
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

    pub(crate) async fn seat_briefing(
        &self,
        seat_id: &str,
    ) -> CoreResult<acr_core::briefing::SeatBriefing> {
        use crate::briefing;
        use acr_core::domain::{ApprovalMode, SeatLifecycleState};
        use acr_core::sqlite::SeatWorkspaceLookup;

        let seat = self.store.get_seat(&seat_id.to_owned()).await?;
        if seat.lifecycle_state == SeatLifecycleState::Retired {
            return Err(CoreError::rejected(
                RejectionCode::SeatNotFound,
                "seat is retired",
            ));
        }
        let project = self.store.get_project(&seat.project_id).await?;
        let current = self.live_sessions.read().await.get(seat_id).map(|handle| {
            (
                handle.briefing.clone(),
                Arc::clone(&handle.session),
                handle.isolate_project_config,
            )
        });
        let current = if let Some((mut snapshot, session, isolate_project_config)) = current {
            let review = briefing::inventory(snapshot.working_folder.as_deref()).await;
            snapshot.project_instruction_files = briefing::instruction_files(
                seat.harness,
                snapshot.trust_profile,
                review.as_ref(),
                isolate_project_config,
            );
            if snapshot.actual_model.is_none() {
                snapshot.actual_model = session.reported_model().await;
            }
            snapshot.actual_effort = session.reported_effort();
            Some(snapshot)
        } else {
            None
        };
        let mut blocked_code = None;
        let worktree = match self.store.lookup_seat_workspace(seat_id).await? {
            SeatWorkspaceLookup::ActiveWorktree(path) => self
                .store
                .seat_managed_worktree(seat_id, &path)
                .await?
                .filter(|worktree| Some(&worktree.repo_path) == project.repo_path.as_ref()),
            SeatWorkspaceLookup::InactiveWorktree { .. } => {
                blocked_code = Some(RejectionCode::Conflict);
                None
            }
            SeatWorkspaceLookup::NoBinding => None,
        };
        let cwd = if worktree.is_some() || blocked_code.is_some() {
            worktree.as_ref().map(|tree| tree.worktree_path.clone())
        } else {
            match project.repo_path.as_ref() {
                Some(path) => Some(path.clone()),
                None => Some(
                    self.worktrees
                        .app_folder_path(&project.id)?
                        .to_string_lossy()
                        .into_owned(),
                ),
            }
        };
        let review = briefing::inventory(cwd.as_deref()).await;
        let trust_profile = launch_trust(seat.trust_profile, project.repo_trust_hash.as_deref());
        let mut resume = None;
        if blocked_code.is_none() && seat.trust_profile == trust_profile {
            if let Some((session_id, prior_cwd, prior_profile)) =
                self.store.load_latest_resume_tuple(&seat.seat_id).await?
            {
                if Some(prior_cwd.as_str()) == cwd.as_deref() && prior_profile == trust_profile {
                    resume = Some(ResumeBinding {
                        claude_fork: None,
                        harness_session_id: session_id,
                        canonical_cwd: prior_cwd,
                        trust_profile: prior_profile,
                        fork_session: false,
                    });
                }
            } else if let Some(fork) = self.store.load_seat_fork_origin(&seat.seat_id).await? {
                if fork.trust_profile == trust_profile {
                    resume = Some(forks::binding(fork, cwd.as_deref().unwrap_or_default()));
                }
            }
        }
        let locale = self.store.load_guild_settings().await?.locale;
        let persona = self.store.seat_persona(seat_id).await?;
        let section = persona
            .as_ref()
            .and_then(|record| record.persona.as_ref())
            .and_then(|persona| {
                acr_core::persona::render_section(persona, seat.autonomy_mode, &locale)
            });
        let prompt = briefing::world_prompt(
            &locale,
            project.collaboration_mode,
            seat.autonomy_mode,
            section.as_deref(),
            cwd.as_deref(),
            worktree
                .as_ref()
                .map(|tree| (tree.branch_ref.as_str(), tree.base_oid.as_str())),
        );
        let can_provision = self.ipc_bootstrap.read().await.is_some();
        let with_tools = can_provision
            && seat.harness != HarnessKind::Byok
            && tokio::task::spawn_blocking(resolve_verified_acr_binary)
                .await
                .ok()
                .flatten()
                .is_some();
        let request = DriverLaunchRequest {
            connection_id: String::new(),
            seat_id: seat.seat_id.clone(),
            harness: seat.harness,
            daemon_epoch: self.store.daemon_epoch(),
            conn_gen: 0,
            canonical_cwd: cwd.unwrap_or_default(),
            model_slug: seat.model_slug.clone(),
            effort: seat.effort.clone(),
            approval_mode: if seat.trust_profile == trust_profile {
                seat.approval_mode
            } else {
                ApprovalMode::Manual
            },
            autonomy_mode: seat.autonomy_mode,
            collaboration_mode: project.collaboration_mode,
            trust_profile,
            resume_binding: resume,
            mcp_config_path: with_tools.then(|| "[generated]".into()),
            world_skill_dir: can_provision.then(|| "[generated]".into()),
            port_base: 0,
            env_allowlist: BTreeMap::new(),
        };
        let files = briefing::instruction_files(
            request.harness,
            request.trust_profile,
            review.as_ref(),
            false,
        );
        let mut next_launch =
            briefing::snapshot(&request, section.as_deref(), Some(&prompt), files);
        next_launch.blocked_code = blocked_code;
        next_launch.tools = briefing::world_tools(&request, with_tools);
        let driver = self.drivers.read().await.get(seat.harness);
        if let Some(driver) = driver {
            next_launch.launch =
                tokio::task::spawn_blocking(move || driver.preview_launch(&request))
                    .await
                    .unwrap_or_default();
        }
        Ok(acr_core::briefing::SeatBriefing {
            seat_id: seat.seat_id,
            current,
            next_launch,
        })
    }

    pub(crate) async fn read_native_turn(
        &self,
        session: &acr_core::sqlite::transcript::RecordedTurn,
    ) -> Option<acr_core::transcript::TurnTranscript> {
        let (Some(harness), Some(session_id), Some(turn_id)) = (
            session.harness,
            session.session_id.as_deref(),
            session.turn_id.as_deref(),
        ) else {
            return None;
        };
        if !session.lead || !acr_core::transcript::is_native_session_uuid(session_id) {
            return None;
        }
        // ACP session/load can start tools during replay. No installed adapter proves read-only replay.
        if !matches!(harness, HarnessKind::Codex | HarnessKind::ClaudeCode) {
            return None;
        }
        let driver = self.drivers.read().await.get(harness)?;
        driver.read_native_transcript(session_id, turn_id).await
    }

    pub(crate) async fn read_native_provider_usage(
        &self,
        harness: HarnessKind,
    ) -> acr_core::history::ProviderUsage {
        use acr_core::harness_health::HarnessAuth;
        let driver = self.drivers.read().await.get(harness);
        let Some(driver) = driver else {
            return acr_core::history::ProviderUsage::empty(
                harness,
                Some("DRIVER_UNAVAILABLE".into()),
            );
        };
        if matches!(harness, HarnessKind::Acp | HarnessKind::Grok) {
            // Never invoke poll-based ACP usage probes unless auth is confirmed SignedIn.
            let cached_auth = self
                .provider_smart_health
                .read()
                .await
                .get(&harness)
                .map(|health| health.auth);
            match cached_auth {
                Some(HarnessAuth::SignedOut) => {
                    return acr_core::history::ProviderUsage::empty(
                        harness,
                        Some("HARNESS_SIGNED_OUT".into()),
                    );
                }
                None | Some(HarnessAuth::Unknown) => {
                    // `probe_health` verifies `session/new` first and only reads usage when signed in.
                    let probed = driver.probe_health().await;
                    self.update_inbox_readiness(&probed).await;
                    if probed.auth == HarnessAuth::SignedOut {
                        return acr_core::history::ProviderUsage::empty(
                            harness,
                            Some("HARNESS_SIGNED_OUT".into()),
                        );
                    }
                    if probed.quota.is_empty() {
                        return acr_core::history::ProviderUsage::empty(
                            harness,
                            Some("PROVIDER_USAGE_UNAVAILABLE".into()),
                        );
                    }
                    let mut usage = acr_core::history::ProviderUsage::empty(harness, None);
                    usage.read_at = probed.checked_at;
                    usage.windows = probed
                        .quota
                        .iter()
                        .map(|window| acr_core::history::ProviderUsageWindow {
                            bucket: window.label.clone(),
                            utilization: window
                                .used_percent
                                .map(|used| (used / 100.0).clamp(0.0, 1.0)),
                            resets_at: window.resets_at,
                            window_minutes: window.window_minutes,
                            confidence: acr_core::ledgers::QuotaConfidence::Authoritative,
                        })
                        .collect();
                    return usage;
                }
                Some(HarnessAuth::SignedIn) => {}
            }
        }
        driver.read_provider_usage().await
    }

    pub(crate) async fn probe_harness_health(
        &self,
    ) -> Vec<acr_core::harness_health::HarnessHealth> {
        use crate::harness_health::{auth_after_probe, local_auth_key, probe_drivers, HARNESSES};
        let drivers = {
            let registry = self.drivers.read().await;
            HARNESSES.map(|harness| registry.get(harness))
        };
        let health = probe_drivers(drivers).await;
        let seats = self.store.list_seats().await.unwrap_or_default();
        for item in &health {
            self.update_inbox_readiness(item).await;
            if !item.quota.is_empty() {
                let mut usage = acr_core::history::ProviderUsage::empty(item.harness, None);
                usage.read_at = item.checked_at;
                usage.windows = item
                    .quota
                    .iter()
                    .map(|window| acr_core::history::ProviderUsageWindow {
                        bucket: canonical_probe_quota_bucket(item.harness, window),
                        utilization: window
                            .used_percent
                            .map(|used| (used / 100.0).clamp(0.0, 1.0)),
                        resets_at: window.resets_at,
                        window_minutes: window.window_minutes,
                        confidence: acr_core::ledgers::QuotaConfidence::Authoritative,
                    })
                    .collect();
                if crate::history::record_provider_usage_windows(
                    &self.store,
                    &self.events_tx,
                    item.harness,
                    &usage,
                )
                .await
                .unwrap_or(false)
                    && matches!(item.harness, HarnessKind::Acp | HarnessKind::Grok)
                {
                    if let Ok(mut gates) = self.poll_quota_refresh.lock() {
                        let gate = gates.entry(item.harness).or_default();
                        gate.last_attempt = Some(std::time::Instant::now());
                        gate.consecutive_failures = 0;
                    }
                }
            }
            let key = (
                "local_cli".to_owned(),
                local_auth_key(item.harness).to_owned(),
            );
            let account = {
                let mut accounts = self.account_auth.write().await;
                let current = accounts.entry(key).or_default();
                if let Some(next) = auth_after_probe(current, item, None) {
                    *current = next;
                }
                current.clone()
            };
            for seat in seats.iter().filter(|seat| seat.harness == item.harness) {
                let current = self.seat_auth_state(&seat.seat_id).await;
                // A seat with no state of its own takes what is known about the CLI account.
                let next = auth_after_probe(&current, item, item.quota_model(&seat.model_slug))
                    .or_else(|| {
                        (current == AuthState::Unknown && account != AuthState::Unknown)
                            .then(|| account.clone())
                    });
                if let Some(next) = next {
                    self.reflect_auth_state(&seat.seat_id, &next).await;
                }
            }
        }
        health
    }

    pub(super) async fn apply_auth_state_event(
        &self,
        seat: &SeatInstance,
        session: &Arc<dyn DriverSession>,
        provider: String,
        account_id: String,
        auth_state: AuthState,
    ) {
        if matches!(auth_state, AuthState::Expired { .. }) {
            self.record_cli_sign_out(seat).await;
        }
        if let AuthState::RateLimited { bucket, .. } | AuthState::QuotaExhausted { bucket, .. } =
            &auth_state
        {
            let active_model = session.reported_model().await;
            if !acr_core::harness_health::quota_bucket_applies(
                bucket,
                active_model.as_deref().or(Some(&seat.model_slug)),
            ) {
                return;
            }
        }
        self.set_account_auth_state(provider, account_id, auth_state.clone())
            .await;
        self.reflect_auth_state(&seat.seat_id, &auth_state).await;
        self.notify_dispatch();
    }

    pub(super) async fn apply_account_quota_event(
        &self,
        quota: acr_core::ledgers::AccountQuotaRecord,
    ) {
        if self.store.upsert_account_quota(&quota).await.is_ok() {
            let _ = self.events_tx.send(DaemonEvent::LedgerUpdated {
                ledger: "account_quotas".to_string(),
            });
        }
    }

    async fn reflect_auth_state(&self, seat_id: &str, auth: &AuthState) {
        let changed = {
            let mut snapshots = self.seats.write().await;
            snapshots.get_mut(seat_id).and_then(|snapshot| {
                if snapshot.auth_state != *auth {
                    snapshot.auth_state = auth.clone();
                    snapshot.updated_at = Utc::now();
                    Some(snapshot.derived_animation)
                } else {
                    None
                }
            })
        };
        if let Some(derived_animation) = changed {
            let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
                seat_id: seat_id.to_owned(),
                derived_animation,
            });
            self.refresh_prompt_queue(seat_id).await;
            if !quota_holds(auth) {
                self.notify_dispatch();
            }
        }
    }

    async fn seat_auth_state(&self, seat_id: &str) -> AuthState {
        self.seats
            .read()
            .await
            .get(seat_id)
            .map(|snapshot| snapshot.auth_state.clone())
            .unwrap_or_default()
    }

    /// Schedules at most one background poll-based quota refresh (`agy usage --json` or
    /// `grok` `_x.ai/billing`) per cooldown window per harness so rapid turns never trigger
    /// request bursts while keeping the quota ledger up to date.
    async fn schedule_poll_quota_refresh(&self, harness: HarnessKind) {
        if self
            .provider_smart_health
            .read()
            .await
            .get(&harness)
            .is_some_and(|health| health.auth == acr_core::harness_health::HarnessAuth::SignedOut)
        {
            return;
        }
        let now = std::time::Instant::now();
        {
            let Ok(mut gates) = self.poll_quota_refresh.lock() else {
                return;
            };
            let gate = gates.entry(harness).or_default();
            if gate.in_flight {
                return;
            }
            if let Some(last) = gate.last_attempt {
                if now.saturating_duration_since(last)
                    < poll_quota_cooldown(gate.consecutive_failures)
                {
                    return;
                }
            }
            gate.in_flight = true;
            gate.last_attempt = Some(now);
        }

        let driver = self.drivers.read().await.get(harness);
        let Some(driver) = driver else {
            if let Ok(mut gates) = self.poll_quota_refresh.lock() {
                if let Some(gate) = gates.get_mut(&harness) {
                    gate.in_flight = false;
                }
            }
            return;
        };

        let store = self.store.clone();
        let events_tx = self.events_tx.clone();
        let gates = Arc::clone(&self.poll_quota_refresh);
        tokio::spawn(async move {
            let snapshot = driver.read_provider_usage().await;
            let wrote_any = crate::history::record_provider_usage_windows(
                &store,
                &events_tx,
                harness,
                &snapshot,
            )
            .await
            .unwrap_or(false);
            if let Ok(mut map) = gates.lock() {
                let state = map.entry(harness).or_default();
                state.in_flight = false;
                state.last_attempt = Some(std::time::Instant::now());
                if wrote_any {
                    state.consecutive_failures = 0;
                } else {
                    state.consecutive_failures = state.consecutive_failures.saturating_add(1);
                }
            }
        });
    }

    /// A finished turn proves the CLI is signed in, also when the next probe cannot tell. It clears
    /// the sign-out on this CLI's account and on each of its seats, and no other state.
    async fn record_cli_turn_completed(&self, seat: &SeatInstance) {
        if matches!(seat.harness, HarnessKind::Acp | HarnessKind::Grok) {
            self.schedule_poll_quota_refresh(seat.harness).await;
        }
        self.inbox_launch_retry.lock().await.remove(&seat.seat_id);
        if let Some(probe) = self.inbox_readiness.lock().await.get_mut(&seat.harness) {
            probe.turn_succeeded();
        }
        use crate::harness_health::{is_signed_out, local_auth_key};
        let now = Utc::now();
        if matches!(
            self.seat_auth_state(&seat.seat_id).await,
            AuthState::Unknown
                | AuthState::RateLimited { reset_at: None, .. }
                | AuthState::QuotaExhausted { reset_at: None, .. }
        ) || matches!(
            self.seat_auth_state(&seat.seat_id).await,
            AuthState::RateLimited {
                reset_at: Some(at),
                ..
            } | AuthState::QuotaExhausted {
                reset_at: Some(at),
                ..
            } if at <= now
        ) {
            self.reflect_auth_state(&seat.seat_id, &AuthState::Ok).await;
        }
        {
            let mut accounts = self.account_auth.write().await;
            let key = (
                "local_cli".to_owned(),
                local_auth_key(seat.harness).to_owned(),
            );
            match accounts.get_mut(&key) {
                Some(state) if is_signed_out(state) => *state = AuthState::Ok,
                _ if !is_signed_out(&self.seat_auth_state(&seat.seat_id).await) => return,
                _ => {}
            }
        }
        let seats = self.store.list_seats().await.unwrap_or_default();
        for other in seats.iter().filter(|other| other.harness == seat.harness) {
            if is_signed_out(&self.seat_auth_state(&other.seat_id).await) {
                self.reflect_auth_state(&other.seat_id, &AuthState::Ok)
                    .await;
            }
        }
    }

    async fn record_cli_sign_out(&self, seat: &SeatInstance) {
        let auth = crate::harness_health::signed_out_state();
        self.set_account_auth_state(
            "local_cli".into(),
            crate::harness_health::local_auth_key(seat.harness).into(),
            auth.clone(),
        )
        .await;
        self.reflect_auth_state(&seat.seat_id, &auth).await;
    }

    pub async fn list_driver_manifests(&self) -> Vec<acr_drivers::DriverManifest> {
        self.drivers.read().await.list_manifests()
    }

    async fn resumable_session_id_for_seat(
        &self,
        seat: &SeatInstance,
        project: &acr_core::domain::ProjectPod,
    ) -> Option<String> {
        use acr_core::sqlite::SeatWorkspaceLookup;
        let trust_profile = launch_trust(seat.trust_profile, project.repo_trust_hash.as_deref());
        if seat.trust_profile != trust_profile {
            return None;
        }
        let cwd = match self.store.lookup_seat_workspace(&seat.seat_id).await.ok()? {
            SeatWorkspaceLookup::ActiveWorktree(path) => self
                .store
                .seat_managed_worktree(&seat.seat_id, &path)
                .await
                .ok()?
                .filter(|worktree| {
                    project.repo_path.as_deref().is_some_and(|repo| {
                        worktree.repo_path == repo
                            || acr_core::sqlite::world::repo_paths_equal(
                                std::path::Path::new(&worktree.repo_path),
                                std::path::Path::new(repo),
                            )
                    })
                })
                .map(|tree| tree.worktree_path),
            SeatWorkspaceLookup::InactiveWorktree { .. } => return None,
            SeatWorkspaceLookup::NoBinding => match project.repo_path.as_ref() {
                Some(path) => Some(path.clone()),
                None => self
                    .worktrees
                    .app_folder_path(&project.id)
                    .ok()
                    .map(|p| p.to_string_lossy().into_owned()),
            },
        }?;
        let (session_id, prior_cwd, prior_profile) = self
            .store
            .load_latest_resume_tuple(&seat.seat_id)
            .await
            .ok()??;
        let cwd_matches = prior_cwd == cwd
            || acr_core::sqlite::world::repo_paths_equal(
                std::path::Path::new(&prior_cwd),
                std::path::Path::new(&cwd),
            );
        (cwd_matches && prior_profile == trust_profile).then_some(session_id)
    }

    /// Hydrates initial 5-axis runtime snapshots for all active seats from SQLite.
    pub async fn hydrate_from_store(&self) -> CoreResult<()> {
        let seats = self.store.list_seats().await?;
        let projects: HashMap<acr_core::ids::ProjectId, acr_core::domain::ProjectPod> = self
            .store
            .list_projects()
            .await?
            .into_iter()
            .map(|project| (project.id.clone(), project))
            .collect();
        let pending = self.store.list_pending_approvals(None).await?;
        let indeterminate = self.store.list_indeterminate_operations().await?;
        let recovery_notice = self.crash_recovery_notice(None).await;
        let stay_awake_minutes = self
            .store
            .load_guild_settings()
            .await
            .map(|settings| settings.stay_awake_minutes)
            .unwrap_or(Some(acr_core::settings::DEFAULT_STAY_AWAKE_MINUTES));
        *self.stay_awake_minutes.write().await = stay_awake_minutes;
        let epoch = self.store.daemon_epoch();
        let now = Utc::now();

        let mut resumable_sessions: HashMap<SeatId, String> = HashMap::new();
        for seat in &seats {
            if seat.lifecycle_state == acr_core::domain::SeatLifecycleState::Retired {
                continue;
            }
            if let Some(project) = projects.get(&seat.project_id) {
                if let Some(sid) = self.resumable_session_id_for_seat(seat, project).await {
                    resumable_sessions.insert(seat.seat_id.clone(), sid);
                }
            }
        }

        let mut asleep_map = self.seat_user_asleep.write().await;
        let mut map = self.seats.write().await;
        for seat in seats {
            if seat.lifecycle_state == acr_core::domain::SeatLifecycleState::Retired {
                continue;
            }
            asleep_map.insert(seat.seat_id.clone(), seat.user_asleep);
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
            let stay_awake = !seat.user_paused && !seat.user_asleep && stay_awake_minutes.is_none();
            let derived = SeatRuntimeSnapshot::compute_derived_animation_with_stay_awake(
                TransportState::Stopped,
                active_op.as_ref(),
                &seat_approvals,
                stay_awake,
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
                        harness_session_id: resumable_sessions.remove(&seat.seat_id),
                    },
                    user_paused: seat.user_paused,
                    prompt_options: None,
                    rewind: None,
                    model_change: acr_core::runtime::ModelChange::NextTurn,
                    active_task_list: None,
                    background_tasks: Vec::new(),
                    active_operation: active_op,
                    active_autonomous_turn_id: None,
                    pending_approvals: seat_approvals,
                    writer_lease: None,
                    auth_state: AuthState::Unknown,
                    subagents: Vec::new(),
                    derived_animation: derived,
                    updated_at: now,
                    workspace: None,
                    next_scheduled_wake_at: None,
                },
            );
        }
        drop(map);
        drop(asleep_map);
        self.recompute_all_scheduled_wakes(true).await;
        self.refresh_peer_read_access().await;
        Ok(())
    }

    pub(crate) async fn smart_approval_for_seat(
        &self,
        seat: &SeatInstance,
    ) -> acr_core::approval_modes::SmartApproval {
        let seats = self.seat_smart_availability.read().await;
        let providers = self.provider_smart_health.read().await;
        Self::resolve_smart_approval(&seats, &providers, seat)
    }

    pub(crate) async fn smart_approval_resolver(
        &self,
    ) -> impl Fn(&SeatInstance) -> acr_core::approval_modes::SmartApproval + use<> {
        let seats = self.seat_smart_availability.read().await.clone();
        let providers = self.provider_smart_health.read().await.clone();
        move |seat| Self::resolve_smart_approval(&seats, &providers, seat)
    }

    fn resolve_smart_approval(
        seats: &HashMap<SeatId, (String, acr_core::approval_modes::SmartApproval)>,
        providers: &HashMap<HarnessKind, acr_core::harness_health::HarnessHealth>,
        seat: &SeatInstance,
    ) -> acr_core::approval_modes::SmartApproval {
        if let Some((_, smart)) = seats
            .get(&seat.seat_id)
            .filter(|(model, _)| model == &seat.model_slug)
        {
            return *smart;
        }
        providers
            .get(&seat.harness)
            .map_or(Default::default(), |health| {
                health
                    .models
                    .iter()
                    .find(|model| model.id == seat.model_slug)
                    .and_then(|model| model.smart_approval)
                    .unwrap_or(health.smart_approval)
            })
    }

    async fn record_launch_notices(
        &self,
        seat: &SeatInstance,
        fence: &SessionFence,
        briefing: &mut acr_core::briefing::SeatBriefingSnapshot,
        settings: Option<acr_core::domain::ProjectSettings>,
    ) {
        use crate::events::{SeatNoticeCode as Code, SeatNoticeDetail as Detail};
        use acr_core::domain::ApprovalMode;
        let smart = briefing.launch.smart_approval;
        self.seat_smart_availability
            .write()
            .await
            .insert(seat.seat_id.clone(), (seat.model_slug.clone(), smart));
        let native = fence
            .harness_session_id
            .as_deref()
            .unwrap_or(&fence.connection_id);
        if briefing.approval_mode == ApprovalMode::Smart && !smart.available {
            briefing.approval_mode = ApprovalMode::AutoWorkspace;
            let reason = serde_json::to_value(smart.reason)
                .ok()
                .and_then(|value| value.as_str().map(str::to_owned))
                .unwrap_or_else(|| "not_offered".into());
            self.seat_notice(
                seat,
                Code::SmartUnavailable,
                native,
                BTreeMap::from([("reason".into(), Detail::Text(reason))]),
            )
            .await;
        }
        if let Some(settings) = settings {
            let key = settings.current_hash.as_deref().unwrap_or("unreadable");
            self.seat_notice(
                seat,
                Code::ProjectSettingsChanged,
                key,
                BTreeMap::from([("files".into(), Detail::Files(settings.files))]),
            )
            .await;
        }
        if briefing.launch.codex_sandbox_downgraded {
            self.seat_notice(seat, Code::CodexReadOnlySandbox, native, BTreeMap::new())
                .await;
        }
    }

    async fn seat_notice(
        &self,
        seat: &SeatInstance,
        code: crate::events::SeatNoticeCode,
        key: &str,
        details: BTreeMap<String, crate::events::SeatNoticeDetail>,
    ) {
        let receipt = serde_json::json!([
            code.wire(),
            seat.project_id,
            if matches!(code, crate::events::SeatNoticeCode::ProjectSettingsChanged) {
                ""
            } else {
                &seat.seat_id
            },
            key
        ])
        .to_string();
        match self
            .store
            .append_seat_notice_once(&seat.project_id, &seat.seat_id, code.wire(), &receipt)
            .await
        {
            Ok(Some(entry)) => {
                let daemon_epoch = self.store.daemon_epoch();
                let _ = self.events_tx.send(DaemonEvent::SeatNotice {
                    daemon_epoch,
                    seat_id: seat.seat_id.clone(),
                    project_id: seat.project_id.clone(),
                    code,
                    details,
                });
                let _ = self.events_tx.send(DaemonEvent::ActivityLogged {
                    daemon_epoch: Some(daemon_epoch),
                    entry,
                });
            }
            Ok(None) => {}
            Err(error) => tracing::warn!(%error, "could not persist seat notice"),
        }
    }

    fn seat_prompt_options(
        seat: &SeatInstance,
        session: Option<&LiveSessionHandle>,
        health: Option<&acr_core::harness_health::HarnessHealth>,
    ) -> acr_core::runtime::PromptOptions {
        let attachments = session
            .and_then(|live| live.session.prompt_attachment_support())
            .unwrap_or_else(|| {
                crate::prompt_attachments::provider_attachment_support(
                    health,
                    seat.harness,
                    &seat.model_slug,
                )
            });
        acr_core::runtime::PromptOptions {
            steer: session
                .map(|live| live.session.prompt_steer_options())
                .unwrap_or_default(),
            attachments: Some(attachments),
        }
    }

    pub async fn all_snapshots(&self) -> Vec<SeatRuntimeSnapshot> {
        let mut snapshots: Vec<_> = self.seats.read().await.values().cloned().collect();
        let seats: HashMap<_, _> = self
            .store
            .list_seats()
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|seat| (seat.seat_id.clone(), seat))
            .collect();
        let sessions = self.live_sessions.read().await;
        let health = self.provider_smart_health.read().await;
        for snapshot in &mut snapshots {
            snapshot.prompt_options = seats.get(&snapshot.seat_id).map(|seat| {
                Self::seat_prompt_options(
                    seat,
                    sessions.get(&snapshot.seat_id),
                    health.get(&seat.harness),
                )
            });
        }
        snapshots
    }

    pub async fn get_snapshot(&self, seat_id: &str) -> Option<SeatRuntimeSnapshot> {
        let mut snapshot = self.seats.read().await.get(seat_id).cloned()?;
        if let Ok(seat) = self.store.get_seat(seat_id).await {
            let sessions = self.live_sessions.read().await;
            let health = self.provider_smart_health.read().await;
            snapshot.prompt_options = Some(Self::seat_prompt_options(
                &seat,
                sessions.get(seat_id),
                health.get(&seat.harness),
            ));
        }
        Some(snapshot)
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
        let now = Utc::now();
        let existing_paused = self
            .seats
            .read()
            .await
            .get(seat_id)
            .is_some_and(|s| s.user_paused);
        let user_asleep = self
            .seat_user_asleep
            .read()
            .await
            .get(seat_id)
            .copied()
            .unwrap_or(false);
        let stay_awake = self
            .is_stay_awake_active(seat_id, existing_paused, user_asleep, now)
            .await;
        let mut map = self.seats.write().await;
        let epoch = self.store.daemon_epoch();
        let derived = SeatRuntimeSnapshot::compute_derived_animation_with_stay_awake(
            transport,
            active_operation.as_ref(),
            &pending_approvals,
            stay_awake,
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
                prompt_options: None,
                rewind: None,
                model_change: acr_core::runtime::ModelChange::NextTurn,
                active_task_list: None,
                background_tasks: Vec::new(),
                active_operation: None,
                active_autonomous_turn_id: None,
                pending_approvals: Vec::new(),
                writer_lease: None,
                auth_state: AuthState::Ok,
                subagents: Vec::new(),
                derived_animation: derived,
                updated_at: Utc::now(),
                workspace: None,
                next_scheduled_wake_at: None,
            });
        entry.transport = transport;
        entry.binding = binding;
        if let Some(f) = live_fence {
            entry.fence = f;
        }
        entry.active_operation = active_operation;
        if entry.active_operation.is_some()
            || transport != TransportState::Connected
            || binding != SessionBindingState::Bound
        {
            entry.active_autonomous_turn_id = None;
        }
        entry.pending_approvals = pending_approvals;
        entry.writer_lease = writer_lease;
        if matches!(transport, TransportState::Stopped | TransportState::Faulted) {
            entry.subagents.clear();
        } else if !subagents.is_empty() {
            entry.subagents = subagents;
        }
        for subagent in &mut entry.subagents {
            subagent.pending_approval_count = pinned::pending_approval_count_for_child(
                &entry.pending_approvals,
                &subagent.child_id,
            );
        }
        let effective_derived = if entry.active_operation.is_none()
            && entry.active_autonomous_turn_id.is_some()
            && entry.pending_approvals.is_empty()
            && transport == TransportState::Connected
            && binding == SessionBindingState::Bound
        {
            DerivedAnimationState::RunningTurn
        } else {
            derived
        };
        entry.derived_animation = effective_derived;
        entry.updated_at = Utc::now();

        let _ = self.events_tx.send(DaemonEvent::SeatRuntimeUpdated {
            seat_id: seat_id.to_string(),
            derived_animation: effective_derived,
        });
    }

    /// Finalizes a seat into `Stopped / Unbound` after either normal turn teardown or parked
    /// pinned-session teardown. Checks and consumes `invalidated_resume_connections` strictly
    /// inside `self.seats.write()` so revocation and natural teardown serialize without a window,
    /// clears `harness_session_id` only when invalidated, preserves normal sleep, and never
    /// clobbers a newer connection.
    pub(super) async fn finalize_stopped_seat_axes(&self, seat_id: &str, fence: SessionFence) {
        self.finalize_stopped_seat_axes_inner(seat_id, fence, None)
            .await;
    }

    async fn finalize_stopped_seat_axes_inner(
        &self,
        seat_id: &str,
        mut fence: SessionFence,
        pause_before_commit: Option<(
            tokio::sync::oneshot::Sender<()>,
            tokio::sync::oneshot::Receiver<()>,
        )>,
    ) {
        let now = Utc::now();
        let existing_paused = self
            .seats
            .read()
            .await
            .get(seat_id)
            .is_some_and(|s| s.user_paused);
        let user_asleep = self
            .seat_user_asleep
            .read()
            .await
            .get(seat_id)
            .copied()
            .unwrap_or(false);
        let stay_awake = self
            .is_stay_awake_active(seat_id, existing_paused, user_asleep, now)
            .await;
        let derived = SeatRuntimeSnapshot::compute_derived_animation_with_stay_awake(
            TransportState::Stopped,
            None,
            &[],
            stay_awake,
        );

        if let Some((ready_tx, resume_rx)) = pause_before_commit {
            let _ = ready_tx.send(());
            let _ = resume_rx.await;
        }

        let old_sid_if_invalidated = {
            // Strict lock order: `self.seats.write()` -> `invalidated_resume_connections.lock()`.
            let mut map = self.seats.write().await;
            let mut invalid = self
                .invalidated_resume_connections
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = map.get(seat_id) {
                let superseded_by_newer = existing.fence.connection_id != fence.connection_id
                    && (existing.fence.conn_gen > fence.conn_gen
                        || existing.transport != TransportState::Stopped);
                if superseded_by_newer {
                    invalid.remove(&fence.connection_id);
                    return;
                }
            }
            let invalidated = invalid.remove(&fence.connection_id).is_some();
            drop(invalid);
            let old_sid = if invalidated {
                fence.harness_session_id.take()
            } else {
                None
            };
            let entry = map
                .entry(seat_id.to_string())
                .or_insert_with(|| SeatRuntimeSnapshot {
                    seat_id: seat_id.to_string(),
                    transport: TransportState::Stopped,
                    binding: SessionBindingState::Unbound,
                    fence: fence.clone(),
                    user_paused: false,
                    prompt_options: None,
                    rewind: None,
                    model_change: acr_core::runtime::ModelChange::NextTurn,
                    active_task_list: None,
                    background_tasks: Vec::new(),
                    active_operation: None,
                    active_autonomous_turn_id: None,
                    pending_approvals: Vec::new(),
                    writer_lease: None,
                    auth_state: AuthState::Ok,
                    subagents: Vec::new(),
                    derived_animation: derived,
                    updated_at: now,
                    workspace: None,
                    next_scheduled_wake_at: None,
                });
            entry.transport = TransportState::Stopped;
            entry.binding = SessionBindingState::Unbound;
            entry.fence = fence;
            entry.active_operation = None;
            entry.active_autonomous_turn_id = None;
            entry.pending_approvals.clear();
            entry.writer_lease = None;
            entry.subagents.clear();
            entry.derived_animation = derived;
            entry.updated_at = now;
            old_sid
        };

        if let Some(old_sid) = old_sid_if_invalidated.as_deref() {
            let mut guard = self.resume_bindings.write().await;
            if guard
                .get(seat_id)
                .is_some_and(|binding| binding.harness_session_id == old_sid)
            {
                guard.remove(seat_id);
            }
        }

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

pub(crate) fn rewind_support(harness: HarnessKind) -> acr_core::review::RewindSupport {
    acr_core::review::RewindSupport {
        conversation: matches!(harness, HarnessKind::Codex | HarnessKind::ClaudeCode),
        files: harness == HarnessKind::ClaudeCode,
        together: false,
    }
}

fn is_pinned_session_compatible(
    pinned: &pinned::PinnedSessionResources,
    seat: &SeatInstance,
    trust_profile: acr_core::domain::TrustProfile,
    canonical_locale: &str,
    policy_revision: acr_core::ids::PolicyRevision,
) -> bool {
    pinned.trust_profile == trust_profile
        && pinned.seat.harness == seat.harness
        && pinned.seat.model_slug == seat.model_slug
        && pinned.seat.effort == seat.effort
        && pinned.seat.approval_mode == seat.approval_mode
        && pinned.locale == canonical_locale
        && pinned.policy_revision == policy_revision
}

pub(crate) fn launch_trust(
    profile: acr_core::domain::TrustProfile,
    hash: Option<&str>,
) -> acr_core::domain::TrustProfile {
    use acr_core::domain::TrustProfile;
    if hash.is_some_and(acr_core::management::is_workspace_review_hash) {
        profile
    } else {
        TrustProfile::Untrusted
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

/// Selects the first candidate passing executable validation (absolute, non-shim, existing file).
pub fn resolve_verified_acr_binary_from_candidates<I>(candidates: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = PathBuf>,
{
    for candidate in candidates {
        if let Ok(resolved) = acr_drivers::discovery::validate_executable(&candidate) {
            return Some(resolved.canonical_path);
        }
    }
    None
}

fn health_problems_for(acr_binary: Option<&std::path::Path>) -> Vec<HealthProblem> {
    if acr_binary.is_some() {
        Vec::new()
    } else {
        vec![HealthProblem::RoomToolsMissing]
    }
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

fn drain_chat_lane(
    chat: &mut ChatCapture,
    receiver: &mut tokio::sync::mpsc::Receiver<FencedDriverEvent>,
    active_turn_id: Option<&str>,
) {
    for _ in 0..receiver.len() {
        let Ok(event) = receiver.try_recv() else {
            break;
        };
        chat.ingest(event, active_turn_id);
    }
}

#[cfg(test)]
mod health_tests {
    use super::*;
    use acr_core::ids::ConnectionId;

    const WORKSPACE: &str = "fixture-workspace";

    #[tokio::test]
    async fn task_list_replaces_native_projection_and_clears_at_turn_end() {
        use acr_core::runtime::{LiveTaskList, TaskListItem, TaskListItemStatus};

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let runtime = daemon.runtime();
        let seat = daemon.store().get_seat("seat-gpt-lead").await.unwrap();
        let mut events = daemon.subscribe_events();
        let mut list = LiveTaskList {
            turn_id: "checklist-turn".into(),
            source_label: "Codex plan".into(),
            items: vec![TaskListItem {
                content: "Review [notes]".into(),
                status: TaskListItemStatus::InProgress,
            }],
            updated_at: Utc::now(),
        };
        runtime.update_live_task_list(&seat, list.clone()).await;
        assert!(matches!(
            events.try_recv().unwrap(),
            DaemonEvent::SeatTaskListUpdated {
                task_list: Some(_),
                ..
            }
        ));
        assert!(matches!(
            events.try_recv().unwrap(),
            DaemonEvent::WhiteboardUpdated { .. }
        ));
        let board = daemon
            .get_whiteboard_snapshot(&seat.project_id)
            .await
            .unwrap();
        assert_eq!(board.native_projection_posts.len(), 1);
        assert!(board.native_projection_posts[0]
            .content_md
            .starts_with("- [ ] **(in progress)**"));

        list.items.push(TaskListItem {
            content: "Deploy".into(),
            status: TaskListItemStatus::Failed,
        });
        list.updated_at += chrono::Duration::milliseconds(1);
        runtime.update_live_task_list(&seat, list.clone()).await;
        let board = daemon
            .get_whiteboard_snapshot(&seat.project_id)
            .await
            .unwrap();
        assert!(board.native_projection_posts[0]
            .content_md
            .ends_with("\n- [ ] **(failed)** Deploy"));
        list.items.pop();

        // A pending step whose own title ends in "(failed)" keeps it as escaped text.
        list.items.push(TaskListItem {
            content: "Retry deployment (failed)".into(),
            status: TaskListItemStatus::Pending,
        });
        list.updated_at += chrono::Duration::milliseconds(1);
        runtime.update_live_task_list(&seat, list.clone()).await;
        let board = daemon
            .get_whiteboard_snapshot(&seat.project_id)
            .await
            .unwrap();
        assert!(board.native_projection_posts[0]
            .content_md
            .ends_with("\n- [ ] Retry deployment \\(failed)"));
        list.items.pop();

        list.items[0].status = TaskListItemStatus::Completed;
        list.updated_at += chrono::Duration::milliseconds(1);
        runtime.update_live_task_list(&seat, list.clone()).await;
        let board = daemon
            .get_whiteboard_snapshot(&seat.project_id)
            .await
            .unwrap();
        assert_eq!(board.native_projection_posts.len(), 1);
        assert!(board.native_projection_posts[0]
            .content_md
            .starts_with("- [x]"));
        let remote = daemon.companion_snapshot().await.unwrap();
        assert_eq!(
            remote
                .seats
                .iter()
                .find(|summary| summary.seat.seat_id == seat.seat_id)
                .unwrap()
                .active_task_list,
            Some(list)
        );
        runtime
            .clear_live_task_list(&seat.seat_id, Some("different-turn"))
            .await;
        assert!(runtime
            .get_snapshot(&seat.seat_id)
            .await
            .unwrap()
            .active_task_list
            .is_some());
        runtime
            .clear_live_task_list(&seat.seat_id, Some("checklist-turn"))
            .await;
        assert!(runtime
            .get_snapshot(&seat.seat_id)
            .await
            .unwrap()
            .active_task_list
            .is_none());
        assert!(
            std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
                event,
                DaemonEvent::SeatTaskListUpdated {
                    task_list: None,
                    ..
                }
            ))
        );
    }

    #[tokio::test]
    async fn stay_awake_window_keeps_stopped_seat_ready_until_expiry_or_manual_sleep() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat_id = "seat-gpt-lead";
        let runtime = daemon.runtime();

        // Starts sleeping before any turn has run under the default 15-minute window.
        assert_eq!(
            runtime
                .get_snapshot(seat_id)
                .await
                .unwrap()
                .derived_animation,
            DerivedAnimationState::IdleSleeping
        );

        // Manually waking or finishing a turn marks the seat awake for the configured window.
        runtime.set_seat_awake_state(seat_id, true, false).await;
        assert_eq!(
            runtime
                .get_snapshot(seat_id)
                .await
                .unwrap()
                .derived_animation,
            DerivedAnimationState::ReadyHot
        );

        // Setting stay-awake window to 0 puts idle stopped seats to sleep immediately.
        runtime.apply_stay_awake_setting(Some(0)).await;
        assert_eq!(
            runtime
                .get_snapshot(seat_id)
                .await
                .unwrap()
                .derived_animation,
            DerivedAnimationState::IdleSleeping
        );

        // Setting stay-awake window to None ("always awake") wakes non-asleep seats.
        runtime.apply_stay_awake_setting(None).await;
        assert_eq!(
            runtime
                .get_snapshot(seat_id)
                .await
                .unwrap()
                .derived_animation,
            DerivedAnimationState::ReadyHot
        );

        // Explicit manual Sleep always overrides even "always awake".
        runtime.set_seat_awake_state(seat_id, false, false).await;
        assert_eq!(
            runtime
                .get_snapshot(seat_id)
                .await
                .unwrap()
                .derived_animation,
            DerivedAnimationState::IdleSleeping
        );
    }

    #[tokio::test]
    async fn background_tasks_track_lifecycle_and_broadcast_updates() {
        use acr_core::runtime::{BackgroundTaskKind, BackgroundTaskStatus};

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat_id = "seat-gpt-lead";
        let runtime = daemon.runtime();
        let mut events = daemon.subscribe_events();
        let now = Utc::now();

        runtime
            .apply_background_task_started(
                seat_id,
                "sched-1".into(),
                BackgroundTaskKind::Schedule,
                "Check CI status".into(),
                None,
                Some("*/5 * * * *".into()),
                now,
            )
            .await;
        assert!(runtime.has_active_background_tasks(seat_id).await);
        let snap = runtime.get_snapshot(seat_id).await.unwrap();
        assert_eq!(snap.background_tasks.len(), 1);
        assert_eq!(
            snap.background_tasks[0].status,
            BackgroundTaskStatus::Waiting
        );
        assert!(
            std::iter::from_fn(|| events.try_recv().ok()).any(|ev| matches!(
                ev,
                DaemonEvent::SeatBackgroundTasksUpdated { tasks, .. } if tasks.len() == 1
            ))
        );

        runtime
            .apply_background_task_ended(
                seat_id,
                "sched-1",
                BackgroundTaskStatus::Stopped,
                None,
                Utc::now(),
            )
            .await;
        assert!(!runtime.has_active_background_tasks(seat_id).await);
        assert!(runtime
            .get_snapshot(seat_id)
            .await
            .unwrap()
            .background_tasks
            .is_empty());
    }

    #[tokio::test]
    async fn reflect_and_sweep_stay_awake_never_deadlock() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon.store().get_seat("seat-gpt-lead").await.unwrap();
        let r1 = daemon.runtime().clone();
        let r2 = daemon.runtime().clone();
        let s1 = seat.clone();
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), async move {
            let t1 = tokio::spawn(async move {
                for _ in 0..80 {
                    r1.reflect_managed_seat(&s1).await;
                }
            });
            let t2 = tokio::spawn(async move {
                for _ in 0..80 {
                    r2.sweep_stay_awake_windows().await;
                }
            });
            t1.await.unwrap();
            t2.await.unwrap();
        })
        .await;
        assert!(
            result.is_ok(),
            "reflect_managed_seat and sweep_stay_awake_windows deadlocked"
        );
    }

    #[tokio::test]
    async fn parked_pinned_session_preserves_background_tasks_past_idle_grace() {
        use acr_core::runtime::{BackgroundTaskKind, BackgroundTaskStatus};
        use acr_drivers::{AgentDriver, DriverLaunchRequest, FakeDriver};

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon.store().get_seat("seat-gpt-lead").await.unwrap();
        let runtime = daemon.runtime();

        runtime
            .apply_background_task_started(
                &seat.seat_id,
                "timer-live-1".into(),
                BackgroundTaskKind::Timer,
                "5m check".into(),
                None,
                None,
                Utc::now(),
            )
            .await;

        let driver = FakeDriver::new(seat.harness);
        let req = DriverLaunchRequest {
            connection_id: "conn-pinned-test".into(),
            seat_id: seat.seat_id.clone(),
            harness: seat.harness,
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 1,
            canonical_cwd: std::env::temp_dir().to_string_lossy().into_owned(),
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
        };
        let plan = driver.prepare_launch(req).await.unwrap();
        let (session, channels) = driver.spawn_session(plan).await.unwrap();
        let fence = SessionFence {
            connection_id: "conn-pinned-test".into(),
            seat_id: seat.seat_id.clone(),
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 1,
            harness_session_id: Some("fake-sid-1".into()),
        };
        let (shutdown_tx, shutdown_rx) = broadcast::channel(4);
        runtime
            .park_pinned_session(
                pinned::PinnedSessionResources {
                    seat: seat.clone(),
                    session: Arc::from(session),
                    fence,
                    channels,
                    cwd: std::env::temp_dir().to_string_lossy().into_owned(),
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
                    conversation: Some("fake-sid-1".into()),
                    locale: "en".into(),
                    policy_revision: 1,
                },
                shutdown_rx,
            )
            .await;

        // Wait longer than the 2-second PINNED_IDLE_GRACE: session and task must stay alive!
        tokio::time::sleep(std::time::Duration::from_millis(2300)).await;
        assert!(runtime.has_active_background_tasks(&seat.seat_id).await);
        let snap = runtime.get_snapshot(&seat.seat_id).await.unwrap();
        assert_eq!(snap.background_tasks.len(), 1);
        assert_eq!(
            snap.background_tasks[0].status,
            BackgroundTaskStatus::Waiting
        );
        let taken = runtime.take_pinned_session(&seat.seat_id).await;
        assert!(
            taken.is_some(),
            "pinned session was prematurely reaped while background task was active"
        );
        if let Some(res) = taken {
            runtime.teardown_pinned_resources(res).await;
        }
        drop(shutdown_tx);
    }

    #[tokio::test]
    async fn subagent_events_populate_snapshot_survive_axes_and_keep_pinned_session_alive() {
        use acr_core::domain::{ChildAddressHandle, SubagentAction, SubagentInteractionTier};
        use acr_drivers::{AgentDriver, DriverLaunchRequest, FakeDriver};

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon.store().get_seat("seat-gpt-lead").await.unwrap();
        let runtime = daemon.runtime();
        let mut events = daemon.subscribe_events();

        // 1. Spawned populates SeatRuntimeSnapshot.subagents and broadcasts SeatRuntimeUpdated.
        runtime
            .apply_subagent_event(
                &seat.seat_id,
                &SubagentEvent::Spawned {
                    child_id: "child-1".into(),
                    parent_child_id: None,
                    nickname: "Scout".into(),
                    role_label: "Researcher".into(),
                    native_thread_id: Some("thread-child-1".into()),
                    address_handle: ChildAddressHandle::CodexThread {
                        thread_id: "thread-child-1".into(),
                    },
                    interaction_tier: SubagentInteractionTier::DirectNativeThread,
                    supported_actions: vec![SubagentAction::DirectChat, SubagentAction::Cancel],
                    depth: 1,
                },
            )
            .await;
        assert!(runtime.has_active_subagents(&seat.seat_id).await);
        assert!(runtime.should_keep_pinned(&seat.seat_id).await);
        let snap = runtime.get_snapshot(&seat.seat_id).await.unwrap();
        assert_eq!(snap.subagents.len(), 1);
        assert_eq!(snap.subagents[0].child_id, "child-1");
        assert_eq!(snap.subagents[0].nickname, "Scout");
        assert_eq!(snap.subagents[0].status_label, "Running");
        assert_eq!(snap.subagents[0].active_tool, None);
        assert!(
            std::iter::from_fn(|| events.try_recv().ok()).any(|ev| matches!(
                ev,
                DaemonEvent::SeatRuntimeUpdated { seat_id, .. } if seat_id == seat.seat_id
            ))
        );

        // 2. Updated modifies status_label and active_tool and broadcasts SeatRuntimeUpdated.
        runtime
            .apply_subagent_event(
                &seat.seat_id,
                &SubagentEvent::Updated {
                    child_id: "child-1".into(),
                    status_label: "Searching files".into(),
                    active_tool: Some("rg".into()),
                    lifecycle_state: None,
                },
            )
            .await;
        let snap = runtime.get_snapshot(&seat.seat_id).await.unwrap();
        assert_eq!(snap.subagents.len(), 1);
        assert_eq!(snap.subagents[0].status_label, "Searching files");
        assert_eq!(snap.subagents[0].active_tool.as_deref(), Some("rg"));
        assert!(
            std::iter::from_fn(|| events.try_recv().ok()).any(|ev| matches!(
                ev,
                DaemonEvent::SeatRuntimeUpdated { seat_id, .. } if seat_id == seat.seat_id
            ))
        );

        // 3. Normal axis updates (Connected/Bound) preserve active subagents.
        runtime
            .update_seat_axes_with_fence(
                &seat.seat_id,
                TransportState::Connected,
                SessionBindingState::Bound,
                None,
                None,
                Vec::new(),
                None,
                Vec::new(),
            )
            .await;
        let snap = runtime.get_snapshot(&seat.seat_id).await.unwrap();
        assert_eq!(snap.subagents.len(), 1);
        assert_eq!(snap.subagents[0].child_id, "child-1");

        // 4. Parking a pinned session with an active subagent (and zero background tasks) keeps
        // the live session alive past PINNED_IDLE_GRACE.
        assert!(!runtime.has_active_background_tasks(&seat.seat_id).await);
        let driver = FakeDriver::new(seat.harness);
        let req = DriverLaunchRequest {
            connection_id: "conn-subagent-pinned".into(),
            seat_id: seat.seat_id.clone(),
            harness: seat.harness,
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 1,
            canonical_cwd: std::env::temp_dir().to_string_lossy().into_owned(),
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
        };
        let plan = driver.prepare_launch(req).await.unwrap();
        let (session, channels) = driver.spawn_session(plan).await.unwrap();
        let fence = SessionFence {
            connection_id: "conn-subagent-pinned".into(),
            seat_id: seat.seat_id.clone(),
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 1,
            harness_session_id: Some("fake-sub-sid".into()),
        };
        let (shutdown_tx, shutdown_rx) = broadcast::channel(4);
        runtime
            .park_pinned_session(
                pinned::PinnedSessionResources {
                    seat: seat.clone(),
                    session: Arc::from(session),
                    fence,
                    channels,
                    cwd: std::env::temp_dir().to_string_lossy().into_owned(),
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
                    conversation: Some("fake-sub-sid".into()),
                    locale: "en".into(),
                    policy_revision: 1,
                },
                shutdown_rx,
            )
            .await;

        tokio::time::sleep(std::time::Duration::from_millis(2300)).await;
        assert!(runtime.has_active_subagents(&seat.seat_id).await);
        let snap = runtime.get_snapshot(&seat.seat_id).await.unwrap();
        assert_eq!(snap.subagents.len(), 1);
        let taken = runtime.take_pinned_session(&seat.seat_id).await;
        assert!(
            taken.is_some(),
            "pinned session was prematurely reaped while subagent was running"
        );

        // 5. Completing a parent subagent also retires any still-running nested descendants so
        // stale children cannot keep the session pinned indefinitely.
        runtime
            .apply_subagent_event(
                &seat.seat_id,
                &SubagentEvent::Spawned {
                    child_id: "child-1-leaf".into(),
                    parent_child_id: Some("child-1".into()),
                    nickname: "Leaf".into(),
                    role_label: "worker".into(),
                    native_thread_id: Some("thr-leaf".into()),
                    address_handle: ChildAddressHandle::CodexThread {
                        thread_id: "thr-leaf".into(),
                    },
                    interaction_tier: SubagentInteractionTier::DirectNativeThread,
                    supported_actions: Vec::new(),
                    depth: 2,
                },
            )
            .await;
        assert_eq!(
            runtime
                .get_snapshot(&seat.seat_id)
                .await
                .unwrap()
                .subagents
                .len(),
            2
        );
        let _ = std::iter::from_fn(|| events.try_recv().ok()).count();
        runtime
            .apply_subagent_event(
                &seat.seat_id,
                &SubagentEvent::Completed {
                    child_id: "child-1".into(),
                    summary: Some("Done".into()),
                },
            )
            .await;
        assert!(!runtime.has_active_subagents(&seat.seat_id).await);
        assert!(runtime
            .get_snapshot(&seat.seat_id)
            .await
            .unwrap()
            .subagents
            .is_empty());
        assert!(
            std::iter::from_fn(|| events.try_recv().ok()).any(|ev| matches!(
                ev,
                DaemonEvent::SeatRuntimeUpdated { seat_id, .. } if seat_id == seat.seat_id
            ))
        );

        if let Some(res) = taken {
            runtime.teardown_pinned_resources(res).await;
        }
        drop(shutdown_tx);
    }

    async fn claimed_prompt() -> (crate::DaemonHandle, OperationRecord) {
        use acr_core::domain::DispatchTarget;
        use acr_core::policy::OperationAdmissionRequest;

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        daemon
            .admit_operation(
                &Principal::Desktop,
                OperationAdmissionRequest {
                    attachment_ids: Vec::new(),
                    client_request_id: "lease-race".into(),
                    target: DispatchTarget::Seat {
                        seat_id: "seat-gpt-lead".into(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "still unsent".into(),
                        attributed_context: Vec::new(),
                    },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                    artifact_mentions: Vec::new(),
                },
            )
            .await
            .unwrap();
        let (op, _) = daemon
            .store()
            .claim_next_queued_operation()
            .await
            .unwrap()
            .unwrap();
        (daemon, op)
    }

    async fn reserve(
        store: &SqliteStore,
        seat: &str,
        connection: &ConnectionId,
        conn_gen: i64,
    ) -> CoreResult<()> {
        let seat_id = seat.to_owned();
        let harness = store.get_seat(seat).await.unwrap().harness;
        store
            .record_harness_session(
                connection,
                &seat_id,
                harness,
                "1",
                "fixture",
                None,
                WORKSPACE,
                acr_core::domain::TrustProfile::Untrusted,
                None,
                conn_gen,
            )
            .await
            .unwrap();
        store
            .acquire_worktree_lease(
                &seat_id,
                WORKSPACE,
                WORKSPACE,
                "HEAD",
                "HEAD",
                connection,
                Some(&format!("pre-spawn:{connection}")),
            )
            .await
    }

    #[tokio::test]
    async fn own_unverified_lease_fails_the_unsent_prompt_once() {
        let (daemon, op) = claimed_prompt().await;
        let store = daemon.store();
        reserve(store, &op.seat_id, &"previous".into(), 1)
            .await
            .unwrap();
        store
            .close_harness_session(&"previous".into())
            .await
            .unwrap();
        let mut events = daemon.subscribe_events();
        let err = reserve(store, &op.seat_id, &"next".into(), 2)
            .await
            .unwrap_err();
        assert_eq!(
            err.to_wire_rejection().code,
            RejectionCode::OwnWriterLeaseHeld
        );
        daemon
            .runtime()
            .handle_lease_acquisition_failure(&op, err)
            .await;
        let settled = store.get_operation(&op.op_id).await.unwrap();
        assert_eq!(settled.state, OperationState::Failed);
        assert!(settled.connection_id.is_none());
        assert!(store.claim_next_queued_operation().await.unwrap().is_none());
        assert!(
            matches!(events.try_recv().unwrap(), DaemonEvent::HarnessLaunchRejected { rejection, .. }
            if rejection.code == RejectionCode::OwnWriterLeaseHeld && rejection.message.contains("Nothing was sent"))
        );
    }

    #[tokio::test]
    async fn different_seats_may_lease_same_shared_folder_concurrently() {
        let (daemon, op) = claimed_prompt().await;
        let store = daemon.store();
        let other = "seat-claude-lead".to_owned();
        let holder: ConnectionId = "holder".into();
        reserve(store, &other, &holder, 1).await.unwrap();
        reserve(store, &op.seat_id, &"second".into(), 1)
            .await
            .expect("second seat should concurrently lease the shared folder");
    }

    struct StopRaceSession {
        fence: SessionFence,
        attempts: std::sync::atomic::AtomicUsize,
    }

    #[async_trait::async_trait]
    impl DriverSession for StopRaceSession {
        fn fence(&self) -> &SessionFence {
            &self.fence
        }

        async fn child_turn_id(
            &self,
            scope: &ThreadScope,
        ) -> acr_drivers::protocol::DriverResult<Option<String>> {
            assert!(matches!(scope, ThreadScope::Child { child_id, .. } if child_id == "worker"));
            Ok(Some("worker-turn".into()))
        }

        async fn send_fenced(
            &self,
            fence: &SessionFence,
            request: DriverRequest,
        ) -> acr_drivers::protocol::DriverResult<()> {
            assert_eq!(&self.fence, fence);
            if let DriverRequest::InterruptTurn {
                target_thread: ThreadScope::Child { child_id, .. },
                turn_id,
                ..
            } = &request
            {
                assert_eq!(child_id, "worker");
                assert_eq!(turn_id.as_deref(), Some("worker-turn"));
                return Ok(());
            }
            assert!(
                matches!(request, DriverRequest::InterruptTurn { turn_id: Some(turn), .. } if turn == "acknowledged")
            );
            if self.attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                Err(DriverError::Closed)
            } else {
                Ok(())
            }
        }

        async fn kill_process_tree(
            &self,
        ) -> acr_drivers::protocol::DriverResult<acr_drivers::protocol::ProcessTreeTerminationProof>
        {
            Err(DriverError::Closed)
        }
    }

    #[tokio::test]
    async fn stop_reaches_driver_before_acceptance_and_retries_after_send_failure() {
        let (daemon, op) = claimed_prompt().await;
        let store = daemon.store();
        let fence = SessionFence {
            seat_id: op.seat_id.clone(),
            connection_id: "stop-race".into(),
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 1,
            harness_session_id: None,
        };
        store
            .record_harness_session(
                &fence.connection_id,
                &op.seat_id,
                acr_core::domain::HarnessKind::Codex,
                "1",
                "fixture",
                None,
                WORKSPACE,
                acr_core::domain::TrustProfile::Untrusted,
                None,
                fence.conn_gen,
            )
            .await
            .unwrap();
        let session = Arc::new(StopRaceSession {
            fence: fence.clone(),
            attempts: Default::default(),
        });
        let runtime = daemon.runtime();
        let active = Arc::new(RwLock::new(Some("acknowledged".into())));
        let briefing = runtime
            .seat_briefing(&op.seat_id)
            .await
            .unwrap()
            .next_launch;
        runtime.live_sessions.write().await.insert(
            op.seat_id.clone(),
            LiveSessionHandle {
                session: session.clone(),
                fence: fence.clone(),
                canonical_cwd: String::new(),
                trust_profile: acr_core::domain::TrustProfile::Untrusted,
                active_turn_id: active.clone(),
                steer_inflight: Arc::new(Mutex::new(())),
                steer_boundary_tx: None,
                briefing,
                isolate_project_config: false,
                policy_stop: Arc::new(Notify::new()),
            },
        );
        assert!(runtime
            .interrupt_seat_turn(
                &Principal::Desktop,
                &op.seat_id,
                ThreadScope::Child {
                    child_id: "worker".into(),
                    native_thread_id: Some("worker".into())
                },
                None,
                Some("stop-child".into()),
            )
            .await
            .unwrap());
        assert_eq!(active.read().await.as_deref(), Some("acknowledged"));
        let lead_stop: Option<String> =
            sqlx::query_scalar("SELECT stop_request_id FROM operations WHERE op_id = ?")
                .bind(&op.op_id)
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(lead_stop, None);
        let stop = || {
            runtime.interrupt_seat_turn(
                &Principal::Desktop,
                &op.seat_id,
                ThreadScope::Lead,
                None,
                Some("same-stop".into()),
            )
        };
        assert_eq!(
            stop().await.unwrap_err().to_wire_rejection().code,
            RejectionCode::ServiceUnavailable
        );
        assert!(store.get_seat(&op.seat_id).await.unwrap().user_paused);
        assert_eq!(session.attempts.load(Ordering::SeqCst), 1);

        store
            .transition_operation(
                &op.op_id,
                Some(OperationState::Dispatching),
                OperationState::Accepted,
                Some(&fence.connection_id),
                Some(fence.conn_gen),
                None,
                Some("acknowledged"),
            )
            .await
            .unwrap();
        assert!(stop().await.unwrap());
        assert_eq!(session.attempts.load(Ordering::SeqCst), 2);
        *active.write().await = Some("later".into());
        assert!(stop().await.unwrap());
        assert_eq!(session.attempts.load(Ordering::SeqCst), 2);
        runtime.live_sessions.write().await.remove(&op.seat_id);
        store
            .close_harness_session(&fence.connection_id)
            .await
            .unwrap();
    }

    #[test]
    fn a_missing_room_program_is_a_typed_problem() {
        assert!(health_problems_for(Some(std::path::Path::new("acr"))).is_empty());
        let problems = health_problems_for(None);
        assert_eq!(
            serde_json::to_value(problems).unwrap(),
            serde_json::json!(["room_tools_missing"])
        );
    }
}

#[cfg(test)]
mod approval_mode_tests {
    use super::*;
    use acr_core::domain::ApprovalMode;
    use acr_core::policy::{ApprovalModeAppliesFrom, Principal, ProjectApprovalModeAppliesFrom};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct DowngradeSession {
        fence: SessionFence,
        accepts_live: bool,
        sends: AtomicUsize,
    }

    #[async_trait::async_trait]
    impl DriverSession for DowngradeSession {
        fn fence(&self) -> &SessionFence {
            &self.fence
        }
        fn can_downgrade_live(&self, _previous: ApprovalMode) -> bool {
            self.accepts_live
        }

        async fn send_fenced(
            &self,
            fence: &SessionFence,
            request: DriverRequest,
        ) -> acr_drivers::protocol::DriverResult<()> {
            assert_eq!(fence, &self.fence);
            assert!(matches!(request, DriverRequest::SetApprovalMode { .. }));
            self.sends.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        async fn kill_process_tree(
            &self,
        ) -> acr_drivers::protocol::DriverResult<acr_drivers::protocol::ProcessTreeTerminationProof>
        {
            Err(DriverError::Closed)
        }
    }

    #[tokio::test]
    async fn live_downgrade_checks_driver_before_sending() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let runtime = daemon.runtime();
        let seat = "seat-gpt-lead";
        let mut briefing = runtime.seat_briefing(seat).await.unwrap().next_launch;
        for (current, accepts_live, applies_from, sends) in [
            (
                ApprovalMode::Smart,
                false,
                ApprovalModeAppliesFrom::NextTurn,
                0,
            ),
            (
                ApprovalMode::AutoWorkspace,
                false,
                ApprovalModeAppliesFrom::NextTurn,
                0,
            ),
            (
                ApprovalMode::FullControl,
                false,
                ApprovalModeAppliesFrom::TurnInterrupted,
                0,
            ),
            (ApprovalMode::Smart, true, ApprovalModeAppliesFrom::Now, 1),
        ] {
            briefing.approval_mode = current;
            let fence = SessionFence {
                seat_id: seat.into(),
                connection_id: Uuid::new_v4().to_string(),
                daemon_epoch: daemon.daemon_epoch(),
                conn_gen: 1,
                harness_session_id: Some("fixture".into()),
            };
            let session = Arc::new(DowngradeSession {
                fence: fence.clone(),
                accepts_live,
                sends: AtomicUsize::new(0),
            });
            runtime.live_sessions.write().await.insert(
                seat.to_owned(),
                LiveSessionHandle {
                    session: session.clone(),
                    fence,
                    canonical_cwd: String::new(),
                    trust_profile: acr_core::domain::TrustProfile::Untrusted,
                    active_turn_id: Arc::new(RwLock::new(Some("fixture-turn".into()))),
                    steer_inflight: Arc::new(Mutex::new(())),
                    steer_boundary_tx: None,
                    briefing: briefing.clone(),
                    isolate_project_config: false,
                    policy_stop: Arc::new(Notify::new()),
                },
            );
            if current == ApprovalMode::FullControl {
                let mut events = daemon.subscribe_events();
                let result = daemon
                    .set_project_approval_mode(
                        &Principal::Desktop,
                        "proj-starter-guild",
                        Some(ApprovalMode::Manual),
                        daemon.daemon_epoch(),
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    result
                        .seats
                        .iter()
                        .find(|item| item.seat_id == seat)
                        .unwrap()
                        .applies_from,
                    Some(ProjectApprovalModeAppliesFrom::TurnInterrupted)
                );
                assert_eq!(
                    serde_json::to_value(&result).unwrap()["seats"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|item| item["seatId"] == seat)
                        .unwrap()["appliesFrom"],
                    "turn_interrupted"
                );
                assert!(matches!(
                    events.try_recv().unwrap(),
                    DaemonEvent::CampusUpdated { .. }
                ));
                assert!(
                    matches!(events.try_recv().unwrap(), DaemonEvent::TurnPolicyInterrupted {
                    reason: RejectionCode::ApprovalModeDowngraded, seat_id, daemon_epoch, ..
                } if seat_id == seat && daemon_epoch == daemon.daemon_epoch())
                );
            } else {
                assert_eq!(
                    runtime
                        .apply_live_approval_mode(seat, current, ApprovalMode::Manual)
                        .await,
                    applies_from
                );
            }
            assert_eq!(session.sends.load(Ordering::SeqCst), sends);
            runtime.live_sessions.write().await.remove(seat);
        }
        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn smart_fallback_and_sandbox_notice_are_fenced_and_deduplicated() {
        use crate::events::SeatNoticeCode;
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let runtime = daemon.runtime();
        let seat = daemon.store().get_seat("seat-gpt-lead").await.unwrap();
        let mut events = daemon.subscribe_events();
        let mut briefing = runtime
            .seat_briefing(&seat.seat_id)
            .await
            .unwrap()
            .next_launch;
        let fence = SessionFence {
            seat_id: seat.seat_id.clone(),
            connection_id: "fixture".into(),
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 1,
            harness_session_id: Some("session".into()),
        };
        briefing.launch.codex_sandbox_downgraded = true;
        for _ in 0..2 {
            briefing.approval_mode = ApprovalMode::Smart;
            runtime
                .record_launch_notices(&seat, &fence, &mut briefing, None)
                .await;
            assert_eq!(briefing.approval_mode, ApprovalMode::AutoWorkspace);
        }
        let mut later = fence.clone();
        later.harness_session_id = Some("after-sandbox-update".into());
        briefing.launch.codex_sandbox_downgraded = false;
        runtime
            .record_launch_notices(&seat, &later, &mut briefing, None)
            .await;
        briefing.launch.codex_sandbox_downgraded = true;
        for _ in 0..2 {
            runtime
                .record_launch_notices(&seat, &later, &mut briefing, None)
                .await;
        }
        let mut codes = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let DaemonEvent::SeatNotice {
                daemon_epoch,
                seat_id,
                code,
                ..
            } = event
            {
                assert_eq!(daemon_epoch, fence.daemon_epoch);
                assert_eq!(seat_id, seat.seat_id);
                codes.push(code);
            }
        }
        assert!(matches!(
            codes.as_slice(),
            [
                SeatNoticeCode::SmartUnavailable,
                SeatNoticeCode::CodexReadOnlySandbox,
                SeatNoticeCode::CodexReadOnlySandbox,
            ]
        ));
        let activity: i64 =
            sqlx::query_scalar("SELECT count(*) FROM activity_log WHERE kind = 'seat_notice'")
                .fetch_one(daemon.db_pool())
                .await
                .unwrap();
        assert_eq!(activity, 3);
        daemon.graceful_shutdown().await.unwrap();
    }
}

impl RuntimeManager {
    pub(crate) async fn rewind_native(
        &self,
        request: acr_core::review::RewindRequest,
    ) -> CoreResult<acr_core::review::RewindResult> {
        use acr_core::review::{RewindOutcome, RewindResult};
        use acr_core::sqlite::review::ClaudeRewindResume;
        use acr_drivers::protocol::ClaudeRewindParent;

        let empty = |outcome| Ok(RewindResult::empty(outcome));
        if request.expected_daemon_epoch != self.store.daemon_epoch() {
            return empty(RewindOutcome::Stale);
        }
        let seat = self.store.get_seat(&request.seat_id).await?;
        let _policy = self.lock_project_policy(&seat.project_id).await;
        let seat = self.store.get_seat(&request.seat_id).await?;
        let support = rewind_support(seat.harness);
        if (!request.files && !request.conversation)
            || (request.files && !support.files)
            || (request.conversation && !support.conversation)
        {
            return empty(RewindOutcome::Unsupported);
        }
        if self.live_sessions.read().await.contains_key(&seat.seat_id)
            || self.store.seat_rewind_busy(&seat.seat_id).await?
        {
            return empty(RewindOutcome::Busy);
        }
        let project = self.store.get_project(&seat.project_id).await?;
        let trust = launch_trust(seat.trust_profile, project.repo_trust_hash.as_deref());
        if trust == acr_core::domain::TrustProfile::UserTrusted {
            let Some(repo) = project.repo_path.as_deref() else {
                return empty(RewindOutcome::Stale);
            };
            let identity =
                crate::workspaces::project_directory_identity(std::path::Path::new(repo))?;
            if !self
                .store
                .verify_project_trust_identity(&project, &identity)
                .await?
            {
                return empty(RewindOutcome::Stale);
            }
        }
        let Some((session_id, prior_cwd, prior_trust)) =
            self.store.load_latest_resume_tuple(&seat.seat_id).await?
        else {
            return empty(RewindOutcome::Unsupported);
        };
        if trust != prior_trust {
            return empty(RewindOutcome::Stale);
        }
        let Some(target) = self
            .store
            .rewind_target(&seat.seat_id, &session_id, &request.turn_id)
            .await?
        else {
            return empty(RewindOutcome::Stale);
        };
        let driver = self.drivers.read().await.get(seat.harness).ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "Rewind harness is unavailable",
            )
        })?;
        let resume = if seat.harness == HarnessKind::ClaudeCode && request.conversation {
            let resume_at = match driver
                .claude_rewind_parent(&session_id, &target.turn_id)
                .await
            {
                Some(ClaudeRewindParent::SessionStart) => None,
                Some(ClaudeRewindParent::Message(uuid)) => Some(uuid),
                None => return empty(RewindOutcome::Unsupported),
            };
            Some(ClaudeRewindResume {
                source_session: session_id.clone(),
                resume_at,
                fork_id: Uuid::new_v4().to_string(),
            })
        } else {
            None
        };
        let mut wrote_files = false;
        let mut files_restored = None;
        let mut skipped = Vec::new();
        let checkpoint = target.checkpoint.as_deref().filter(|_| request.files);
        if request.files && checkpoint.is_none() && !request.conversation {
            return empty(RewindOutcome::Unsupported);
        }
        if checkpoint.is_some() || seat.harness == HarnessKind::Codex {
            let workspace =
                crate::workspaces::choose_workspace(&self.store, &self.worktrees, &seat, &project)
                    .await?;
            if workspace.path != prior_cwd {
                return empty(RewindOutcome::Stale);
            }
            let connection = format!("rewind-{}", Uuid::new_v4().simple());
            let generation = self.next_conn_gen.fetch_add(1, Ordering::SeqCst);
            let launch = DriverLaunchRequest {
                connection_id: connection.clone(),
                seat_id: seat.seat_id.clone(),
                harness: seat.harness,
                daemon_epoch: request.expected_daemon_epoch,
                conn_gen: generation,
                canonical_cwd: prior_cwd.clone(),
                model_slug: seat.model_slug.clone(),
                effort: seat.effort.clone(),
                approval_mode: acr_core::domain::ApprovalMode::Manual,
                autonomy_mode: seat.autonomy_mode,
                collaboration_mode: project.collaboration_mode,
                trust_profile: trust,
                resume_binding: Some(ResumeBinding {
                    claude_fork: None,
                    harness_session_id: session_id.clone(),
                    canonical_cwd: prior_cwd.clone(),
                    trust_profile: trust,
                    fork_session: false,
                }),
                mcp_config_path: None,
                world_skill_dir: None,
                port_base: self.allocate_seat_port_base(&seat.seat_id).await?,
                env_allowlist: BTreeMap::new(),
            };
            let plan = driver.prepare_launch(launch).await?;
            self.store
                .record_harness_session(
                    &connection,
                    &seat.seat_id,
                    seat.harness,
                    plan.verified_cli_version(),
                    &driver.manifest().schema_hash,
                    None,
                    &prior_cwd,
                    trust,
                    None,
                    generation,
                )
                .await?;
            let marker = format!("pre-spawn:{connection}");
            if let Err(error) = self
                .store
                .acquire_worktree_lease(
                    &seat.seat_id,
                    &workspace.repo_common_dir,
                    &prior_cwd,
                    &workspace.branch_ref,
                    &workspace.base_oid,
                    &connection,
                    Some(&marker),
                )
                .await
            {
                let _ = self.store.close_harness_session(&connection).await;
                return Err(error);
            }
            let spawned = driver.spawn_session(plan).await;
            let (native_result, proof) = match spawned {
                Ok((session, mut channels)) => {
                    let fence = session.fence().clone();
                    let work = async {
                        if fence.harness_session_id.as_deref() != Some(session_id.as_str()) {
                            return Err(DriverError::FenceMismatch(
                                "Rewind provider returned a different native session".into(),
                            ));
                        }
                        if let Some(checkpoint) = checkpoint {
                            let result = session.rewind_files(&fence, checkpoint).await?;
                            wrote_files = true;
                            files_restored = result.restored;
                            skipped = result.skipped;
                        } else {
                            session.rewind_conversation(&fence, &target.turn_id).await?;
                        }
                        Ok(())
                    };
                    tokio::pin!(work);
                    let native_result = loop {
                        tokio::select! {
                            response = &mut work => break response,
                            Some(_) = channels.control.recv() => {}
                            Some(_) = channels.deltas.recv() => {}
                            Some(_) = channels.snapshots.recv() => {}
                        }
                    };
                    let proof = session.kill_process_tree().await.ok().and_then(|proof| {
                        if !proof.verified_dead || proof.connection_id != connection {
                            return None;
                        }
                        VerifiedProcessTreeDeath::from_verified_reap(
                            connection.clone(),
                            generation,
                            proof.process_tree_id.as_deref()?,
                            OsReapMechanism::DriverSessionReap,
                        )
                        .ok()
                    });
                    (native_result, proof)
                }
                Err(error @ DriverError::PostSpawnFailed { .. }) => {
                    let proof = match &error {
                        DriverError::PostSpawnFailed {
                            termination_proof: Some(proof),
                            ..
                        } if proof.verified_dead && proof.connection_id == connection => {
                            proof.process_tree_id.as_deref().and_then(|id| {
                                VerifiedProcessTreeDeath::from_verified_reap(
                                    connection.clone(),
                                    generation,
                                    id,
                                    OsReapMechanism::DriverSessionReap,
                                )
                                .ok()
                            })
                        }
                        _ => None,
                    };
                    (Err(error), proof)
                }
                Err(error) => (
                    Err(error),
                    VerifiedProcessTreeDeath::from_verified_reap(
                        connection.clone(),
                        generation,
                        marker,
                        OsReapMechanism::PreSpawnNoProcess,
                    )
                    .ok(),
                ),
            };
            if let Some(proof) = proof {
                self.store
                    .release_worktree_lease(&seat.seat_id, &proof)
                    .await?;
                self.store.close_harness_session(&connection).await?;
            } else {
                return Err(CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "Could not verify rewind process termination",
                ));
            }
            match native_result {
                Ok(()) => {}
                Err(DriverError::Unsupported(_)) if request.files && request.conversation => {
                    skipped.push("Claude did not find a restorable file checkpoint".into());
                }
                Err(DriverError::Unsupported(_)) => return empty(RewindOutcome::Unsupported),
                Err(error) => return Err(error.into()),
            }
        }
        if request.files && checkpoint.is_none() {
            skipped.push("Claude did not report a file checkpoint for this turn".into());
        }
        self.store
            .record_rewind(
                &seat.seat_id,
                &target,
                request.conversation,
                resume.as_ref(),
            )
            .await?;
        let _ = self.events_tx.send(DaemonEvent::SeatRewound {
            daemon_epoch: request.expected_daemon_epoch,
            seat_id: seat.seat_id,
            turn_id: target.turn_id,
            conversation: request.conversation,
            files: wrote_files,
        });
        self.notify_dispatch();
        Ok(RewindResult {
            outcome: if skipped.is_empty() {
                RewindOutcome::Rewound
            } else {
                RewindOutcome::Partial
            },
            restored_prompt: Some(target.prompt),
            files_restored,
            skipped,
        })
    }
}

fn assemble_turn_prompt(
    base_prompt: String,
    is_registry_command: bool,
    starts_turn: bool,
    persona_note: Option<&str>,
    peer_items: &[acr_core::inbox::InboxItem],
    project_instructions: Option<&str>,
    locale: &str,
) -> String {
    if is_registry_command && starts_turn {
        let mut notes = Vec::new();
        let project_note =
            acr_core::prompt_templates::with_project_instructions("", project_instructions);
        let project_note = project_note.trim();
        if !project_note.is_empty() {
            notes.push(project_note.to_owned());
        }
        let inbox_note = acr_core::inbox::quote_inbox(peer_items, locale);
        let inbox_note = inbox_note.trim();
        if !inbox_note.is_empty() {
            notes.push(inbox_note.to_owned());
        }
        if let Some(note) = persona_note.map(str::trim).filter(|s| !s.is_empty()) {
            notes.push(note.to_owned());
        }
        if notes.is_empty() {
            return base_prompt;
        }
        let context = notes.join("\n\n");
        if base_prompt.trim().is_empty() {
            return format!("\n\n{context}");
        }
        return format!("{}\n\n{context}", base_prompt.trim_end());
    }
    let inbox_note = acr_core::inbox::quote_inbox(peer_items, locale);
    let mut parts = Vec::new();
    if let Some(note) = persona_note.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(note.to_owned());
    }
    if !inbox_note.trim().is_empty() {
        parts.push(inbox_note.trim_end().to_owned());
    }
    if !base_prompt.is_empty() {
        parts.push(base_prompt);
    }
    let prompt = parts.join("\n\n");
    if starts_turn {
        acr_core::prompt_templates::with_project_instructions(&prompt, project_instructions)
    } else {
        prompt
    }
}

/// Decides whether the current turn should prepend a one-time language note and/or persist the
/// session's delivered locale. Resumed/upgraded conversations without a `session_locales` row
/// receive one language note because resumed ACP sessions skip the first-prompt guide.
fn plan_session_locale_delivery(
    starts_turn: bool,
    resumed: bool,
    known_locale: Option<&str>,
    canonical_locale: &str,
    has_world_skill_dir: bool,
    harness: HarnessKind,
) -> (bool, bool, bool) {
    let locale_changed = known_locale.is_some_and(|known| known != canonical_locale);
    if !starts_turn {
        return (false, false, locale_changed);
    }
    if locale_changed {
        return (true, true, true);
    }
    if !resumed {
        let send_note = !has_world_skill_dir;
        let record = has_world_skill_dir
            || !matches!(harness, HarnessKind::Acp | HarnessKind::Grok);
        return (send_note, record, false);
    }
    if known_locale.is_none() {
        return (true, true, false);
    }
    (false, false, false)
}

#[cfg(test)]
mod prompt_assembly_tests {
    use super::{assemble_turn_prompt, plan_session_locale_delivery};
    use acr_core::domain::HarnessKind;
    use acr_core::inbox::{InboxItem, InboxKind, InboxState};

    #[test]
    fn registry_command_keeps_user_args_first_and_appends_context_after_blank_line() {
        let peer = InboxItem {
            id: "msg-1".into(),
            target_seat_id: "seat-1".into(),
            from_seat_id: Some("seat-2".into()),
            from_user: false,
            sender_name: "Codex".into(),
            kind: InboxKind::Notify,
            text: "Tests pass".into(),
            post_id: "post-1".into(),
            root_id: "root-1".into(),
            depth: 0,
            created_at: chrono::Utc::now(),
            state: InboxState::Pending,
            delivered_at: None,
            delivered_op_id: None,
            drop_reason: None,
        };
        let prompt = assemble_turn_prompt(
            "src/lib.rs --strict".into(),
            true,
            true,
            Some("[Style update]"),
            &[peer],
            Some("Follow workspace conventions"),
            "en",
        );
        assert!(prompt.starts_with("src/lib.rs --strict\n\n"));
        let rest = prompt.strip_prefix("src/lib.rs --strict\n\n").unwrap();
        assert!(rest.contains("Project instructions"));
        assert!(rest.contains("Follow workspace conventions"));
        assert!(rest.contains("Tests pass"));
        assert!(rest.ends_with("[Style update]"));

        let empty_args = assemble_turn_prompt(
            String::new(),
            true,
            true,
            None,
            &[],
            Some("Follow workspace conventions"),
            "en",
        );
        assert!(empty_args.starts_with("\n\nProject instructions"));
    }

    #[test]
    fn regular_turn_prepends_project_instructions_and_persona_note() {
        let prompt = assemble_turn_prompt(
            "fix the bug".into(),
            false,
            true,
            Some("[Style update]"),
            &[],
            Some("Follow workspace conventions"),
            "en",
        );
        assert!(prompt.starts_with("Project instructions"));
        assert!(prompt.ends_with("[Style update]\n\nfix the bug"));
    }

    #[test]
    fn wake_turn_places_style_update_before_quoted_inbox_without_trailing_blank_lines() {
        let peer = InboxItem {
            id: "msg-2".into(),
            target_seat_id: "seat-1".into(),
            from_seat_id: None,
            from_user: true,
            sender_name: "Guild Master".into(),
            kind: InboxKind::Handoff,
            text: "Assigned whiteboard tasks".into(),
            post_id: "post-2".into(),
            root_id: "root-2".into(),
            depth: 0,
            created_at: chrono::Utc::now(),
            state: InboxState::Pending,
            delivered_at: None,
            delivered_op_id: None,
            drop_reason: None,
        };
        let prompt = assemble_turn_prompt(
            String::new(),
            false,
            true,
            Some("[语言设置更新] 请使用简体中文"),
            &[peer],
            None,
            "zh-CN",
        );
        assert!(prompt.starts_with("[语言设置更新] 请使用简体中文\n\n"));
        assert!(prompt.contains("Assigned whiteboard tasks"));
        assert!(!prompt.ends_with("\n\n"));
    }

    #[test]
    fn resumed_upgraded_acp_session_with_unknown_locale_sends_one_language_note() {
        // Upgraded/resumed ACP conversation lacking a `session_locales` row: send note once & record.
        let (send, record, changed) =
            plan_session_locale_delivery(true, true, None, "zh-CN", true, HarnessKind::Acp);
        assert!(send, "unknown prior locale on resume must send language note");
        assert!(record, "must record locale after sending");
        assert!(!changed);

        // Next turn after locale is recorded: steady state, no duplicate note.
        let (send2, record2, changed2) = plan_session_locale_delivery(
            true,
            true,
            Some("zh-CN"),
            "zh-CN",
            true,
            HarnessKind::Acp,
        );
        assert!(!send2 && !record2 && !changed2);

        // Switching language on a resumed session: sends note and updates recorded locale.
        let (send3, record3, changed3) =
            plan_session_locale_delivery(true, true, Some("en"), "zh-CN", true, HarnessKind::Acp);
        assert!(send3 && record3 && changed3);
    }

    #[tokio::test]
    async fn hydrate_from_store_seeds_resumable_session_id_and_clears_on_repo_invalidation() {
        use super::launch_trust;
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon.store().get_seat("seat-gemini-lead").await.unwrap();
        let project = daemon.store().get_project(&seat.project_id).await.unwrap();
        let cwd = daemon
            .runtime()
            .worktrees
            .app_folder_path(&project.id)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let trust_profile = launch_trust(seat.trust_profile, project.repo_trust_hash.as_deref());
        daemon
            .store()
            .record_harness_session(
                &"conn-hydrate-ctx".into(),
                &seat.seat_id,
                seat.harness,
                "1.5.30",
                "acp-v1-agy-1.5",
                Some("sess-resumable-ctx"),
                &cwd,
                trust_profile,
                None,
                1,
            )
            .await
            .unwrap();
        daemon
            .store()
            .close_harness_session(&"conn-hydrate-ctx".into())
            .await
            .unwrap();

        daemon.runtime().hydrate_from_store().await.unwrap();
        let snap = daemon.runtime().get_snapshot(&seat.seat_id).await.unwrap();
        assert_eq!(
            snap.fence.harness_session_id.as_deref(),
            Some("sess-resumable-ctx"),
            "hydrate_from_store must seed valid resumable session ID for sleeping seats"
        );

        daemon
            .runtime()
            .invalidate_project_resume_bindings(&seat.project_id)
            .await;
        let cleared = daemon.runtime().get_snapshot(&seat.seat_id).await.unwrap();
        assert_eq!(
            cleared.fence.harness_session_id, None,
            "invalidating project resume bindings must clear stopped seat session ID"
        );
    }

    #[tokio::test]
    async fn pinned_session_compatibility_rejects_stale_policy_revision() {
        use super::{is_pinned_session_compatible, pinned};
        use acr_core::runtime::SessionFence;
        use acr_drivers::AgentDriver;
        use std::sync::Arc;
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon.store().get_seat("seat-gpt-lead").await.unwrap();
        let driver = acr_drivers::FakeDriver::new(HarnessKind::Codex);
        let plan = driver
            .prepare_launch(acr_drivers::DriverLaunchRequest {
                connection_id: "conn-pol-rev".into(),
                seat_id: seat.seat_id.clone(),
                harness: HarnessKind::Codex,
                daemon_epoch: daemon.daemon_epoch(),
                conn_gen: 1,
                canonical_cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                model_slug: seat.model_slug.clone(),
                effort: seat.effort.clone(),
                approval_mode: seat.approval_mode,
                autonomy_mode: seat.autonomy_mode,
                collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
                trust_profile: seat.trust_profile,
                resume_binding: None,
                mcp_config_path: None,
                world_skill_dir: None,
                port_base: 0,
                env_allowlist: std::collections::BTreeMap::new(),
            })
            .await
            .unwrap();
        let (session, channels) = driver.spawn_session(plan).await.unwrap();
        let pinned = pinned::PinnedSessionResources {
            seat: seat.clone(),
            session: Arc::from(session),
            fence: SessionFence {
                connection_id: "conn-pol-rev".into(),
                seat_id: seat.seat_id.clone(),
                daemon_epoch: daemon.daemon_epoch(),
                conn_gen: 1,
                harness_session_id: Some("fake-pol-sid".into()),
            },
            channels,
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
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
            conversation: Some("fake-pol-sid".into()),
            locale: "zh-CN".into(),
            policy_revision: 5,
        };
        assert!(is_pinned_session_compatible(
            &pinned,
            &seat,
            seat.trust_profile,
            "zh-CN",
            5
        ));
        assert!(
            !is_pinned_session_compatible(&pinned, &seat, seat.trust_profile, "zh-CN", 6),
            "bumped project policy_revision must force pinned session reconnect"
        );
    }

    #[tokio::test]
    async fn trust_revocation_clears_session_id_after_running_and_pinned_teardown_without_clobbering_newer_or_sleep(
    ) {
        use super::{pinned, ResumeBinding, SessionBindingState, TransportState};
        use acr_core::runtime::SessionFence;
        use acr_drivers::AgentDriver;
        use std::sync::Arc;

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat_a = daemon.store().get_seat("seat-gemini-lead").await.unwrap();
        let seat_b = daemon.store().get_seat("seat-gpt-lead").await.unwrap();
        assert_eq!(seat_a.project_id, seat_b.project_id);

        // Path A: running seat gets trust revoked first, then completes teardown.
        let running_fence = SessionFence {
            connection_id: "conn-running-revoke-1".into(),
            seat_id: seat_a.seat_id.clone(),
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 1,
            harness_session_id: Some("sess-running-revoke-1".into()),
        };
        daemon
            .runtime()
            .update_seat_axes_with_fence(
                &seat_a.seat_id,
                TransportState::Connected,
                SessionBindingState::Bound,
                Some(running_fence.clone()),
                None,
                Vec::new(),
                None,
                Vec::new(),
            )
            .await;
        daemon.runtime().resume_bindings.write().await.insert(
            seat_a.seat_id.clone(),
            ResumeBinding {
                claude_fork: None,
                harness_session_id: "sess-running-revoke-1".into(),
                canonical_cwd: "/tmp/revoke-a".into(),
                trust_profile: seat_a.trust_profile,
                fork_session: false,
            },
        );

        // Path B: parked pinned seat gets trust revoked first, then shuts down asynchronously.
        let driver = acr_drivers::FakeDriver::new(HarnessKind::Codex);
        let plan = driver
            .prepare_launch(acr_drivers::DriverLaunchRequest {
                connection_id: "conn-pinned-revoke-2".into(),
                seat_id: seat_b.seat_id.clone(),
                harness: HarnessKind::Codex,
                daemon_epoch: daemon.daemon_epoch(),
                conn_gen: 2,
                canonical_cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                model_slug: seat_b.model_slug.clone(),
                effort: seat_b.effort.clone(),
                approval_mode: seat_b.approval_mode,
                autonomy_mode: seat_b.autonomy_mode,
                collaboration_mode: acr_core::domain::CollaborationMode::GuildSwarm,
                trust_profile: seat_b.trust_profile,
                resume_binding: None,
                mcp_config_path: None,
                world_skill_dir: None,
                port_base: 0,
                env_allowlist: std::collections::BTreeMap::new(),
            })
            .await
            .unwrap();
        let (session, channels) = driver.spawn_session(plan).await.unwrap();
        let pinned_fence = SessionFence {
            connection_id: "conn-pinned-revoke-2".into(),
            seat_id: seat_b.seat_id.clone(),
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 2,
            harness_session_id: Some("sess-pinned-revoke-2".into()),
        };
        daemon
            .runtime()
            .update_seat_axes_with_fence(
                &seat_b.seat_id,
                TransportState::Connected,
                SessionBindingState::Bound,
                Some(pinned_fence.clone()),
                None,
                Vec::new(),
                None,
                Vec::new(),
            )
            .await;
        let (_shutdown_tx, shutdown_rx) = tokio::sync::broadcast::channel(1);
        daemon
            .runtime()
            .park_pinned_session(
                pinned::PinnedSessionResources {
                    seat: seat_b.clone(),
                    session: Arc::from(session),
                    fence: pinned_fence,
                    channels,
                    cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                    trust_profile: seat_b.trust_profile,
                    leased_worktree: false,
                    mcp_config_path: None,
                    world_skill_dir: None,
                    briefing: acr_core::briefing::SeatBriefingSnapshot {
                        persona_section: None,
                        world_prompt: None,
                        tools: Vec::new(),
                        working_folder: None,
                        launch: acr_core::briefing::DriverLaunchDetails::default(),
                        approval_mode: seat_b.approval_mode,
                        autonomy_mode: seat_b.autonomy_mode,
                        autonomy_settings: std::collections::BTreeMap::new(),
                        requested_model: None,
                        effort: None,
                        actual_model: None,
                        actual_effort: None,
                        native_session_id: None,
                        project_instruction_files: Vec::new(),
                        trust_profile: seat_b.trust_profile,
                        blocked_code: None,
                        asks_questions: acr_core::domain::AsksQuestions::Native,
                    },
                    isolate_project_config: false,
                    pre_spawn_marker: "fake-marker".into(),
                    active_worktree: None,
                    conversation: Some("sess-pinned-revoke-2".into()),
                    locale: "zh-CN".into(),
                    policy_revision: 1,
                },
                shutdown_rx,
            )
            .await;

        // Revoke project trust BEFORE either session completes teardown.
        daemon
            .runtime()
            .interrupt_project_for_trust(&seat_a.project_id)
            .await
            .unwrap();

        // Now complete Path A teardown after trust revocation.
        daemon
            .runtime()
            .finalize_stopped_seat_axes(&seat_a.seat_id, running_fence)
            .await;
        let snap_a = daemon.runtime().get_snapshot(&seat_a.seat_id).await.unwrap();
        assert_eq!(snap_a.transport, TransportState::Stopped);
        assert_eq!(
            snap_a.fence.harness_session_id, None,
            "running seat teardown after trust revocation must clear harness_session_id"
        );

        // Wait for Path B pinned session to finish async teardown.
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        let snap_b = loop {
            let snap = daemon.runtime().get_snapshot(&seat_b.seat_id).await.unwrap();
            if snap.transport == TransportState::Stopped
                && snap.binding == SessionBindingState::Unbound
            {
                break snap;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "pinned session must stop after project trust revocation"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        };
        assert_eq!(
            snap_b.fence.harness_session_id, None,
            "pinned seat teardown after trust revocation must clear harness_session_id"
        );

        // Path C: normal sleep without revocation preserves harness_session_id.
        let normal_fence = SessionFence {
            connection_id: "conn-normal-sleep-3".into(),
            seat_id: seat_a.seat_id.clone(),
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 3,
            harness_session_id: Some("sess-normal-sleep-3".into()),
        };
        daemon
            .runtime()
            .finalize_stopped_seat_axes(&seat_a.seat_id, normal_fence)
            .await;
        let snap_sleep = daemon.runtime().get_snapshot(&seat_a.seat_id).await.unwrap();
        assert_eq!(
            snap_sleep.fence.harness_session_id.as_deref(),
            Some("sess-normal-sleep-3"),
            "normal sleep must retain harness_session_id"
        );

        // Path D: late teardown from an older invalidated connection must not clobber a newer live connection.
        let newer_fence = SessionFence {
            connection_id: "conn-newer-live-4".into(),
            seat_id: seat_a.seat_id.clone(),
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 4,
            harness_session_id: Some("sess-newer-live-4".into()),
        };
        daemon
            .runtime()
            .update_seat_axes_with_fence(
                &seat_a.seat_id,
                TransportState::Connected,
                SessionBindingState::Bound,
                Some(newer_fence.clone()),
                None,
                Vec::new(),
                None,
                Vec::new(),
            )
            .await;
        daemon
            .runtime()
            .invalidated_resume_connections
            .lock()
            .unwrap()
            .insert("conn-stale-old-2".into(), std::time::Instant::now());
        daemon
            .runtime()
            .finalize_stopped_seat_axes(
                &seat_a.seat_id,
                SessionFence {
                    connection_id: "conn-stale-old-2".into(),
                    seat_id: seat_a.seat_id.clone(),
                    daemon_epoch: daemon.daemon_epoch(),
                    conn_gen: 2,
                    harness_session_id: Some("sess-stale-old-2".into()),
                },
            )
            .await;
        let snap_newer = daemon.runtime().get_snapshot(&seat_a.seat_id).await.unwrap();
        assert_eq!(snap_newer.transport, TransportState::Connected);
        assert_eq!(snap_newer.fence.connection_id, "conn-newer-live-4");
        assert_eq!(
            snap_newer.fence.harness_session_id.as_deref(),
            Some("sess-newer-live-4"),
            "late teardown of older connection must never clobber a newer connection"
        );
    }

    #[tokio::test]
    async fn trust_revocation_arriving_mid_natural_teardown_clears_session_id_and_pruning_keeps_inflight(
    ) {
        use super::{SessionBindingState, TransportState};
        use acr_core::runtime::SessionFence;

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat = daemon.store().get_seat("seat-gemini-lead").await.unwrap();

        let inflight_fence = SessionFence {
            connection_id: "conn-mid-teardown-1".into(),
            seat_id: seat.seat_id.clone(),
            daemon_epoch: daemon.daemon_epoch(),
            conn_gen: 1,
            harness_session_id: Some("sess-mid-teardown-1".into()),
        };
        daemon
            .runtime()
            .update_seat_axes_with_fence(
                &seat.seat_id,
                TransportState::Connected,
                SessionBindingState::Bound,
                Some(inflight_fence.clone()),
                None,
                Vec::new(),
                None,
                Vec::new(),
            )
            .await;

        // Start natural teardown and pause right after its async `stay_awake` reads, BEFORE it
        // acquires `self.seats.write()`.
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let runtime = daemon.runtime().clone();
        let seat_id = seat.seat_id.clone();
        let teardown_task = tokio::spawn(async move {
            runtime
                .finalize_stopped_seat_axes_inner(
                    &seat_id,
                    inflight_fence,
                    Some((ready_tx, resume_rx)),
                )
                .await;
        });

        ready_rx.await.expect("teardown reached pre-commit pause");

        // Inject >4096 aged entries to also verify pruning never drops the in-flight connection.
        {
            let mut invalid = daemon
                .runtime()
                .invalidated_resume_connections
                .lock()
                .unwrap();
            let old_stamp = std::time::Instant::now()
                .checked_sub(std::time::Duration::from_secs(7200))
                .unwrap_or_else(std::time::Instant::now);
            for i in 0..4100 {
                invalid.insert(format!("aged-conn-{i}"), old_stamp);
            }
        }

        // Revoke project trust while the seat is still `Connected` and natural teardown is mid-flight.
        daemon
            .runtime()
            .interrupt_project_for_trust(&seat.project_id)
            .await
            .unwrap();
        // Trigger a second invalidation pass after >4096 entries to confirm the live connection
        // survives map pruning.
        daemon
            .runtime()
            .invalidate_project_resume_bindings(&seat.project_id)
            .await;

        let _ = resume_tx.send(());
        teardown_task.await.unwrap();

        let snap = daemon.runtime().get_snapshot(&seat.seat_id).await.unwrap();
        assert_eq!(snap.transport, TransportState::Stopped);
        assert_eq!(
            snap.fence.harness_session_id, None,
            "trust revocation arriving mid-natural-teardown must still clear harness_session_id"
        );
    }
}

#[cfg(test)]
mod coin_activity_tests {
    use super::*;

    fn operation(seat_id: &str, target_thread: ThreadScope) -> OperationRecord {
        OperationRecord {
            op_id: "op-direct".into(),
            seat_id: seat_id.into(),
            principal_id: "desktop".into(),
            client_request_id: "req-direct".into(),
            request_digest: String::new(),
            root_causal_id: "root-direct".into(),
            target_thread,
            kind: OperationKind::SubagentDirectTurn,
            state: OperationState::Accepted,
            connection_id: None,
            conn_gen: None,
            harness_session_id: None,
            harness_turn_id: None,
            daemon_epoch: 1,
            input_ref: None,
            summary: None,
            created_at: Utc::now(),
            terminal_at: None,
        }
    }

    #[tokio::test]
    async fn a_turn_sent_straight_to_a_subagent_mints_once_as_that_subagent() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let runtime = daemon.runtime();
        let seat_id = "seat-gpt-lead";
        let seat = daemon.store().get_seat(seat_id).await.unwrap();
        runtime.reflect_managed_seat(&seat).await;
        let direct = ThreadScope::Child {
            child_id: "c1".into(),
            native_thread_id: Some("thread-c1".into()),
        };
        {
            let mut seats = runtime.seats.write().await;
            let snapshot = seats.get_mut(seat_id).unwrap();
            snapshot.active_operation = Some(operation(seat_id, direct));
            snapshot.derived_animation = DerivedAnimationState::RunningTurn;
        }
        let activity = runtime
            .coin_activity()
            .await
            .into_iter()
            .find(|activity| activity.seat_id == seat_id)
            .unwrap();
        assert!(!activity.turn_running, "the lead is not working on a direct turn");
        assert!(activity.busy);
        assert_eq!(activity.running_children, ["c1"]);

        // A lead turn on the same seat still mints as the lead.
        {
            let mut seats = runtime.seats.write().await;
            let snapshot = seats.get_mut(seat_id).unwrap();
            snapshot.active_operation = Some(operation(seat_id, ThreadScope::Lead));
        }
        let activity = runtime
            .coin_activity()
            .await
            .into_iter()
            .find(|activity| activity.seat_id == seat_id)
            .unwrap();
        assert!(activity.turn_running, "a lead turn still mints as the lead");
        assert!(activity.running_children.is_empty());
    }
}

#[cfg(test)]
mod quota_hold_recovery_tests {
    use super::*;
    use acr_core::commands::PromptInputEnvelope;
    use acr_core::domain::DispatchTarget;
    use acr_core::policy::{
        OperationAdmissionRequest, PromptDelivery, PromptHold, PromptQueueOutcome,
        SetSeatModelRequest,
    };

    #[tokio::test]
    async fn quota_held_admission_queues_and_recovers_on_reset_or_model_switch() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let runtime = daemon.runtime();
        let epoch = daemon.daemon_epoch();
        let seat_id = "seat-claude-lead";
        let seat = daemon.store().get_seat(seat_id).await.unwrap();
        runtime.reflect_managed_seat(&seat).await;

        // 1. Active future rate limit marks fresh user prompts as Queued + UsageLimit.
        let future_reset = Utc::now() + chrono::Duration::minutes(30);
        runtime
            .reflect_auth_state(
                seat_id,
                &AuthState::RateLimited {
                    bucket: "five_hour".into(),
                    reset_at: Some(future_reset),
                },
            )
            .await;
        let ack = daemon
            .admit_operation(
                &Principal::Desktop,
                OperationAdmissionRequest {
                    client_request_id: "req-quota-held-1".into(),
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "Queue while rate limited".into(),
                        attributed_context: Vec::new(),
                    },
                    target: DispatchTarget::Seat {
                        seat_id: seat_id.into(),
                    },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                    artifact_mentions: Vec::new(),
                    attachment_ids: Vec::new(),
                },
            )
            .await
            .unwrap();
        assert_eq!(ack.delivery, PromptDelivery::Queued);
        assert_eq!(ack.queue_position, Some(1));
        let queued = daemon
            .list_queued_prompts(&Principal::Desktop, seat_id)
            .await
            .unwrap();
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].held, Some(PromptHold::UsageLimit));
        // An explicit manual retry on an idle quota-held seat clears the cached limit and starts it.
        assert_eq!(
            daemon
                .steer_queued_prompt(&Principal::Desktop, &ack.operation_id, epoch)
                .await
                .unwrap(),
            PromptQueueOutcome::Started
        );
        assert_eq!(runtime.seat_auth_state(seat_id).await, AuthState::Ok);
        let queued = daemon
            .list_queued_prompts(&Principal::Desktop, seat_id)
            .await
            .unwrap();
        assert_eq!(queued[0].held, None);

        // 2. Once reset_at elapses, sweeping clears auth_state to Ok and removes UsageLimit hold.
        let elapsed_reset = Utc::now() - chrono::Duration::seconds(1);
        runtime
            .reflect_auth_state(
                seat_id,
                &AuthState::RateLimited {
                    bucket: "five_hour".into(),
                    reset_at: Some(elapsed_reset),
                },
            )
            .await;
        let _ = runtime.sweep_expired_quota_holds().await;
        assert_eq!(runtime.seat_auth_state(seat_id).await, AuthState::Ok);
        let queued = daemon
            .list_queued_prompts(&Principal::Desktop, seat_id)
            .await
            .unwrap();
        assert_eq!(queued[0].held, None);

        // 3. Model-scoped limit clears immediately when the user switches to an unaffected model.
        daemon
            .set_seat_model(
                &Principal::Desktop,
                seat_id,
                SetSeatModelRequest {
                    expected_daemon_epoch: epoch,
                    model_id: "claude-sonnet-5".into(),
                    effort: None,
                },
            )
            .await
            .unwrap();
        runtime
            .reflect_auth_state(
                seat_id,
                &AuthState::QuotaExhausted {
                    bucket: "model/sonnet/seven_day_sonnet".into(),
                    reset_at: Some(future_reset),
                },
            )
            .await;
        assert!(runtime.is_seat_quota_held(seat_id).await);
        daemon
            .set_seat_model(
                &Principal::Desktop,
                seat_id,
                SetSeatModelRequest {
                    expected_daemon_epoch: epoch,
                    model_id: "claude-opus-5".into(),
                    effort: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(runtime.seat_auth_state(seat_id).await, AuthState::Ok);
        assert!(!runtime.is_seat_quota_held(seat_id).await);

        daemon.graceful_shutdown().await.unwrap();
    }
}
