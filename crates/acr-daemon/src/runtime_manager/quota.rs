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

/// Whether a CLI takes work, as its last health probe or turn showed.
#[derive(Default)]
pub(super) struct CliReadiness {
    ready: Option<bool>,
    checking: bool,
    failures: u32,
    next_probe: Option<chrono::DateTime<Utc>>,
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

    pub(super) async fn reflect_auth_state(&self, seat_id: &str, auth: &AuthState) {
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

    /// Lifts every limit whose reset time has passed. A limit without one is probed while work
    /// waits for it. Returns when the next limit may end, in epoch milliseconds.
    pub(super) async fn sweep_expired_quota_holds(self: &Arc<Self>) -> Option<i64> {
        let now = Utc::now();
        let mut expired = Vec::new();
        let mut unbounded = Vec::new();
        let mut next_due: Option<i64> = None;
        for runtime in self.seats.read().await.values() {
            match runtime.auth_state.limit() {
                Some((_, Some(at))) if at <= now => expired.push(runtime.seat_id.clone()),
                Some((_, Some(at))) => next_due = earliest(next_due, Some(at.timestamp_millis())),
                Some((_, None)) => unbounded.push(runtime.seat_id.clone()),
                None => {}
            }
        }
        for seat_id in expired {
            self.reflect_auth_state(&seat_id, &AuthState::Ok).await;
        }
        if unbounded.is_empty() {
            return next_due;
        }
        let queued = self
            .store
            .seats_with_queued_operations()
            .await
            .unwrap_or_default();
        for seat_id in unbounded.iter().filter(|seat_id| queued.contains(*seat_id)) {
            let Ok(seat) = self.store.get_seat(seat_id).await else {
                continue;
            };
            if let Some(driver) = self.drivers.read().await.get(seat.harness) {
                let next = self.request_probe(seat.harness, driver, now).await;
                next_due = earliest(next_due, next);
            }
        }
        next_due
    }

    /// Starts a health probe of this CLI, unless one runs or its pause has not ended. Returns when
    /// the next one may start.
    async fn request_probe(
        self: &Arc<Self>,
        harness: HarnessKind,
        driver: Arc<dyn AgentDriver>,
        now: chrono::DateTime<Utc>,
    ) -> Option<i64> {
        let mut states = self.cli_readiness.lock().await;
        let cli = states.entry(harness).or_default();
        if !cli.checking && cli.next_probe.is_none_or(|at| at <= now) {
            cli.checking = true;
            let manager = Arc::downgrade(self);
            tokio::spawn(async move {
                let health = driver.probe_health().await;
                if let Some(manager) = manager.upgrade() {
                    manager.apply_probe(&health).await;
                }
            });
        }
        cli.next_probe
            .filter(|at| *at > now)
            .map(|at| at.timestamp_millis())
    }

    /// Applies what a health probe found to the CLI's account and its seats. The pause before the
    /// next probe grows while the CLI is not ready, or names no reset time for its limit.
    pub async fn apply_probe(&self, health: &HarnessHealth) {
        self.provider_smart_health
            .write()
            .await
            .insert(health.harness, health.clone());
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
        let mut unbounded = false;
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
            unbounded |= matches!(auth.limit(), Some((_, None)));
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
            cli.ready = Some(ready);
            cli.checking = false;
            cli.failures = if ready && !unbounded {
                0
            } else {
                cli.failures.saturating_add(1)
            };
            cli.next_probe =
                Some(Utc::now() + Duration::seconds((15_i64 << cli.failures.min(4)).min(240)));
        }
        self.notify_dispatch();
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
        if let Some((_, Some(_))) = known {
            return known;
        }
        if known.is_none()
            && (auth != AuthState::Unknown || self.cli_ready(seat.harness).await == Some(true))
        {
            return None;
        }
        let next = self.request_probe(seat.harness, driver, now).await;
        let reason = known.map_or(ChainWaitReason::CliNotReady, |(reason, _)| reason);
        Some((reason, next))
    }

    pub(super) async fn is_cli_probe_pending(&self, harness: HarnessKind) -> bool {
        let states = self.cli_readiness.lock().await;
        states
            .get(&harness)
            .is_some_and(|cli| cli.checking && cli.ready.is_none())
    }

    /// Keeps a turn that just failed at its CLI's usage limit, so it can continue after the reset.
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
        if let Err(error) = self
            .store
            .record_quota_resume(&op.op_id, turn_id, &auth, now)
            .await
        {
            tracing::warn!(op_id = %op.op_id, %error, "could not keep the turn for its quota reset");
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
