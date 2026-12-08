use std::sync::Arc;
use std::time::{Duration, Instant};

use acr_core::domain::HarnessKind;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::harness_health::{
    HarnessAuth, HarnessHealth, HarnessInstallState, HarnessQuotaWindow, SetupState,
    SetupStatePatch,
};
use acr_core::ids::DaemonEpoch;
use acr_core::policy::Principal;
use acr_core::runtime::AuthState;
use acr_drivers::{AgentDriver, DriverRegistry};
use chrono::{DateTime, Utc};

use crate::{DaemonEvent, DaemonHandle};

pub(crate) const HARNESSES: [HarnessKind; 3] = [
    HarnessKind::Codex,
    HarnessKind::ClaudeCode,
    HarnessKind::Acp,
];
const REFRESH_INTERVAL: Duration = Duration::from_secs(15);
const CACHE_INTERVAL: Duration = Duration::from_secs(120);

#[derive(Default)]
pub(crate) struct HealthCache(Option<(Instant, Vec<HarnessHealth>)>);

pub(crate) fn local_auth_key(harness: HarnessKind) -> &'static str {
    match harness {
        HarnessKind::Codex => "codex",
        HarnessKind::ClaudeCode => "claude_code",
        HarnessKind::Acp => "acp",
        HarnessKind::Byok => "byok",
    }
}

const SIGNED_OUT: &str = "HARNESS_SIGNED_OUT";

pub(crate) fn signed_out_state() -> AuthState {
    AuthState::Expired {
        reason: Some(SIGNED_OUT.into()),
    }
}

pub(crate) fn is_signed_out(state: &AuthState) -> bool {
    matches!(state, AuthState::Expired { reason: Some(reason) } if reason == SIGNED_OUT)
}

fn at_limit(window: &HarnessQuotaWindow, now: DateTime<Utc>) -> bool {
    window.gate.blocked() && window.resets_at.is_none_or(|at| at > now)
}

/// A live bucket such as `codex:five_hour` and a probe window such as `primary` (300 minutes) name
/// the same limit when their labels match or both state the same length and the live bucket belongs
/// to the CLI's main limit.
fn same_window(bucket: &str, window: &HarnessQuotaWindow) -> bool {
    if bucket == window.gate.auth_bucket(&window.label) {
        return true;
    }
    let (limit, slot) = bucket.split_once(':').unwrap_or(("", bucket));
    if !matches!(limit, "" | "codex") {
        return false;
    }
    if slot == window.label {
        return true;
    }
    let minutes = match slot {
        "five_hour" => Some(300),
        "seven_day" => Some(10080),
        other => other
            .strip_suffix('m')
            .and_then(|count| count.parse::<u32>().ok()),
    };
    minutes.is_some() && minutes == window.window_minutes
}

/// The state a seat has after a probe, or `None` when the probe proves nothing about it. A probe
/// clears only what it can disprove: a sign-out when an account is shown, and a used-up quota when
/// the same window is below its limit or past its reset. It never clears a rate limit.
pub(crate) fn auth_after_probe(
    current: &AuthState,
    health: &HarnessHealth,
    model: Option<&str>,
) -> Option<AuthState> {
    match health.auth {
        HarnessAuth::Unknown => return None,
        HarnessAuth::SignedOut => return Some(signed_out_state()),
        HarnessAuth::SignedIn => {}
    }
    let current = match current {
        AuthState::RateLimited { bucket, .. } | AuthState::QuotaExhausted { bucket, .. }
            if model.is_some()
                && !acr_core::harness_health::quota_bucket_applies(bucket, model) =>
        {
            &AuthState::Ok
        }
        _ => current,
    };
    if let AuthState::RateLimited { bucket, .. } = current {
        return health
            .quota
            .iter()
            .any(|window| {
                window.gate.using_overage
                    && window.gate.applies_to(model)
                    && same_window(bucket, window)
            })
            .then_some(AuthState::Ok);
    }
    let exhausted = health
        .quota
        .iter()
        .filter(|window| window.gate.applies_to(model) && at_limit(window, health.checked_at))
        .max_by_key(|window| (window.resets_at.is_none(), window.resets_at))
        .map(|window| AuthState::QuotaExhausted {
            bucket: window.gate.auth_bucket(&window.label),
            reset_at: window.resets_at,
        });
    match current {
        AuthState::QuotaExhausted { bucket, reset_at } => {
            let past_reset = reset_at.is_some_and(|at| at <= health.checked_at);
            let mut named = health
                .quota
                .iter()
                .filter(|window| window.gate.applies_to(model) && same_window(bucket, window));
            let disproved = past_reset
                || named.clone().next().is_some()
                    && named.all(|window| {
                        !at_limit(window, health.checked_at)
                            && (window.gate.limited == Some(false)
                                || window.gate.using_overage
                                || window.resets_at.is_some_and(|at| at <= health.checked_at))
                    });
            match (disproved, exhausted) {
                (_, Some(state)) => Some(state),
                (true, None) => Some(AuthState::Ok),
                (false, None) => None,
            }
        }
        AuthState::Expired { .. } if !is_signed_out(current) => None,
        _ => Some(exhausted.unwrap_or(AuthState::Ok)),
    }
}

