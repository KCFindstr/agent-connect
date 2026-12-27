use std::time::Duration;

use acr_core::domain::{HarnessKind, SubagentLifecycleState};
use acr_core::ids::NativeRequestId;
use acr_core::runtime::{ApprovalChoice, SessionFence, ThreadScope};
use acr_drivers::claude::wire::{
    normalize_claude_frame, ClaudeInboundFrame, ClaudeNormalizerState, ClaudeOneShotTimer,
};
use acr_drivers::claude::ClaudeCodeDriver;
use acr_drivers::protocol::{
    DriverError, DriverEvent, EventOrigin, FencedDriverEvent, SubagentEvent, TurnOutcome,
};
use acr_drivers::{DriverEventChannels, DriverSession};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, BufReader, DuplexStream};

use crate::common::{
    assert_strictly_increasing, drain_nonblocking, drain_quiet, duplex_pair, is_approval_revoked,
    is_subagent_completed, is_subagent_state, pos_event, pos_wire, read_json_line,
    recv_control_until, resolve_approval, shutdown_duplex, start_lead_turn, steer_lead_turn,
    temp_cwd, test_fence, test_launch_request, wait_server_eof, write_json_burst, write_json_line,
};

async fn spawn_duplex(
    cwd: &str,
    client_out: DuplexStream,
    client_in: DuplexStream,
) -> (Box<dyn DriverSession>, DriverEventChannels) {
    ClaudeCodeDriver::new()
        .spawn_with_duplex(
            test_launch_request(HarnessKind::ClaudeCode, cwd),
            "2.1.346".into(),
            1,
            client_out,
            client_in,
            None,
        )
        .await
        .expect("spawn Claude duplex")
}

fn control_success(request_id: &Value, response: Value) -> Value {
    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": response
        }
    })
}

fn init_frame(session_id: &str, cwd: &str) -> Value {
    json!({
        "type": "system",
        "subtype": "init",
        "session_id": session_id,
        "cwd": cwd,
        "model": "claude-sonnet-5-5",
        "claude_code_version": "2.1.346",
        "permissionMode": "manual",
        "mcp_servers": [{ "name": "acr_world" }],
        "slash_commands": [],
        "terminal_slash_commands": [],
        "skills": [],
        "agents": [],
        "plugins": []
    })
}

fn task_started(
    task_id: &str,
    tool_use_id: Option<&str>,
    description: &str,
    task_type: &str,
    accepts_messages: Option<bool>,
    prompt: Option<&str>,
) -> Value {
    let mut obj = json!({
        "type": "system",
        "subtype": "task_started",
        "task_id": task_id,
        "description": description,
        "is_backgrounded": true,
        "task_type": task_type
    });
    if let Some(tuid) = tool_use_id {
        obj["tool_use_id"] = json!(tuid);
    }
    if let Some(accepts) = accepts_messages {
        obj["accepts_messages"] = json!(accepts);
    }
    if let Some(p) = prompt {
        obj["prompt"] = json!(p);
    }
    obj
}

fn task_notification(
    task_id: &str,
    tool_use_id: Option<&str>,
    status: &str,
    summary: Option<&str>,
) -> Value {
    let mut obj = json!({
        "type": "system",
        "subtype": "task_notification",
        "task_id": task_id,
        "status": status
    });
    if let Some(tuid) = tool_use_id {
        obj["tool_use_id"] = json!(tuid);
    }
    if let Some(s) = summary {
        obj["summary"] = json!(s);
    }
    obj
}

fn can_use_tool(
    request_id: &str,
    command: &str,
    tool_use_id: Option<&str>,
    agent_id: Option<&str>,
) -> Value {
    let mut request = json!({
        "subtype": "can_use_tool",
        "tool_name": "Bash",
        "input": { "command": command }
    });
    if let Some(tuid) = tool_use_id {
        request["tool_use_id"] = json!(tuid);
    }
    if let Some(aid) = agent_id {
        request["agent_id"] = json!(aid);
    }
    json!({
        "type": "control_request",
        "request_id": request_id,
        "request": request
    })
}

fn text_delta(session_id: &str, parent_tool_use_id: Option<&str>, text: &str) -> Value {
    let mut obj = json!({
        "type": "stream_event",
        "session_id": session_id,
        "event": { "type": "content_block_delta", "delta": { "type": "text_delta", "text": text } }
    });
    if let Some(ptuid) = parent_tool_use_id {
        obj["parent_tool_use_id"] = json!(ptuid);
    }
    obj
}

