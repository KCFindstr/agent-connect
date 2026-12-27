use std::time::Duration;

use acr_core::domain::{HarnessKind, SubagentLifecycleState};
use acr_core::ids::NativeRequestId;
use acr_core::runtime::{ApprovalChoice, SessionFence, ThreadScope};
use acr_drivers::acp::wire::{
    drain_active_subagent_events, normalize_acp_frame, AcpInboundFrame, AcpNormalizeOutput,
    AcpNormalizerState, AcpRequestId,
};
use acr_drivers::acp::{AcpVendor, GenericAcpDriver};
use acr_drivers::protocol::{DriverError, DriverEvent, EventOrigin, SubagentEvent, TurnOutcome};
use acr_drivers::{DriverEventChannels, DriverSession};
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, BufReader, DuplexStream};

use crate::common::{
    assert_strictly_increasing, drain_nonblocking, drain_quiet, duplex_pair, interrupt_turn,
    is_approval_revoked, is_subagent_completed, is_subagent_state, pos_event, read_json_line,
    recv_control_until, resolve_approval, shutdown_duplex, start_lead_turn, steer_lead_turn,
    temp_cwd, test_fence, test_launch_request, wait_server_eof, write_json_burst, write_json_line,
};

async fn spawn_duplex(
    vendor: AcpVendor,
    harness: HarnessKind,
    version: &str,
    cwd: &str,
    client_out: DuplexStream,
    client_in: DuplexStream,
) -> (Box<dyn DriverSession>, DriverEventChannels) {
    GenericAcpDriver::new(vendor)
        .spawn_with_duplex(
            test_launch_request(harness, cwd),
            version.into(),
            1,
            client_out,
            client_in,
            None,
        )
        .await
        .expect("spawn ACP duplex")
}

fn session_update(session_id: &str, update: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": { "sessionId": session_id, "update": update }
    })
}

fn usage_update(session_id: &str, used: u64, size: u64) -> Value {
    session_update(
        session_id,
        json!({ "sessionUpdate": "usage_update", "used": used, "size": size }),
    )
}

fn agent_chunk(session_id: &str, text: &str) -> Value {
    session_update(
        session_id,
        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": text } }),
    )
}

fn prompt_result(id: &Value, stop_reason: &str, usage: Option<(u64, u64)>) -> Value {
    let mut result = json!({ "stopReason": stop_reason });
    if let Some((input, output)) = usage {
        result["usage"] = json!({ "inputTokens": input, "outputTokens": output });
    }
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn permission_request(id: i64, session_id: &str, tool_call: Value, options: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/request_permission",
        "params": {
            "sessionId": session_id,
            "toolCall": tool_call,
            "options": options
        }
    })
}

fn normalize(
    fence: &SessionFence,
    state: &mut AcpNormalizerState,
    raw: Value,
) -> AcpNormalizeOutput {
    let frame: AcpInboundFrame = serde_json::from_value(raw).unwrap();
    normalize_acp_frame(fence, state, &frame)
}

async fn complete_handshake<R, W>(
    reader: &mut BufReader<R>,
    writer: &mut W,
    agent_name: &str,
    agent_version: &str,
    capabilities: Value,
    session_id: &str,
) where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let init = read_json_line(reader).await;
    write_json_line(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "id": init["id"],
            "result": {
                "protocolVersion": 1,
                "agentInfo": { "name": agent_name, "version": agent_version },
                "agentCapabilities": capabilities
            }
        }),
    )
    .await;

    let sn = read_json_line(reader).await;
    write_json_line(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "id": sn["id"],
            "result": { "sessionId": session_id, "configOptions": [] }
        }),
    )
    .await;
}