pub(crate) async fn probe_drivers(
    drivers: [Option<Arc<dyn AgentDriver>>; 3],
) -> Vec<HarnessHealth> {
    async fn probe(harness: HarnessKind, driver: Option<Arc<dyn AgentDriver>>) -> HarnessHealth {
        if let Some(driver) = driver {
            let mut health = tokio::time::timeout(Duration::from_secs(25), driver.probe_health())
                .await
                .unwrap_or_else(|_| {
                    let mut health = HarnessHealth::new(harness, HarnessInstallState::HandshakeFailed);
                    health.reason_code = Some("PROBE_TIMEOUT".into());
                    health
                });
            health.executable_override = driver
                .executable_override()
                .map(|path| path.to_string_lossy().into_owned());
            return health;
        }
        let mut health = HarnessHealth::new(harness, HarnessInstallState::Blocked);
        health.reason_code = Some("DRIVER_UNAVAILABLE".into());
        health
    }

    let [codex, claude, acp] = drivers;
    let (codex, claude, acp) = tokio::join!(
        probe(HarnessKind::Codex, codex),
        probe(HarnessKind::ClaudeCode, claude),
        probe(HarnessKind::Acp, acp),
    );
    vec![codex, claude, acp]
}

/// Read-only entry point shared with doctor. The registry never starts a model turn.
pub async fn probe_local_harnesses() -> Vec<HarnessHealth> {
    let mut registry = DriverRegistry::new();
    let _ = acr_drivers::register_builtin_drivers(&mut registry);
    probe_drivers(HARNESSES.map(|harness| registry.get(harness))).await
}

