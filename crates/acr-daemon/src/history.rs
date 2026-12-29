use acr_core::activity::ActivityEntry;
use acr_core::domain::HarnessKind;
use acr_core::error::CoreResult;
use acr_core::history::*;
use acr_core::ledgers::AccountQuotaRecord;
use acr_core::policy::{ApprovalFullPayloadView, Principal};

use crate::DaemonHandle;

impl DaemonHandle {
    pub async fn search_history(
        &self,
        principal: &Principal,
        epoch: acr_core::ids::DaemonEpoch,
        query: &SearchQuery,
    ) -> CoreResult<SearchPage> {
        if epoch != self.daemon_epoch() {
            return Err(acr_core::error::CoreError::rejected(
                acr_core::error::RejectionCode::Conflict,
                "stale history search daemonEpoch",
            ));
        }
        self.store().search_history(principal, query).await
    }

    pub async fn query_usage(
        &self,
        principal: &Principal,
        query: &UsageQuery,
    ) -> CoreResult<HistoryPage<UsageRow>> {
        self.store()
            .query_usage_for_principal(principal, query)
            .await
    }

    pub async fn list_turns(
        &self,
        principal: &Principal,
        query: &TurnQuery,
    ) -> CoreResult<HistoryPage<TurnRow>> {
        self.require_desktop(principal, None)?;
        self.store().list_turns(query).await
    }

    pub async fn turn_stats(
        &self,
        principal: &Principal,
        query: &TurnQuery,
    ) -> CoreResult<TurnStats> {
        self.require_desktop(principal, None)?;
        self.store().turn_stats(query).await
    }

    pub async fn list_approval_history(
        &self,
        principal: &Principal,
        query: &ApprovalHistoryQuery,
    ) -> CoreResult<HistoryPage<ApprovalHistoryRow>> {
        self.require_desktop(principal, None)?;
        self.store().list_approval_history(query).await
    }

    pub async fn list_activity_page(
        &self,
        principal: &Principal,
        query: &ActivityPageQuery,
    ) -> CoreResult<HistoryPage<ActivityEntry>> {
        self.store().list_activity_page(principal, query).await
    }

    pub async fn list_quota_history(
        &self,
        principal: &Principal,
        query: &QuotaHistoryQuery,
    ) -> CoreResult<HistoryPage<AccountQuotaRecord>> {
        self.store()
            .list_quota_history_for_principal(principal, query)
            .await
    }

    pub async fn get_approval_full_payload(
        &self,
        principal: &Principal,
        approval_id: &str,
    ) -> CoreResult<ApprovalFullPayloadView> {
        self.require_desktop(principal, None)?;
        self.read_approval_full_payload(principal, approval_id)
            .await
    }

    pub async fn read_provider_usage(
        &self,
        principal: &Principal,
        query: &ProviderUsageQuery,
    ) -> CoreResult<ProviderUsage> {
        self.require_desktop(principal, None)?;
        self.read_cached_provider_usage_with_quota(query, || async {
            self.runtime()
                .read_native_provider_usage_with_quota(query.harness)
                .await
        })
        .await
    }

    #[cfg(test)]
    async fn read_cached_provider_usage<F: std::future::Future<Output = ProviderUsage>>(
        &self,
        query: &ProviderUsageQuery,
        read_native: impl FnOnce() -> F,
    ) -> CoreResult<ProviderUsage> {
        self.read_cached_provider_usage_with_quota(query, || async {
            (read_native().await, Vec::new())
        })
        .await
    }