/// 3. ACP (Antigravity) duplex consecutive turns + idle `usage_update` + detached wake + stale controls.
#[tokio::test]
async fn acp_duplex_consecutive_turns_detached_wake_between_turns_and_stale_controls() {
    let cwd = temp_cwd();
    let ((client_out, client_in), (server_in, server_out)) = duplex_pair();
    let (release_between_tx, release_between_rx) = tokio::sync::oneshot::channel::<()>();
    let (allow_t2_finish_tx, allow_t2_finish_rx) = tokio::sync::oneshot::channel::<()>();
    let (t2_started_tx, t2_started_rx) = tokio::sync::oneshot::channel::<()>();

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        complete_handshake(
            &mut reader,
            &mut writer,
            "Antigravity ACP Server",
            "1.5.27",
            json!({
                "loadSession": true,
                "sessionCapabilities": { "resume": {} },
                "_meta": { "antigravity": { "tier": true } }
            }),
            "agy-seq-1",
        )
        .await;

        // Turn 1
        let p1 = read_json_line(&mut reader).await;
        assert_eq!(p1["method"], json!("session/prompt"));
        write_json_line(&mut writer, &usage_update("agy-seq-1", 2000, 100000)).await;
        write_json_line(&mut writer, &prompt_result(&p1["id"], "end_turn", Some((200, 50)))).await;

        let _ = release_between_rx.await;

        // Idle usage_update with NO detached wake output -> must NOT fabricate AutonomousWake TurnTerminal.
        write_json_line(&mut writer, &usage_update("agy-seq-1", 2050, 100000)).await;
        // Genuine detached wake between Turn 1 and Turn 2.
        write_json_line(&mut writer, &agent_chunk("agy-seq-1", "Detached timer fired.")).await;
        write_json_line(&mut writer, &usage_update("agy-seq-1", 2400, 100000)).await;

        // Turn 2 held open until caller verifies stale controls.
        let p2 = read_json_line(&mut reader).await;
        assert_eq!(p2["method"], json!("session/prompt"));
        let _ = t2_started_tx.send(());
        let _ = allow_t2_finish_rx.await;
        write_json_line(&mut writer, &prompt_result(&p2["id"], "end_turn", None)).await;

        wait_server_eof(&mut reader).await;
    });

    let (session, mut channels) = spawn_duplex(
        AcpVendor::Antigravity,
        HarnessKind::Acp,
        "1.5.27",
        &cwd,
        client_out,
        client_in,
    )
    .await;
    let fence = session.fence().clone();

    session
        .send_fenced(&fence, start_lead_turn("req-agy-1", "First ACP turn"))
        .await
        .expect("start ACP turn 1");

    let t1_evs = recv_control_until(&mut channels.control, |ev| {
        ev.origin == EventOrigin::LiveTurn && matches!(ev.event, DriverEvent::TurnTerminal { .. })
    })
    .await;
    let ack1_pos = t1_evs
        .iter()
        .position(|ev| matches!(ev.event, DriverEvent::TurnAcknowledged { .. }))
        .expect("turn 1 ack");
    let turn1_id = match &t1_evs[ack1_pos].event {
        DriverEvent::TurnAcknowledged { turn_id, .. } => turn_id.clone(),
        _ => unreachable!(),
    };
    let ctx1_pos = t1_evs
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::ContextMetricsUpdated { metrics } if metrics.context_tokens_used == 2000
            )
        })
        .expect("turn 1 context metrics");
    let usage1_pos = t1_evs
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::UsageReported { sample } if sample.harness_turn_id == turn1_id
            )
        })
        .expect("turn 1 usage");
    let term1_pos = t1_evs
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::TurnTerminal {
                    turn_id,
                    outcome: TurnOutcome::Completed
                } if turn_id == &turn1_id
            )
        })
        .expect("turn 1 terminal");
    assert_strictly_increasing(
        &[ack1_pos, ctx1_pos, usage1_pos, term1_pos],
        "ACP turn 1 Ack < ContextMetrics < Usage < Terminal",
        &t1_evs,
    );

    let _ = release_between_tx.send(());

    let between_evs = recv_control_until(&mut channels.control, |ev| {
        ev.origin == EventOrigin::AutonomousWake
            && matches!(ev.event, DriverEvent::TurnTerminal { .. })
    })
    .await;
    let wake_terminals: Vec<_> = between_evs
        .iter()
        .filter(|ev| matches!(ev.event, DriverEvent::TurnTerminal { .. }))
        .collect();
    assert_eq!(
        wake_terminals.len(),
        1,
        "idle usage_update must not fabricate a second wake terminal: {between_evs:?}"
    );
    let wake_id = match &wake_terminals[0].event {
        DriverEvent::TurnTerminal {
            turn_id,
            outcome: TurnOutcome::Completed,
        } => turn_id.clone(),
        other => panic!("unexpected wake terminal: {other:?}"),
    };
    let idle_ctx_pos = between_evs
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::ContextMetricsUpdated { metrics } if metrics.context_tokens_used == 2050
            )
        })
        .expect("idle usage_update metrics missing");
    let wake_ctx_pos = between_evs
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::ContextMetricsUpdated { metrics } if metrics.context_tokens_used == 2400
            )
        })
        .expect("wake usage_update metrics missing");
    let wake_term_pos = between_evs
        .iter()
        .position(|ev| matches!(ev.event, DriverEvent::TurnTerminal { .. }))
        .unwrap();
    assert_strictly_increasing(
        &[idle_ctx_pos, wake_ctx_pos, wake_term_pos],
        "idle metrics < wake metrics < wake terminal",
        &between_evs,
    );

    let between_deltas = drain_nonblocking(&mut channels.deltas);
    assert!(between_deltas.iter().any(|ev| {
        ev.origin == EventOrigin::AutonomousWake
            && matches!(
                &ev.event,
                DriverEvent::AssistantDelta { turn_id, text_delta, .. }
                    if turn_id == &wake_id && text_delta == "Detached timer fired."
            )
    }));

    session
        .send_fenced(&fence, start_lead_turn("req-agy-2", "Second ACP turn"))
        .await
        .expect("start ACP turn 2");
    t2_started_rx.await.unwrap();

    for stale_id in [&turn1_id, &wake_id] {
        let steer_err = session
            .send_fenced(
                &fence,
                steer_lead_turn("req-stale-steer", stale_id.clone(), "Stale steer"),
            )
            .await
            .unwrap_err();
        assert!(matches!(steer_err, DriverError::StaleTurn { .. }));

        let intr_err = session
            .send_fenced(
                &fence,
                interrupt_turn(
                    "corr-stale",
                    Some(stale_id.clone()),
                    ThreadScope::Lead,
                    Vec::new(),
                ),
            )
            .await
            .unwrap_err();
        assert!(matches!(intr_err, DriverError::StaleTurn { .. }));
    }

    let _ = allow_t2_finish_tx.send(());
    let t2_evs = recv_control_until(&mut channels.control, |ev| {
        ev.origin == EventOrigin::LiveTurn && matches!(ev.event, DriverEvent::TurnTerminal { .. })
    })
    .await;
    let turn2_id = t2_evs
        .iter()
        .find_map(|ev| match &ev.event {
            DriverEvent::TurnAcknowledged { turn_id, .. } => Some(turn_id.clone()),
            _ => None,
        })
        .expect("turn 2 ack");
    assert_ne!(turn2_id, turn1_id);
    assert!(t2_evs.iter().any(|ev| matches!(
        &ev.event,
        DriverEvent::TurnTerminal {
            turn_id,
            outcome: TurnOutcome::Completed
        } if turn_id == &turn2_id
    )));

    shutdown_duplex(session, server).await;
}

