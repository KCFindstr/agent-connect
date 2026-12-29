//! Usage limits: which agents one holds back, when it ends, and the turns that continue after it.
//!
//! An agent's `auth_state` is the only live record of its limit. Drivers and health probes set it,
//! the dispatch loop lifts it once its reset time has passed, and every start of a turn checks it.

use super::*;
use crate::harness_health::{auth_after_probe, is_signed_out, local_auth_key, signed_out_state};
use acr_core::harness_health::{HarnessAuth, HarnessHealth, HarnessInstallState};
use acr_core::inbox::ChainWaitReason;
use acr_core::prompt_templates::render_quota_resume_prompt;
use acr_core::runtime::QuotaResume;
use acr_core::sqlite::chat::ChatContent;

/// Why a background `probe_health` call was started, so `apply_probe` updates the matching timer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeReason {
    /// Waiting for CLI installation or sign-in (short exponential backoff 30s..240s).
    Readiness,
    /// Waiting for usage-limit recovery (`quota.recheckMinutes`, default 60m).
    Quota,
}

/// Whether a CLI takes work, as its last health probe or turn showed.
#[derive(Default)]
pub(super) struct CliReadiness {
    ready: Option<bool>,
    checking: bool,
    active_probe: Option<ProbeReason>,
    /// Failure streak for sign-in / readiness checks only (never incremented by quota limits).
    failures: u32,
    next_readiness_probe: Option<chrono::DateTime<Utc>>,
    /// Anchor timestamp for periodic quota recovery rechecks: next probe runs at
    /// `quota_anchor + quota.recheckMinutes`. Never reset by toggling auto-continue.
    quota_anchor: Option<chrono::DateTime<Utc>>,
}

/// Minimum allowed quota recheck interval (minutes) to protect against CLI rate-limiting.
const MIN_QUOTA_RECHECK_MINUTES: u32 = 30;

/// Cached banked reset credits per CLI harness.
#[derive(Clone)]
pub(super) struct CachedQuotaResets {
    pub(super) checked_at: std::time::Instant,
    pub(super) generation: u64,
    pub(super) resets: Option<acr_core::quota_resets::QuotaResets>,
}

/// A usage limit in force. `reset_at` is `None` when the CLI named no reset time.
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageLimit {
    pub(crate) reset_at: Option<chrono::DateTime<Utc>>,
}

/// Claude's own short pause before it retries a request. It is not a used-up limit.
const CLAUDE_RETRY_BUCKET: &str = "rate_limit";

fn quota_holds_at(state: &AuthState, now: chrono::DateTime<Utc>) -> bool {
    state
        .limit()
        .is_some_and(|(_, reset_at)| reset_at.is_none_or(|at| at > now))
}

fn earliest(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    a.into_iter().chain(b).min()
}

impl RuntimeManager {
    pub(super) async fn seat_auth_state(&self, seat_id: &str) -> AuthState {
        self.seats
            .read()
            .await
            .get(seat_id)
            .map(|snapshot| snapshot.auth_state.clone())
            .unwrap_or_default()
    }

