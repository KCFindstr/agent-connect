use super::{CodexRateLimitSnapshot, CodexRateLimitsEnvelope};
use crate::protocol::{DriverEvent, EventOrigin, FencedDriverEvent};
use acr_core::harness_health::{HarnessQuotaWindow, QuotaGate};
use acr_core::ledgers::{AccountQuotaRecord, QuotaConfidence};
use acr_core::runtime::{AuthState, SessionFence, ThreadScope};
use chrono::{DateTime, Utc};
use std::collections::HashMap;

type Limit = (String, Option<DateTime<Utc>>);

// account/rateLimits/read allows null. Keep the legacy single snapshot in that case.
pub(super) fn nullable_limits<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<HashMap<String, CodexRateLimitSnapshot>, D::Error> {
    use serde::Deserialize;
    Ok(Option::deserialize(deserializer)?.unwrap_or_default())
}

impl CodexRateLimitSnapshot {
    fn using_credits(&self) -> bool {
        self.is_using_credits == Some(true)
            || self.credits.as_ref().is_some_and(|credits| {
                credits["hasCredits"] == true || credits["unlimited"] == true
            })
    }

    fn limited(&self, allowed: Option<bool>) -> Option<bool> {
        match self.rate_limit_reached_type.as_deref() {
            Some(
                "rate_limit_reached"
                | "workspace_owner_credits_depleted"
                | "workspace_member_credits_depleted"
                | "workspace_owner_usage_limit_reached"
                | "workspace_member_usage_limit_reached",
            ) => Some(true),
            _ => allowed.map(|allowed| !allowed),
        }
    }
}

impl CodexRateLimitsEnvelope {
    /// Both the live account feed and the health probe use these exact gates.
    /// A second copy of the main snapshot is ledger-only when its numbers differ.
    fn windows(&self) -> Vec<(String, HarnessQuotaWindow)> {
        let main = self
            .rate_limits
            .as_ref()
            .or_else(|| self.rate_limits_by_limit_id.get("codex"));
        let main_id = main.and_then(|s| s.limit_id.as_deref()).unwrap_or("codex");
        let credits = main.is_some_and(CodexRateLimitSnapshot::using_credits);
        let mut keyed: Vec<_> = self
            .rate_limits_by_limit_id
            .iter()
            .filter(|(id, _)| crate::provider_usage::safe_name(id))
            .collect();
        keyed.sort_unstable_by_key(|(id, _)| *id);
        let mut windows = Vec::new();
        let snapshots = self
            .rate_limits
            .iter()
            .map(|snap| (main_id, snap, false))
            .chain(keyed.into_iter().map(|(id, snap)| {
                (
                    id.as_str(),
                    snap,
                    self.rate_limits.is_some() && id == main_id,
                )
            }));
        for (id, snap, duplicate) in snapshots {
            let ordinary = matches!(id, "codex" | "codex_primary" | "codex_keyed");
            let limited = snap.limited(if ordinary {
                self.ordinary_usage_allowed
            } else {
                None
            });
            let model = snap
                .normal_model_slug
                .clone()
                .or_else(|| (!ordinary).then(|| id.to_owned()));
            let has_full = snap
                .primary
                .iter()
                .chain(&snap.secondary)
                .any(|w| w.used_percent >= 100.);
            for (slot, raw, original) in [
                (
                    "primary",
                    snap.primary.as_ref(),
                    main.and_then(|m| m.primary.as_ref()),
                ),
                (
                    "secondary",
                    snap.secondary.as_ref(),
                    main.and_then(|m| m.secondary.as_ref()),
                ),
            ] {
                let Some(raw) = raw else { continue };
                if duplicate && Some(raw) == original {
                    continue;
                }
                let key = if duplicate {
                    format!("by_id:{id}")
                } else {
                    id.to_owned()
                };
                let bucket = match raw.window_duration_mins {
                    Some(300) => format!("{key}:five_hour"),
                    Some(10080) => format!("{key}:seven_day"),
                    Some(mins) => format!("{key}:{mins}m"),
                    None => format!("{key}:{slot}"),
                };
                // The vendor's denial applies to a plan, not to every reset time in it.
                // If no window explains the denial, keep the explicit plan status.
                let gate = QuotaGate {
                    limited: limited
                        .map(|blocked| blocked && (!has_full || raw.used_percent >= 100.)),
                    using_overage: credits || snap.using_credits(),
                    model: model.clone(),
                };
                windows.push((
                    bucket,
                    HarnessQuotaWindow {
                        label: if ordinary {
                            slot.into()
                        } else {
                            format!("{id}:{slot}")
                        },
                        used_percent: crate::health::used_percent(raw.used_percent),
                        window_minutes: raw.window_duration_mins,
                        resets_at: raw
                            .resets_at
                            .and_then(|sec| DateTime::from_timestamp(sec, 0)),
                        gate,
                    },
                ));
            }
        }
        windows
    }

