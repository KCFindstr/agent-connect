use acr_core::domain::HarnessKind;
use acr_core::history::*;
use acr_core::ids::MAX_SAFE_JS_INT;
use acr_core::ledgers::QuotaConfidence;
use chrono::{DateTime, NaiveDate, Utc};
use serde_json::Value;

pub(crate) fn safe_name(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 160
        && raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.:-".contains(&byte))
}

fn safe_count(value: Option<&Value>) -> Option<i64> {
    value?
        .as_i64()
        .filter(|count| (0..=MAX_SAFE_JS_INT).contains(count))
}

fn safe_amount(value: Option<&Value>) -> Option<f64> {
    value?
        .as_f64()
        .filter(|amount| amount.is_finite() && *amount >= 0.0)
}

pub(crate) fn date_time(value: Option<&Value>) -> Option<DateTime<Utc>> {
    let value = value?;
    if let Some(timestamp) = value.as_i64() {
        return if timestamp > 9_999_999_999 {
            DateTime::from_timestamp_millis(timestamp)
        } else {
            DateTime::from_timestamp(timestamp, 0)
        };
    }
    DateTime::parse_from_rfc3339(value.as_str()?)
        .ok()
        .map(|date| date.with_timezone(&Utc))
}

pub(crate) fn codex_snapshot(
    data: Option<&Value>,
    windows: Vec<ProviderUsageWindow>,
) -> ProviderUsage {
    let mut snapshot = ProviderUsage::empty(HarnessKind::Codex, None);
    snapshot.windows = windows;
    snapshot.lifetime_tokens =
        data.and_then(|data| safe_count(data.pointer("/summary/lifetimeTokens")));
    snapshot.daily = data
        .and_then(|data| data.get("dailyUsageBuckets")?.as_array())
        .map(|buckets| {
            let mut daily: Vec<_> = buckets
                .iter()
                .take(4096)
                .filter_map(|bucket| {
                    let raw = bucket.get("startDate")?;
                    let date = raw
                        .as_str()
                        .and_then(|value| NaiveDate::parse_from_str(value, "%Y-%m-%d").ok())
                        .or_else(|| date_time(Some(raw)).map(|timestamp| timestamp.date_naive()))?;
                    let tokens = safe_count(bucket.get("tokens"))?;
                    Some(ProviderDailyUsage { date, tokens })
                })
                .collect();
            daily.sort_by_key(|entry| entry.date);
            daily
        });
    if snapshot.daily.is_none() && snapshot.lifetime_tokens.is_none() {
        snapshot.note = Some("TOKEN_HISTORY_UNAVAILABLE".into());
    }
    snapshot
}

pub(crate) fn claude_snapshot(data: &Value) -> ProviderUsage {
    let mut snapshot = ProviderUsage::empty(HarnessKind::ClaudeCode, None);
    snapshot.session = data
        .get("session")
        .and_then(Value::as_object)
        .map(|session| {
            let model_usage = session
                .get("model_usage")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .take(64)
                .filter(|(model, _)| safe_name(model))
                .filter_map(|(model, values)| {
                    let values = values.as_object()?;
                    let field = |snake, camel| values.get(snake).or_else(|| values.get(camel));
                    Some((
                        model.clone(),
                        ProviderModelUsage {
                            input: safe_count(field("input_tokens", "inputTokens")),
                            output: safe_count(field("output_tokens", "outputTokens")),
                            cache_read: safe_count(field(
                                "cache_read_input_tokens",
                                "cacheReadInputTokens",
                            )),
                            cache_write: safe_count(field(
                                "cache_creation_input_tokens",
                                "cacheCreationInputTokens",
                            )),
                            cost_usd: safe_amount(field("cost_usd", "costUSD")),
                        },
                    ))
                })
                .collect();
            ProviderSessionUsage {
                total_cost_usd: safe_amount(session.get("total_cost_usd")),
                total_lines_added: safe_count(session.get("total_lines_added")),
                total_lines_removed: safe_count(session.get("total_lines_removed")),
                model_usage,
            }
        });
    snapshot.windows = data
        .get("rate_limits")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .take(64)
        .filter_map(|(bucket, window)| {
            if !safe_name(bucket) || !window.is_object() {
                return None;
            }
            let utilization = window
                .get("utilization_precise")
                .or_else(|| window.get("utilization"))
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite() && *value >= 0.0)
                .map(|percent| (percent / 100.0).min(1.0));
            let resets_at = date_time(window.get("resets_at"));
            if utilization.is_none() && resets_at.is_none() {
                return None;
            }
            let window_minutes = if bucket == "five_hour" {
                Some(300)
            } else if bucket.starts_with("seven_day") {
                Some(10080)
            } else {
                None
            };
            Some(ProviderUsageWindow {
                bucket: bucket.clone(),
                utilization,
                resets_at,
                window_minutes,
                confidence: QuotaConfidence::Authoritative,
            })
        })
        .collect();
    if snapshot.session.is_none() && snapshot.windows.is_empty() {
        snapshot.note = Some("PROVIDER_USAGE_UNAVAILABLE".into());
    }
    snapshot
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn native_usage_parsers_accept_only_reports_and_drop_instruction_text_and_identity() {
        let codex = codex_snapshot(
            Some(&json!({
                "summary":{"lifetimeTokens":12,"email":"private@example.com"},
                "dailyUsageBuckets":[{"startDate":"2026-12-01","tokens":5},{"startDate":"bogus","tokens":2}]
            })),
            Vec::new(),
        );
        assert_eq!(codex.lifetime_tokens, Some(12));
        assert_eq!(codex.daily.unwrap().len(), 1);
        let claude = claude_snapshot(&json!({
            "session":{"total_cost_usd":0.0,"total_lines_added":12,"model_usage":{
                "claude-test":{"inputTokens":34,"costUSD":0.1},
                "person@example.com":{"inputTokens":1}
            }},
            "rate_limits":{"five_hour":{"utilization_precise":0.8,"resets_at":"2026-12-03T18:00:00Z"}},
            "behaviors":{"day":{"recommendations":["instruction"]}},
            "fix":{"messages":["private"]}
        }));
        assert_eq!(claude.windows[0].utilization, Some(0.008));
        let wire = serde_json::to_string(&claude).unwrap();
        assert!(wire.contains("claude-test"));
        assert!(
            !wire.contains("instruction")
                && !wire.contains("private")
                && !wire.contains("example.com")
        );
    }
}