    async fn read_cached_provider_usage_with_quota<
        F: std::future::Future<
            Output = (
                ProviderUsage,
                Vec<acr_core::harness_health::HarnessQuotaWindow>,
            ),
        >,
    >(
        &self,
        query: &ProviderUsageQuery,
        read_native: impl FnOnce() -> F,
    ) -> CoreResult<ProviderUsage> {
        let harness = query.harness;
        let cache = {
            let mut cache = self.provider_usage_cache.lock().await;
            cache.entry(harness).or_default().clone()
        };
        let mut cached = cache.lock().await;
        // Active UI view (`refresh=false`) shares results for `quota.usageCacheMinutes` (default
        // 1 min); explicit refresh (`refresh=true`) enforces a 15s cooldown. Failed/unavailable
        // snapshots occupy the same interval.
        let interval = if query.refresh {
            std::time::Duration::from_secs(15)
        } else {
            let mins = self
                .store()
                .load_guild_settings()
                .await
                .ok()
                .map(|s| s.effective_u64("quota.usageCacheMinutes", None).clamp(1, 120))
                .unwrap_or(1);
            std::time::Duration::from_secs(mins.saturating_mul(60))
        };
        let read = match cached.as_mut() {
            Some(read) if read.completed_at.elapsed() < interval => read,
            _ => {
                let (snapshot, quota) = read_native().await;
                cached.insert(CachedProviderUsage {
                    snapshot,
                    quota,
                    completed_at: std::time::Instant::now(),
                    quota_recorded: false,
                })
            }
        };
        let snapshot = &read.snapshot;
        if read.quota_recorded {
            return Ok(snapshot.clone());
        }
        record_provider_usage_windows(self.store(), &self.events_tx, harness, snapshot).await?;
        self.runtime()
            .apply_active_usage_recovery(harness, snapshot, &read.quota)
            .await;
        read.quota_recorded = true;
        Ok(snapshot.clone())
    }
}

fn safe_quota_bucket_name(bucket: &str) -> bool {
    let trimmed = bucket.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 80
        && trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_:.".contains(&byte))
}

pub(crate) fn quota_source(harness: HarnessKind) -> Option<(&'static str, &'static str)> {
    Some(match harness {
        HarnessKind::Codex => ("openai-codex", "codex.account.rate_limits"),
        HarnessKind::ClaudeCode => ("anthropic", "claude.control.get_usage"),
        HarnessKind::Acp => ("google", "agy.usage"),
        HarnessKind::Grok => ("xai", "grok.acp.usage"),
        HarnessKind::Byok => return None,
    })
}

/// Persists bounded, validated provider usage windows into `account_quotas` and broadcasts
/// `LedgerUpdated` when at least one row is written. Shared by manual usage reads, startup health
/// probes, and post-turn Agy refreshes.
pub(crate) async fn record_provider_usage_windows(
    store: &acr_core::sqlite::SqliteStore,
    events_tx: &tokio::sync::broadcast::Sender<crate::DaemonEvent>,
    harness: HarnessKind,
    snapshot: &ProviderUsage,
) -> CoreResult<bool> {
    let Some((provider, source)) = quota_source(harness) else {
        return Ok(false);
    };
    let mut wrote_any = false;
    for window in snapshot
        .windows
        .iter()
        .filter(|window| safe_quota_bucket_name(&window.bucket))
        .take(64)
    {
        store
            .upsert_account_quota(&AccountQuotaRecord {
                provider: provider.to_owned(),
                account_id: "local".into(),
                limit_bucket: window.bucket.clone(),
                utilization: window.utilization,
                resets_at: window.resets_at,
                source: source.to_owned(),
                observed_at: snapshot.read_at,
                confidence: window.confidence,
            })
            .await?;
        wrote_any = true;
    }
    if wrote_any {
        let _ = events_tx.send(crate::DaemonEvent::LedgerUpdated {
            ledger: "account_quotas".into(),
        });
    }
    Ok(wrote_any)
}

pub(crate) struct CachedProviderUsage {
    completed_at: std::time::Instant,
    snapshot: ProviderUsage,
    quota: Vec<acr_core::harness_health::HarnessQuotaWindow>,
    quota_recorded: bool,
}

pub(crate) type ProviderUsageCache = tokio::sync::Mutex<
    std::collections::HashMap<
        HarnessKind,
        std::sync::Arc<tokio::sync::Mutex<Option<CachedProviderUsage>>>,
    >,