fn result_frame(
    uuid: &str,
    session_id: &str,
    is_error: bool,
    result_text: Option<&str>,
    usage: Option<(u64, u64)>,
    cost_usd: Option<f64>,
) -> Value {
    let mut obj = json!({
        "type": "result",
        "subtype": if is_error { "error_during_execution" } else { "success" },
        "is_error": is_error,
        "uuid": uuid,
        "session_id": session_id
    });
    if !is_error {
        obj["stop_reason"] = json!("end_turn");
    }
    if let Some(text) = result_text {
        obj["result"] = json!(text);
    }
    if let Some((input, output)) = usage {
        obj["usage"] = json!({ "input_tokens": input, "output_tokens": output });
    }
    if let Some(cost) = cost_usd {
        obj["total_cost_usd"] = json!(cost);
    }
    obj
}

fn normalize(
    fence: &SessionFence,
    state: &mut ClaudeNormalizerState,
    raw: Value,
) -> Vec<(bool, FencedDriverEvent)> {
    let frame: ClaudeInboundFrame = serde_json::from_value(raw).unwrap();
    normalize_claude_frame(fence, state, frame).unwrap()
}

fn mcp_status_reply(request_id: &Value) -> Value {
    control_success(
        request_id,
        json!({ "mcpServers": [{ "name": "acr_world", "status": "connected" }] }),
    )
}

async fn complete_handshake<R, W>(
    reader: &mut BufReader<R>,
    writer: &mut W,
    trailing_frame: Option<&Value>,
) where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let init_req = read_json_line(reader).await;
    assert_eq!(init_req["request"]["subtype"], json!("initialize"));
    write_json_line(
        writer,
        &control_success(
            &init_req["request_id"],
            json!({
                "current_permission_mode": "manual",
                "commands": [],
                "agents": [],
                "plugins": []
            }),
        ),
    )
    .await;

    let mcp_req = read_json_line(reader).await;
    assert_eq!(mcp_req["request"]["subtype"], json!("mcp_status"));
    let mcp_reply = mcp_status_reply(&mcp_req["request_id"]);
    if let Some(extra) = trailing_frame {
        write_json_burst(writer, &[mcp_reply, extra.clone()]).await;
    } else {
        write_json_line(writer, &mcp_reply).await;
    }
}