/// 6. ACP duplex approval cancellation order (Antigravity) + Grok `subagent_finished` approval
/// cleanup, duplicate-finish idempotence, and late child output isolation.
#[tokio::test]
async fn acp_duplex_cancel_revokes_pending_permission_before_terminal_and_grok_child_finishes_cleanly()
{
    let cwd = temp_cwd();

    // Part A: Antigravity cancel revokes open permission strictly before TurnTerminal & InterruptSettled.
    {
        let ((client_out, client_in), (server_in, server_out)) = duplex_pair();
        let (perm_outcome_tx, perm_outcome_rx) = tokio::sync::oneshot::channel::<Value>();

        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in);
            let mut writer = server_out;
            complete_handshake(
                &mut reader,
                &mut writer,
                "Antigravity ACP Server",
                "1.5.27",
                json!({}),
                "agy-cancel-ord",
            )
            .await;

            let prompt = read_json_line(&mut reader).await;
            assert_eq!(prompt["method"], json!("session/prompt"));
            write_json_line(
                &mut writer,
                &permission_request(
                    41,
                    "agy-cancel-ord",
                    json!({
                        "toolCallId": "tc-shell-41",
                        "title": "Run shell",
                        "kind": "execute",
                        "rawInput": { "CommandLine": "cargo test" }
                    }),
                    json!([
                        { "optionId": "allow_once", "name": "Allow", "kind": "allow_once" },
                        { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
                    ]),
                ),
            )
            .await;

            let mut saw_cancel = false;
            let mut perm_reply = None;
            while !saw_cancel || perm_reply.is_none() {
                let frame = read_json_line(&mut reader).await;
                if frame.get("method").and_then(Value::as_str) == Some("session/cancel") {
                    saw_cancel = true;
                } else if frame.get("id") == Some(&json!(41)) {
                    perm_reply = Some(frame);
                }
            }
            let _ = perm_outcome_tx.send(perm_reply.unwrap());

            write_json_line(&mut writer, &prompt_result(&prompt["id"], "cancelled", None)).await;
            wait_server_eof(&mut reader).await;
        });

        let (session, mut channels) = spawn_duplex(
            AcpVendor::Antigravity,
            HarnessKind::Acp,
            "1.5.27",
            &cwd,
            client_out,
            client_in,
        )
        .await;
        let fence = session.fence().clone();

        session
            .send_fenced(&fence, start_lead_turn("req-agy-c1", "Run command"))
            .await
            .expect("start turn");

        let _asked = recv_control_until(&mut channels.control, |ev| {
            matches!(
                &ev.event,
                DriverEvent::ApprovalRequested { payload }
                    if payload.native_request_id == NativeRequestId::Int { value: 41 }
            )
        })
        .await;

        session
            .send_fenced(
                &fence,
                interrupt_turn("corr-agy-c1", None, ThreadScope::Lead, Vec::new()),
            )
            .await
            .expect("cancel active turn");

        let cancel_evs = recv_control_until(&mut channels.control, |ev| {
            matches!(
                &ev.event,
                DriverEvent::InterruptSettled { correlation_id, .. } if correlation_id == "corr-agy-c1"
            )
        })
        .await;

        let req_41 = NativeRequestId::Int { value: 41 };
        let closed_pos = pos_event(
            &cancel_evs,
            |ev| is_approval_revoked(ev, &req_41),
            "ApprovalResolvedExternally(41)",
        );
        let term_pos = pos_event(
            &cancel_evs,
            |ev| {
                matches!(
                    &ev.event,
                    DriverEvent::TurnTerminal {
                        outcome: TurnOutcome::Cancelled,
                        ..
                    }
                )
            },
            "TurnTerminal(Cancelled)",
        );
        let settled_pos = pos_event(
            &cancel_evs,
            |ev| {
                matches!(
                    &ev.event,
                    DriverEvent::InterruptSettled {
                        correlation_id,
                        outcome: TurnOutcome::Cancelled,
                        ..
                    } if correlation_id == "corr-agy-c1"
                )
            },
            "InterruptSettled(Cancelled)",
        );
        assert_strictly_increasing(
            &[closed_pos, term_pos, settled_pos],
            "ApprovalResolvedExternally < TurnTerminal < InterruptSettled",
            &cancel_evs,
        );

        let wire_reply = perm_outcome_rx.await.unwrap();
        assert_eq!(wire_reply["result"]["outcome"]["outcome"], json!("cancelled"));

        let late_err = session
            .send_fenced(
                &fence,
                resolve_approval(
                    NativeRequestId::Int { value: 41 },
                    "allow_once",
                    ApprovalChoice::AllowOnce,
                ),
            )
            .await
            .unwrap_err();
        assert!(matches!(late_err, DriverError::ApprovalRejected(_)));

        shutdown_duplex(session, server).await;
    }

    // Part B: Grok background child stops via `subagent_finished` while holding an open approval.
    {
        let ((client_out, client_in), (server_in, server_out)) = duplex_pair();
        let (finish_child_tx, finish_child_rx) = tokio::sync::oneshot::channel::<()>();

        let server = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in);
            let mut writer = server_out;
            complete_handshake(
                &mut reader,
                &mut writer,
                "Grok ACP",
                "1.0.116",
                json!({}),
                "grok-lead-1",
            )
            .await;

            let prompt = read_json_line(&mut reader).await;
            assert_eq!(prompt["method"], json!("session/prompt"));
            for frame in [
                session_update(
                    "grok-lead-1",
                    json!({
                        "sessionUpdate": "tool_call",
                        "toolCallId": "spawn-g1",
                        "title": "spawn_subagent",
                        "rawInput": { "description": "Audit", "prompt": "Audit", "background": true }
                    }),
                ),
                session_update(
                    "grok-lead-1",
                    json!({
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "spawn-g1",
                        "status": "completed"
                    }),
                ),
                json!({
                    "jsonrpc": "2.0",
                    "method": "_x.ai/session_notification",
                    "params": {
                        "sessionId": "grok-lead-1",
                        "update": {
                            "sessionUpdate": "subagent_spawned",
                            "child_session_id": "grok-child-sess-1",
                            "description": "Audit"
                        }
                    }
                }),
                permission_request(
                    88,
                    "grok-lead-1",
                    json!({
                        "toolCallId": "child-edit-88",
                        "kind": "edit",
                        "title": "Edit file",
                        "_meta": { "x.ai/requestingSessionId": "grok-child-sess-1" }
                    }),
                    json!([
                        { "optionId": "allow-once", "name": "Yes", "kind": "allow_once" },
                        { "optionId": "reject-once", "name": "No", "kind": "reject_once" }
                    ]),
                ),
                prompt_result(&prompt["id"], "end_turn", None),
            ] {
                write_json_line(&mut writer, &frame).await;
            }

            let _ = finish_child_rx.await;
            let finish_frame = json!({
                "jsonrpc": "2.0",
                "method": "_x.ai/session_notification",
                "params": {
                    "sessionId": "grok-lead-1",
                    "update": {
                        "sessionUpdate": "subagent_finished",
                        "child_session_id": "grok-child-sess-1",
                        "output": "Child finished cleanly"
                    }
                }
            });
            write_json_line(&mut writer, &finish_frame).await;
            write_json_line(&mut writer, &finish_frame).await;
            write_json_line(
                &mut writer,
                &agent_chunk("grok-child-sess-1", "Late ghost chunk after finish"),
            )
            .await;

            wait_server_eof(&mut reader).await;
        });

        let (session, mut channels) = spawn_duplex(
            AcpVendor::Grok,
            HarnessKind::Grok,
            "1.0.116",
            &cwd,
            client_out,
            client_in,
        )
        .await;
        let fence = session.fence().clone();

        session
            .send_fenced(&fence, start_lead_turn("req-grok-1", "Launch background child"))
            .await
            .expect("start Grok turn");

        let req_88 = NativeRequestId::Int { value: 88 };
        let lead_evs = recv_control_until(&mut channels.control, |ev| {
            matches!(ev.event, DriverEvent::TurnTerminal { .. })
        })
        .await;
        assert!(lead_evs.iter().any(|ev| matches!(
            &ev.event,
            DriverEvent::ApprovalRequested { payload }
                if payload.native_request_id == req_88
                    && payload.child_id.as_deref() == Some("spawn-g1")
        )));
        assert!(
            !lead_evs.iter().any(|ev| is_approval_revoked(ev, &req_88)),
            "Grok background child approval must remain open after successful lead end_turn"
        );

        let _ = finish_child_tx.send(());
        let finish_evs = recv_control_until(&mut channels.control, |ev| {
            is_subagent_completed(ev, "spawn-g1")
        })
        .await;
        let closed_pos = pos_event(
            &finish_evs,
            |ev| is_approval_revoked(ev, &req_88),
            "subagent_finished ApprovalResolvedExternally(88)",
        );
        let completed_pos = pos_event(
            &finish_evs,
            |ev| is_subagent_completed(ev, "spawn-g1"),
            "spawn-g1 Completed",
        );
        assert_strictly_increasing(
            &[closed_pos, completed_pos],
            "Grok child ApprovalResolvedExternally < Completed",
            &finish_evs,
        );
        assert_eq!(
            finish_evs[completed_pos].origin,
            EventOrigin::LiveTurn,
            "finished child stays LiveTurn rather than opening an unclosed AutonomousWake"
        );

        let extra_ctrl = drain_quiet(&mut channels.control, Duration::from_millis(80)).await;
        assert!(
            !extra_ctrl.iter().any(|ev| matches!(
                ev.event,
                DriverEvent::Subagent {
                    event: SubagentEvent::Completed { .. }
                } | DriverEvent::TurnTerminal { .. }
            )),
            "duplicate subagent_finished must be idempotent: {extra_ctrl:?}"
        );
        let extra_deltas = drain_nonblocking(&mut channels.deltas);
        assert!(
            !extra_deltas.iter().any(|ev| matches!(
                &ev.event,
                DriverEvent::AssistantDelta { text_delta, .. }
                    if text_delta.contains("Late ghost chunk")
            )),
            "late updates from finished Grok child session must be dropped: {extra_deltas:?}"
        );

        let late_appr = session
            .send_fenced(
                &fence,
                resolve_approval(
                    NativeRequestId::Int { value: 88 },
                    "allow-once",
                    ApprovalChoice::AllowOnce,
                ),
            )
            .await
            .unwrap_err();
        assert!(matches!(late_appr, DriverError::ApprovalRejected(_)));

        shutdown_duplex(session, server).await;
    }
}