    pub(crate) fn probe_windows(&self) -> Vec<HarnessQuotaWindow> {
        self.windows()
            .into_iter()
            .filter(|(bucket, _)| !bucket.starts_with("by_id:"))
            .map(|(_, w)| w)
            .take(16)
            .collect()
    }
}

pub(super) fn quota_state_event(
    fence: &SessionFence,
    account: Option<&str>,
    observed_at: DateTime<Utc>,
    auth_state: AuthState,
) -> FencedDriverEvent {
    FencedDriverEvent {
        fence: fence.clone(),
        thread_scope: ThreadScope::Lead,
        origin: EventOrigin::LiveTurn,
        emitted_at: observed_at,
        event: DriverEvent::AuthStateChanged {
            provider: "openai-codex".into(),
            account_id: account
                .map(str::to_owned)
                .unwrap_or_else(|| format!("codex-seat-{}", fence.seat_id)),
            auth_state,
        },
    }
}

/// Converts Codex quota snapshots (primary and distinct keyed `rateLimitsByLimitId` windows)
/// into normalized Ledger 1 & Axis 5 events, tracking multi-bucket exhaustion/recovery (`P1.14`).
pub fn quota_events_from_codex(
    fence: &SessionFence,
    account_id_override: Option<&str>,
    envelope: &CodexRateLimitsEnvelope,
    observed_at: DateTime<Utc>,
) -> Vec<FencedDriverEvent> {
    let mut dummy_state = HashMap::new();
    quota_events_from_codex_stateful(
        fence,
        account_id_override,
        envelope,
        observed_at,
        &mut dummy_state,
    )
}

/// Stateful multi-bucket quota normalizer preserving distinct seat-scoped accounts, emitting
/// distinct keyed windows even when the limit id is shared, and emitting `AuthState::Ok` ONLY
/// when all tracked buckets recover below exhaustion (`P1.14`).
pub fn quota_events_from_codex_stateful(
    fence: &SessionFence,
    account_id_override: Option<&str>,
    envelope: &CodexRateLimitsEnvelope,
    observed_at: DateTime<Utc>,
    bucket_exhausted: &mut HashMap<String, bool>,
) -> Vec<FencedDriverEvent> {
    quota_events_from_codex_stateful_for_model(
        fence,
        account_id_override,
        envelope,
        observed_at,
        bucket_exhausted,
        None,
        &mut None,
    )
}

pub(super) fn quota_events_from_codex_stateful_for_model(
    fence: &SessionFence,
    account: Option<&str>,
    envelope: &CodexRateLimitsEnvelope,
    observed_at: DateTime<Utc>,
    bucket_exhausted: &mut HashMap<String, bool>,
    model: Option<&str>,
    hint: &mut Option<Limit>,
) -> Vec<FencedDriverEvent> {
    let mut events = Vec::new();
    let account_id = account
        .map(str::to_owned)
        .unwrap_or_else(|| format!("codex-seat-{}", fence.seat_id));
    let was_blocked = bucket_exhausted.values().any(|&v| v);
    // A refusal before the first window report uses the plan key. A fresh
    // ordinary-usage grant must also release that hold, not just named buckets.
    if envelope.ordinary_usage_allowed == Some(true)
        || envelope
            .rate_limits
            .as_ref()
            .is_some_and(CodexRateLimitSnapshot::using_credits)
    {
        bucket_exhausted.remove("codex");
    }
    let mut blocked: Option<Limit> = None;
    // Rolling updates are sparse. A different bucket (e.g. Spark) cannot
    // clear the reset time we just learned for the current model.
    if hint
        .as_ref()
        .is_some_and(|(_, at)| at.is_some_and(|t| t <= observed_at))
    {
        *hint = None;
    }
    for (bucket, window) in envelope.windows() {
        let Some(used) = window.used_percent else {
            continue;
        };
        let resets_at = window.resets_at;
        events.push(FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: observed_at,
            event: DriverEvent::AccountQuotaUpdated {
                quota: AccountQuotaRecord {
                    provider: "openai-codex".into(),
                    account_id: account_id.clone(),
                    limit_bucket: bucket.clone(),
                    utilization: Some(used / 100.0),
                    resets_at,
                    source: "codex.account.rateLimits".into(),
                    observed_at,
                    confidence: QuotaConfidence::Authoritative,
                },
            },
        });
        if bucket.starts_with("by_id:") {
            continue;
        }
        let gate = &window.gate;
        let key = gate.auth_bucket(&bucket);
        let eligible = gate.applies_to(model) && resets_at.is_none_or(|t| t > observed_at);
        let denied = eligible && gate.blocked();
        if gate.limited.is_some() || gate.using_overage {
            bucket_exhausted.insert(key.clone(), denied);
        }
        // A percentage alone is not a denial. Keep its reset only as evidence for
        // a subsequent, explicit usageLimitExceeded from this model.
        if hint.as_ref().is_some_and(|(id, _)| id == &key) {
            *hint = None;
        }
        if denied || (eligible && used >= 100. && !gate.using_overage) {
            let target = if denied { &mut blocked } else { &mut *hint };
            if target
                .as_ref()
                .is_none_or(|(_, t)| (resets_at.is_none(), resets_at) > (t.is_none(), *t))
            {
                *target = Some((key, resets_at));
            }
        }
    }
    if let Some((bucket, reset_at)) = blocked {
        *hint = Some((bucket.clone(), reset_at));
        bucket_exhausted.remove("codex");
        events.push(quota_state_event(
            fence,
            account,
            observed_at,
            AuthState::QuotaExhausted { bucket, reset_at },
        ));
    } else if was_blocked && !bucket_exhausted.values().any(|&v| v) {
        events.push(quota_state_event(
            fence,
            account,
            observed_at,
            AuthState::Ok,
        ));
    }
    events
}

