//! Thread-scoped turn notifications. Keep turn identity, terminal effects and
//! reported usage together, separate from item streaming and RPC handling.
use super::*;

pub(super) fn started(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    params: &Value,
    emitted_at: DateTime<Utc>,
) -> Vec<(bool, FencedDriverEvent)> {
    let mut out = Vec::new();
    let thread_id = params.get("threadId").and_then(Value::as_str);
    let turn_id = params
        .get("turn")
        .and_then(|t| t.get("id"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if turn_id.is_empty() {
        return out;
    }
    let thread_key = thread_id.unwrap_or_default().to_string();
    // P1.5: A late `turn/started` MUST NEVER reactivate an already-settled turn!
    if state.settled_turns.contains(&(thread_key, turn_id.clone())) {
        return out;
    }
    if let Some(tid) = thread_id {
        // R13 P1 #4: Clear ONLY the matching queued native `turn_id` so a delayed
        // `turn/started` for older turn A NEVER erases queued turn B!
        if let Some(qset) = state.queued_turns_by_thread.get_mut(tid) {
            qset.remove(&turn_id);
            if qset.is_empty() {
                state.queued_turns_by_thread.remove(tid);
            }
        }
        state
            .active_turn_by_thread
            .insert(tid.to_string(), turn_id.clone());
    }
    if let Some(event) =
        codex_turn_model_event(fence, state, thread_id, &turn_id, params, emitted_at)
    {
        out.push((true, event));
    }
    let started_scope = scope_for_thread(state, thread_id);
    if let ThreadScope::Child { ref child_id, .. } = started_scope {
        state.mark_collab_child_running(child_id);
        state.streamed_child_threads.remove(child_id);
        if state.spawned_subagent_threads.contains(child_id)
            && !state.completed_subagent_threads.contains(child_id)
        {
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: started_scope.clone(),
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::Subagent {
                        event: SubagentEvent::Updated {
                            child_id: child_id.clone(),
                            status_label: "Running".to_string(),
                            active_tool: None,
                            lifecycle_state: Some(
                                acr_core::domain::SubagentLifecycleState::Running,
                            ),
                        },
                    },
                },
            ));
        }
    }
    out.push((
        true,
        FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: started_scope,
            origin: EventOrigin::LiveTurn,
            emitted_at,
            event: DriverEvent::TurnStarted { turn_id },
        },
    ));
    out
}