/// 1. Claude duplex active-turn boundary:
/// When an autonomous wake is already open and a human `StartTurn` is dispatched before the wake
/// settles, the wake `Result` must settle strictly as `AutonomousWake` without consuming the
/// queued human turn; duplicate/foreign `Result` frames are ignored; overlapping `StartTurn` and
/// stale `SteerTurn` fail cleanly; and the human turn settles in strict control-lane order.
#[tokio::test]
async fn claude_duplex_autonomous_wake_settles_before_queued_human_turn_without_clobbering_it() {
    let cwd = temp_cwd();
    let ((client_out, client_in), (server_in, server_out)) = duplex_pair();
    let (spawned_tx, spawned_rx) = tokio::sync::oneshot::channel::<()>();
    let (wake_ready_tx, wake_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_wake_result_tx, release_wake_result_rx) = tokio::sync::oneshot::channel::<()>();
    let (proceed_human_tx, proceed_human_rx) = tokio::sync::oneshot::channel::<()>();

    let server_cwd = cwd.clone();
    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        complete_handshake(&mut reader, &mut writer, None).await;
        let _ = spawned_rx.await;

        // First system:init binds session and opens an autonomous wake while no human turn is active.
        write_json_line(&mut writer, &init_frame("claude-sess-wake", &server_cwd)).await;
        write_json_line(&mut writer, &text_delta("claude-sess-wake", None, "Wake ping")).await;
        let _ = wake_ready_tx.send(());

        // Receive human StartTurn while the autonomous wake is still unsettled.
        let human_msg = read_json_line(&mut reader).await;
        assert_eq!(human_msg["type"], json!("user"));
        let human_uuid = human_msg["uuid"].as_str().expect("human prompt uuid").to_owned();

        let _ = release_wake_result_rx.await;

        // Settle autonomous wake first, then replay its exact uuid and a foreign-session Result.
        let wake_result = result_frame(
            "res-wake-1",
            "claude-sess-wake",
            false,
            None,
            Some((10, 5)),
            Some(0.01),
        );
        write_json_line(&mut writer, &wake_result).await;
        write_json_line(&mut writer, &wake_result).await;
        write_json_line(
            &mut writer,
            &result_frame(
                "res-foreign-1",
                "other-session-999",
                false,
                None,
                Some((999, 999)),
                Some(0.99),
            ),
        )
        .await;

        let _ = proceed_human_rx.await;

        // Execute and settle the queued human turn cleanly, plus a duplicate terminal Result.
        write_json_line(
            &mut writer,
            &json!({
                "type": "command_lifecycle",
                "command_uuid": human_uuid,
                "state": "started",
                "session_id": "claude-sess-wake"
            }),
        )
        .await;
        write_json_line(&mut writer, &text_delta("claude-sess-wake", None, "Human answer")).await;
        let human_result = result_frame(
            "res-human-1",
            "claude-sess-wake",
            false,
            None,
            Some((40, 20)),
            Some(0.04),
        );
        write_json_line(&mut writer, &human_result).await;
        write_json_line(&mut writer, &human_result).await;

        wait_server_eof(&mut reader).await;
    });

    let (session, mut channels) = spawn_duplex(&cwd, client_out, client_in).await;
    let fence = session.fence().clone();
    let _ = spawned_tx.send(());

    wake_ready_rx.await.unwrap();
    let _bound = recv_control_until(&mut channels.control, |ev| {
        matches!(ev.event, DriverEvent::SessionBound { .. })
    })
    .await;

    session
        .send_fenced(&fence, start_lead_turn("req-human-1", "Handle human request"))
        .await
        .expect("dispatch human turn during open wake");

    let ack_evs = recv_control_until(&mut channels.control, |ev| {
        matches!(ev.event, DriverEvent::TurnAcknowledged { .. })
    })
    .await;
    let human_turn_id = ack_evs
        .iter()
        .find_map(|ev| match &ev.event {
            DriverEvent::TurnAcknowledged {
                client_request_id: Some(req_id),
                turn_id,
                queued: false,
            } if req_id == "req-human-1" => Some(turn_id.clone()),
            _ => None,
        })
        .expect("human TurnAcknowledged missing");

    let _ = release_wake_result_tx.send(());
    let phase1 = recv_control_until(&mut channels.control, |ev| {
        matches!(ev.event, DriverEvent::TurnTerminal { .. })
    })
    .await;

    let wake_terminal = phase1
        .iter()
        .find_map(|ev| match &ev.event {
            DriverEvent::TurnTerminal { turn_id, outcome } => Some((ev.origin, turn_id, outcome)),
            _ => None,
        })
        .expect("wake TurnTerminal missing");
    assert_eq!(wake_terminal.0, EventOrigin::AutonomousWake);
    assert_ne!(
        wake_terminal.1, &human_turn_id,
        "autonomous wake Result must never settle the queued human turn"
    );
    assert_eq!(wake_terminal.2, &TurnOutcome::Completed);

    let extra_after_wake = drain_quiet(&mut channels.control, Duration::from_millis(80)).await;
    assert!(
        !extra_after_wake
            .iter()
            .any(|ev| matches!(ev.event, DriverEvent::TurnTerminal { .. })),
        "duplicate/foreign Result must not settle again: {extra_after_wake:?}"
    );

    let overlap_err = session
        .send_fenced(&fence, start_lead_turn("req-overlap", "Should fail"))
        .await
        .unwrap_err();
    assert!(matches!(overlap_err, DriverError::Protocol(_)));

    let stale_steer_err = session
        .send_fenced(
            &fence,
            steer_lead_turn("req-stale-steer", wake_terminal.1.clone(), "Wrong turn"),
        )
        .await
        .unwrap_err();
    assert!(matches!(
        stale_steer_err,
        DriverError::StaleTurn { active: Some(ref active), .. } if active == &human_turn_id
    ));

    let _ = proceed_human_tx.send(());
    let phase2 = recv_control_until(&mut channels.control, |ev| {
        matches!(ev.event, DriverEvent::TurnTerminal { .. })
    })
    .await;

    let started_pos = phase2
        .iter()
        .position(|ev| {
            ev.origin == EventOrigin::LiveTurn
                && matches!(&ev.event, DriverEvent::TurnStarted { turn_id } if turn_id == &human_turn_id)
        })
        .expect("human TurnStarted missing");
    let model_pos = phase2
        .iter()
        .position(|ev| {
            ev.origin == EventOrigin::LiveTurn
                && matches!(&ev.event, DriverEvent::TurnModelReported { turn_id, .. } if turn_id == &human_turn_id)
        })
        .expect("human TurnModelReported missing");
    let usage_pos = phase2
        .iter()
        .position(|ev| {
            ev.origin == EventOrigin::LiveTurn
                && matches!(
                    &ev.event,
                    DriverEvent::UsageReported { sample }
                        if sample.harness_turn_id == human_turn_id && sample.input_tokens == 40
                )
        })
        .expect("human UsageReported missing");
    let terminal_pos = phase2
        .iter()
        .position(|ev| {
            ev.origin == EventOrigin::LiveTurn
                && matches!(
                    &ev.event,
                    DriverEvent::TurnTerminal {
                        turn_id,
                        outcome: TurnOutcome::Completed
                    } if turn_id == &human_turn_id
                )
        })
        .expect("human TurnTerminal missing");
    assert_strictly_increasing(
        &[started_pos, model_pos, usage_pos, terminal_pos],
        "TurnStarted < TurnModelReported < UsageReported < TurnTerminal",
        &phase2,
    );

    let extra_after_human = drain_quiet(&mut channels.control, Duration::from_millis(80)).await;
    assert!(
        !extra_after_human
            .iter()
            .any(|ev| matches!(ev.event, DriverEvent::TurnTerminal { .. })),
        "duplicate human Result must not emit a second TurnTerminal"
    );

    let deltas = drain_nonblocking(&mut channels.deltas);
    assert!(deltas.iter().any(|ev| {
        ev.origin == EventOrigin::AutonomousWake
            && matches!(&ev.event, DriverEvent::AssistantDelta { text_delta, .. } if text_delta == "Wake ping")
    }));
    assert!(deltas.iter().any(|ev| {
        ev.origin == EventOrigin::LiveTurn
            && matches!(
                &ev.event,
                DriverEvent::AssistantDelta { turn_id, text_delta, .. }
                    if turn_id == &human_turn_id && text_delta == "Human answer"
            )
    }));

    shutdown_duplex(session, server).await;
}