/// Parses Codex's `rateLimitResetCredits` summary from `account/rateLimits/read` into
/// `QuotaResets`, keeping only available credits sorted soonest expiry first (`None` last).
pub(crate) fn parse_codex_quota_resets(
    envelope: &CodexRateLimitsEnvelope,
    observed_at: DateTime<Utc>,
) -> Option<acr_core::quota_resets::QuotaResets> {
    let summary = envelope.rate_limit_reset_credits.as_ref()?;
    let available_count = summary.available_count.clamp(0, i64::from(u32::MAX)) as u32;
    let mut credits: Vec<acr_core::quota_resets::QuotaResetCredit> = summary
        .credits
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|credit| {
            !credit.id.trim().is_empty()
                && credit
                    .status
                    .as_deref()
                    .is_none_or(|status| status.eq_ignore_ascii_case("available"))
        })
        .map(|credit| {
            let clean_opt = |opt: &Option<String>| {
                opt.as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            };
            acr_core::quota_resets::QuotaResetCredit {
                credit_id: credit.id.trim().to_owned(),
                title: clean_opt(&credit.title),
                description: clean_opt(&credit.description),
                reset_type: clean_opt(&credit.reset_type),
                granted_at: credit
                    .granted_at
                    .and_then(|sec| DateTime::from_timestamp(sec, 0)),
                expires_at: credit
                    .expires_at
                    .and_then(|sec| DateTime::from_timestamp(sec, 0)),
            }
        })
        .collect();
    credits.sort_by(|a, b| {
        (a.expires_at.is_none(), a.expires_at, a.granted_at, &a.credit_id)
            .cmp(&(b.expires_at.is_none(), b.expires_at, b.granted_at, &b.credit_id))
    });
    Some(acr_core::quota_resets::QuotaResets {
        harness: acr_core::domain::HarnessKind::Codex,
        available_count,
        credits,
        usable: true,
        observed_at,
    })
}

/// Maps Codex's `account/rateLimitResetCredit/consume` response into `UseQuotaResetOutcome`.
/// Any unrecognized shape maps to `Unknown` so the caller never guesses or retries blindly.
pub(crate) fn parse_codex_consume_outcome(
    value: &serde_json::Value,
) -> acr_core::quota_resets::UseQuotaResetOutcome {
    use acr_core::quota_resets::UseQuotaResetOutcome;
    match value.get("outcome").and_then(serde_json::Value::as_str) {
        Some("reset") => UseQuotaResetOutcome::Reset,
        Some("nothingToReset" | "nothing_to_reset") => UseQuotaResetOutcome::NothingToReset,
        Some("noCredit" | "no_credit") => UseQuotaResetOutcome::NoCredit,
        Some("alreadyRedeemed" | "already_redeemed") => UseQuotaResetOutcome::AlreadyRedeemed,
        _ => UseQuotaResetOutcome::Unknown,
    }
}
