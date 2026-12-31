//! Settle one CLI result after validating its session and resolving turn ownership.
use super::*;

pub(super) fn normalize(
    fence: &SessionFence,
    state: &mut ClaudeNormalizerState,
    res: ClaudeResultEvent,
    now: DateTime<Utc>,
) -> Vec<(bool, FencedDriverEvent)> {
    let mut out = Vec::new();
    // P1.8: Reject empty OR foreign-session Result frames before touching active turn state!
    if res.session_id.trim().is_empty() {
        return out;
    }
    if let Some(ref expected_sid) = state.observed_session_id {
        if &res.session_id != expected_sid {
            return out;
        }
    }
    if let Some(ref ruuid) = res.uuid {
        if !ruuid.is_empty() && !state.settled_result_uuids.insert(ruuid.clone()) {
            return out;
        }
    }
    let quota_denied = state.held_usage_limit;
    out.extend(state.take_held_api_error());
    // A stop also arrives as an error result, so the reason it gives decides first.
    let stopped = matches!(
        res.terminal_reason.as_deref(),
        Some("aborted_streaming" | "aborted_tools")
    ) || res.stop_reason.as_deref() == Some("interrupted")
        || res.subtype.as_deref() == Some("interrupted");
    let outcome = if stopped {
        TurnOutcome::Interrupted
    } else if res.is_error == Some(true)
        || res
            .subtype
            .as_deref()
            .map(|s| s.starts_with("error"))
            .unwrap_or(false)
    {
        let error_message = res
            .result
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(redact_sensitive_text)
            .or_else(|| {
                let joined = res
                    .errors
                    .iter()
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n");
                (!joined.is_empty()).then(|| redact_sensitive_text(&joined))
            })
            .or_else(|| {
                res.subtype
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| format!("Claude turn failed ({})", redact_sensitive_text(s)))
            })
            .unwrap_or_else(|| "Claude turn failed".to_string());
        if quota_denied {
            TurnOutcome::UsageLimit { error_message }
        } else {
            TurnOutcome::Failed { error_message }
        }
    } else {
        TurnOutcome::Completed
    };

    // P1.8: Correlate result accurately: if an autonomous wake is STILL active AND the
    // newly-dispatched human turn hasn't been observed executing on wire yet, settle the
    // autonomous wake first so a late same-session wake result never clobbers a newer turn!
    let is_live_human_result = !(state.active_autonomous_wake_id.is_some()
        && (state.active_human_turn_uuid.is_none() || !state.human_turn_started_on_wire))
        && state.active_human_turn_uuid.is_some();
    // When a mid-turn steer was sent while Claude was streaming text, Claude finishes
    // the first prompt with `Result #1` BEFORE replaying the steer `User` message and
    // executing the steer (`Result #2`). Defer `TurnTerminal` while any steer UUID has
    // not yet been replayed so the live turn stays open for the steer response.
    let defer_terminal = is_live_human_result
        && matches!(outcome, TurnOutcome::Completed)
        && !state.pending_unreplayed_steer_uuids.is_empty();
    let (origin, turn_id) = if !is_live_human_result {
        let wake_id = state
            .active_autonomous_wake_id
            .take()
            .unwrap_or_else(|| format!("claude-wake-{}", now.timestamp_millis()));
        (EventOrigin::AutonomousWake, wake_id)
    } else if defer_terminal {
        let human_uuid = state
            .active_human_turn_uuid
            .clone()
            .unwrap_or_else(|| format!("claude-turn-{}", now.timestamp_millis()));
        state.human_turn_started_on_wire = true;
        (EventOrigin::LiveTurn, human_uuid)
    } else if let Some(human_uuid) = state.active_human_turn_uuid.take() {
        state.human_turn_started_on_wire = false;
        state.in_flight_human_uuids.remove(&human_uuid);
        state.acknowledged_human_uuids.remove(&human_uuid);
        state.pending_unreplayed_steer_uuids.clear();
        (EventOrigin::LiveTurn, human_uuid)
    } else {
        let wake_id = state
            .active_autonomous_wake_id
            .take()
            .unwrap_or_else(|| format!("claude-wake-{}", now.timestamp_millis()));
        (EventOrigin::AutonomousWake, wake_id)
    };

    let host_permissions = std::mem::take(&mut state.host_permission_tool_ids);
    if state.expected_permission_mode.as_deref() == Some("auto") {
        for denied in res.permission_denials.iter().take(128) {
            let Some(id) = crate::health::model_field(denied.get("tool_use_id"), 256) else {
                continue;
            };
            if host_permissions.contains(&id)
                || denied.get("tool_name").and_then(Value::as_str) == Some("AskUserQuestion")
            {
                continue;
            }
            let Some(title) = crate::health::model_field(denied.get("tool_name"), 120) else {
                continue;
            };
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin,
                    emitted_at: now,
                    event: DriverEvent::CliReviewDecided {
                        review: acr_core::runtime::CliReviewDecision {
                            review_id: id,
                            turn_id: turn_id.clone(),
                            title,
                            choice: ApprovalChoice::RejectOnce,
                            risk: ApprovalRiskClass::Medium,
                        },
                    },
                },
            ));
        }
    }

    // Atomically revoke the lead's pending control requests (flips lock-free revocation
    // flags so even replies queued under writer backpressure cannot transmit late, `P0.4`)
    // and close them in the app. Background subagents still wait for theirs.
    for native_request_id in state.take_pending_requests_for_owner(None) {
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::ApprovalResolvedExternally { native_request_id },
            },
        ));
    }

    let cost = res
        .total_cost_usd
        .filter(|total| total.is_finite() && *total >= 0.0)
        .map(|total| {
            let previous = state.last_total_cost.replace((fence.conn_gen, total));
            match previous {
                Some((generation, previous))
                    if generation == fence.conn_gen && total >= previous =>
                {
                    total - previous
                }
                _ => total,
            }
        });
    let single_model = |usage: Option<&Value>| {
        let models = usage?.as_object()?;
        if models.len() != 1 {
            return None;
        }
        let model = Value::String(models.keys().next()?.clone());
        crate::health::model_field(Some(&model), 160)
    };
    let actual_model = single_model(res.model_usage_since_last_result.as_ref())
        .or_else(|| single_model(res.model_usage.as_ref()))
        .or_else(|| state.actual_model.clone());
    if let Some(model) = &actual_model {
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::TurnModelReported {
                    turn_id: turn_id.clone(),
                    actual_model: model.clone(),
                },
            },
        ));
    }

    let fallback_window = claude_model_usage_context_window(
        res.model_usage_since_last_result.as_ref(),
        actual_model.as_deref(),
    )
    .or_else(|| claude_model_usage_context_window(res.model_usage.as_ref(), actual_model.as_deref()));
    if state.context_window_limit.is_none() {
        state.context_window_limit = fallback_window;
    }

    if let Some(usage) = res.usage.as_ref().filter(|usage| usage.is_object()) {
        let input_tokens = usage
            .get("input_tokens")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(0);
        let output_tokens = usage
            .get("output_tokens")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(0);
        let cache_read = usage
            .get("cache_read_input_tokens")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(0);
        let cache_write = usage
            .get("cache_creation_input_tokens")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(0);
        let usage_suffix = if defer_terminal {
            res.uuid
                .as_deref()
                .filter(|u| !u.is_empty())
                .map(|u| format!("-{u}"))
                .unwrap_or_else(|| "-pre".to_string())
        } else {
            String::new()
        };
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::UsageReported {
                    sample: UsageSample {
                        id: format!("claude-usage-g{}-{turn_id}{usage_suffix}", fence.conn_gen),
                        seat_id: fence.seat_id.clone(),
                        harness: HarnessKind::ClaudeCode,
                        model_slug: state.model_slug.clone(),
                        actual_model,
                        harness_turn_id: turn_id.clone(),
                        child_id: None,
                        child_key: String::new(),
                        source_frame_id: format!(
                            "claude-res-g{}-{turn_id}{usage_suffix}",
                            fence.conn_gen
                        ),
                        accounting_mode: UsageAccountingMode::Delta,
                        input_tokens,
                        output_tokens,
                        cache_read_tokens: cache_read,
                        cache_write_tokens: cache_write,
                        estimated_cost_usd: cost,
                        cost_source: UsageCostSource::from_cost(cost),
                        is_cumulative: false,
                        observed_at: now,
                    },
                },
            },
        ));
        if let (Some(limit), Some(used)) = (
            state.context_window_limit,
            claude_result_context_tokens(usage),
        ) {
            if state.last_context_metrics != Some((used, limit)) {
                if let Some(metrics) =
                    build_claude_context_metrics(fence, &res.session_id, used, limit, now)
                {
                    state.last_context_metrics = Some((used, limit));
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::ContextMetricsUpdated { metrics },
                        },
                    ));
                }
            }
        }
    }

    if matches!(outcome, TurnOutcome::Completed) && !state.lead_assistant_text_seen {
        if let Some(result) = res.result.as_deref().filter(|text| !text.is_empty()) {
            let mut text = String::new();
            let truncated = crate::protocol::append_bounded_text(
                &mut text,
                result,
                crate::protocol::MAX_ASSISTANT_TEXT_BYTES,
            );
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin,
                    emitted_at: now,
                    event: DriverEvent::AssistantSnapshot {
                        turn_id: turn_id.clone(),
                        item_id: None,
                        text,
                        truncated,
                    },
                },
            ));
        }
    }
    state.lead_assistant_text_seen = false;
    state.stream_item_ids.clear();
    state.pending_edits.clear();
    state.pending_bg_tools.clear();
    // Only now, not when it fired: the app closes a session that waits for nothing, which
    // would cut off the turn the timer started.
    for task_id in state.take_timers(|timer| timer.fired) {
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::BackgroundTaskEnded {
                    task_id,
                    status: acr_core::runtime::BackgroundTaskStatus::Completed,
                    detail: None,
                },
            },
        ));
    }
    if !defer_terminal {
        state.prompt_suggestion = (state.prompt_suggestions
            && matches!(outcome, TurnOutcome::Completed))
        .then(|| tokio::sync::watch::channel(None).0);
        state.last_settled_turn = Some((turn_id.clone(), outcome.clone()));
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin,
                emitted_at: now,
                event: DriverEvent::TurnTerminal { turn_id, outcome },
            },
        ));
    }
    out
}