/// 4. Claude duplex approval boundary across lead turn end:
/// Lead and background subagent both have open `can_use_tool` requests. When lead `Result` arrives,
/// only the lead approval is revoked (`ApprovalResolvedExternally` strictly before `TurnTerminal`),
/// rejecting late `ResolveApproval`; meanwhile the background subagent's approval survives past
/// lead `TurnTerminal`, rejects an invalid choice without consuming the request, succeeds once on
/// the wire, and rejects a replay with `ApprovalRejected`.
#[tokio::test]
async fn claude_duplex_background_subagent_approval_outlives_lead_turn_and_rejects_replay() {
    let cwd = temp_cwd();
    let ((client_out, client_in), (server_in, server_out)) = duplex_pair();
    let (child_reply_tx, child_reply_rx) = tokio::sync::oneshot::channel::<Value>();

    let server_cwd = cwd.clone();
    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        complete_handshake(&mut reader, &mut writer, None).await;

        let user_msg = read_json_line(&mut reader).await;
        assert_eq!(user_msg["type"], json!("user"));

        for frame in [
            init_frame("claude-appr-1", &server_cwd),
            task_started(
                "task-bg-1",
                Some("toolu_bg_1"),
                "Background helper",
                "local_agent",
                None,
                None,
            ),
            can_use_tool("req-lead-1", "echo lead", Some("toolu_lead_cmd"), None),
            can_use_tool(
                "req-child-1",
                "echo child",
                Some("toolu_child_cmd"),
                Some("task-bg-1"),
            ),
            result_frame(
                "res-lead-1",
                "claude-appr-1",
                false,
                Some("Lead finished while subagent works."),
                None,
                None,
            ),
        ] {
            write_json_line(&mut writer, &frame).await;
        }

        let reply = read_json_line(&mut reader).await;
        let _ = child_reply_tx.send(reply);
        wait_server_eof(&mut reader).await;
    });

    let (session, mut channels) = spawn_duplex(&cwd, client_out, client_in).await;
    let fence = session.fence().clone();

    session
        .send_fenced(&fence, start_lead_turn("req-1", "Spawn background agent"))
        .await
        .expect("start lead turn");

    let evs = recv_control_until(&mut channels.control, |ev| {
        matches!(ev.event, DriverEvent::TurnTerminal { .. })
    })
    .await;

    let lead_req_id = NativeRequestId::Str {
        value: "req-lead-1".into(),
    };
    let child_req_id = NativeRequestId::Str {
        value: "req-child-1".into(),
    };

    assert!(evs.iter().any(|ev| matches!(
        &ev.event,
        DriverEvent::ApprovalRequested { payload }
            if payload.native_request_id == lead_req_id && payload.child_id.is_none()
    )));
    let child_allow_choice = evs
        .iter()
        .find_map(|ev| match &ev.event {
            DriverEvent::ApprovalRequested { payload }
                if payload.native_request_id == child_req_id
                    && payload.child_id.as_deref() == Some("task-bg-1") =>
            {
                payload
                    .offered_choices
                    .iter()
                    .find(|c| c.normalized_choice == ApprovalChoice::AllowOnce)
                    .map(|c| c.choice_id.clone())
            }
            _ => None,
        })
        .expect("child ApprovalRequested with AllowOnce missing");

    let lead_closed_pos = pos_event(
        &evs,
        |ev| is_approval_revoked(ev, &lead_req_id),
        "lead approval revoked at Result",
    );
    let terminal_pos = pos_event(
        &evs,
        |ev| matches!(ev.event, DriverEvent::TurnTerminal { .. }),
        "lead TurnTerminal",
    );
    assert_strictly_increasing(
        &[lead_closed_pos, terminal_pos],
        "lead ApprovalResolvedExternally < TurnTerminal",
        &evs,
    );
    assert!(
        !evs.iter().any(|ev| is_approval_revoked(ev, &child_req_id)),
        "background child approval must outlive lead Result"
    );

    let stale_lead_err = session
        .send_fenced(
            &fence,
            resolve_approval(lead_req_id, "allow", ApprovalChoice::AllowOnce),
        )
        .await
        .unwrap_err();
    assert!(matches!(stale_lead_err, DriverError::ApprovalRejected(_)));

    let bad_choice_err = session
        .send_fenced(
            &fence,
            resolve_approval(
                child_req_id.clone(),
                "nonexistent-choice",
                ApprovalChoice::AllowOnce,
            ),
        )
        .await
        .unwrap_err();
    assert!(matches!(
        bad_choice_err,
        DriverError::InvalidApprovalChoice(_)
    ));

    session
        .send_fenced(
            &fence,
            resolve_approval(
                child_req_id.clone(),
                &child_allow_choice,
                ApprovalChoice::AllowOnce,
            ),
        )
        .await
        .expect("background child approval must succeed after lead turn ended");

    let wire_reply = tokio::time::timeout(Duration::from_secs(2), child_reply_rx)
        .await
        .expect("timed out waiting for wire approval reply")
        .unwrap();
    assert_eq!(wire_reply["type"], json!("control_response"));
    assert_eq!(wire_reply["response"]["request_id"], json!("req-child-1"));
    assert_eq!(wire_reply["response"]["response"]["behavior"], json!("allow"));

    let replay_err = session
        .send_fenced(
            &fence,
            resolve_approval(child_req_id, &child_allow_choice, ApprovalChoice::AllowOnce),
        )
        .await
        .unwrap_err();
    assert!(matches!(replay_err, DriverError::ApprovalRejected(_)));

    shutdown_duplex(session, server).await;
}