/// 7B. Antigravity ACP: 2-cycle idle reuse + idempotent empty drain + idempotent repeat kill.
#[test]
fn acp_antigravity_subagent_idle_reuse_idempotent_drain_and_repeat_kill() {
    let f = test_fence("agy-reuse-2");
    let mut state = AcpNormalizerState {
        bound_session_id: Some("agy-reuse-2".into()),
        active_turn_id: Some("t1".into()),
        is_antigravity: true,
        ..Default::default()
    };
    let send = |state: &mut AcpNormalizerState, update: Value| {
        normalize(&f, state, session_update("agy-reuse-2", update)).events
    };

    send(
        &mut state,
        json!({
            "sessionUpdate": "tool_call", "toolCallId": "sub-1",
            "name": "invoke_subagent", "status": "in_progress",
            "rawInput": { "Role": "Scout", "TypeName": "research" }
        }),
    );
    send(
        &mut state,
        json!({
            "sessionUpdate": "tool_call_update", "toolCallId": "sub-1",
            "status": "completed", "rawOutput": { "conversationId": "conv-1" }
        }),
    );

    let drain1 = drain_active_subagent_events(
        &f,
        &mut state,
        EventOrigin::LiveTurn,
        &TurnOutcome::Completed,
        Utc::now(),
    );
    assert_eq!(drain1.len(), 1);
    assert!(matches!(
        &drain1[0].1.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                lifecycle_state: Some(SubagentLifecycleState::Idle),
                ..
            }
        } if child_id == "sub-1"
    ));
    assert!(drain_active_subagent_events(
        &f,
        &mut state,
        EventOrigin::LiveTurn,
        &TurnOutcome::Completed,
        Utc::now(),
    )
    .is_empty());

    // Cycle 2: wake via send_message, then settle back to Idle.
    state.active_turn_id = Some("t2".into());
    let woke = send(
        &mut state,
        json!({
            "sessionUpdate": "tool_call", "toolCallId": "msg-2",
            "name": "send_message", "status": "in_progress",
            "rawInput": { "Recipient": "conv-1", "Message": "Second pass" }
        }),
    );
    assert!(woke
        .iter()
        .any(|(_, ev)| is_subagent_state(ev, "sub-1", SubagentLifecycleState::Running)));
    let drain2 = drain_active_subagent_events(
        &f,
        &mut state,
        EventOrigin::LiveTurn,
        &TurnOutcome::Completed,
        Utc::now(),
    );
    assert_eq!(drain2.len(), 1);
    assert!(is_subagent_state(
        &drain2[0].1,
        "sub-1",
        SubagentLifecycleState::Idle
    ));

    let kill_once = |state: &mut AcpNormalizerState, call_id: &str| {
        send(
            state,
            json!({
                "sessionUpdate": "tool_call", "toolCallId": call_id,
                "name": "manage_subagents", "status": "in_progress",
                "args": { "Action": "kill", "ConversationIds": ["conv-1"] }
            }),
        );
        send(
            state,
            json!({
                "sessionUpdate": "tool_call_update", "toolCallId": call_id,
                "status": "completed",
                "content": [{ "content": { "text": "Successfully killed 1 subagent(s)." } }]
            }),
        )
    };
    let killed1 = kill_once(&mut state, "kill-1");
    assert_eq!(
        killed1
            .iter()
            .filter(|(_, ev)| is_subagent_completed(ev, "sub-1"))
            .count(),
        1
    );
    let killed2 = kill_once(&mut state, "kill-2");
    assert!(
        !killed2
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::Subagent { .. })),
        "repeated manage_subagents(kill) must not emit duplicate Completed"
    );
}