pub(super) fn completed(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    params: &Value,
    emitted_at: DateTime<Utc>,
) -> Vec<(bool, FencedDriverEvent)> {
    let mut out = Vec::new();
    let thread_id = params.get("threadId").and_then(Value::as_str);
    let turn = params.get("turn").unwrap_or(&Value::Null);
    let turn_id = turn
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if turn_id.is_empty() {
        return out;
    }
    let thread_key = thread_id.unwrap_or_default().to_string();
    // Never map unknown terminal statuses to Completed (`P1.5`)!
    let status = turn.get("status").and_then(Value::as_str).unwrap_or("");
    let cached_error = state
        .last_turn_errors
        .remove(&(thread_key.clone(), turn_id.clone()));
    let quota_denied = status == "failed"
        && (usage_limit_exceeded(turn.get("error"))
            || cached_error.as_ref().is_some_and(|(_, limited)| *limited));
    let outcome = match status {
        "completed" => TurnOutcome::Completed,
        "interrupted" => TurnOutcome::Interrupted,
        "cancelled" => TurnOutcome::Cancelled,
        "failed" => {
            let msg = codex_error_message(turn.get("error"), turn)
                .or_else(|| cached_error.map(|(message, _)| message))
                .unwrap_or_else(|| "Codex turn failed".to_string());
            if quota_denied {
                TurnOutcome::UsageLimit { error_message: msg }
            } else {
                TurnOutcome::Failed { error_message: msg }
            }
        }
        other => TurnOutcome::Failed {
            error_message: format!("unrecognized Codex terminal status `{other}`"),
        },
    };
    // Exactly-once bounded terminal settlement per `(thread_id, turn_id)` preserving
    // the actual native `TurnOutcome` (`P1.2`, `P1.4`, `P1.5`).
    if !state.record_settled_turn(thread_key.clone(), turn_id.clone(), outcome.clone()) {
        return out;
    }
    let closed_approvals = if let Some(tid) = thread_id {
        if state.active_turn_by_thread.get(tid).map(String::as_str) == Some(&turn_id) {
            state.active_turn_by_thread.remove(tid);
        }
        if let Some(qset) = state.queued_turns_by_thread.get_mut(tid) {
            qset.remove(&turn_id);
            if qset.is_empty() {
                state.queued_turns_by_thread.remove(tid);
            }
        }
        state.take_approvals_for_turn(tid, &turn_id)
    } else {
        Vec::new()
    };
    let terminal_scope = scope_for_thread(state, thread_id);
    for native_request_id in closed_approvals {
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: terminal_scope.clone(),
                origin: EventOrigin::LiveTurn,
                emitted_at,
                event: DriverEvent::ApprovalResolvedExternally { native_request_id },
            },
        ));
    }
    if let Some(event) =
        codex_turn_model_event(fence, state, thread_id, &turn_id, params, emitted_at)
    {
        out.push((true, event));
    }
    if quota_denied && terminal_scope == ThreadScope::Lead {
        let (bucket, reset_at) = state
            .quota_hint
            .clone()
            .filter(|(_, reset)| reset.is_none_or(|at| at > emitted_at))
            .filter(|(bucket, _)| {
                let model = state.turn_model(&thread_key, &turn_id);
                acr_core::harness_health::quota_bucket_applies(
                    bucket,
                    Some(model.as_deref().unwrap_or(&state.model_slug)),
                )
            })
            .unwrap_or_else(|| ("codex".into(), None));
        state.bucket_exhausted.insert(bucket.clone(), true);
        let event = quota::quota_state_event(
            fence,
            state.account_id.as_deref(),
            emitted_at,
            AuthState::QuotaExhausted { bucket, reset_at },
        );
        out.push((true, event));
    }
    let already_streamed = state
        .streamed_agent_message_turns
        .remove(&(thread_key.clone(), turn_id.clone()));
    let is_summary_view = turn.get("itemsView").and_then(Value::as_str) == Some("summary");
    out.push((
        true,
        FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: terminal_scope.clone(),
            origin: EventOrigin::LiveTurn,
            emitted_at,
            event: DriverEvent::TurnTerminal { turn_id, outcome },
        },
    ));
    // Some app-server versions include items on the terminal turn (`itemsView: "summary"`
    // omits earlier `phase: "commentary"` messages!). Never emit a turn-wide `item_id: None`
    // snapshot when `agentMessage` items were already streamed or when `itemsView == "summary"`.
    if let Some(items) = turn.get("items").and_then(Value::as_array) {
        let terminal = out.last().expect("terminal was just emitted").1.clone();
        let turn_id_str = turn["id"].as_str().unwrap_or_default();
        if !already_streamed && !is_summary_view {
            let parts = items.iter().filter_map(reply_item_text);
            let (text, truncated) = collect_assistant_text(parts);
            if !text.is_empty() {
                if let ThreadScope::Child { child_id, .. } = &terminal.thread_scope {
                    if state.streamed_child_threads.len() < MAX_SETTLED_TURNS {
                        state.streamed_child_threads.insert(child_id.clone());
                    }
                }
                let snapshot = FencedDriverEvent {
                    event: DriverEvent::AssistantSnapshot {
                        turn_id: turn_id_str.to_owned(),
                        item_id: None,
                        text,
                        truncated,
                    },
                    ..terminal
                };
                out.insert(out.len() - 1, (true, snapshot));
            }
        } else {
            let mut emitted_per_item = 0usize;
            for item in items {
                let Some(content) = reply_item_text(item).filter(|t| !t.is_empty()) else {
                    continue;
                };
                let Some(id) = item["id"].as_str().filter(|id| !id.is_empty()) else {
                    continue;
                };
                let (text, truncated) = collect_assistant_text(std::iter::once(content));
                if !text.is_empty() {
                    if let ThreadScope::Child { child_id, .. } = &terminal.thread_scope {
                        if state.streamed_child_threads.len() < MAX_SETTLED_TURNS {
                            state.streamed_child_threads.insert(child_id.clone());
                        }
                    }
                    let snapshot = FencedDriverEvent {
                        event: DriverEvent::AssistantSnapshot {
                            turn_id: turn_id_str.to_owned(),
                            item_id: Some(id.to_owned()),
                            text,
                            truncated,
                        },
                        ..terminal.clone()
                    };
                    out.insert(out.len() - 1, (true, snapshot));
                    emitted_per_item += 1;
                }
            }
            if emitted_per_item == 0 && !already_streamed {
                let parts = items.iter().filter_map(reply_item_text);
                let (text, truncated) = collect_assistant_text(parts);
                if !text.is_empty() {
                    let snapshot = FencedDriverEvent {
                        event: DriverEvent::AssistantSnapshot {
                            turn_id: turn_id_str.to_owned(),
                            item_id: None,
                            text,
                            truncated,
                        },
                        ..terminal
                    };
                    out.insert(out.len() - 1, (true, snapshot));
                }
            }
        }
    }
    if let ThreadScope::Child { ref child_id, .. } = terminal_scope {
        let child_id = child_id.clone();
        if state.spawned_subagent_threads.contains(&child_id)
            && !state.completed_subagent_threads.contains(&child_id)
            && !state.idle_collab_threads.iter().any(|id| id == &child_id)
        {
            let evicted = state.mark_collab_child_idle(&child_id);
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: terminal_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::Subagent {
                        event: SubagentEvent::Updated {
                            child_id,
                            status_label: "Idle".to_string(),
                            active_tool: None,
                            lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                        },
                    },
                },
            ));
            for evicted_id in evicted {
                emit_pruned_subagent_completions(
                    fence,
                    state,
                    &evicted_id,
                    Some("Retired oldest idle subagent".to_owned()),
                    emitted_at,
                    &mut out,
                );
            }
        }
    }
    out
}