/// 7C. Claude resumable subagent: 3-generation `tool_use_id` aliasing across 2 idle cycles.
#[test]
fn claude_resumable_subagent_multi_generation_reuse_keeps_aliasing_and_single_spawn() {
    let f = test_fence("claude-reuse-3");
    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("claude-reuse-3".into()),
        active_human_turn_uuid: Some("turn-1".into()),
        human_turn_started_on_wire: true,
        ..Default::default()
    };

    let mut spawned_count = 0usize;
    for (idx, tuid) in ["toolu_gen_1", "toolu_gen_2", "toolu_gen_3"]
        .iter()
        .enumerate()
    {
        let prompt = format!("Pass {idx}");
        let start_evs = normalize(
            &f,
            &mut state,
            task_started(
                "task-multi",
                Some(tuid),
                "Persistent scout",
                "local_agent",
                Some(true),
                Some(&prompt),
            ),
        );
        spawned_count += start_evs
            .iter()
            .filter(|(_, ev)| {
                matches!(
                    ev.event,
                    DriverEvent::Subagent {
                        event: SubagentEvent::Spawned { .. }
                    }
                )
            })
            .count();
        if idx > 0 {
            assert!(start_evs
                .iter()
                .any(|(_, ev)| is_subagent_state(ev, "task-multi", SubagentLifecycleState::Running)));
        }

        let out_text = format!("out-{idx}");
        let out_evs = normalize(
            &f,
            &mut state,
            text_delta("claude-reuse-3", Some("toolu_gen_1"), &out_text),
        );
        assert!(out_evs.iter().any(|(_, ev)| matches!(
            (&ev.thread_scope, &ev.event),
            (
                ThreadScope::Child { child_id, .. },
                DriverEvent::AssistantDelta { child_id: Some(cid), .. }
            ) if child_id == "task-multi" && cid == "task-multi"
        )));

        let finish_status = if idx < 2 { "completed" } else { "killed" };
        let end_evs = normalize(
            &f,
            &mut state,
            task_notification("task-multi", Some(tuid), finish_status, None),
        );
        if idx < 2 {
            assert!(end_evs
                .iter()
                .any(|(_, ev)| is_subagent_state(ev, "task-multi", SubagentLifecycleState::Idle)));
        } else {
            assert_eq!(
                end_evs
                    .iter()
                    .filter(|(_, ev)| is_subagent_completed(ev, "task-multi"))
                    .count(),
                1
            );
        }
    }
    assert_eq!(
        spawned_count, 1,
        "resuming an idle Claude subagent must never emit duplicate Spawned"
    );
}