>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonConfig;

    #[tokio::test]
    async fn provider_reads_and_live_seats_share_one_quota_history() {
        use acr_core::ledgers::QuotaConfidence;
        use chrono::{Duration, Utc};

        let daemon = DaemonHandle::bootstrap(DaemonConfig::for_testing())
            .await
            .unwrap();
        for (harness, provider, seat_prefix) in [
            (HarnessKind::Codex, "openai-codex", "codex-seat-"),
            (HarnessKind::ClaudeCode, "anthropic", "claude-seat-"),
        ] {
            let now = Utc::now();
            let bucket = "five_hour";
            for (minute, seat) in [(3, "one"), (2, "two")] {
                daemon
                    .store()
                    .upsert_account_quota(&AccountQuotaRecord {
                        provider: provider.into(),
                        account_id: format!("{seat_prefix}{seat}"),
                        limit_bucket: bucket.into(),
                        utilization: Some(0.1 * f64::from(minute)),
                        resets_at: None,
                        source: "fixture".into(),
                        observed_at: now - Duration::minutes(minute.into()),
                        confidence: QuotaConfidence::Authoritative,
                    })
                    .await
                    .unwrap();
            }
            let mut snapshot = ProviderUsage::empty(harness, None);
            snapshot.read_at = now;
            snapshot.windows.push(ProviderUsageWindow {
                bucket: bucket.into(),
                utilization: Some(0.6),
                resets_at: None,
                window_minutes: Some(300),
                confidence: QuotaConfidence::Authoritative,
            });
            daemon.provider_usage_cache.lock().await.insert(
                harness,
                std::sync::Arc::new(tokio::sync::Mutex::new(Some(CachedProviderUsage {
                    snapshot,
                    quota: Vec::new(),
                    completed_at: std::time::Instant::now(),
                    quota_recorded: false,
                }))),
            );
            daemon
                .read_provider_usage(
                    &Principal::Desktop,
                    &ProviderUsageQuery {
                        harness,
                        refresh: false,
                    },
                )
                .await
                .unwrap();
            let query = QuotaHistoryQuery {
                provider: provider.into(),
                account_id: "local".into(),
                bucket: bucket.into(),
                from: now - Duration::hours(1),
                to: now + Duration::minutes(1),
                limit: None,
                cursor: None,
            };
            let rows = daemon
                .list_quota_history(&Principal::Desktop, &query)
                .await
                .unwrap()
                .items;
            assert_eq!(rows.len(), 3);
            assert!(rows
                .iter()
                .all(|row| row.provider == provider && row.account_id == "local"));
            let current = daemon.store().list_account_quotas().await.unwrap();
            assert_eq!(
                current
                    .iter()
                    .filter(|row| row.provider == provider)
                    .count(),
                1
            );
            assert_eq!(rows[0].utilization, Some(0.6));
        }
    }

    #[tokio::test]
    async fn active_usage_cooldown_is_60s_for_view_15s_for_refresh_and_caches_failures() {
        use std::cell::Cell;
        use std::time::{Duration, Instant};

        let daemon = DaemonHandle::bootstrap(DaemonConfig::for_testing())
            .await
            .unwrap();
        let harness = HarnessKind::Codex;
        let calls = Cell::new(0);
        let read_native = || async {
            calls.set(calls.get() + 1);
            // Return an unavailable/failed snapshot to prove failures also occupy the cooldown.
            ProviderUsage::empty(harness, Some("PROVIDER_USAGE_UNAVAILABLE".into()))
        };
        let mut query = ProviderUsageQuery {
            harness,
            refresh: false,
        };
        daemon
            .read_cached_provider_usage(&query, read_native)
            .await
            .unwrap();
        assert_eq!(calls.get(), 1);

        // Within 60s, opening the hover tip / settings reuses the cached (even failed) result.
        let entry = daemon.provider_usage_cache.lock().await[&harness].clone();
        entry.lock().await.as_mut().unwrap().completed_at =
            Instant::now() - Duration::from_secs(59);
        daemon
            .read_cached_provider_usage(&query, read_native)
            .await
            .unwrap();
        assert_eq!(calls.get(), 1);

        // Past 60s, opening the view reads again.
        entry.lock().await.as_mut().unwrap().completed_at =
            Instant::now() - Duration::from_secs(61);
        daemon
            .read_cached_provider_usage(&query, read_native)
            .await
            .unwrap();
        assert_eq!(calls.get(), 2);

        // Explicit refresh within 15s shares the cached result; past 15s reads again.
        query.refresh = true;
        entry.lock().await.as_mut().unwrap().completed_at =
            Instant::now() - Duration::from_secs(14);
        daemon
            .read_cached_provider_usage(&query, read_native)
            .await
            .unwrap();
        assert_eq!(calls.get(), 2);

        entry.lock().await.as_mut().unwrap().completed_at =
            Instant::now() - Duration::from_secs(16);
        daemon
            .read_cached_provider_usage(&query, read_native)
            .await
            .unwrap();
        assert_eq!(calls.get(), 3);

        // Changing `quota.usageCacheMinutes` updates the `refresh=false` cache window immediately.
        daemon
            .patch_settings(
                &Principal::Desktop,
                acr_core::setting_specs::PatchSettingsRequest {
                    harness: None,
                    set: [(
                        "quota.usageCacheMinutes".into(),
                        acr_core::setting_specs::SettingValue::int(5),
                    )]
                    .into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();
        query.refresh = false;
        entry.lock().await.as_mut().unwrap().completed_at =
            Instant::now() - Duration::from_secs(120);
        daemon
            .read_cached_provider_usage(&query, read_native)
            .await
            .unwrap();
        assert_eq!(calls.get(), 3, "120s is still within 5-minute usage cache");
        entry.lock().await.as_mut().unwrap().completed_at =
            Instant::now() - Duration::from_secs(301);
        daemon
            .read_cached_provider_usage(&query, read_native)
            .await
            .unwrap();
        assert_eq!(calls.get(), 4, "301s exceeds 5-minute usage cache");
    }

    #[tokio::test]
    async fn active_usage_read_lifts_recovered_seat_without_resetting_background_timer() {
        use acr_core::ledgers::QuotaConfidence;
        use acr_core::runtime::AuthState;
        use chrono::{Duration, Utc};

        let mut config = DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let runtime = daemon.runtime();
        let seat_id = "seat-gpt-lead";
        let now = Utc::now();
        let limited = AuthState::QuotaExhausted {
            bucket: "five_hour".into(),
            reset_at: Some(now + Duration::hours(3)),
        };
        runtime.reflect_auth_state(seat_id, &limited).await;
        let original_anchor = now - Duration::minutes(25);
        runtime
            .set_test_quota_anchor(HarnessKind::Codex, Some(original_anchor))
            .await;

        // Active read still at 100%: seat stays held AND background quota_anchor is untouched.
        let mut still_full = ProviderUsage::empty(HarnessKind::Codex, None);
        still_full.read_at = now;
        still_full.windows.push(ProviderUsageWindow {
            bucket: "five_hour".into(),
            utilization: Some(1.0),
            resets_at: Some(now + Duration::hours(3)),
            window_minutes: Some(300),
            confidence: QuotaConfidence::Authoritative,
        });
        daemon
            .read_cached_provider_usage(
                &ProviderUsageQuery {
                    harness: HarnessKind::Codex,
                    refresh: true,
                },
                || async { still_full },
            )
            .await
            .unwrap();
        assert!(runtime.is_seat_quota_held(seat_id).await);
        assert_eq!(
            runtime.test_quota_anchor(HarnessKind::Codex).await,
            Some(original_anchor),
            "active usage read while still limited must not reset background quota timer"
        );

        // Expire the 15s refresh cooldown and return a recovered window (below 100%).
        let entry = daemon.provider_usage_cache.lock().await[&HarnessKind::Codex].clone();
        entry.lock().await.as_mut().unwrap().completed_at =
            std::time::Instant::now() - std::time::Duration::from_secs(20);
        let mut recovered = ProviderUsage::empty(HarnessKind::Codex, None);
        recovered.read_at = now + Duration::seconds(20);
        recovered.windows.push(ProviderUsageWindow {
            bucket: "five_hour".into(),
            utilization: Some(0.12),
            resets_at: Some(now + Duration::hours(5)),
            window_minutes: Some(300),
            confidence: QuotaConfidence::Authoritative,
        });
        daemon
            .read_cached_provider_usage(
                &ProviderUsageQuery {
                    harness: HarnessKind::Codex,
                    refresh: true,
                },
                || async { recovered },
            )
            .await
            .unwrap();
        assert!(
            !runtime.is_seat_quota_held(seat_id).await,
            "active usage read showing recovery must lift seat quota pause immediately"
        );
        assert_eq!(
            runtime.test_quota_anchor(HarnessKind::Codex).await,
            None,
            "background quota anchor clears once no seat is limited"
        );

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn provider_usage_is_desktop_only_and_refresh_cannot_skip_the_cooldown() {
        let daemon = DaemonHandle::bootstrap(DaemonConfig::for_testing())
            .await
            .unwrap();
        let harness = HarnessKind::Byok;
        let ordinary = ProviderUsageQuery {
            harness,
            refresh: false,
        };
        let explicit = ProviderUsageQuery {
            harness,
            refresh: true,
        };
        let (first, second) = tokio::join!(
            daemon.read_provider_usage(&Principal::Desktop, &ordinary),
            daemon.read_provider_usage(&Principal::Desktop, &explicit),
        );
        let first = first.unwrap();
        assert_eq!(first.harness, harness);
        assert_eq!(second.unwrap().read_at, first.read_at);
        let remote = Principal::RemoteDevice {
            device_id: "provider-test".into(),
            scopes: vec!["companion:read".into()],
        };
        let error = daemon
            .read_provider_usage(
                &remote,
                &ProviderUsageQuery {
                    harness,
                    refresh: true,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            error.to_wire_rejection().code,
            acr_core::error::RejectionCode::Forbidden
        );
    }

    #[tokio::test]
    #[ignore = "requires a signed-in Grok CLI"]
    async fn live_daemon_records_grok_quota_into_account_quotas() {
        let daemon = DaemonHandle::bootstrap(DaemonConfig::for_testing())
            .await
            .unwrap();
        daemon.runtime().register_builtin_drivers().await.unwrap();
        let health = daemon
            .probe_harnesses(&Principal::Desktop, true, daemon.daemon_epoch())
            .await
            .unwrap();
        let grok = health
            .iter()
            .find(|item| item.harness == HarnessKind::Grok)
            .expect("Grok harness present");
        println!(
            "daemon grok health: state={:?} auth={:?} account={:?} quota={:?}",
            grok.state, grok.auth, grok.account_label, grok.quota
        );
        assert_eq!(grok.auth, acr_core::harness_health::HarnessAuth::SignedIn);
        assert!(!grok.quota.is_empty(), "Grok probe must report quota windows");

        let quotas = daemon.store().list_account_quotas().await.unwrap();
        let xai = quotas
            .iter()
            .find(|row| row.provider == "xai")
            .expect("probe_harnesses must persist xai quota row into account_quotas");
        println!("daemon persisted xai quota: {xai:?}");
        assert_eq!(xai.source, "grok.acp.usage");
        assert!(xai.utilization.is_some());
        assert!(xai.resets_at.is_some());

        let usage = daemon
            .read_provider_usage(
                &Principal::Desktop,
                &ProviderUsageQuery {
                    harness: HarnessKind::Grok,
                    refresh: true,
                },
            )
            .await
            .unwrap();
        println!("daemon read_provider_usage(Grok): {usage:?}");
        assert_eq!(usage.harness, HarnessKind::Grok);
        assert!(!usage.windows.is_empty());
        assert_eq!(usage.windows[0].bucket, xai.limit_bucket);
    }
}