pub(super) fn token_usage(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    params: &Value,
    emitted_at: DateTime<Utc>,
) -> Vec<(bool, FencedDriverEvent)> {
    let mut out = Vec::new();
    let thread_id = params.get("threadId").and_then(Value::as_str);
    let turn_id = params
        .get("turnId")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let usage = params.get("tokenUsage").unwrap_or(params);
    let actual_model =
        crate::health::model_field(usage.get("model").or_else(|| params.get("model")), 160)
            .or_else(|| thread_id.and_then(|id| state.turn_model(id, &turn_id)));
    let is_cumulative = usage.get("total").is_some();
    let block = usage
        .get("total")
        .or_else(|| usage.get("last"))
        .unwrap_or(usage);
    let gross_input_tokens = block
        .get("inputTokens")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let output_tokens = block
        .get("outputTokens")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let cached = block
        .get("cachedInputTokens")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    // Codex counts cached tokens inside `inputTokens` (its own `non_cached_input()` is
    // `input - cached`); the ledger keeps fresh input and cache reads disjoint.
    let input_tokens = gross_input_tokens.saturating_sub(cached).max(0);
    let context_window = usage
        .get("modelContextWindow")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let total_tokens = usage
        .get("total")
        .and_then(|t| t.get("totalTokens"))
        .and_then(Value::as_i64)
        .unwrap_or_else(|| gross_input_tokens.saturating_add(output_tokens))
        .max(0);
    // P2: Context fill reflects current turn context strictly from `last` when `last`
    // is present (never falling back to lifetime `total.totalTokens` on partial `last`).
    let context_tokens_used = match usage.get("last").and_then(Value::as_object) {
        Some(last_obj) => last_obj
            .get("totalTokens")
            .and_then(Value::as_i64)
            .unwrap_or_else(|| {
                let inp = last_obj
                    .get("inputTokens")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    .max(0);
                let outp = last_obj
                    .get("outputTokens")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    .max(0);
                // `inputTokens` already includes cached input.
                inp.saturating_add(outp)
            }),
        None => total_tokens,
    }
    .max(0);
    state.usage_frame_seq = state.usage_frame_seq.saturating_add(1);
    let seq = state.usage_frame_seq;
    let thread_scope = scope_for_thread(state, thread_id);
    let child_id = match &thread_scope {
        ThreadScope::Child { child_id, .. } => Some(child_id.clone()),
        ThreadScope::Lead => None,
    };
    let child_key = child_id.clone().unwrap_or_default();
    let durable_thread = thread_id
        .or(fence.harness_session_id.as_deref())
        .unwrap_or("lead");
    let (sample_id, source_frame_id) = if is_cumulative {
        (
            format!(
                "codex-usage-{durable_thread}-{turn_id}-g{}-seq-{seq}",
                fence.conn_gen
            ),
            // Durable provider thread watermark key independent of `conn_gen` so resuming
            // on a new connection uses the persisted watermark as baseline (R3 P1 #1).
            // The `-net-cum` key counts input without cached input; the ledger seeds it
            // from the older gross `-cum` key on first use.
            format!(
                "codex-thread-{durable_thread}{}",
                acr_core::ledgers::CODEX_NET_WATERMARK_SUFFIX
            ),
        )
    } else {
        (
            format!("codex-usage-g{}-{turn_id}-seq-{seq}", fence.conn_gen),
            format!("codex-tu-g{}-{turn_id}-seq-{seq}", fence.conn_gen),
        )
    };
    out.push((
        true,
        FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: thread_scope.clone(),
            origin: EventOrigin::LiveTurn,
            emitted_at,
            event: DriverEvent::UsageReported {
                sample: UsageSample {
                    id: sample_id,
                    seat_id: fence.seat_id.clone(),
                    harness: HarnessKind::Codex,
                    model_slug: state.model_slug.clone(),
                    actual_model,
                    harness_turn_id: turn_id,
                    child_id,
                    child_key,
                    source_frame_id,
                    accounting_mode: if is_cumulative {
                        UsageAccountingMode::CumulativeWatermark
                    } else {
                        UsageAccountingMode::Delta
                    },
                    input_tokens,
                    output_tokens,
                    cache_read_tokens: cached,
                    cache_write_tokens: 0,
                    estimated_cost_usd: None,
                    cost_source: UsageCostSource::None,
                    is_cumulative,
                    observed_at: emitted_at,
                },
            },
        },
    ));
    if context_window > 0 {
        let fill_ratio = (context_tokens_used as f64 / context_window as f64).clamp(0.0, 1.0);
        // Key context metrics by reporting thread so child updates never overwrite lead row (P2).
        let context_session_id = match &thread_scope {
            ThreadScope::Child { child_id, .. } => format!(
                "{}::child::{}",
                fence.harness_session_id.as_deref().unwrap_or("lead"),
                thread_id.unwrap_or(child_id.as_str())
            ),
            ThreadScope::Lead => thread_id
                .map(str::to_string)
                .or_else(|| fence.harness_session_id.clone())
                .unwrap_or_default(),
        };
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope,
                origin: EventOrigin::LiveTurn,
                emitted_at,
                event: DriverEvent::ContextMetricsUpdated {
                    metrics: SessionContextMetrics {
                        seat_id: fence.seat_id.clone(),
                        harness_session_id: context_session_id,
                        daemon_epoch: fence.daemon_epoch,
                        conn_gen: fence.conn_gen,
                        context_tokens_used,
                        context_window_limit: context_window,
                        fill_ratio,
                        updated_at: emitted_at,
                    },
                },
            },
        ));
    }
    out
}