/// 8A. Claude strict pre-terminal ordering (`ApprovalResolvedExternally` < `TurnModelReported` <
/// `UsageReported` < fallback `AssistantSnapshot` < `BackgroundTaskEnded` < `TurnTerminal`),
/// foreign `session_id` isolation, and non-deferral when steer `Result #1` is an error.
#[test]
fn claude_result_terminal_ordering_foreign_session_isolation_and_error_steer_non_deferral() {
    let f = test_fence("claude-ord-1");
    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("claude-ord-1".into()),
        active_human_turn_uuid: Some("h-turn-1".into()),
        human_turn_started_on_wire: true,
        actual_model: Some("claude-sonnet-5-5".into()),
        ..Default::default()
    };
    state.one_shot_timers.push(ClaudeOneShotTimer {
        task_id: "timer-1".into(),
        due_ms: 0,
        fired: true,
        is_wakeup: true,
    });
    normalize(
        &f,
        &mut state,
        can_use_tool("req-ord-lead", "ls", None, None),
    );

    for foreign in [
        text_delta("foreign-sess", None, "spoof"),
        result_frame("res-foreign", "foreign-sess", false, Some("spoof"), None, None),
    ] {
        assert!(
            normalize(&f, &mut state, foreign).is_empty(),
            "foreign session frames must produce zero events"
        );
    }
    assert_eq!(state.active_human_turn_uuid.as_deref(), Some("h-turn-1"));

    let out = normalize(
        &f,
        &mut state,
        result_frame(
            "res-ord-1",
            "claude-ord-1",
            false,
            Some("Recovered result-only answer"),
            Some((50, 12)),
            Some(0.05),
        ),
    );
    let pos_appr = out
        .iter()
        .position(|(c, e)| *c && matches!(e.event, DriverEvent::ApprovalResolvedExternally { .. }))
        .expect("ApprovalResolvedExternally");
    let pos_model = out
        .iter()
        .position(|(c, e)| *c && matches!(e.event, DriverEvent::TurnModelReported { .. }))
        .expect("TurnModelReported");
    let pos_usage = out
        .iter()
        .position(|(c, e)| *c && matches!(e.event, DriverEvent::UsageReported { .. }))
        .expect("UsageReported");
    let pos_snap = out
        .iter()
        .position(|(c, e)| *c && matches!(e.event, DriverEvent::AssistantSnapshot { .. }))
        .expect("fallback AssistantSnapshot");
    let pos_timer = out
        .iter()
        .position(|(c, e)| {
            *c && matches!(&e.event, DriverEvent::BackgroundTaskEnded { task_id, .. } if task_id == "timer-1")
        })
        .expect("BackgroundTaskEnded");
    let pos_term = out
        .iter()
        .position(|(c, e)| {
            *c && matches!(
                &e.event,
                DriverEvent::TurnTerminal {
                    turn_id,
                    outcome: TurnOutcome::Completed
                } if turn_id == "h-turn-1"
            )
        })
        .expect("TurnTerminal");
    assert_strictly_increasing(
        &[pos_appr, pos_model, pos_usage, pos_snap, pos_timer, pos_term],
        "Claude Result pre-terminal ordering",
        &out,
    );

    // Error Result while an unreplayed steer is pending must NOT defer TurnTerminal.
    state.active_human_turn_uuid = Some("h-turn-2".into());
    state.human_turn_started_on_wire = true;
    state
        .pending_unreplayed_steer_uuids
        .insert("steer-pending-1".into());
    let err_out = normalize(
        &f,
        &mut state,
        result_frame(
            "res-err-2",
            "claude-ord-1",
            true,
            Some("Provider failure"),
            None,
            None,
        ),
    );
    assert!(err_out.iter().any(|(_, e)| matches!(
        &e.event,
        DriverEvent::TurnTerminal {
            turn_id,
            outcome: TurnOutcome::Failed { .. }
        } if turn_id == "h-turn-2"
    )));
    assert!(state.active_human_turn_uuid.is_none());
    assert!(state.pending_unreplayed_steer_uuids.is_empty());
}