/// 8C. ACP foreign-session updates/permissions and load-replay permissions fail closed,
/// and non-Antigravity ACP (`Grok`) never fabricates `AutonomousWake` terminals on `usage_update`.
#[test]
fn acp_foreign_session_and_load_replay_permissions_fail_closed_and_grok_skips_wake_on_usage() {
    let f = test_fence("grok-iso-1");
    let mut state = AcpNormalizerState {
        vendor: AcpVendor::Grok,
        bound_session_id: Some("grok-iso-1".into()),
        vendor_uses_usage_for_wake_completion: false,
        ..Default::default()
    };

    let foreign_upd_out = normalize(&f, &mut state, agent_chunk("stranger-session", "spoof"));
    assert!(foreign_upd_out.events.is_empty());
    assert!(foreign_upd_out.immediate_replies.is_empty());

    let allow_opts = json!([{ "optionId": "allow", "name": "Allow", "kind": "allow_once" }]);
    let foreign_perm_out = normalize(
        &f,
        &mut state,
        permission_request(
            91,
            "stranger-session",
            json!({ "toolCallId": "tc-91", "title": "Bash", "kind": "execute" }),
            allow_opts.clone(),
        ),
    );
    assert!(foreign_perm_out.events.is_empty());
    assert_eq!(foreign_perm_out.immediate_replies.len(), 1);
    assert_eq!(foreign_perm_out.immediate_replies[0].id, AcpRequestId::Int(91));

    state.quarantining_load_replay = true;
    let replay_perm_out = normalize(
        &f,
        &mut state,
        permission_request(
            92,
            "grok-iso-1",
            json!({ "toolCallId": "tc-92", "title": "Bash", "kind": "execute" }),
            allow_opts,
        ),
    );
    assert!(replay_perm_out.events.is_empty());
    assert_eq!(replay_perm_out.immediate_replies.len(), 1);
    assert_eq!(replay_perm_out.immediate_replies[0].id, AcpRequestId::Int(92));
    state.quarantining_load_replay = false;

    let _ = normalize(&f, &mut state, agent_chunk("grok-iso-1", "unsolicited"));
    let usage_out = normalize(&f, &mut state, usage_update("grok-iso-1", 100, 10000));
    assert!(usage_out
        .events
        .iter()
        .any(|(_, e)| matches!(e.event, DriverEvent::ContextMetricsUpdated { .. })));
    assert!(
        !usage_out
            .events
            .iter()
            .any(|(_, e)| matches!(e.event, DriverEvent::TurnTerminal { .. })),
        "non-Antigravity ACP must not settle detached wake on usage_update"
    );
}