impl DaemonHandle {
    pub async fn set_harness_executable(
        &self,
        principal: &Principal,
        harness: HarnessKind,
        path: Option<String>,
        epoch: DaemonEpoch,
    ) -> CoreResult<Vec<HarnessHealth>> {
        self.require_desktop(principal, Some(epoch))?;
        if !HARNESSES.contains(&harness) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "this harness does not use a CLI executable",
            ));
        }
        let path = tokio::task::spawn_blocking(move || {
            if let Some(path) = &path {
                use acr_drivers::discovery::{validate_executable, verify_vendor_artifact_identity};
                let check = validate_executable(std::path::Path::new(path))
                    .and_then(|binary| verify_vendor_artifact_identity(harness, None, &binary));
                check.map_err(|err| {
                    CoreError::rejected(RejectionCode::InvalidInput, err.to_string())
                })?;
            }
            Ok::<_, CoreError>(path)
        })
        .await
        .map_err(|err| CoreError::Storage(err.to_string()))??;

        let mut cache = self.harness_health_cache.lock().await;
        self.store()
            .set_harness_executable(harness, path.as_deref())
            .await?;
        cache.0 = None;
        self.runtime().replace_harness_driver(harness, path).await;
        Ok(self.refresh_harness_health(&mut cache).await)
    }

    pub async fn probe_harnesses(
        &self,
        principal: &Principal,
        refresh: bool,
        epoch: DaemonEpoch,
    ) -> CoreResult<Vec<HarnessHealth>> {
        self.require_desktop(principal, Some(epoch))?;
        Ok(self.read_harness_health(refresh).await)
    }

    pub(crate) async fn read_harness_health(&self, refresh: bool) -> Vec<HarnessHealth> {
        let mut cache = self.harness_health_cache.lock().await;
        let ttl = if refresh {
            REFRESH_INTERVAL
        } else {
            CACHE_INTERVAL
        };
        if let Some((checked, results)) = &cache.0 {
            if checked.elapsed() < ttl {
                return results.clone();
            }
        }
        self.refresh_harness_health(&mut cache).await
    }

    async fn refresh_harness_health(&self, cache: &mut HealthCache) -> Vec<HarnessHealth> {
        let health = self.runtime().probe_harness_health().await;
        cache.0 = Some((Instant::now(), health.clone()));
        let _ = self.events_tx.send(DaemonEvent::HarnessHealthUpdated {
            daemon_epoch: self.daemon_epoch(),
            health: health.clone(),
        });
        health
    }

    pub async fn get_setup_state(
        &self,
        principal: &Principal,
        epoch: DaemonEpoch,
    ) -> CoreResult<SetupState> {
        self.require_desktop(principal, Some(epoch))?;
        self.store().load_setup_state().await
    }

    pub async fn set_setup_state(
        &self,
        principal: &Principal,
        patch: SetupStatePatch,
        epoch: DaemonEpoch,
    ) -> CoreResult<SetupState> {
        self.require_desktop(principal, Some(epoch))?;
        self.store().patch_setup_state(patch).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn health(
        auth: HarnessAuth,
        windows: &[(&str, Option<f64>, Option<u32>, i64)],
    ) -> HarnessHealth {
        let mut health = HarnessHealth::new(HarnessKind::Codex, HarnessInstallState::Ready);
        health.auth = auth;
        health.quota = windows
            .iter()
            .map(|(label, used, minutes, reset_in)| HarnessQuotaWindow {
                label: (*label).into(),
                gate: acr_core::harness_health::QuotaGate {
                    limited: used.map(|_| false),
                    ..Default::default()
                },
                used_percent: *used,
                window_minutes: *minutes,
                resets_at: (*reset_in != 0)
                    .then(|| health.checked_at + chrono::Duration::seconds(*reset_in)),
            })
            .collect();
        health
    }

    fn exhausted(bucket: &str) -> AuthState {
        AuthState::QuotaExhausted {
            bucket: bucket.into(),
            reset_at: None,
        }
    }

    #[test]
    fn a_probe_never_clears_a_rate_limit_or_a_quota_it_has_no_evidence_about() {
        let limited = AuthState::RateLimited {
            bucket: "five_hour".into(),
            reset_at: None,
        };
        let signed_in = health(HarnessAuth::SignedIn, &[]);
        assert_eq!(auth_after_probe(&limited, &signed_in, None), None);
        let full = health(
            HarnessAuth::SignedIn,
            &[("five_hour", Some(100.0), Some(300), 60)],
        );
        assert_eq!(auth_after_probe(&limited, &full, None), None);
        assert_eq!(
            auth_after_probe(&exhausted("five_hour"), &signed_in, None),
            None
        );
        let other = health(
            HarnessAuth::SignedIn,
            &[("seven_day", Some(10.0), Some(10080), 60)],
        );
        assert_eq!(
            auth_after_probe(&exhausted("five_hour"), &other, None),
            None
        );
        let unstated = health(HarnessAuth::SignedIn, &[("five_hour", None, Some(300), 60)]);
        assert_eq!(
            auth_after_probe(&exhausted("five_hour"), &unstated, None),
            None
        );
        let unknown = health(HarnessAuth::Unknown, &[("five_hour", Some(1.0), None, 60)]);
        assert_eq!(
            auth_after_probe(&exhausted("five_hour"), &unknown, None),
            None
        );
    }

    #[test]
    fn a_probe_clears_a_quota_only_through_the_same_window() {
        for (bucket, label, minutes) in [
            ("five_hour", "five_hour", Some(300)),
            ("codex:five_hour", "primary", Some(300)),
            ("codex:seven_day", "secondary", Some(10080)),
            ("codex:60m", "primary", Some(60)),
            ("codex:primary", "primary", None),
        ] {
            let below = health(HarnessAuth::SignedIn, &[(label, Some(42.0), minutes, 60)]);
            assert_eq!(
                auth_after_probe(&exhausted(bucket), &below, None),
                Some(AuthState::Ok),
                "{bucket}"
            );
            let reset = health(HarnessAuth::SignedIn, &[(label, Some(100.0), minutes, -60)]);
            assert_eq!(
                auth_after_probe(&exhausted(bucket), &reset, None),
                Some(AuthState::Ok),
                "{bucket} past its reset"
            );
        }
        let spark = health(
            HarnessAuth::SignedIn,
            &[("primary", Some(1.0), Some(300), 60)],
        );
        assert_eq!(
            auth_after_probe(&exhausted("codex_spark:five_hour"), &spark, None),
            None,
            "a separate limit stays used up"
        );
        let past = AuthState::QuotaExhausted {
            bucket: "codex_spark:five_hour".into(),
            reset_at: Some(spark.checked_at - chrono::Duration::seconds(1)),
        };
        assert_eq!(auth_after_probe(&past, &spark, None), Some(AuthState::Ok));
    }

    #[test]
    fn limits_are_compared_safely_and_sign_outs_recover_only_with_an_account() {
        for used in [100.0, 100.000_1, 250.0] {
            let full = health(HarnessAuth::SignedIn, &[("primary", Some(used), None, 60)]);
            assert_eq!(
                auth_after_probe(&AuthState::Unknown, &full, None),
                Some(AuthState::Ok)
            );
        }
        for used in [f64::NAN, f64::INFINITY, 99.999] {
            let fine = health(HarnessAuth::SignedIn, &[("primary", Some(used), None, 60)]);
            assert_eq!(
                auth_after_probe(&AuthState::Unknown, &fine, None),
                Some(AuthState::Ok)
            );
        }
        let signed_in = health(HarnessAuth::SignedIn, &[]);
        assert_eq!(
            auth_after_probe(&signed_out_state(), &signed_in, None),
            Some(AuthState::Ok)
        );
        assert_eq!(
            auth_after_probe(
                &signed_out_state(),
                &health(HarnessAuth::Unknown, &[]),
                None
            ),
            None
        );
        let other = AuthState::Expired {
            reason: Some("SOMETHING_ELSE".into()),
        };
        assert_eq!(auth_after_probe(&other, &signed_in, None), None);
        assert_eq!(
            auth_after_probe(&AuthState::Ok, &health(HarnessAuth::SignedOut, &[]), None),
            Some(signed_out_state())
        );
    }

    #[test]
    fn reported_quota_blocks_only_the_matching_model_without_overage() {
        let quota = |status: &str, overage: bool| {
            let mut probe = health(
                HarnessAuth::SignedIn,
                &[("seven_day_sonnet", Some(100.0), Some(10080), 60)],
            );
            probe.quota[0].gate = acr_core::harness_health::QuotaGate::from_status(
                &serde_json::json!({"status": status, "isUsingOverage": overage, "model": "sonnet"}),
                &serde_json::Value::Null,
                None,
            );
            probe
        };
        assert!(matches!(
            auth_after_probe(
                &AuthState::Ok,
                &quota("limited", false),
                Some("claude-sonnet-5")
            ),
            Some(AuthState::QuotaExhausted { .. })
        ));
        for (status, overage, model) in [
            ("limited", false, "claude-opus-5"),
            ("rejected", true, "claude-sonnet-5"),
            ("allowed", false, "claude-sonnet-5"),
        ] {
            assert_eq!(
                auth_after_probe(&AuthState::Ok, &quota(status, overage), Some(model)),
                Some(AuthState::Ok)
            );
        }
    }
}