/// 9. Regression for #1 (`claude/wire.rs`):
/// Duplicate terminal `TaskNotification` idempotence, late `TaskProgress`/`idle`/child frame
/// isolation, resumable idle dedup + reuse + approval revocation, unknown standalone task
/// preservation, non-agent background task isolation, and parent approval survival.
#[test]
fn claude_subagent_duplicate_retirement_idle_dedup_child_approval_revocation_and_non_agent_isolation()
{
    let f = test_fence("claude-reg-1");
    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("claude-reg-1".into()),
        active_human_turn_uuid: Some("turn-1".into()),
        human_turn_started_on_wire: true,
        ..Default::default()
    };

    // Open a parent approval that must stay untouched across all child exits.
    normalize(
        &f,
        &mut state,
        can_use_tool("req-parent", "echo hi", None, None),
    );

    // --- A. Non-resumable subagent with child approval + duplicate completion + late frames ---
    normalize(
        &f,
        &mut state,
        task_started(
            "task-oneshot",
            Some("toolu_oneshot"),
            "One-shot worker",
            "local_agent",
            Some(false),
            None,
        ),
    );
    normalize(
        &f,
        &mut state,
        json!({
            "type": "assistant",
            "session_id": "claude-reg-1",
            "parent_tool_use_id": "toolu_oneshot",
            "message": { "id": "msg-child-1", "content": [{ "type": "text", "text": "Streamed answer" }] }
        }),
    );
    normalize(
        &f,
        &mut state,
        can_use_tool("req-child-oneshot", "cargo check", None, Some("task-oneshot")),
    );

    let oneshot_end = normalize(
        &f,
        &mut state,
        task_notification(
            "task-oneshot",
            Some("toolu_oneshot"),
            "completed",
            Some("Streamed answer"),
        ),
    );
    let req_oneshot = NativeRequestId::Str {
        value: "req-child-oneshot".into(),
    };
    let closed_pos = pos_wire(
        &oneshot_end,
        |(c, ev)| *c && is_approval_revoked(ev, &req_oneshot),
        "child approval revoked on TaskNotification",
    );
    let completed_pos = pos_wire(
        &oneshot_end,
        |(c, ev)| *c && is_subagent_completed(ev, "task-oneshot"),
        "oneshot Completed",
    );
    assert_strictly_increasing(
        &[closed_pos, completed_pos],
        "child ApprovalResolvedExternally < Completed",
        &oneshot_end,
    );
    assert!(
        !oneshot_end
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::AssistantSnapshot { .. })),
        "already-streamed child must not emit fallback snapshot"
    );

    for late_frame in [
        task_notification(
            "task-oneshot",
            Some("toolu_oneshot"),
            "completed",
            Some("Streamed answer"),
        ),
        json!({
            "type": "system",
            "subtype": "task_progress",
            "task_id": "task-oneshot",
            "description": "Late progress"
        }),
        task_notification("task-oneshot", None, "idle", None),
        text_delta("claude-reg-1", Some("toolu_oneshot"), "late ghost"),
    ] {
        assert!(
            normalize(&f, &mut state, late_frame).is_empty(),
            "post-retirement frames for task-oneshot must emit zero events"
        );
    }

    // --- B. Resumable subagent: duplicate completed while idle, reuse after idle, kill revokes approval ---
    normalize(
        &f,
        &mut state,
        task_started(
            "task-resumable",
            Some("toolu_res_1"),
            "Resumable scout",
            "local_agent",
            Some(true),
            None,
        ),
    );
    let idle1 = normalize(
        &f,
        &mut state,
        task_notification(
            "task-resumable",
            Some("toolu_res_1"),
            "completed",
            Some("Pass 1 result"),
        ),
    );
    assert_eq!(
        idle1
            .iter()
            .filter(|(_, ev)| matches!(ev.event, DriverEvent::AssistantSnapshot { .. }))
            .count(),
        1
    );
    assert_eq!(
        idle1
            .iter()
            .filter(|(_, ev)| matches!(
                &ev.event,
                DriverEvent::Subagent {
                    event: SubagentEvent::Updated {
                        lifecycle_state: Some(SubagentLifecycleState::Idle),
                        ..
                    }
                }
            ))
            .count(),
        1
    );

    let dup_idle = normalize(
        &f,
        &mut state,
        task_notification(
            "task-resumable",
            Some("toolu_res_1"),
            "completed",
            Some("Pass 1 result"),
        ),
    );
    assert!(
        dup_idle.is_empty(),
        "duplicate completed on already-idle resumable subagent must emit nothing: {dup_idle:?}"
    );

    let resumed = normalize(
        &f,
        &mut state,
        task_started(
            "task-resumable",
            Some("toolu_res_2"),
            "Resumable scout",
            "local_agent",
            Some(true),
            None,
        ),
    );
    assert!(resumed.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                lifecycle_state: Some(SubagentLifecycleState::Running),
                ..
            }
        } if child_id == "task-resumable"
    )));
    normalize(
        &f,
        &mut state,
        can_use_tool(
            "req-child-resumed",
            "git status",
            None,
            Some("task-resumable"),
        ),
    );
    let killed = normalize(
        &f,
        &mut state,
        task_notification(
            "task-resumable",
            Some("toolu_res_2"),
            "killed",
            Some("Stopped"),
        ),
    );
    let req_resumed = NativeRequestId::Str {
        value: "req-child-resumed".into(),
    };
    let kill_appr_pos = pos_wire(
        &killed,
        |(_, ev)| is_approval_revoked(ev, &req_resumed),
        "killed resumable ApprovalResolvedExternally",
    );
    let kill_comp_pos = pos_wire(
        &killed,
        |(_, ev)| is_subagent_completed(ev, "task-resumable"),
        "killed resumable Completed",
    );
    assert_strictly_increasing(
        &[kill_appr_pos, kill_comp_pos],
        "killed resumable ApprovalResolvedExternally < Completed",
        &killed,
    );
    assert!(normalize(
        &f,
        &mut state,
        task_notification(
            "task-resumable",
            Some("toolu_res_2"),
            "killed",
            Some("Stopped"),
        ),
    )
    .is_empty());

    // --- C. Unknown standalone task keeps legal single notification, then stays idempotent ---
    let orphan_first = normalize(
        &f,
        &mut state,
        task_notification(
            "task-unknown-standalone",
            None,
            "completed",
            Some("Standalone report"),
        ),
    );
    assert!(orphan_first.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::AssistantSnapshot { text, .. } if text == "Standalone report"
    )));
    assert_eq!(
        orphan_first
            .iter()
            .filter(|(_, ev)| matches!(
                &ev.event,
                DriverEvent::Subagent {
                    event: SubagentEvent::Completed { child_id, .. }
                } if child_id == "task-unknown-standalone"
            ))
            .count(),
        1
    );
    assert!(normalize(
        &f,
        &mut state,
        task_notification(
            "task-unknown-standalone",
            None,
            "completed",
            Some("Standalone report"),
        ),
    )
    .is_empty());

    // --- D. Non-agent background command emits only BackgroundTaskEnded, never phantom subagent ---
    normalize(
        &f,
        &mut state,
        task_started("bg-shell-1", None, "Run dev watcher", "local_bash", None, None),
    );
    let bg_end = normalize(
        &f,
        &mut state,
        task_notification("bg-shell-1", None, "completed", Some("Exited 0")),
    );
    assert!(bg_end.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::BackgroundTaskEnded { task_id, .. } if task_id == "bg-shell-1"
    )));
    assert!(
        !bg_end
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::Subagent { .. })),
        "non-agent background task must never emit Subagent events"
    );
    assert!(
        normalize(
            &f,
            &mut state,
            task_notification("bg-shell-1", None, "completed", Some("Exited 0")),
        )
        .is_empty(),
        "duplicate non-agent background TaskNotification must not fabricate a phantom subagent"
    );

    // --- E. Parent approval remained live throughout all child exits and closes only on lead Result ---
    let lead_end = normalize(
        &f,
        &mut state,
        result_frame("res-parent-1", "claude-reg-1", false, None, None, None),
    );
    assert!(
        lead_end.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::ApprovalResolvedExternally {
                native_request_id: NativeRequestId::Str { value }
            } if value == "req-parent"
        )),
        "lead approval must survive all child TaskNotifications and close only on lead Result"
    );
}