/// 12. Regression for #5 (`acp/mod.rs` + `transport.rs` ACK ordering):
/// When an ACP server emits immediate control-lane `session/update` frames right after receiving
/// `session/prompt`, `TurnAcknowledged` still precedes every same-turn control event and `TurnTerminal`.
#[tokio::test]
async fn acp_duplex_turn_acknowledged_precedes_same_turn_session_updates() {
    let cwd = temp_cwd();
    let ((client_out, client_in), (server_in, server_out)) = duplex_pair();

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        complete_handshake(
            &mut reader,
            &mut writer,
            "Antigravity ACP Server",
            "1.5.27",
            json!({}),
            "agy-ack-ord-1",
        )
        .await;

        let prompt = read_json_line(&mut reader).await;
        assert_eq!(prompt["method"], json!("session/prompt"));
        write_json_burst(
            &mut writer,
            &[
                usage_update("agy-ack-ord-1", 1234, 100000),
                session_update(
                    "agy-ack-ord-1",
                    json!({
                        "sessionUpdate": "plan",
                        "entries": [{ "content": "Check ordering", "status": "in_progress" }]
                    }),
                ),
                prompt_result(&prompt["id"], "end_turn", Some((30, 12))),
            ],
        )
        .await;
        wait_server_eof(&mut reader).await;
    });

    let (session, mut channels) = spawn_duplex(
        AcpVendor::Antigravity,
        HarnessKind::Acp,
        "1.5.27",
        &cwd,
        client_out,
        client_in,
    )
    .await;
    let fence = session.fence().clone();

    session
        .send_fenced(&fence, start_lead_turn("req-acp-ack-1", "Burst updates immediately"))
        .await
        .expect("start ACP turn");

    let evs = recv_control_until(&mut channels.control, |ev| {
        matches!(ev.event, DriverEvent::TurnTerminal { .. })
    })
    .await;

    let ack_pos = evs
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::TurnAcknowledged {
                    client_request_id: Some(req_id),
                    ..
                } if req_id == "req-acp-ack-1"
            )
        })
        .expect("TurnAcknowledged missing");
    let ctx_pos = evs
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::ContextMetricsUpdated { metrics } if metrics.context_tokens_used == 1234
            )
        })
        .expect("ContextMetricsUpdated missing");
    let plan_pos = evs
        .iter()
        .position(|ev| matches!(ev.event, DriverEvent::TaskListUpdated { .. }))
        .expect("TaskListUpdated missing");
    let usage_pos = evs
        .iter()
        .position(|ev| matches!(ev.event, DriverEvent::UsageReported { .. }))
        .expect("UsageReported missing");
    let term_pos = evs
        .iter()
        .position(|ev| {
            matches!(
                ev.event,
                DriverEvent::TurnTerminal {
                    outcome: TurnOutcome::Completed,
                    ..
                }
            )
        })
        .unwrap();

    assert!(
        ack_pos < ctx_pos
            && ack_pos < plan_pos
            && ctx_pos < usage_pos
            && plan_pos < usage_pos
            && usage_pos < term_pos,
        "TurnAcknowledged must precede all same-turn session/update control events and TurnTerminal, got {evs:?}"
    );

    shutdown_duplex(session, server).await;
}