pub(super) fn error(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    params: &Value,
    emitted_at: DateTime<Utc>,
) -> Vec<(bool, FencedDriverEvent)> {
    let mut out = Vec::new();
    if codex_auth_error(params.get("error")) {
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin: EventOrigin::LiveTurn,
                emitted_at,
                event: DriverEvent::AuthStateChanged {
                    provider: "openai".into(),
                    account_id: format!("codex-seat-{}", fence.seat_id),
                    auth_state: acr_core::runtime::AuthState::Expired {
                        reason: Some("HARNESS_SIGNED_OUT".into()),
                    },
                },
            },
        ));
    }
    let msg = codex_error_message(params.get("error"), params)
        .unwrap_or_else(|| "Codex protocol error".to_string());
    let will_retry = params
        .get("willRetry")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let thread_id = params
        .get("threadId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or(state.root_thread_id.as_deref());
    let turn_id = params
        .get("turnId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            thread_id.and_then(|tid| state.active_turn_by_thread.get(tid).map(String::as_str))
        });
    if will_retry {
        if let Some(turn_id) = turn_id {
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: scope_for_thread(state, thread_id),
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::TurnActivity {
                        turn_id: turn_id.to_owned(),
                        activity: TurnActivity::Retrying {
                            attempt: params.get("attempt").and_then(Value::as_u64).unwrap_or(0)
                                as u32,
                            max_attempts: params
                                .get("maxAttempts")
                                .and_then(Value::as_u64)
                                .unwrap_or(0) as u32,
                        },
                    },
                },
            ));
        }
    } else if let Some(turn_id) = turn_id {
        // Codex app-server v2 sends a turn-scoped `error` notification immediately before
        // `turn/completed` (`status: "failed"`). Do NOT emit `TransportFaulted` here, or
        // the runtime manager aborts the loop as `Indeterminate` before `turn/completed`
        // arrives and swallows the actual error message.
        let key = (thread_id.unwrap_or_default().to_owned(), turn_id.to_owned());
        if state.last_turn_errors.len() < 32 || state.last_turn_errors.contains_key(&key) {
            let denied = usage_limit_exceeded(params.get("error"));
            state.last_turn_errors.insert(key, (msg, denied));
        }
    } else {
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin: EventOrigin::LiveTurn,
                emitted_at,
                event: DriverEvent::TransportFaulted {
                    reason: msg,
                    recoverable: false,
                },
            },
        ));
    }
    out
}