/// 11. Regression for #4 (`claude/mod.rs` bootstrap race):
/// When `system:init` arrives immediately alongside `mcp_status` before `spawn_with_duplex`
/// finishes bootstrap, the driver retains `observed_session_id` and `initial_init_verified`:
/// foreign-session `Result` is rejected and a subsequent `system:init` never duplicates `SessionBound`.
#[tokio::test]
async fn claude_duplex_early_system_init_during_bootstrap_retains_session_isolation() {
    let cwd = temp_cwd();
    let ((client_out, client_in), (server_in, server_out)) = duplex_pair();

    let server_cwd = cwd.clone();
    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let early_init = init_frame("claude-early-sess", &server_cwd);
        complete_handshake(&mut reader, &mut writer, Some(&early_init)).await;

        let human_msg = read_json_line(&mut reader).await;
        assert_eq!(human_msg["type"], json!("user"));
        let human_uuid = human_msg["uuid"].as_str().unwrap().to_owned();

        for frame in [
            json!({
                "type": "command_lifecycle",
                "command_uuid": human_uuid,
                "state": "started",
                "session_id": "claude-early-sess"
            }),
            early_init,
            result_frame(
                "res-foreign-999",
                "foreign-session-999",
                false,
                None,
                Some((999, 999)),
                None,
            ),
            result_frame(
                "res-genuine-1",
                "claude-early-sess",
                false,
                None,
                Some((11, 7)),
                None,
            ),
        ] {
            write_json_line(&mut writer, &frame).await;
        }
        wait_server_eof(&mut reader).await;
    });

    let (session, mut channels) = spawn_duplex(&cwd, client_out, client_in).await;
    let fence = session.fence().clone();

    let boot = recv_control_until(&mut channels.control, |ev| {
        matches!(ev.event, DriverEvent::SessionBound { .. })
    })
    .await;

    session
        .send_fenced(&fence, start_lead_turn("req-early-1", "Verify isolation"))
        .await
        .expect("start turn");

    let turn_evs = recv_control_until(&mut channels.control, |ev| {
        matches!(ev.event, DriverEvent::TurnTerminal { .. })
    })
    .await;

    let mut all_evs = boot;
    all_evs.extend(turn_evs);
    all_evs.extend(drain_quiet(&mut channels.control, Duration::from_millis(60)).await);

    let bound_count = all_evs
        .iter()
        .filter(|ev| matches!(ev.event, DriverEvent::SessionBound { .. }))
        .count();
    assert_eq!(
        bound_count, 1,
        "early system:init during bootstrap must not cause duplicate SessionBound: {all_evs:?}"
    );
    assert!(
        !all_evs.iter().any(|ev| matches!(
            &ev.event,
            DriverEvent::UsageReported { sample } if sample.input_tokens == 999
        )),
        "foreign-session Result must be rejected after early system:init: {all_evs:?}"
    );
    assert!(
        all_evs.iter().any(|ev| matches!(
            &ev.event,
            DriverEvent::UsageReported { sample } if sample.input_tokens == 11
        )),
        "genuine same-session Result must settle the human turn: {all_evs:?}"
    );

    shutdown_duplex(session, server).await;
}