/// 13. Grok duplex wire-response regression:
/// - Concurrent lead and background-child permissions sharing the same `toolCallId` stay isolated:
///   foreign updates affect neither, child settlement replies `cancelled` on the wire only for the
///   child request while the lead request still resolves `selected` on the wire.
/// - After `subagent_finished` retires the child session with no active lead turn, a late permission
///   naming the retired child session receives an immediate `cancelled` reply on the wire without
///   emitting `ApprovalRequested` or opening a lead `AutonomousWake`.
#[tokio::test]
async fn grok_duplex_shared_tool_id_permissions_and_retired_child_reply_cancelled_on_wire() {
    let cwd = temp_cwd();
    let ((client_out, client_in), (server_in, server_out)) = duplex_pair();
    let (release_settle_tx, release_settle_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_finish_tx, release_finish_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_late_perm_tx, release_late_perm_rx) = tokio::sync::oneshot::channel::<()>();
    let (wire_replies_tx, wire_replies_rx) =
        tokio::sync::oneshot::channel::<(Value, Value, Value)>();

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let allow_reject = json!([
            { "optionId": "allow-once", "name": "Yes", "kind": "allow_once" },
            { "optionId": "reject-once", "name": "No", "kind": "reject_once" }
        ]);
        complete_handshake(
            &mut reader,
            &mut writer,
            "Grok ACP",
            "1.0.116",
            json!({}),
            "grok-lead-wire",
        )
        .await;

        // Turn 1: park a background child session `grok-child-wire`.
        let p1 = read_json_line(&mut reader).await;
        assert_eq!(p1["method"], json!("session/prompt"));
        for frame in [
            session_update(
                "grok-lead-wire",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "spawn-bg-w",
                    "title": "spawn_subagent",
                    "rawInput": { "description": "Watcher", "prompt": "Watch", "background": true }
                }),
            ),
            session_update(
                "grok-lead-wire",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "spawn-bg-w",
                    "status": "completed"
                }),
            ),
            json!({
                "jsonrpc": "2.0",
                "method": "_x.ai/session_notification",
                "params": {
                    "sessionId": "grok-lead-wire",
                    "update": {
                        "sessionUpdate": "subagent_spawned",
                        "child_session_id": "grok-child-wire",
                        "description": "Watcher"
                    }
                }
            }),
            prompt_result(&p1["id"], "end_turn", None),
        ] {
            write_json_line(&mut writer, &frame).await;
        }

        // Turn 2: both child (901) and lead (902) request permission for the same `toolCallId`.
        let p2 = read_json_line(&mut reader).await;
        assert_eq!(p2["method"], json!("session/prompt"));
        for frame in [
            permission_request(
                901,
                "grok-lead-wire",
                json!({
                    "toolCallId": "shared-edit",
                    "kind": "edit",
                    "title": "Child edit",
                    "_meta": { "x.ai/requestingSessionId": "grok-child-wire" }
                }),
                allow_reject.clone(),
            ),
            permission_request(
                902,
                "grok-lead-wire",
                json!({
                    "toolCallId": "shared-edit",
                    "kind": "edit",
                    "title": "Lead edit"
                }),
                allow_reject.clone(),
            ),
        ] {
            write_json_line(&mut writer, &frame).await;
        }

        let _ = release_settle_rx.await;
        // Foreign update must close neither; child settlement cancels ONLY 901 on the wire.
        write_json_line(
            &mut writer,
            &session_update(
                "stranger-session",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "shared-edit",
                    "status": "failed"
                }),
            ),
        )
        .await;
        write_json_line(
            &mut writer,
            &session_update(
                "grok-child-wire",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "shared-edit",
                    "status": "cancelled"
                }),
            ),
        )
        .await;
        let child_cancel_reply = read_json_line(&mut reader).await;
        // Lead 902 remains live and receives the user's `selected` reply on the wire.
        let lead_allow_reply = read_json_line(&mut reader).await;
        write_json_line(&mut writer, &prompt_result(&p2["id"], "end_turn", None)).await;

        // After Turn 2 finishes, retire the child session, then send a late permission (903)
        // naming that retired child session and verify an immediate wire `cancelled` reply.
        let _ = release_finish_rx.await;
        write_json_line(
            &mut writer,
            &json!({
                "jsonrpc": "2.0",
                "method": "_x.ai/session_notification",
                "params": {
                    "sessionId": "grok-lead-wire",
                    "update": {
                        "sessionUpdate": "subagent_finished",
                        "child_session_id": "grok-child-wire",
                        "output": "done"
                    }
                }
            }),
        )
        .await;

        let _ = release_late_perm_rx.await;
        write_json_line(
            &mut writer,
            &permission_request(
                903,
                "grok-lead-wire",
                json!({
                    "toolCallId": "late-write",
                    "kind": "edit",
                    "title": "Late child edit",
                    "_meta": { "x.ai/requestingSessionId": "grok-child-wire" }
                }),
                allow_reject,
            ),
        )
        .await;
        let retired_reply = read_json_line(&mut reader).await;

        let _ = wire_replies_tx.send((child_cancel_reply, lead_allow_reply, retired_reply));
        wait_server_eof(&mut reader).await;
    });

    let (session, mut channels) = spawn_duplex(
        AcpVendor::Grok,
        HarnessKind::Grok,
        "1.0.116",
        &cwd,
        client_out,
        client_in,
    )
    .await;
    let fence = session.fence().clone();

    session
        .send_fenced(&fence, start_lead_turn("req-grok-w1", "Park background child"))
        .await
        .expect("start Grok turn 1");
    let _ = recv_control_until(&mut channels.control, |ev| {
        matches!(ev.event, DriverEvent::TurnTerminal { .. })
    })
    .await;

    session
        .send_fenced(&fence, start_lead_turn("req-grok-w2", "Edit concurrently"))
        .await
        .expect("start Grok turn 2");
    let req_901 = NativeRequestId::Int { value: 901 };
    let req_902 = NativeRequestId::Int { value: 902 };
    let req_903 = NativeRequestId::Int { value: 903 };
    let (mut saw_901, mut saw_902) = (false, false);
    let _ = recv_control_until(&mut channels.control, |ev| {
        if let DriverEvent::ApprovalRequested { payload } = &ev.event {
            if payload.native_request_id == req_901 {
                saw_901 = true;
            } else if payload.native_request_id == req_902 {
                saw_902 = true;
            }
        }
        saw_901 && saw_902
    })
    .await;

    let _ = release_settle_tx.send(());
    let revoked_evs = recv_control_until(&mut channels.control, |ev| {
        is_approval_revoked(ev, &req_901)
    })
    .await;
    assert!(
        !revoked_evs.iter().any(|ev| is_approval_revoked(ev, &req_902)),
        "child tool settlement must not revoke lead permission 902"
    );

    session
        .send_fenced(
            &fence,
            resolve_approval(req_902, "allow-once", ApprovalChoice::AllowOnce),
        )
        .await
        .expect("lead permission 902 must remain resolvable");
    let _ = recv_control_until(&mut channels.control, |ev| {
        matches!(ev.event, DriverEvent::TurnTerminal { .. })
    })
    .await;

    let _ = release_finish_tx.send(());
    let _ = recv_control_until(&mut channels.control, |ev| {
        is_subagent_completed(ev, "spawn-bg-w")
    })
    .await;

    let _ = release_late_perm_tx.send(());
    let (child_cancel_reply, lead_allow_reply, retired_reply) =
        tokio::time::timeout(Duration::from_secs(2), wire_replies_rx)
            .await
            .expect("timed out waiting for Grok wire permission replies")
            .unwrap();

    assert_eq!(child_cancel_reply["id"], json!(901));
    assert_eq!(
        child_cancel_reply["result"]["outcome"]["outcome"],
        json!("cancelled")
    );
    assert_eq!(lead_allow_reply["id"], json!(902));
    assert_eq!(
        lead_allow_reply["result"]["outcome"]["outcome"],
        json!("selected")
    );
    assert_eq!(
        lead_allow_reply["result"]["outcome"]["optionId"],
        json!("allow-once")
    );
    assert_eq!(retired_reply["id"], json!(903));
    assert_eq!(
        retired_reply["result"]["outcome"]["outcome"],
        json!("cancelled")
    );

    let after_retired = drain_quiet(&mut channels.control, Duration::from_millis(80)).await;
    assert!(
        !after_retired.iter().any(|ev| {
            ev.origin == EventOrigin::AutonomousWake
                || matches!(ev.event, DriverEvent::ApprovalRequested { .. })
        }),
        "retired child permission must neither surface nor open a lead wake: {after_retired:?}"
    );
    let late_resolve_err = session
        .send_fenced(
            &fence,
            resolve_approval(req_903, "allow-once", ApprovalChoice::AllowOnce),
        )
        .await
        .unwrap_err();
    assert!(matches!(late_resolve_err, DriverError::ApprovalRejected(_)));

    shutdown_duplex(session, server).await;
}