    pub(crate) async fn reflect_auth_state(&self, seat_id: &str, auth: &AuthState) {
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
            if !quota_holds_at(auth, Utc::now()) {
                self.notify_dispatch();
            }
        }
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
        if let Some((bucket, _)) = auth_state.limit() {
            let active_model = session.reported_model().await;
            if !acr_core::harness_health::quota_bucket_applies(
                bucket,
                active_model.as_deref().or(Some(&seat.model_slug)),
            ) {
                return;
            }
            if bucket != CLAUDE_RETRY_BUCKET && quota_holds_at(&auth_state, Utc::now()) {
                let mut states = self.cli_readiness.lock().await;
                states
                    .entry(seat.harness)
                    .or_default()
                    .quota_anchor
                    .get_or_insert_with(Utc::now);
            }
        }
        self.set_account_auth_state(provider, account_id, auth_state.clone())
            .await;
        self.reflect_auth_state(&seat.seat_id, &auth_state).await;
        self.notify_dispatch();
    }

    pub(super) async fn record_cli_sign_out(&self, seat: &SeatInstance) {
        let auth = signed_out_state();
        self.set_account_auth_state(
            "local_cli".into(),
            local_auth_key(seat.harness).into(),
            auth.clone(),
        )
        .await;
        self.reflect_auth_state(&seat.seat_id, &auth).await;
    }

    /// A finished turn proves that the CLI is signed in and takes work, also when the next probe
    /// cannot tell. It clears the sign-out on this CLI's account and on each of its seats. On its
    /// own seat it also clears a limit, unless that one resets later.
    pub(super) async fn record_cli_turn_completed(&self, seat: &SeatInstance) {
        if matches!(seat.harness, HarnessKind::Acp | HarnessKind::Grok) {
            self.schedule_poll_quota_refresh(seat.harness).await;
        }
        self.inbox_launch_retry.lock().await.remove(&seat.seat_id);
        if let Some(cli) = self.cli_readiness.lock().await.get_mut(&seat.harness) {
            cli.ready = Some(true);
            cli.failures = 0;
        }
        let now = Utc::now();
        let auth = self.seat_auth_state(&seat.seat_id).await;
        if auth == AuthState::Unknown
            || auth
                .limit()
                .is_some_and(|(_, reset_at)| reset_at.is_none_or(|at| at <= now))
        {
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

    /// Whether this limit is in force at `now` for the model the seat uses.
    async fn seat_quota_applies(
        &self,
        seat_id: &str,
        auth: &AuthState,
        now: chrono::DateTime<Utc>,
    ) -> bool {
        let Some((bucket, _)) = auth.limit().filter(|_| quota_holds_at(auth, now)) else {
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

    /// The usage limit that holds this seat back now, if any.
    pub(super) async fn usage_limit(&self, seat_id: &str) -> Option<UsageLimit> {
        let auth = self.seat_auth_state(seat_id).await;
        if !self.seat_quota_applies(seat_id, &auth, Utc::now()).await {
            return None;
        }
        auth.limit().map(|(_, reset_at)| UsageLimit { reset_at })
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
        let auth = self.seat_auth_state(seat_id).await;
        if auth.limit().is_some() && !quota_holds_at(&auth, Utc::now()) {
            self.reflect_auth_state(seat_id, &AuthState::Ok).await;
        }
    }

    /// Lifts a limit that applies only to a model the seat no longer uses.
    pub(crate) async fn reconcile_seat_model_auth(&self, seat_id: &str) {
        let auth = self.seat_auth_state(seat_id).await;
        if auth
            .limit()
            .is_some_and(|(bucket, _)| bucket.starts_with("model/"))
            && !self.seat_quota_applies(seat_id, &auth, Utc::now()).await
        {
            self.reflect_auth_state(seat_id, &AuthState::Ok).await;
        }
    }

    async fn quota_recheck_interval(&self, harness: HarnessKind) -> Duration {
        let minutes = self
            .store
            .load_guild_settings()
            .await
            .map(|settings| settings.effective_quota_recheck_minutes(Some(harness)))
            .unwrap_or(60)
            .max(MIN_QUOTA_RECHECK_MINUTES);
        Duration::minutes(i64::from(minutes))
    }

    /// Lifts every limit whose reset time has passed. Any seat waiting on a usage limit
    /// (with or without a known reset time) triggers at most one periodic recheck per CLI at
    /// `quota.recheckMinutes`. Returns when the next limit or recheck may end, in epoch ms.
    pub(super) async fn sweep_expired_quota_holds(self: &Arc<Self>) -> Option<i64> {
        let now = Utc::now();
        let mut expired = Vec::new();
        let mut held_seats: Vec<(SeatId, AuthState)> = Vec::new();
        let mut next_due: Option<i64> = None;
        for runtime in self.seats.read().await.values() {
            match runtime.auth_state.limit() {
                Some((_, Some(at))) if at <= now => expired.push(runtime.seat_id.clone()),
                Some((bucket, Some(at))) => {
                    next_due = earliest(next_due, Some(at.timestamp_millis()));
                    if bucket != CLAUDE_RETRY_BUCKET {
                        held_seats.push((runtime.seat_id.clone(), runtime.auth_state.clone()));
                    }
                }
                Some((bucket, None)) => {
                    if bucket != CLAUDE_RETRY_BUCKET {
                        held_seats.push((runtime.seat_id.clone(), runtime.auth_state.clone()));
                    }
                }
                None => {}
            }
        }
        for seat_id in expired {
            self.reflect_auth_state(&seat_id, &AuthState::Ok).await;
        }
        let mut held_harnesses = std::collections::HashSet::new();
        let mut active_held = Vec::new();
        for (seat_id, auth) in held_seats {
            if !self.seat_quota_applies(&seat_id, &auth, now).await {
                continue;
            }
            if let Ok(seat) = self.store.get_seat(&seat_id).await {
                held_harnesses.insert(seat.harness);
                active_held.push(seat);
            }
        }
        {
            let mut states = self.cli_readiness.lock().await;
            for (harness, cli) in states.iter_mut() {
                if !held_harnesses.contains(harness) {
                    cli.quota_anchor = None;
                }
            }
        }
        if active_held.is_empty() {
            return next_due;
        }
        let queued = self
            .store
            .seats_with_queued_operations()
            .await
            .unwrap_or_default();
        let mut checked_harnesses = std::collections::HashSet::new();
        for seat in active_held
            .into_iter()
            .filter(|seat| queued.contains(&seat.seat_id))
        {
            if !checked_harnesses.insert(seat.harness) {
                continue;
            }
            if let Some(driver) = self.drivers.read().await.get(seat.harness) {
                let interval = self.quota_recheck_interval(seat.harness).await;
                let next = self
                    .request_quota_probe(seat.harness, driver, now, interval)
                    .await;
                next_due = earliest(next_due, next);
            }
        }
        next_due
    }

    /// Starts a sign-in / readiness health probe of this CLI, using exponential backoff
    /// (30s..240s). Never touches the quota recheck timer.
    async fn request_readiness_probe(
        self: &Arc<Self>,
        harness: HarnessKind,
        driver: Arc<dyn AgentDriver>,
        now: chrono::DateTime<Utc>,
    ) -> Option<i64> {
        let mut states = self.cli_readiness.lock().await;
        let cli = states.entry(harness).or_default();
        if !cli.checking && cli.next_readiness_probe.is_none_or(|at| at <= now) {
            cli.checking = true;
            cli.active_probe = Some(ProbeReason::Readiness);
            let manager = Arc::downgrade(self);
            tokio::spawn(async move {
                let health = driver.probe_health().await;
                if let Some(manager) = manager.upgrade() {
                    manager.apply_probe(&health).await;
                }
            });
        }
        cli.next_readiness_probe
            .filter(|at| *at > now)
            .map(|at| at.timestamp_millis())
    }

    /// Schedules or starts at most one periodic quota-recovery health probe for `harness` every
    /// `interval` (`quota.recheckMinutes`). Anchors on first call without probing immediately, so
    /// hitting a limit or toggling auto-continue never triggers an immediate probe.
    async fn request_quota_probe(
        self: &Arc<Self>,
        harness: HarnessKind,
        driver: Arc<dyn AgentDriver>,
        now: chrono::DateTime<Utc>,
        interval: Duration,
    ) -> Option<i64> {
        let mut states = self.cli_readiness.lock().await;
        let cli = states.entry(harness).or_default();
        let anchor = *cli.quota_anchor.get_or_insert(now);
        let next_at = anchor + interval;
        if !cli.checking && next_at <= now {
            cli.checking = true;
            cli.active_probe = Some(ProbeReason::Quota);
            let manager = Arc::downgrade(self);
            tokio::spawn(async move {
                let health = driver.probe_health().await;
                if let Some(manager) = manager.upgrade() {
                    manager.apply_probe(&health).await;
                }
            });
            return Some((now + interval).timestamp_millis());
        }
        if cli.checking && next_at <= now {
            // Probe is already running for this CLI; wait for `apply_probe` to notify the
            // dispatch loop instead of returning a past deadline that causes 1ms spinning.
            return None;
        }
        Some(next_at.timestamp_millis())
    }

    /// Applies what a health probe found to the CLI's account and its seats. Readiness backoff
    /// and quota recheck timers are maintained independently.
    pub async fn apply_probe(&self, health: &HarnessHealth) {
        let account_changed = {
            let mut guard = self.provider_smart_health.write().await;
            let changed = guard.get(&health.harness).is_some_and(|prev| {
                prev.account_label != health.account_label
                    || (prev.auth == HarnessAuth::SignedIn) != (health.auth == HarnessAuth::SignedIn)
            });
            guard.insert(health.harness, health.clone());
            changed
        };
        if account_changed || health.auth != HarnessAuth::SignedIn {
            self.quota_resets_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&health.harness);
            if health.auth != HarnessAuth::SignedIn {
                if let Ok(reg) = self.drivers.try_read() {
                    if let Some(driver) = reg.get(health.harness) {
                        driver.clear_cached_quota_resets();
                    }
                }
            }
        }
        let account = {
            let mut accounts = self.account_auth.write().await;
            let current = accounts
                .entry((
                    "local_cli".to_owned(),
                    local_auth_key(health.harness).to_owned(),
                ))
                .or_default();
            if let Some(next) = auth_after_probe(current, health, None) {
                *current = next;
            }
            current.clone()
        };
        let now = Utc::now();
        let mut still_quota_limited = false;
        let seats = self.store.list_seats().await.unwrap_or_default();
        for seat in seats.iter().filter(|seat| seat.harness == health.harness) {
            let mut auth = self.seat_auth_state(&seat.seat_id).await;
            // A seat with no state of its own takes what is known about the CLI account.
            let next = auth_after_probe(&auth, health, health.quota_model(&seat.model_slug))
                .or_else(|| {
                    (auth == AuthState::Unknown && account != AuthState::Unknown)
                        .then(|| account.clone())
                });
            if let Some(next) = next {
                self.reflect_auth_state(&seat.seat_id, &next).await;
                auth = next;
            }
            if auth
                .limit()
                .is_some_and(|(bucket, _)| bucket != CLAUDE_RETRY_BUCKET)
                && self.seat_quota_applies(&seat.seat_id, &auth, now).await
            {
                still_quota_limited = true;
            }
        }
        let ready = matches!(
            health.state,
            HarnessInstallState::Ready
                | HarnessInstallState::UntestedVersion
                | HarnessInstallState::Outdated
        ) && health.auth != HarnessAuth::SignedOut;
        {
            let mut states = self.cli_readiness.lock().await;
            let cli = states.entry(health.harness).or_default();
            let reason = cli.active_probe.take();
            cli.ready = Some(ready);
            cli.checking = false;
            let finish_now = Utc::now();
            if reason != Some(ProbeReason::Quota) {
                cli.failures = if ready {
                    0
                } else {
                    cli.failures.saturating_add(1)
                };
                cli.next_readiness_probe = Some(
                    finish_now + Duration::seconds((15_i64 << cli.failures.min(4)).min(240)),
                );
            }
            if still_quota_limited {
                if reason == Some(ProbeReason::Quota) || cli.quota_anchor.is_none() {
                    cli.quota_anchor = Some(finish_now);
                }
            } else {
                cli.quota_anchor = None;
            }
        }
        self.notify_dispatch();
    }

    /// Applies an active user-initiated usage read (`read_provider_usage`) to seats of `harness`
    /// using the exact same recovery semantics as [`apply_probe`] (including per-model limits).
    ///
    /// When any seat remains quota-limited, `quota_anchor` and readiness backoff are left
    /// completely untouched so the background recheck timer stays on its own schedule.
    pub(crate) async fn apply_active_usage_recovery(
        &self,
        harness: HarnessKind,
        usage: &acr_core::history::ProviderUsage,
        quota_windows: &[acr_core::harness_health::HarnessQuotaWindow],
    ) {
        if usage.note.is_some()
            || (quota_windows.is_empty() && usage.windows.is_empty())
        {
            return;
        }
        let effective_windows: Vec<acr_core::harness_health::HarnessQuotaWindow> =
            if !quota_windows.is_empty() {
                quota_windows.to_vec()
            } else {
                usage
                    .windows
                    .iter()
                    .map(|window| {
                        let (model, label) = window
                            .bucket
                            .strip_prefix("model/")
                            .and_then(|rest| rest.split_once(':'))
                            .map(|(m, l)| (Some(m.to_owned()), l.to_owned()))
                            .unwrap_or_else(|| (None, window.bucket.clone()));
                        let used_percent = window.utilization.map(|u| (u * 100.0).clamp(0.0, 100.0));
                        acr_core::harness_health::HarnessQuotaWindow {
                            label,
                            used_percent,
                            window_minutes: window.window_minutes,
                            resets_at: window.resets_at,
                            gate: acr_core::harness_health::QuotaGate {
                                limited: used_percent.map(|used| used >= 100.0),
                                using_overage: false,
                                model,
                            },
                        }
                    })
                    .collect()
            };

        let mut health = self
            .provider_smart_health
            .read()
            .await
            .get(&harness)
            .cloned()
            .unwrap_or_else(|| HarnessHealth::new(harness, HarnessInstallState::Ready));
        health.auth = HarnessAuth::SignedIn;
        health.checked_at = usage.read_at;
        health.quota = effective_windows;

        let account = {
            let mut accounts = self.account_auth.write().await;
            let current = accounts
                .entry(("local_cli".to_owned(), local_auth_key(harness).to_owned()))
                .or_default();
            if let Some(next) = auth_after_probe(current, &health, None) {
                *current = next;
            }
            current.clone()
        };

        let now = Utc::now();
        let mut still_quota_limited = false;
        let mut any_changed = false;
        let seats = self.store.list_seats().await.unwrap_or_default();
        for seat in seats.iter().filter(|seat| seat.harness == harness) {
            let mut auth = self.seat_auth_state(&seat.seat_id).await;
            let next = auth_after_probe(&auth, &health, health.quota_model(&seat.model_slug))
                .or_else(|| {
                    (auth == AuthState::Unknown && account != AuthState::Unknown)
                        .then(|| account.clone())
                });
            if let Some(next) = next {
                if next != auth {
                    any_changed = true;
                }
                self.reflect_auth_state(&seat.seat_id, &next).await;
                auth = next;
            }
            if auth
                .limit()
                .is_some_and(|(bucket, _)| bucket != CLAUDE_RETRY_BUCKET)
                && self.seat_quota_applies(&seat.seat_id, &auth, now).await
            {
                still_quota_limited = true;
            }
        }
        if !still_quota_limited {
            let mut states = self.cli_readiness.lock().await;
            if let Some(cli) = states.get_mut(&harness) {
                cli.quota_anchor = None;
            }
            self.notify_dispatch();
        } else if any_changed {
            self.notify_dispatch();
        }
    }

    /// Immediately invalidates both daemon and driver banked-reset caches for `harness` (or all
    /// CLI harnesses when `None`). Called on account/config/env/path changes and reset redemption.
    pub(crate) fn invalidate_quota_resets_cache(&self, harness: Option<HarnessKind>) {
        self.driver_settings.bump_account_generation(harness);
        {
            let mut cache = self
                .quota_resets_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match harness {
                Some(h) => {
                    cache.remove(&h);
                }
                None => cache.clear(),
            }
        }
        if let Ok(reg) = self.drivers.try_read() {
            match harness {
                Some(h) => {
                    if let Some(driver) = reg.get(h) {
                        driver.clear_cached_quota_resets();
                    }
                }
                None => {
                    for h in crate::harness_health::HARNESSES {
                        if let Some(driver) = reg.get(h) {
                            driver.clear_cached_quota_resets();
                        }
                    }
                }
            }
        }
    }

    async fn quota_reset_lock(&self, harness: HarnessKind) -> Arc<Mutex<()>> {
        let mut locks = self.quota_reset_locks.lock().await;
        locks
            .entry(harness)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    /// Lists banked usage-limit resets across all registered CLI drivers that confirmed a count
    /// (including confirmed `availableCount == 0` with empty `credits`). Omits any CLI whose read
    /// failed or whose CLI response lacked the reset-credit field.
    ///
    /// - `refresh == false`: returns cached data (or passively observed data whose own
    ///   `observed_at` is under 60s old), querying the CLI otherwise.
    /// - `refresh == true`: re-queries CLIs with a 15s cooldown (bypassed after any reset attempt
    ///   or account/config/env change).
    pub(crate) async fn list_quota_resets(
        &self,
        refresh: bool,
    ) -> Vec<acr_core::quota_resets::QuotaResets> {
        let min_age = std::time::Duration::from_secs(if refresh { 15 } else { 60 });
        let mut out = Vec::new();
        for harness in crate::harness_health::HARNESSES {
            let Some(driver) = self.drivers.read().await.get(harness) else {
                continue;
            };
            let lock = self.quota_reset_lock(harness).await;
            let _guard = lock.lock().await;

            let start_gen = self.driver_settings.account_generation(harness);
            let cached_entry = self
                .quota_resets_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&harness)
                .cloned();
            let entry = if let Some(cached) = cached_entry
                .filter(|c| c.generation == start_gen && c.checked_at.elapsed() < min_age)
            {
                cached.resets
            } else if !refresh {
                let fresh_passive = driver.cached_quota_resets().await.and_then(|passive| {
                    let age = Utc::now().signed_duration_since(passive.observed_at);
                    if age >= Duration::seconds(-5) && age < Duration::seconds(60) {
                        let elapsed = age
                            .to_std()
                            .unwrap_or(std::time::Duration::ZERO);
                        let observed_instant = std::time::Instant::now()
                            .checked_sub(elapsed)
                            .unwrap_or_else(std::time::Instant::now);
                        Some((observed_instant, passive))
                    } else {
                        None
                    }
                });
                if let Some((observed_instant, passive)) = fresh_passive {
                    if self.driver_settings.account_generation(harness) == start_gen {
                        self.quota_resets_cache
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(
                                harness,
                                CachedQuotaResets {
                                    checked_at: observed_instant,
                                    generation: start_gen,
                                    resets: Some(passive.clone()),
                                },
                            );
                    }
                    Some(passive)
                } else {
                    let fetched = driver.read_quota_resets().await;
                    if self.driver_settings.account_generation(harness) == start_gen {
                        self.quota_resets_cache
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(
                                harness,
                                CachedQuotaResets {
                                    checked_at: std::time::Instant::now(),
                                    generation: start_gen,
                                    resets: fetched.clone(),
                                },
                            );
                    }
                    fetched
                }
            } else {
                let fetched = driver.read_quota_resets().await;
                if self.driver_settings.account_generation(harness) == start_gen {
                    self.quota_resets_cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(
                            harness,
                            CachedQuotaResets {
                                checked_at: std::time::Instant::now(),
                                generation: start_gen,
                                resets: fetched.clone(),
                            },
                        );
                }
                fetched
            };

            // Confirmed counts (including 0) are returned so the frontend can distinguish "0 left"
            // from "read failed / unsupported" (`None`, which is omitted).
            if let Some(resets) = entry {
                out.push(resets);
            }
        }
        out
    }

    /// Redeems one banked usage-limit reset on behalf of the user (never exposed to agent tools).
    /// Serialized per CLI; never auto-retries on ambiguous outcomes. Passes `idempotencyKey` and
    /// `creditId` verbatim so repeated user confirmation of an `Unknown` attempt is idempotent.
    pub(crate) async fn use_quota_reset(
        &self,
        request: &acr_core::quota_resets::UseQuotaResetRequest,
    ) -> CoreResult<acr_core::quota_resets::UseQuotaResetResult> {
        let idem = request.idempotency_key.trim();
        if idem.is_empty()
            || idem.len() > 128
            || !idem.bytes().all(|b| (0x21..=0x7E).contains(&b))
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "idempotencyKey must be a non-empty ASCII token (1..=128 chars)",
            ));
        }
        let credit_id = match request.credit_id.as_deref() {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty()
                    || trimmed.len() > 256
                    || trimmed.chars().any(char::is_control)
                {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "creditId must be a valid non-empty identifier",
                    ));
                }
                Some(trimmed)
            }
            None => None,
        };

        let driver = self
            .drivers
            .read()
            .await
            .get(request.harness)
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "Harness driver is unavailable",
                )
            })?;

        let lock = self.quota_reset_lock(request.harness).await;
        let _guard = lock.lock().await;

        // Clear BOTH daemon and driver caches unconditionally before and after the attempt
        // (whether outcome is Reset, Unknown, or Err) so the next `list_quota_resets` ALWAYS
        // queries the CLI fresh instead of serving a pre-attempt cached count.
        self.invalidate_quota_resets_cache(Some(request.harness));
        let raw_result = driver.use_quota_reset(credit_id, idem).await;
        self.invalidate_quota_resets_cache(Some(request.harness));
        let result = raw_result.map_err(CoreError::from)?;

        if result.outcome == acr_core::quota_resets::UseQuotaResetOutcome::Reset {
            // Immediately refresh CLI quota state and lift any waiting seats.
            let health = driver.probe_health().await;
            self.apply_probe(&health).await;
            // Keep resets cache cleared so the immediate post-use `list_quota_resets` reads fresh.
            self.invalidate_quota_resets_cache(Some(request.harness));
            if !health.quota.is_empty() {
                let mut usage = acr_core::history::ProviderUsage::empty(request.harness, None);
                usage.read_at = health.checked_at;
                usage.windows = health
                    .quota
                    .iter()
                    .map(|window| acr_core::history::ProviderUsageWindow {
                        bucket: canonical_probe_quota_bucket(request.harness, window),
                        utilization: window
                            .used_percent
                            .map(|used| (used / 100.0).clamp(0.0, 1.0)),
                        resets_at: window.resets_at,
                        window_minutes: window.window_minutes,
                        confidence: acr_core::ledgers::QuotaConfidence::Authoritative,
                    })
                    .collect();
                let _ = crate::history::record_provider_usage_windows(
                    &self.store,
                    &self.events_tx,
                    request.harness,
                    &usage,
                )
                .await;
            }
        }

        Ok(result)
    }

    async fn cli_ready(&self, harness: HarnessKind) -> Option<bool> {
        let states = self.cli_readiness.lock().await;
        states.get(&harness).and_then(|cli| cli.ready)
    }

    /// What is already known to keep this seat's CLI from a new turn, and when that ends if that
    /// is known too. It never probes.
    pub(super) async fn known_cli_wait(
        &self,
        seat: &SeatInstance,
        auth: &AuthState,
        now: chrono::DateTime<Utc>,
    ) -> Option<(ChainWaitReason, Option<i64>)> {
        let limited = self.seat_quota_applies(&seat.seat_id, auth, now).await;
        if let Some((_, Some(at))) = auth.limit().filter(|_| limited) {
            return Some((ChainWaitReason::CliLimit, Some(at.timestamp_millis())));
        }
        if let Some(retry) = self.inbox_launch_retry.lock().await.get(&seat.seat_id) {
            if retry.retry_at > now {
                return Some((
                    ChainWaitReason::CliNotReady,
                    Some(retry.retry_at.timestamp_millis()),
                ));
            }
        }
        if limited {
            return Some((ChainWaitReason::CliLimit, None));
        }
        let down = matches!(auth, AuthState::Expired { .. })
            || self.cli_ready(seat.harness).await == Some(false);
        down.then_some((ChainWaitReason::CliNotReady, None))
    }

    /// Why this seat's CLI cannot take a turn that the app itself would start, and when to look
    /// again. `None` when it can.
    pub(super) async fn cli_wait(
        self: &Arc<Self>,
        seat: &SeatInstance,
        driver: Option<Arc<dyn AgentDriver>>,
        now: chrono::DateTime<Utc>,
    ) -> Option<(ChainWaitReason, Option<i64>)> {
        let Some(driver) = driver else {
            return Some((ChainWaitReason::CliNotReady, None));
        };
        let auth = self.seat_auth_state(&seat.seat_id).await;
        let known = self.known_cli_wait(seat, &auth, now).await;
        match known {
            Some((ChainWaitReason::CliLimit, reset_ms)) => {
                let is_short_retry = auth
                    .limit()
                    .is_some_and(|(bucket, _)| bucket == CLAUDE_RETRY_BUCKET);
                let recheck_ms = if is_short_retry {
                    None
                } else {
                    let interval = self.quota_recheck_interval(seat.harness).await;
                    self.request_quota_probe(seat.harness, driver, now, interval)
                        .await
                };
                return Some((ChainWaitReason::CliLimit, earliest(reset_ms, recheck_ms)));
            }
            Some((ChainWaitReason::CliNotReady, Some(retry_ms))) => {
                return Some((ChainWaitReason::CliNotReady, Some(retry_ms)));
            }
            Some((ChainWaitReason::CliNotReady, None)) => {
                let next = self.request_readiness_probe(seat.harness, driver, now).await;
                return Some((ChainWaitReason::CliNotReady, next));
            }
            Some((other, next)) => return Some((other, next)),
            None => {}
        }
        if auth != AuthState::Unknown || self.cli_ready(seat.harness).await == Some(true) {
            return None;
        }
        let next = self.request_readiness_probe(seat.harness, driver, now).await;
        Some((ChainWaitReason::CliNotReady, next))
    }

    pub(super) async fn is_cli_probe_pending(&self, harness: HarnessKind) -> bool {
        let states = self.cli_readiness.lock().await;
        states
            .get(&harness)
            .is_some_and(|cli| cli.checking && cli.ready.is_none())
    }

    #[cfg(test)]
    pub(crate) async fn test_quota_anchor(&self, harness: HarnessKind) -> Option<chrono::DateTime<Utc>> {
        self.cli_readiness
            .lock()
            .await
            .get(&harness)
            .and_then(|cli| cli.quota_anchor)
    }

    #[cfg(test)]
    pub(crate) async fn set_test_quota_anchor(
        &self,
        harness: HarnessKind,
        anchor: Option<chrono::DateTime<Utc>>,
    ) {
        self.cli_readiness
            .lock()
            .await
            .entry(harness)
            .or_default()
            .quota_anchor = anchor;
    }

    /// Keeps a turn that just failed at its CLI's usage limit, so it can continue after the reset.
    /// Resolves `quota.autoContinue` BEFORE inserting so `paused` is committed atomically in the
    /// same transaction. Fails closed (`paused = true`) if settings or seat metadata cannot be read;
    /// an absent settings row still uses the default (`enabled = true`).
    pub(super) async fn note_quota_stop(&self, op: &OperationRecord, turn_id: &str) {
        let now = Utc::now();
        let auth = self.seat_auth_state(&op.seat_id).await;
        if auth
            .limit()
            .is_none_or(|(bucket, _)| bucket == CLAUDE_RETRY_BUCKET)
            || !self.seat_quota_applies(&op.seat_id, &auth, now).await
        {
            return;
        }
        let paused = match self.store.get_seat(&op.seat_id).await {
            Ok(seat) => match self.store.load_guild_settings().await {
                Ok(settings) => !settings.effective_quota_auto_continue(Some(seat.harness)),
                Err(error) => {
                    tracing::warn!(
                        op_id = %op.op_id,
                        seat_id = %op.seat_id,
                        %error,
                        "could not load guild settings for quota.autoContinue; recording quota resume as paused"
                    );
                    true
                }
            },
            Err(error) => {
                tracing::warn!(
                    op_id = %op.op_id,
                    seat_id = %op.seat_id,
                    %error,
                    "could not load seat for quota.autoContinue; recording quota resume as paused"
                );
                true
            }
        };
        if let Err(error) = self
            .store
            .record_quota_resume(&op.op_id, turn_id, &auth, now, paused)
            .await
        {
            tracing::warn!(
                op_id = %op.op_id,
                %error,
                "could not keep the turn for its quota reset"
            );
        }
    }

    /// Queues the turns that continue after a limit, for each seat whose CLI takes work again.
    pub(super) async fn sweep_quota_resumes(self: &Arc<Self>) -> CoreResult<Option<i64>> {
        let sweep = self.store.sweep_quota_resumes().await?;
        for seat_id in &sweep.dropped {
            self.refresh_prompt_queue(seat_id).await;
        }
        let mut next_due = None;
        for seat_id in &sweep.ready {
            let now = Utc::now();
            let seat = self.store.get_seat(seat_id).await?;
            let driver = self.drivers.read().await.get(seat.harness);
            if let Some((_, next)) = self.cli_wait(&seat, driver, now).await {
                next_due = earliest(next_due, next);
                continue;
            }
            let settings = self.store.load_guild_settings().await?;
            self.store
                .enqueue_quota_resume(seat_id, render_quota_resume_prompt(&settings.locale), now)
                .await?;
        }
        Ok(next_due)
    }

    /// The stopped turn this seat waits to continue, with the reset time known now.
    pub(super) async fn seat_quota_resume(&self, seat_id: &str) -> Option<QuotaResume> {
        let (mut resume, _) = self.store.quota_resume(seat_id).await.ok().flatten()?;
        if let Some((_, reset_at)) = self.seat_auth_state(seat_id).await.limit() {
            resume.resume_at = reset_at;
        }
        Some(resume)
    }

    pub(super) async fn note_quota_resume_started(&self, seat: &SeatInstance, op: &OperationRecord) {
        self.write_turn_marker(seat, op, "quota-resume", ChatContent::QuotaResume {})
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use acr_core::setting_specs::{PatchSettingsRequest, SettingValue};
    use acr_drivers::fake::FakeDriver;
    use acr_drivers::{
        DriverError, DriverEventChannels, DriverLaunchRequest, DriverManifest, DriverSession,
        VerifiedLaunchPlan,
    };

    struct CountingProbeDriver {
        inner: FakeDriver,
        probes: Arc<AtomicUsize>,
        health: Arc<std::sync::Mutex<HarnessHealth>>,
    }

    #[async_trait::async_trait]
    impl AgentDriver for CountingProbeDriver {
        fn manifest(&self) -> &DriverManifest {
            self.inner.manifest()
        }
        async fn probe_health(&self) -> HarnessHealth {
            self.probes.fetch_add(1, Ordering::SeqCst);
            self.health.lock().unwrap().clone()
        }
        async fn prepare_launch(
            &self,
            request: DriverLaunchRequest,
        ) -> Result<VerifiedLaunchPlan, DriverError> {
            self.inner.prepare_launch(request).await
        }
        async fn spawn_session(
            &self,
            plan: VerifiedLaunchPlan,
        ) -> Result<(Box<dyn DriverSession>, DriverEventChannels), DriverError> {
            self.inner.spawn_session(plan).await
        }
    }

    async fn test_daemon_with_prober(
        harness: HarnessKind,
    ) -> (
        crate::DaemonHandle,
        Arc<AtomicUsize>,
        Arc<std::sync::Mutex<HarnessHealth>>,
    ) {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let probes = Arc::new(AtomicUsize::new(0));
        let health = Arc::new(std::sync::Mutex::new(HarnessHealth::new(
            harness,
            acr_core::harness_health::HarnessInstallState::Ready,
        )));
        daemon
            .runtime()
            .register_driver(Arc::new(CountingProbeDriver {
                inner: FakeDriver::new(harness),
                probes: Arc::clone(&probes),
                health: Arc::clone(&health),
            }))
            .await
            .unwrap();
        (daemon, probes, health)
    }

    #[tokio::test]
    async fn quota_recheck_uses_separate_timer_single_probe_per_cli_and_no_probe_when_idle() {
        let (daemon, probes, _health) = test_daemon_with_prober(HarnessKind::Codex).await;
        let runtime = daemon.runtime().clone();
        let seat = daemon.store().get_seat("seat-gpt-lead").await.unwrap();
        let driver = runtime.drivers.read().await.get(HarnessKind::Codex);

        // Put the seat under a known 4-hour quota limit.
        let now = Utc::now();
        let reset_at = now + Duration::hours(4);
        let limited = AuthState::QuotaExhausted {
            bucket: "five_hour".into(),
            reset_at: Some(reset_at),
        };
        runtime.reflect_auth_state(&seat.seat_id, &limited).await;

        // 1. Nobody waiting: sweep does not probe at all.
        let _ = runtime.sweep_expired_quota_holds().await;
        tokio::time::sleep(Duration::milliseconds(40).to_std().unwrap()).await;
        assert_eq!(probes.load(Ordering::SeqCst), 0, "no probe when no seat waits");

        // 2. Seat waiting (via cli_wait): first call anchors timer at now + 60m (no immediate probe)
        // and schedules earlier than the 4h reset_at!
        let (reason, next_ms) = runtime
            .cli_wait(&seat, driver.clone(), now)
            .await
            .expect("quota limit must hold");
        assert_eq!(reason, ChainWaitReason::CliLimit);
        let next_ms = next_ms.expect("next recheck timestamp");
        let expected_60m = (now + Duration::minutes(60)).timestamp_millis();
        assert!(
            (next_ms - expected_60m).abs() < 5_000,
            "known 4h reset must still schedule 60m quota recheck (got {next_ms} vs {expected_60m})"
        );
        tokio::time::sleep(Duration::milliseconds(40).to_std().unwrap()).await;
        assert_eq!(probes.load(Ordering::SeqCst), 0, "anchoring must not probe immediately");

        // 3. Changing setting to 30m shifts next check without resetting anchor.
        daemon.enable_setting_spec("quota.recheckMinutes", None);
        daemon.enable_setting_spec("quota.recheckMinutes", Some(HarnessKind::Codex));
        daemon
            .patch_settings(
                &acr_core::policy::Principal::Desktop,
                PatchSettingsRequest {
                    harness: Some(HarnessKind::Codex),
                    set: [("quota.recheckMinutes".into(), SettingValue::text("30"))].into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();
        let (_, next_30m) = runtime
            .cli_wait(&seat, driver.clone(), now + Duration::minutes(10))
            .await
            .unwrap();
        let expected_30m = (now + Duration::minutes(30)).timestamp_millis();
        assert!((next_30m.unwrap() - expected_30m).abs() < 5_000);
        assert_eq!(probes.load(Ordering::SeqCst), 0);

        // 4. Once 30m passes, multiple concurrent calls on the same CLI spawn ONLY ONE probe,
        // and readiness failure backoff stays untouched (0).
        let due_now = now + Duration::minutes(31);
        let _ = runtime.cli_wait(&seat, driver.clone(), due_now).await;
        let _ = runtime.cli_wait(&seat, driver.clone(), due_now).await;
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while probes.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("single quota probe should run when interval elapses");
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        assert_eq!(probes.load(Ordering::SeqCst), 1, "same CLI must probe at most once");
        let readiness_failures = runtime
            .cli_readiness
            .lock()
            .await
            .get(&HarnessKind::Codex)
            .map(|cli| cli.failures)
            .unwrap_or(0);
        assert_eq!(readiness_failures, 0, "quota probe must not touch readiness backoff");

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn quota_auto_continue_default_and_toggle_do_not_trigger_or_reset_timer() {
        let (daemon, probes, _health) = test_daemon_with_prober(HarnessKind::ClaudeCode).await;
        let runtime = daemon.runtime().clone();
        daemon.enable_setting_spec("quota.autoContinue", None);
        daemon.enable_setting_spec("quota.autoContinue", Some(HarnessKind::ClaudeCode));
        daemon
            .patch_settings(
                &acr_core::policy::Principal::Desktop,
                PatchSettingsRequest {
                    harness: Some(HarnessKind::ClaudeCode),
                    set: [("quota.autoContinue".into(), SettingValue::Bool(false))].into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();

        let seat_id = "seat-claude-lead".to_owned();
        let now = Utc::now();
        let reset_at = now + Duration::hours(2);
        let auth = AuthState::QuotaExhausted {
            bucket: "five_hour".into(),
            reset_at: Some(reset_at),
        };
        runtime.reflect_auth_state(&seat_id, &auth).await;
        {
            let mut states = runtime.cli_readiness.lock().await;
            states.entry(HarnessKind::ClaudeCode).or_default().quota_anchor = Some(now);
        }

        // Seed a completed session + operation so record_quota_resume succeeds.
        let op_id = "op-quota-default-off".to_owned();
        let conn_id = "conn-quota-default-off".to_owned();
        let root_id = "root-quota-default-off".to_owned();
        sqlx::query("INSERT INTO causal_roots (root_id, project_id, starter_kind, created_at, created_at_ms) VALUES (?, 'proj-starter-guild', 'human', ?, ?)")
            .bind(&root_id)
            .bind(now.to_rfc3339())
            .bind(now.timestamp_millis())
            .execute(daemon.db_pool())
            .await
            .unwrap();
        sqlx::query("INSERT INTO harness_sessions (connection_id, seat_id, harness, cli_version, schema_hash, harness_session_id, canonical_cwd, trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms) VALUES (?, ?, 'claude_code', '2.1.346', 'h', 'sess-q1', '/tmp/q', 'untrusted', ?, 1, ?, ?)")
            .bind(&conn_id)
            .bind(&seat_id)
            .bind(daemon.daemon_epoch())
            .bind(now.to_rfc3339())
            .bind(now.timestamp_millis())
            .execute(daemon.db_pool())
            .await
            .unwrap();
        sqlx::query("INSERT INTO operations (op_id, seat_id, project_id, principal_id, client_request_id, request_digest, root_causal_id, target_thread_key, kind, state, connection_id, daemon_epoch, input_ref, created_at, created_at_ms, causal_depth) VALUES (?, ?, 'proj-starter-guild', 'desktop', 'cr1', 'd1', ?, 'lead', 'user_prompt', 'failed', ?, ?, '{}', ?, ?, 0)")
            .bind(&op_id)
            .bind(&seat_id)
            .bind(&root_id)
            .bind(&conn_id)
            .bind(daemon.daemon_epoch())
            .bind(now.to_rfc3339())
            .bind(now.timestamp_millis())
            .execute(daemon.db_pool())
            .await
            .unwrap();
        let op = daemon.store().get_operation(&op_id).await.unwrap();

        runtime.note_quota_stop(&op, "turn-q1").await;
        let (resume, _) = daemon
            .store()
            .quota_resume(&seat_id)
            .await
            .unwrap()
            .expect("quota resume row recorded");
        assert!(!resume.enabled, "quota.autoContinue=false must record new interruption as paused");

        // Toggling auto-continue ON and OFF repeatedly must NOT trigger a probe or shift quota_anchor.
        let anchor_before = runtime
            .cli_readiness
            .lock()
            .await
            .get(&HarnessKind::ClaudeCode)
            .and_then(|c| c.quota_anchor);
        assert!(daemon
            .set_quota_resume(&acr_core::policy::Principal::Desktop, &seat_id, &op_id, true)
            .await
            .unwrap());
        let _ = runtime.sweep_quota_resumes().await.unwrap();
        assert!(daemon
            .set_quota_resume(&acr_core::policy::Principal::Desktop, &seat_id, &op_id, false)
            .await
            .unwrap());
        let _ = runtime.sweep_quota_resumes().await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        let anchor_after = runtime
            .cli_readiness
            .lock()
            .await
            .get(&HarnessKind::ClaudeCode)
            .and_then(|c| c.quota_anchor);
        assert_eq!(anchor_before, anchor_after, "toggling auto-continue must not reset quota timer");
        assert_eq!(probes.load(Ordering::SeqCst), 0, "toggling auto-continue must not trigger probes");

        daemon.graceful_shutdown().await.unwrap();
    }

    struct MockResetDriver {
        inner: FakeDriver,
        resets: Arc<std::sync::Mutex<Option<acr_core::quota_resets::QuotaResets>>>,
        outcome: acr_core::quota_resets::UseQuotaResetOutcome,
        consume_calls: Arc<AtomicUsize>,
        health: Arc<std::sync::Mutex<HarnessHealth>>,
    }

    #[async_trait::async_trait]
    impl AgentDriver for MockResetDriver {
        fn manifest(&self) -> &acr_drivers::DriverManifest {
            self.inner.manifest()
        }
        async fn probe_health(&self) -> HarnessHealth {
            self.health.lock().unwrap().clone()
        }
        async fn read_quota_resets(&self) -> Option<acr_core::quota_resets::QuotaResets> {
            self.resets.lock().unwrap().clone()
        }
        async fn use_quota_reset(
            &self,
            _credit_id: Option<&str>,
            _idempotency_key: &str,
        ) -> acr_drivers::DriverResult<acr_core::quota_resets::UseQuotaResetResult> {
            self.consume_calls.fetch_add(1, Ordering::SeqCst);
            if self.outcome == acr_core::quota_resets::UseQuotaResetOutcome::Reset {
                if let Some(ref mut r) = *self.resets.lock().unwrap() {
                    r.available_count = r.available_count.saturating_sub(1);
                    if !r.credits.is_empty() {
                        r.credits.remove(0);
                    }
                }
            }
            Ok(acr_core::quota_resets::UseQuotaResetResult {
                outcome: self.outcome,
                resets: self.resets.lock().unwrap().clone(),
            })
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
        ) -> acr_drivers::DriverResult<(Box<dyn DriverSession>, acr_drivers::DriverEventChannels)> {
            self.inner.spawn_session(plan).await
        }
    }

    #[tokio::test]
    async fn quota_resets_enforce_desktop_only_refresh_and_wake_seats_on_reset_not_unknown() {
        use acr_core::harness_health::{HarnessQuotaWindow, QuotaGate};
        use acr_core::quota_resets::{
            QuotaResetCredit, QuotaResets, UseQuotaResetOutcome, UseQuotaResetRequest,
        };

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let runtime = daemon.runtime();
        let now = Utc::now();

        let consume_calls = Arc::new(AtomicUsize::new(0));
        let resets = Arc::new(std::sync::Mutex::new(Some(QuotaResets {
            harness: HarnessKind::Codex,
            available_count: 1,
            credits: vec![QuotaResetCredit {
                credit_id: "cred-1".into(),
                title: Some("5-hour reset".into()),
                description: None,
                reset_type: Some("codexRateLimits".into()),
                granted_at: Some(now),
                expires_at: Some(now + Duration::days(7)),
            }],
            usable: true,
            observed_at: now,
        })));
        let mut recovered_health = HarnessHealth::new(HarnessKind::Codex, HarnessInstallState::Ready);
        recovered_health.auth = HarnessAuth::SignedIn;
        recovered_health.checked_at = now;
        recovered_health.quota.push(HarnessQuotaWindow {
            label: "five_hour".into(),
            used_percent: Some(5.0),
            window_minutes: Some(300),
            resets_at: Some(now + Duration::hours(5)),
            gate: QuotaGate {
                limited: Some(false),
                using_overage: false,
                model: None,
            },
        });
        let health = Arc::new(std::sync::Mutex::new(recovered_health));
        runtime
            .register_driver(Arc::new(MockResetDriver {
                inner: FakeDriver::new(HarnessKind::Codex),
                resets: Arc::clone(&resets),
                outcome: UseQuotaResetOutcome::Reset,
                consume_calls: Arc::clone(&consume_calls),
                health: Arc::clone(&health),
            }))
            .await
            .unwrap();

        // Restricted remote principal is forbidden.
        let remote = acr_core::policy::Principal::RemoteDevice {
            device_id: "dev-restricted".into(),
            scopes: vec!["companion:write".into()],
        };
        assert_eq!(
            daemon
                .list_quota_resets(&remote, false)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );
        assert_eq!(
            daemon
                .use_quota_reset(
                    &remote,
                    &UseQuotaResetRequest {
                        harness: HarnessKind::Codex,
                        credit_id: Some("cred-1".into()),
                        idempotency_key: "idem-remote".into(),
                    },
                )
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );

        // Desktop lists available banked resets.
        let listed = daemon
            .list_quota_resets(&acr_core::policy::Principal::Desktop, false)
            .await
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].available_count, 1);

        // Seat held on Codex quota lifts immediately when `use_quota_reset` returns `Reset`.
        runtime
            .reflect_auth_state(
                "seat-gpt-lead",
                &AuthState::QuotaExhausted {
                    bucket: "five_hour".into(),
                    reset_at: Some(now + Duration::hours(4)),
                },
            )
            .await;
        assert!(runtime.is_seat_quota_held("seat-gpt-lead").await);

        let res = daemon
            .use_quota_reset(
                &acr_core::policy::Principal::Desktop,
                &UseQuotaResetRequest {
                    harness: HarnessKind::Codex,
                    credit_id: Some("cred-1".into()),
                    idempotency_key: "idem-1".into(),
                },
            )
            .await
            .unwrap();
        assert_eq!(res.outcome, UseQuotaResetOutcome::Reset);
        assert_eq!(consume_calls.load(Ordering::SeqCst), 1);
        assert!(
            !runtime.is_seat_quota_held("seat-gpt-lead").await,
            "successful reset must refresh quota and lift waiting seats immediately"
        );
        // After redeeming the last credit, list_quota_resets returns Codex with confirmed 0 credits
        // (distinct from `None` / read failure, which is omitted).
        let after = daemon
            .list_quota_resets(&acr_core::policy::Principal::Desktop, false)
            .await
            .unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].harness, HarnessKind::Codex);
        assert_eq!(after[0].available_count, 0);
        assert!(after[0].credits.is_empty());

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn quota_resets_three_states_stale_passive_invalidation_error_clear_and_idempotent_retry() {
        use acr_core::quota_resets::{
            QuotaResetCredit, QuotaResets, UseQuotaResetOutcome, UseQuotaResetRequest,
            UseQuotaResetResult,
        };

        struct ControlledResetDriver {
            inner: FakeDriver,
            passive: Arc<std::sync::Mutex<Option<QuotaResets>>>,
            live_read: Arc<std::sync::Mutex<Option<QuotaResets>>>,
            read_calls: Arc<AtomicUsize>,
            consume_result: Arc<
                std::sync::Mutex<
                    Box<
                        dyn Fn(Option<&str>, &str) -> acr_drivers::DriverResult<UseQuotaResetResult>
                            + Send
                            + Sync,
                    >,
                >,
            >,
        }

        #[async_trait::async_trait]
        impl AgentDriver for ControlledResetDriver {
            fn manifest(&self) -> &acr_drivers::DriverManifest {
                self.inner.manifest()
            }
            async fn cached_quota_resets(&self) -> Option<QuotaResets> {
                self.passive.lock().unwrap().clone()
            }
            fn clear_cached_quota_resets(&self) {
                *self.passive.lock().unwrap() = None;
            }
            async fn read_quota_resets(&self) -> Option<QuotaResets> {
                self.read_calls.fetch_add(1, Ordering::SeqCst);
                self.live_read.lock().unwrap().clone()
            }
            async fn use_quota_reset(
                &self,
                credit_id: Option<&str>,
                idempotency_key: &str,
            ) -> acr_drivers::DriverResult<UseQuotaResetResult> {
                (self.consume_result.lock().unwrap())(credit_id, idempotency_key)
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
            ) -> acr_drivers::DriverResult<(Box<dyn DriverSession>, acr_drivers::DriverEventChannels)>
            {
                self.inner.spawn_session(plan).await
            }
        }

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let runtime = daemon.runtime();
        let now = Utc::now();

        let make_resets = |count: u32, observed_at: chrono::DateTime<Utc>| QuotaResets {
            harness: HarnessKind::Codex,
            available_count: count,
            credits: if count > 0 {
                vec![QuotaResetCredit {
                    credit_id: "cred-1".into(),
                    title: Some("Reset".into()),
                    description: None,
                    reset_type: None,
                    granted_at: Some(observed_at),
                    expires_at: None,
                }]
            } else {
                vec![]
            },
            usable: true,
            observed_at,
        };

        let passive = Arc::new(std::sync::Mutex::new(Some(make_resets(
            2,
            now - Duration::seconds(90),
        ))));
        let live_read = Arc::new(std::sync::Mutex::new(Some(make_resets(1, now))));
        let read_calls = Arc::new(AtomicUsize::new(0));
        let seen_idems = Arc::new(std::sync::Mutex::new(Vec::<(Option<String>, String)>::new()));
        let seen_idems_fn = Arc::clone(&seen_idems);
        let consume_result: Arc<
            std::sync::Mutex<
                Box<
                    dyn Fn(Option<&str>, &str) -> acr_drivers::DriverResult<UseQuotaResetResult>
                        + Send
                        + Sync,
                >,
            >,
        > = Arc::new(std::sync::Mutex::new(Box::new(move |cid, idem| {
            let mut log = seen_idems_fn.lock().unwrap();
            log.push((cid.map(str::to_owned), idem.to_owned()));
            match log.len() {
                1 => Err(acr_drivers::DriverError::Transport(
                    "transient socket error".into(),
                )),
                2 => Ok(UseQuotaResetResult {
                    outcome: UseQuotaResetOutcome::Unknown,
                    resets: None,
                }),
                _ => Ok(UseQuotaResetResult {
                    outcome: UseQuotaResetOutcome::AlreadyRedeemed,
                    resets: Some(QuotaResets {
                        harness: HarnessKind::Codex,
                        available_count: 0,
                        credits: vec![],
                        usable: true,
                        observed_at: Utc::now(),
                    }),
                }),
            }
        })));

        runtime
            .register_driver(Arc::new(ControlledResetDriver {
                inner: FakeDriver::new(HarnessKind::Codex),
                passive: Arc::clone(&passive),
                live_read: Arc::clone(&live_read),
                read_calls: Arc::clone(&read_calls),
                consume_result: Arc::clone(&consume_result),
            }))
            .await
            .unwrap();

        // 1. Stale passive observation (>60s old) must NOT be treated as fresh -> reads CLI live.
        let list1 = daemon
            .list_quota_resets(&acr_core::policy::Principal::Desktop, false)
            .await
            .unwrap();
        assert_eq!(read_calls.load(Ordering::SeqCst), 1);
        assert_eq!(list1.len(), 1);
        assert_eq!(list1[0].available_count, 1);

        // 2. Confirmed 0 credits is returned as an entry with `available_count == 0` after cache
        //    invalidation (`set_cli_env` clears both daemon & driver caches!).
        *live_read.lock().unwrap() = Some(make_resets(0, Utc::now()));
        daemon
            .set_cli_env(
                &acr_core::policy::Principal::Desktop,
                HarnessKind::Codex,
                "TEST_QUOTA_ENV",
                "1",
            )
            .unwrap();
        let list_zero = daemon
            .list_quota_resets(&acr_core::policy::Principal::Desktop, false)
            .await
            .unwrap();
        assert_eq!(read_calls.load(Ordering::SeqCst), 2);
        assert_eq!(list_zero.len(), 1);
        assert_eq!(list_zero[0].available_count, 0);
        assert!(list_zero[0].credits.is_empty());

        // 3. Read failure / missing field (`None`) omits Codex instead of returning old value or 0.
        //    Also verify `cli.configDir` patch invalidates the cache.
        *live_read.lock().unwrap() = None;
        let cfg_dir = std::env::temp_dir().to_string_lossy().into_owned();
        daemon
            .patch_settings(
                &acr_core::policy::Principal::Desktop,
                PatchSettingsRequest {
                    harness: Some(HarnessKind::Codex),
                    set: [("cli.configDir".into(), SettingValue::text(cfg_dir))].into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();
        let list_none = daemon
            .list_quota_resets(&acr_core::policy::Principal::Desktop, false)
            .await
            .unwrap();
        assert_eq!(read_calls.load(Ordering::SeqCst), 3);
        assert!(
            list_none.is_empty(),
            "read failure / absent field must omit harness rather than reusing old value or faking 0"
        );

        // 4. Populate cache with count=1, then `use_quota_reset` FAILS with Err -> MUST clear
        //    cache immediately so `list_quota_resets(refresh=true)` within 15s truly asks CLI!
        *live_read.lock().unwrap() = Some(make_resets(1, Utc::now()));
        let _ = daemon
            .set_cli_env(
                &acr_core::policy::Principal::Desktop,
                HarnessKind::Codex,
                "TEST_QUOTA_ENV",
                "2",
            )
            .unwrap();
        let pre_err = daemon
            .list_quota_resets(&acr_core::policy::Principal::Desktop, false)
            .await
            .unwrap();
        assert_eq!(pre_err[0].available_count, 1);
        assert_eq!(read_calls.load(Ordering::SeqCst), 4);

        let use_req = UseQuotaResetRequest {
            harness: HarnessKind::Codex,
            credit_id: Some("cred-1".into()),
            idempotency_key: "idem-repeat-77".into(),
        };
        assert!(daemon
            .use_quota_reset(&acr_core::policy::Principal::Desktop, &use_req)
            .await
            .is_err());

        *live_read.lock().unwrap() = Some(make_resets(0, Utc::now()));
        let after_err = daemon
            .list_quota_resets(&acr_core::policy::Principal::Desktop, true)
            .await
            .unwrap();
        assert_eq!(
            read_calls.load(Ordering::SeqCst),
            5,
            "use_quota_reset error must clear cache so immediate refresh=true queries CLI"
        );
        assert_eq!(after_err[0].available_count, 0);

        // 5. Same idempotencyKey submitted on Unknown then repeated -> forwarded verbatim, returns
        //    AlreadyRedeemed and clears cache on every attempt.
        let r_unknown = daemon
            .use_quota_reset(&acr_core::policy::Principal::Desktop, &use_req)
            .await
            .unwrap();
        assert_eq!(r_unknown.outcome, UseQuotaResetOutcome::Unknown);
        assert!(r_unknown.resets.is_none());

        let r_repeat = daemon
            .use_quota_reset(&acr_core::policy::Principal::Desktop, &use_req)
            .await
            .unwrap();
        assert_eq!(r_repeat.outcome, UseQuotaResetOutcome::AlreadyRedeemed);
        assert_eq!(
            r_repeat.resets.as_ref().map(|r| r.available_count),
            Some(0)
        );
        assert_eq!(
            *seen_idems.lock().unwrap(),
            vec![
                (Some("cred-1".into()), "idem-repeat-77".into()),
                (Some("cred-1".into()), "idem-repeat-77".into()),
                (Some("cred-1".into()), "idem-repeat-77".into()),
            ]
        );

        // 6. Account change via `apply_probe` clears daemon cache so next view reads fresh.
        let mut h_a = HarnessHealth::new(HarnessKind::Codex, HarnessInstallState::Ready);
        h_a.auth = HarnessAuth::SignedIn;
        h_a.account_label = Some("alice@example.com".into());
        runtime.apply_probe(&h_a).await;
        let _ = daemon
            .list_quota_resets(&acr_core::policy::Principal::Desktop, false)
            .await
            .unwrap();
        let reads_before_switch = read_calls.load(Ordering::SeqCst);

        let mut h_b = HarnessHealth::new(HarnessKind::Codex, HarnessInstallState::Ready);
        h_b.auth = HarnessAuth::SignedIn;
        h_b.account_label = Some("bob@example.com".into());
        runtime.apply_probe(&h_b).await;
        let _ = daemon
            .list_quota_resets(&acr_core::policy::Principal::Desktop, false)
            .await
            .unwrap();
        assert_eq!(
            read_calls.load(Ordering::SeqCst),
            reads_before_switch + 1,
            "switching account must invalidate daemon resets cache"
        );

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn quota_probe_in_flight_with_two_waiting_seats_returns_no_past_deadline_and_probes_once() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let runtime = daemon.runtime().clone();

        let seat_a = daemon.store().get_seat("seat-gpt-lead").await.unwrap();
        let mut seat_b = seat_a.clone();
        seat_b.seat_id = "seat-gpt-peer".into();

        let probes = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(Notify::new());
        let probes_d = Arc::clone(&probes);
        let release_d = Arc::clone(&release);

        struct SlowProbeDriver {
            inner: FakeDriver,
            probes: Arc<AtomicUsize>,
            release: Arc<Notify>,
        }
        #[async_trait::async_trait]
        impl AgentDriver for SlowProbeDriver {
            fn manifest(&self) -> &acr_drivers::DriverManifest {
                self.inner.manifest()
            }
            async fn probe_health(&self) -> HarnessHealth {
                self.probes.fetch_add(1, Ordering::SeqCst);
                self.release.notified().await;
                let mut h = HarnessHealth::new(HarnessKind::Codex, HarnessInstallState::Ready);
                h.auth = HarnessAuth::SignedIn;
                h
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
            ) -> acr_drivers::DriverResult<(Box<dyn DriverSession>, acr_drivers::DriverEventChannels)>
            {
                self.inner.spawn_session(plan).await
            }
        }

        let driver: Arc<dyn AgentDriver> = Arc::new(SlowProbeDriver {
            inner: FakeDriver::new(HarnessKind::Codex),
            probes: probes_d,
            release: release_d,
        });
        runtime
            .register_driver(Arc::clone(&driver))
            .await
            .unwrap();

        let now = Utc::now();
        let limited = AuthState::QuotaExhausted {
            bucket: "five_hour".into(),
            reset_at: Some(now + Duration::hours(3)),
        };
        runtime.reflect_auth_state(&seat_a.seat_id, &limited).await;
        runtime.reflect_auth_state(&seat_b.seat_id, &limited).await;

        // Backdate `quota_anchor` past the 60-minute interval so BOTH seats are due right now.
        {
            let mut states = runtime.cli_readiness.lock().await;
            states.entry(HarnessKind::Codex).or_default().quota_anchor =
                Some(now - Duration::minutes(65));
        }

        // Seat A starts the slow probe and gets a future next_due (`now + 60m`).
        let (_, due_a) = runtime
            .cli_wait(&seat_a, Some(Arc::clone(&driver)), now)
            .await
            .expect("seat A waiting on quota");
        assert!(
            due_a.is_some_and(|ts| ts > now.timestamp_millis()),
            "seat A starting the probe must receive a future deadline: {due_a:?}"
        );

        // Seat B on the same CLI sees `checking == true` and `next_at <= now`: `request_quota_probe`
        // MUST NOT return the past `next_at` (which would cause 1ms dispatch-loop spinning)!
        // Its `cli_wait` deadline must stay in the future (reset_at) rather than <= now.
        let (_, due_b) = runtime
            .cli_wait(&seat_b, Some(Arc::clone(&driver)), now)
            .await
            .expect("seat B waiting on quota");
        assert!(
            due_b.is_none_or(|ts| ts > now.timestamp_millis()),
            "seat B during slow in-flight probe must NEVER receive a past deadline: {due_b:?}"
        );

        // Direct call when `reset_at` is `None` (no known reset time) must return `None` while
        // the slow probe is running, waiting for `apply_probe` to notify the dispatch loop!
        let unlimited_wait = AuthState::QuotaExhausted {
            bucket: "five_hour".into(),
            reset_at: None,
        };
        runtime
            .reflect_auth_state(&seat_b.seat_id, &unlimited_wait)
            .await;
        let (_, due_b_no_reset) = runtime
            .cli_wait(&seat_b, Some(Arc::clone(&driver)), now)
            .await
            .expect("seat B waiting without reset_at");
        assert_eq!(
            due_b_no_reset, None,
            "during in-flight probe with no reset_at, cli_wait must return None instead of past deadline"
        );

        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert_eq!(probes.load(Ordering::SeqCst), 1, "must probe Codex exactly once");

        release.notify_waiters();
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn quota_auto_continue_settings_read_error_records_paused_and_missing_row_defaults_enabled() {
        let (daemon, _probes, _health) = test_daemon_with_prober(HarnessKind::ClaudeCode).await;
        let runtime = daemon.runtime().clone();
        let seat_id = "seat-claude-lead".to_owned();
        let now = Utc::now();
        let auth = AuthState::QuotaExhausted {
            bucket: "five_hour".into(),
            reset_at: Some(now + Duration::hours(2)),
        };
        runtime.reflect_auth_state(&seat_id, &auth).await;
        {
            let mut states = runtime.cli_readiness.lock().await;
            states.entry(HarnessKind::ClaudeCode).or_default().quota_anchor = Some(now);
        }

        let seed_op = |suffix: &str, conn_gen: i64| {
            let op_id = format!("op-quota-err-{suffix}");
            let conn_id = format!("conn-quota-err-{suffix}");
            let root_id = format!("root-quota-err-{suffix}");
            let sess_id = format!("sess-quota-err-{suffix}");
            let seat_id = seat_id.clone();
            let daemon = daemon.clone();
            async move {
                sqlx::query("INSERT INTO causal_roots (root_id, project_id, starter_kind, created_at, created_at_ms) VALUES (?, 'proj-starter-guild', 'human', ?, ?)")
                    .bind(&root_id)
                    .bind(now.to_rfc3339())
                    .bind(now.timestamp_millis())
                    .execute(daemon.db_pool())
                    .await
                    .unwrap();
                sqlx::query("INSERT INTO harness_sessions (connection_id, seat_id, harness, cli_version, schema_hash, harness_session_id, canonical_cwd, trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms) VALUES (?, ?, 'claude_code', '2.1.346', 'h', ?, '/tmp/q', 'untrusted', ?, ?, ?, ?)")
                    .bind(&conn_id)
                    .bind(&seat_id)
                    .bind(&sess_id)
                    .bind(daemon.daemon_epoch())
                    .bind(conn_gen)
                    .bind(now.to_rfc3339())
                    .bind(now.timestamp_millis())
                    .execute(daemon.db_pool())
                    .await
                    .unwrap();
                sqlx::query("INSERT INTO operations (op_id, seat_id, project_id, principal_id, client_request_id, request_digest, root_causal_id, target_thread_key, kind, state, connection_id, daemon_epoch, input_ref, created_at, created_at_ms, causal_depth) VALUES (?, ?, 'proj-starter-guild', 'desktop', ?, ?, ?, 'lead', 'user_prompt', 'failed', ?, ?, '{}', ?, ?, 0)")
                    .bind(&op_id)
                    .bind(&seat_id)
                    .bind(&op_id)
                    .bind(&op_id)
                    .bind(&root_id)
                    .bind(&conn_id)
                    .bind(daemon.daemon_epoch())
                    .bind(now.to_rfc3339())
                    .bind(now.timestamp_millis())
                    .execute(daemon.db_pool())
                    .await
                    .unwrap();
                daemon.store().get_operation(&op_id).await.unwrap()
            }
        };

        // 1. Corrupt `guild_settings` simulates a settings read failure -> MUST record paused
        //    atomically so sweep never auto-starts a turn when the user may have turned it off.
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('guild_settings', '{corrupt json', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(daemon.db_pool())
        .await
        .unwrap();

        let op_err = seed_op("1", 1).await;
        runtime.note_quota_stop(&op_err, "turn-err-1").await;

        let (resume, _) = daemon
            .store()
            .quota_resume(&seat_id)
            .await
            .unwrap()
            .expect("quota resume recorded even on settings read error");
        assert!(
            !resume.enabled,
            "settings read error must record quota resume as paused (fail closed)"
        );
        let sweep = daemon.store().sweep_quota_resumes().await.unwrap();
        assert!(
            sweep.ready.is_empty(),
            "paused resume must never be reported ready for auto-start"
        );
        // User can still manually enable it.
        assert!(daemon
            .set_quota_resume(&acr_core::policy::Principal::Desktop, &seat_id, &op_err.op_id, true)
            .await
            .unwrap());
        let (re_enabled, _) = daemon.store().quota_resume(&seat_id).await.unwrap().unwrap();
        assert!(re_enabled.enabled);

        // 2. Absent `guild_settings` row still uses the default (`enabled = true`).
        sqlx::query("DELETE FROM daemon_meta WHERE key = 'guild_settings'")
            .execute(daemon.db_pool())
            .await
            .unwrap();
        sqlx::query("DELETE FROM quota_resumes WHERE seat_id = ?")
            .bind(&seat_id)
            .execute(daemon.db_pool())
            .await
            .unwrap();

        let op_default = seed_op("2", 2).await;
        runtime.note_quota_stop(&op_default, "turn-default-2").await;
        let (default_resume, _) = daemon
            .store()
            .quota_resume(&seat_id)
            .await
            .unwrap()
            .expect("quota resume recorded with absent settings row");
        assert!(
            default_resume.enabled,
            "missing guild_settings row must default quota.autoContinue to enabled"
        );

        daemon.graceful_shutdown().await.unwrap();
    }
}
