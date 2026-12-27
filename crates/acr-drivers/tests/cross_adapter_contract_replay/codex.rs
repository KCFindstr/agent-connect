use std::time::Duration;

use acr_core::domain::{HarnessKind, SubagentLifecycleState};
use acr_core::ids::NativeRequestId;
use acr_core::runtime::{ApprovalChoice, SessionFence, ThreadScope};
use acr_drivers::codex::wire::{normalize_codex_frame, CodexInboundFrame, CodexNormalizerState};
use acr_drivers::codex::CodexDriver;
use acr_drivers::protocol::{
    DriverError, DriverEvent, FencedDriverEvent, SubagentEvent, TurnOutcome,
};
use acr_drivers::{DriverEventChannels, DriverSession};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, BufReader, DuplexStream};

use crate::common::{
    assert_strictly_increasing, drain_nonblocking, drain_quiet, duplex_pair, interrupt_turn,
    is_approval_revoked, is_subagent_completed, is_subagent_state, pos_event, pos_wire,
    read_json_line, recv_control_until, resolve_approval, shutdown_duplex, start_lead_turn,
    steer_lead_turn, temp_cwd, test_fence, test_launch_request, wait_server_eof, write_json_line,
};

async fn spawn_duplex(
    cwd: &str,
    client_out: DuplexStream,
    client_in: DuplexStream,
) -> (Box<dyn DriverSession>, DriverEventChannels) {
    CodexDriver::new()
        .spawn_with_duplex(
            test_launch_request(HarnessKind::Codex, cwd),
            "0.177.1".into(),
            1,
            client_out,
            client_in,
            None,
        )
        .await
        .expect("spawn Codex duplex")
}

fn turn_started(thread_id: &str, turn_id: &str) -> Value {
    json!({
        "method": "turn/started",
        "params": { "threadId": thread_id, "turn": { "id": turn_id, "status": "inProgress" } }
    })
}

fn turn_completed(thread_id: &str, turn_id: &str, status: &str, items: Value) -> Value {
    json!({
        "method": "turn/completed",
        "params": { "threadId": thread_id, "turn": { "id": turn_id, "status": status, "items": items } }
    })
}

fn child_thread_started(parent: &str, child: &str, nickname: &str, role: &str) -> Value {
    json!({
        "method": "thread/started",
        "params": {
            "thread": {
                "id": child,
                "parentThreadId": parent,
                "agentNickname": nickname,
                "agentRole": role,
                "depth": 1
            }
        }
    })
}

fn subagent_activity(
    parent: &str,
    turn_id: &str,
    id: &str,
    kind: &str,
    child: &str,
    path: &str,
) -> Value {
    json!({
        "method": "item/completed",
        "params": {
            "threadId": parent,
            "turnId": turn_id,
            "item": {
                "type": "subAgentActivity",
                "id": id,
                "kind": kind,
                "agentThreadId": child,
                "agentPath": path
            }
        }
    })
}

fn collab_completed(
    root: &str,
    turn_id: &str,
    call_id: &str,
    tool: &str,
    receivers: &[&str],
    states: Value,
) -> Value {
    json!({
        "method": "item/completed",
        "params": {
            "threadId": root,
            "turnId": turn_id,
            "item": {
                "type": "collabAgentToolCall",
                "id": call_id,
                "tool": tool,
                "status": "completed",
                "senderThreadId": root,
                "receiverThreadIds": receivers,
                "agentsStates": states
            }
        }
    })
}

fn cmd_approval_request(
    id: i64,
    thread_id: &str,
    turn_id: &str,
    item_id: &str,
    command: &str,
) -> Value {
    json!({
        "id": id,
        "method": "item/commandExecution/requestApproval",
        "params": {
            "threadId": thread_id,
            "turnId": turn_id,
            "itemId": item_id,
            "command": command
        }
    })
}

fn normalize(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    raw: Value,
) -> Vec<(bool, FencedDriverEvent)> {
    let frame: CodexInboundFrame = serde_json::from_value(raw).unwrap();
    normalize_codex_frame(fence, state, &frame)
}

fn normalize_subagent_events(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    raw: Value,
) -> Vec<SubagentEvent> {
    normalize(fence, state, raw)
        .into_iter()
        .filter_map(|(_, ev)| match ev.event {
            DriverEvent::Subagent { event } => Some(event),
            _ => None,
        })
        .collect()
}

async fn complete_handshake<R, W>(
    reader: &mut BufReader<R>,
    writer: &mut W,
    root_thread_id: &str,
) where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let init = read_json_line(reader).await;
    assert_eq!(init["method"], json!("initialize"));
    write_json_line(
        writer,
        &json!({ "id": init["id"], "result": { "userAgent": "codex-cli/0.177.1" } }),
    )
    .await;

    let initialized = read_json_line(reader).await;
    assert_eq!(initialized["method"], json!("initialized"));

    loop {
        let req = read_json_line(reader).await;
        match req["method"].as_str() {
            Some("thread/start") => {
                write_json_line(
                    writer,
                    &json!({
                        "id": req["id"],
                        "result": { "thread": { "id": root_thread_id, "model": "gpt-5.4" } }
                    }),
                )
                .await;
            }
            Some("skills/list") => {
                write_json_line(writer, &json!({ "id": req["id"], "result": { "data": [] } }))
                    .await;
                break;
            }
            Some("config/read") => {
                write_json_line(writer, &json!({ "id": req["id"], "result": {} })).await;
            }
            other => panic!("unexpected Codex handshake method: {other:?} ({req})"),
        }
    }
}

/// 2. Codex duplex consecutive turns, queued ACK ordering, and duplicate/late lifecycle idempotence.
#[tokio::test]
async fn codex_duplex_queued_turn_reordered_lifecycle_and_consecutive_turn_isolation() {
    let cwd = temp_cwd();
    let ((client_out, client_in), (server_in, server_out)) = duplex_pair();

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        complete_handshake(&mut reader, &mut writer, "thread-codex-seq").await;

        // Turn 1: `turn/started` and `turn/completed` arrive BEFORE the `turn/start` RPC reply.
        let t1 = read_json_line(&mut reader).await;
        assert_eq!(t1["method"], json!("turn/start"));
        for frame in [
            turn_started("thread-codex-seq", "turn-1"),
            json!({
                "method": "item/agentMessage/delta",
                "params": {
                    "threadId": "thread-codex-seq",
                    "turnId": "turn-1",
                    "itemId": "msg-1",
                    "delta": "Turn 1 streamed"
                }
            }),
            turn_completed("thread-codex-seq", "turn-1", "completed", json!([])),
            json!({ "id": t1["id"], "result": { "turn": { "id": "turn-1", "startedAt": null } } }),
            // Duplicate `turn/completed(turn-1)` and late `turn/started(turn-1)`.
            turn_completed("thread-codex-seq", "turn-1", "completed", json!([])),
            turn_started("thread-codex-seq", "turn-1"),
        ] {
            write_json_line(&mut writer, &frame).await;
        }

        let stale_steer = read_json_line(&mut reader).await;
        assert_eq!(stale_steer["method"], json!("turn/steer"));
        assert_eq!(stale_steer["params"]["expectedTurnId"], json!("turn-1"));
        write_json_line(
            &mut writer,
            &json!({
                "id": stale_steer["id"],
                "error": { "code": -32600, "message": "no active turn to steer" }
            }),
        )
        .await;

        // Turn 2: unstreamed fallback completion items land on snapshots lane.
        let t2 = read_json_line(&mut reader).await;
        assert_eq!(t2["method"], json!("turn/start"));
        for frame in [
            json!({ "id": t2["id"], "result": { "turn": { "id": "turn-2", "startedAt": 1795532700 } } }),
            turn_started("thread-codex-seq", "turn-2"),
            turn_completed(
                "thread-codex-seq",
                "turn-2",
                "completed",
                json!([{ "type": "agentMessage", "id": "msg-2", "text": "Fallback reply 2" }]),
            ),
        ] {
            write_json_line(&mut writer, &frame).await;
        }

        wait_server_eof(&mut reader).await;
    });

    let (session, mut channels) = spawn_duplex(&cwd, client_out, client_in).await;
    let fence = session.fence().clone();

    session
        .send_fenced(&fence, start_lead_turn("req-codex-1", "First turn"))
        .await
        .expect("start turn 1");

    let turn1_events = recv_control_until(&mut channels.control, |ev| {
        matches!(&ev.event, DriverEvent::TurnTerminal { turn_id, .. } if turn_id == "turn-1")
    })
    .await;
    let ack1 = turn1_events
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::TurnAcknowledged {
                    client_request_id: Some(req_id),
                    turn_id,
                    queued: true
                } if req_id == "req-codex-1" && turn_id == "turn-1"
            )
        })
        .expect("turn-1 queued TurnAcknowledged missing");
    let started1 = turn1_events
        .iter()
        .position(|ev| matches!(&ev.event, DriverEvent::TurnStarted { turn_id } if turn_id == "turn-1"))
        .expect("turn-1 TurnStarted missing");
    let term1 = turn1_events
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::TurnTerminal {
                    turn_id,
                    outcome: TurnOutcome::Completed
                } if turn_id == "turn-1"
            )
        })
        .expect("turn-1 TurnTerminal missing");
    assert_strictly_increasing(
        &[ack1, started1, term1],
        "turn-1 Ack < Started < Terminal",
        &turn1_events,
    );

    let quiet_after_t1 = drain_quiet(&mut channels.control, Duration::from_millis(80)).await;
    assert!(
        !quiet_after_t1.iter().any(|ev| matches!(
            ev.event,
            DriverEvent::TurnStarted { .. } | DriverEvent::TurnTerminal { .. }
        )),
        "duplicate/late turn-1 lifecycle frames must be dropped: {quiet_after_t1:?}"
    );

    let stale_err = session
        .send_fenced(&fence, steer_lead_turn("req-codex-stale", "turn-1", "Too late"))
        .await
        .unwrap_err();
    assert!(matches!(
        stale_err,
        DriverError::StaleTurn { ref expected, .. } if expected == "turn-1"
    ));

    session
        .send_fenced(&fence, start_lead_turn("req-codex-2", "Second turn"))
        .await
        .expect("start turn 2");

    let turn2_events = recv_control_until(&mut channels.control, |ev| {
        matches!(&ev.event, DriverEvent::TurnTerminal { turn_id, .. } if turn_id == "turn-2")
    })
    .await;
    let ack2 = turn2_events
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::TurnAcknowledged {
                    turn_id,
                    queued: false,
                    ..
                } if turn_id == "turn-2"
            )
        })
        .expect("turn-2 TurnAcknowledged missing");
    let started2 = turn2_events
        .iter()
        .position(|ev| matches!(&ev.event, DriverEvent::TurnStarted { turn_id } if turn_id == "turn-2"))
        .expect("turn-2 TurnStarted missing");
    let term2 = turn2_events
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::TurnTerminal {
                    turn_id,
                    outcome: TurnOutcome::Completed
                } if turn_id == "turn-2"
            )
        })
        .expect("turn-2 TurnTerminal missing");
    assert_strictly_increasing(
        &[ack2, started2, term2],
        "turn-2 Ack < Started < Terminal",
        &turn2_events,
    );

    let snapshots = drain_nonblocking(&mut channels.snapshots);
    assert!(
        snapshots.iter().any(|ev| matches!(
            &ev.event,
            DriverEvent::AssistantSnapshot { turn_id, text, .. }
                if turn_id == "turn-2" && text == "Fallback reply 2"
        )),
        "turn-2 fallback AssistantSnapshot missing on snapshots lane: {snapshots:?}"
    );

    shutdown_duplex(session, server).await;
}

/// 5. Codex duplex child approval, `child_turn_id`, independent child interrupt, idle reuse,
/// and lead full-lineage interrupt ordering.
#[tokio::test]
async fn codex_duplex_child_approval_direct_interrupt_reuse_and_lead_lineage_interrupt() {
    let cwd = temp_cwd();
    let ((client_out, client_in), (server_in, server_out)) = duplex_pair();
    let (interrupt_log_tx, interrupt_log_rx) =
        tokio::sync::oneshot::channel::<Vec<(String, String)>>();
    let (wake_child_t2_tx, wake_child_t2_rx) = tokio::sync::oneshot::channel::<()>();

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        complete_handshake(&mut reader, &mut writer, "thread-lead-x").await;

        let ts = read_json_line(&mut reader).await;
        assert_eq!(ts["method"], json!("turn/start"));
        for frame in [
            json!({ "id": ts["id"], "result": { "turn": { "id": "lead-t1", "startedAt": 1795532800 } } }),
            turn_started("thread-lead-x", "lead-t1"),
            child_thread_started("thread-lead-x", "child-1", "Scout", "explorer"),
            turn_started("child-1", "child-t1"),
            cmd_approval_request(501, "child-1", "child-t1", "cmd-c1", "cargo check"),
        ] {
            write_json_line(&mut writer, &frame).await;
        }

        let appr_reply = read_json_line(&mut reader).await;
        assert_eq!(appr_reply["id"], json!(501));
        assert_eq!(appr_reply["result"]["decision"], json!("accept"));

        let mut interrupt_order = Vec::new();

        // Direct child interrupt (must NOT interrupt lead-t1).
        let child_intr = read_json_line(&mut reader).await;
        assert_eq!(child_intr["method"], json!("turn/interrupt"));
        interrupt_order.push((
            child_intr["params"]["threadId"].as_str().unwrap().to_owned(),
            child_intr["params"]["turnId"].as_str().unwrap().to_owned(),
        ));
        write_json_line(&mut writer, &json!({ "id": child_intr["id"], "result": {} })).await;
        write_json_line(
            &mut writer,
            &turn_completed("child-1", "child-t1", "interrupted", json!([])),
        )
        .await;

        let _ = wake_child_t2_rx.await;
        write_json_line(&mut writer, &turn_started("child-1", "child-t2")).await;

        // Lead interrupt cascades to active child-1/child-t2 BEFORE thread-lead-x/lead-t1.
        for _ in 0..2 {
            let intr = read_json_line(&mut reader).await;
            assert_eq!(intr["method"], json!("turn/interrupt"));
            let tid = intr["params"]["threadId"].as_str().unwrap().to_owned();
            let turn = intr["params"]["turnId"].as_str().unwrap().to_owned();
            interrupt_order.push((tid.clone(), turn.clone()));
            write_json_line(&mut writer, &json!({ "id": intr["id"], "result": {} })).await;
            write_json_line(
                &mut writer,
                &turn_completed(&tid, &turn, "interrupted", json!([])),
            )
            .await;
        }
        let _ = interrupt_log_tx.send(interrupt_order);
        wait_server_eof(&mut reader).await;
    });

    let (session, mut channels) = spawn_duplex(&cwd, client_out, client_in).await;
    let fence = session.fence().clone();
    let child_scope = ThreadScope::Child {
        child_id: "child-1".into(),
        native_thread_id: Some("child-1".into()),
    };

    session
        .send_fenced(&fence, start_lead_turn("req-lead-1", "Delegate to scout"))
        .await
        .expect("start lead turn");

    let boot_evs = recv_control_until(&mut channels.control, |ev| {
        matches!(
            &ev.event,
            DriverEvent::ApprovalRequested { payload }
                if payload.native_request_id == NativeRequestId::Int { value: 501 }
        )
    })
    .await;
    assert!(boot_evs.iter().any(|ev| {
        ev.thread_scope == child_scope
            && matches!(
                &ev.event,
                DriverEvent::ApprovalRequested { payload }
                    if payload.child_id.as_deref() == Some("child-1")
                        && payload.turn_id.as_deref() == Some("child-t1")
            )
    }));
    assert_eq!(
        session.child_turn_id(&child_scope).await.unwrap().as_deref(),
        Some("child-t1")
    );

    session
        .send_fenced(
            &fence,
            resolve_approval(
                NativeRequestId::Int { value: 501 },
                "accept",
                ApprovalChoice::AllowOnce,
            ),
        )
        .await
        .expect("resolve child approval");
    let dup_err = session
        .send_fenced(
            &fence,
            resolve_approval(
                NativeRequestId::Int { value: 501 },
                "accept",
                ApprovalChoice::AllowOnce,
            ),
        )
        .await
        .unwrap_err();
    assert!(matches!(dup_err, DriverError::ApprovalRejected(_)));

    session
        .send_fenced(
            &fence,
            interrupt_turn("corr-child", Some("child-t1".into()), child_scope.clone(), Vec::new()),
        )
        .await
        .expect("interrupt child turn");
    let child_intr_evs = recv_control_until(&mut channels.control, |ev| {
        matches!(
            &ev.event,
            DriverEvent::InterruptSettled { correlation_id, .. } if correlation_id == "corr-child"
        )
    })
    .await;
    let child_term_pos = child_intr_evs
        .iter()
        .position(|ev| {
            ev.thread_scope == child_scope
                && matches!(
                    &ev.event,
                    DriverEvent::TurnTerminal {
                        turn_id,
                        outcome: TurnOutcome::Interrupted
                    } if turn_id == "child-t1"
                )
        })
        .expect("child TurnTerminal missing");
    let child_idle_pos = pos_event(
        &child_intr_evs,
        |ev| is_subagent_state(ev, "child-1", SubagentLifecycleState::Idle),
        "child-1 Idle update",
    );
    let child_settled_pos = child_intr_evs
        .iter()
        .position(|ev| {
            matches!(
                &ev.event,
                DriverEvent::InterruptSettled {
                    correlation_id,
                    outcome: TurnOutcome::Interrupted,
                    ..
                } if correlation_id == "corr-child"
            )
        })
        .unwrap();
    assert!(child_term_pos < child_idle_pos && child_term_pos < child_settled_pos);
    assert_eq!(
        session.child_turn_id(&child_scope).await.unwrap(),
        None,
        "idle child thread must report no active turn"
    );

    let _ = wake_child_t2_tx.send(());
    let wake_evs = recv_control_until(&mut channels.control, |ev| {
        ev.thread_scope == child_scope
            && matches!(&ev.event, DriverEvent::TurnStarted { turn_id } if turn_id == "child-t2")
    })
    .await;
    assert!(wake_evs
        .iter()
        .any(|ev| is_subagent_state(ev, "child-1", SubagentLifecycleState::Running)));
    assert_eq!(
        session.child_turn_id(&child_scope).await.unwrap().as_deref(),
        Some("child-t2")
    );

    session
        .send_fenced(
            &fence,
            interrupt_turn(
                "corr-lead",
                Some("lead-t1".into()),
                ThreadScope::Lead,
                vec!["child-1".into()],
            ),
        )
        .await
        .expect("interrupt lead lineage");
    let lead_intr_evs = recv_control_until(&mut channels.control, |ev| {
        matches!(
            &ev.event,
            DriverEvent::InterruptSettled { correlation_id, .. } if correlation_id == "corr-lead"
        )
    })
    .await;
    assert!(lead_intr_evs.iter().any(|ev| {
        ev.thread_scope == ThreadScope::Lead
            && matches!(
                &ev.event,
                DriverEvent::TurnTerminal {
                    turn_id,
                    outcome: TurnOutcome::Interrupted
                } if turn_id == "lead-t1"
            )
    }));
    assert_eq!(session.child_turn_id(&child_scope).await.unwrap(), None);

    let interrupt_order = tokio::time::timeout(Duration::from_secs(2), interrupt_log_rx)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        interrupt_order,
        vec![
            ("child-1".to_owned(), "child-t1".to_owned()),
            ("child-1".to_owned(), "child-t2".to_owned()),
            ("thread-lead-x".to_owned(), "lead-t1".to_owned()),
        ]
    );

    shutdown_duplex(session, server).await;
}

/// 7A. Codex v2: multi-cycle idle reuse, duplicate completed/interrupted idempotence,
/// and deepest-first recursive retirement of nested grandchild -> child.
#[test]
fn codex_subagent_v2_idle_reuse_and_deepest_first_recursive_retirement() {
    let f = test_fence("codex-sub-tree");
    let mut state = CodexNormalizerState {
        root_thread_id: Some("codex-sub-tree".into()),
        ..Default::default()
    };

    assert_eq!(
        normalize_subagent_events(
            &f,
            &mut state,
            subagent_activity(
                "codex-sub-tree",
                "lead-t1",
                "act-1",
                "started",
                "child-a",
                "/root/alpha",
            ),
        )
        .len(),
        1
    );
    normalize_subagent_events(&f, &mut state, turn_started("child-a", "c-turn-1"));
    let idle1 = normalize_subagent_events(
        &f,
        &mut state,
        turn_completed("child-a", "c-turn-1", "completed", json!([])),
    );
    assert!(matches!(
        idle1.as_slice(),
        [SubagentEvent::Updated {
            child_id,
            lifecycle_state: Some(SubagentLifecycleState::Idle),
            ..
        }] if child_id == "child-a"
    ));
    assert!(
        normalize_subagent_events(
            &f,
            &mut state,
            subagent_activity(
                "codex-sub-tree",
                "lead-t1",
                "act-2",
                "completed",
                "child-a",
                "/root/alpha",
            ),
        )
        .is_empty(),
        "duplicate completed after Idle must not emit a second Idle update"
    );

    let wake = normalize_subagent_events(
        &f,
        &mut state,
        subagent_activity(
            "codex-sub-tree",
            "lead-t1",
            "act-3",
            "interacted",
            "child-a",
            "/root/alpha",
        ),
    );
    assert!(matches!(
        wake.as_slice(),
        [SubagentEvent::Updated {
            child_id,
            lifecycle_state: Some(SubagentLifecycleState::Running),
            ..
        }] if child_id == "child-a"
    ));
    let grand_spawn = normalize_subagent_events(
        &f,
        &mut state,
        subagent_activity(
            "child-a",
            "lead-t1",
            "act-4",
            "started",
            "grandchild-a1",
            "/root/alpha/leaf",
        ),
    );
    assert!(matches!(
        grand_spawn.as_slice(),
        [SubagentEvent::Spawned {
            child_id,
            parent_child_id: Some(parent),
            ..
        }] if child_id == "grandchild-a1" && parent == "child-a"
    ));

    let retired = normalize_subagent_events(
        &f,
        &mut state,
        subagent_activity(
            "codex-sub-tree",
            "lead-t1",
            "act-5",
            "interrupted",
            "child-a",
            "/root/alpha",
        ),
    );
    let retired_ids: Vec<&str> = retired
        .iter()
        .map(|ev| match ev {
            SubagentEvent::Completed { child_id, .. } => child_id.as_str(),
            other => panic!("expected Completed, got {other:?}"),
        })
        .collect();
    assert_eq!(
        retired_ids,
        vec!["grandchild-a1", "child-a"],
        "recursive retirement must emit deepest descendant first"
    );
    assert!(normalize_subagent_events(
        &f,
        &mut state,
        subagent_activity(
            "codex-sub-tree",
            "lead-t1",
            "act-6",
            "interrupted",
            "child-a",
            "/root/alpha",
        ),
    )
    .is_empty());
    assert!(!state.is_known_lineage_thread("child-a"));
    assert!(!state.is_known_lineage_thread("grandchild-a1"));
}

/// 8B. Codex late delta and lifecycle frames for a settled turn never reactivate or clobber a newer turn.
#[test]
fn codex_late_output_for_settled_turn_does_not_clobber_active_turn() {
    let f = test_fence("codex-late-1");
    let mut state = CodexNormalizerState {
        root_thread_id: Some("codex-late-1".into()),
        ..Default::default()
    };
    normalize(&f, &mut state, turn_started("codex-late-1", "t1"));
    normalize(
        &f,
        &mut state,
        turn_completed("codex-late-1", "t1", "completed", json!([])),
    );
    normalize(&f, &mut state, turn_started("codex-late-1", "t2"));

    let late_delta = normalize(
        &f,
        &mut state,
        json!({
            "method": "item/agentMessage/delta",
            "params": { "threadId": "codex-late-1", "turnId": "t1", "delta": "late chunk" }
        }),
    );
    assert!(late_delta.iter().all(|(_, e)| matches!(
        &e.event,
        DriverEvent::AssistantDelta { turn_id, .. } if turn_id == "t1"
    )));
    assert!(normalize(&f, &mut state, turn_started("codex-late-1", "t1")).is_empty());
    assert!(normalize(
        &f,
        &mut state,
        turn_completed("codex-late-1", "t1", "completed", json!([])),
    )
    .is_empty());
    assert_eq!(
        state
            .active_turn_by_thread
            .get("codex-late-1")
            .map(String::as_str),
        Some("t2")
    );
}

/// 10. Regressions for #2 and #3 (`codex/wire.rs`):
/// Collab retirement idempotence, idle dedup across `turn/completed` + repeated `wait(completed)`,
/// post-idle reuse, and scoped `ApprovalResolvedExternally` ordering on `turn/completed` and prune.
#[test]
fn codex_subagent_collab_idempotence_idle_reuse_and_approval_revocation_on_turn_and_prune() {
    let f = test_fence("codex-reg-root");
    let mut state = CodexNormalizerState {
        root_thread_id: Some("codex-reg-root".into()),
        ..Default::default()
    };

    normalize(&f, &mut state, turn_started("codex-reg-root", "lead-t1"));
    normalize(
        &f,
        &mut state,
        cmd_approval_request(701, "codex-reg-root", "lead-t1", "cmd-lead", "cargo test"),
    );

    normalize(
        &f,
        &mut state,
        subagent_activity(
            "codex-reg-root",
            "lead-t1",
            "act-a-start",
            "started",
            "child-a",
            "/root/a",
        ),
    );
    normalize(
        &f,
        &mut state,
        subagent_activity(
            "child-a",
            "ca-1",
            "act-ga-start",
            "started",
            "grandchild-a1",
            "/root/a/leaf",
        ),
    );
    normalize(
        &f,
        &mut state,
        cmd_approval_request(702, "child-a", "ca-1", "cmd-ca", "echo a"),
    );
    normalize(
        &f,
        &mut state,
        cmd_approval_request(703, "grandchild-a1", "ga-1", "cmd-ga", "echo ga"),
    );

    // Close child-a via subAgentActivity(interrupted) -> revokes 702 & 703 BEFORE Completed, keeps 701.
    let pruned_evs = normalize(
        &f,
        &mut state,
        subagent_activity(
            "codex-reg-root",
            "lead-t1",
            "act-a-stop",
            "interrupted",
            "child-a",
            "/root/a",
        ),
    );
    let req_701 = NativeRequestId::Int { value: 701 };
    let req_702 = NativeRequestId::Int { value: 702 };
    let req_703 = NativeRequestId::Int { value: 703 };
    let req_704 = NativeRequestId::Int { value: 704 };
    let closed_702 = pos_wire(
        &pruned_evs,
        |(c, ev)| {
            *c && matches!(&ev.thread_scope, ThreadScope::Child { child_id, .. } if child_id == "child-a")
                && is_approval_revoked(ev, &req_702)
        },
        "child-a approval 702 revoked on prune",
    );
    let closed_703 = pos_wire(
        &pruned_evs,
        |(c, ev)| {
            *c && matches!(&ev.thread_scope, ThreadScope::Child { child_id, .. } if child_id == "grandchild-a1")
                && is_approval_revoked(ev, &req_703)
        },
        "grandchild-a1 approval 703 revoked on prune",
    );
    let comp_ga = pos_wire(
        &pruned_evs,
        |(_, ev)| is_subagent_completed(ev, "grandchild-a1"),
        "grandchild-a1 Completed",
    );
    let comp_a = pos_wire(
        &pruned_evs,
        |(_, ev)| is_subagent_completed(ev, "child-a"),
        "child-a Completed",
    );
    assert!(closed_702 < comp_ga && closed_703 < comp_ga && comp_ga < comp_a);
    assert!(
        !pruned_evs.iter().any(|(_, ev)| is_approval_revoked(ev, &req_701)),
        "pruning child-a must never emit ApprovalResolvedExternally for lead approval 701"
    );

    let dup_close = normalize(
        &f,
        &mut state,
        collab_completed(
            "codex-reg-root",
            "lead-t1",
            "call-close-a",
            "closeAgent",
            &["child-a"],
            json!({ "child-a": { "status": "shutdown", "message": "Duplicate close text" } }),
        ),
    );
    assert!(
        dup_close.is_empty(),
        "closeAgent after subAgentActivity(interrupted) must be idempotent: {dup_close:?}"
    );
    let late_wait = normalize(
        &f,
        &mut state,
        collab_completed(
            "codex-reg-root",
            "lead-t1",
            "call-late-wait-a",
            "wait",
            &["child-a"],
            json!({ "child-a": { "status": "completed", "message": "Stale wait text" } }),
        ),
    );
    assert!(
        late_wait.is_empty(),
        "late wait(completed) for retired child-a must emit nothing: {late_wait:?}"
    );

    // --- B. Idle dedup across turn/completed + repeated wait(completed) + post-idle reuse ---
    normalize(
        &f,
        &mut state,
        child_thread_started("codex-reg-root", "child-b", "Beta", "reviewer"),
    );
    normalize(&f, &mut state, turn_started("child-b", "cb-1"));
    let cb1_done = normalize(
        &f,
        &mut state,
        turn_completed("child-b", "cb-1", "completed", json!([])),
    );
    assert_eq!(
        cb1_done
            .iter()
            .filter(|(_, ev)| matches!(
                &ev.event,
                DriverEvent::Subagent {
                    event: SubagentEvent::Updated {
                        child_id,
                        lifecycle_state: Some(SubagentLifecycleState::Idle),
                        ..
                    }
                } if child_id == "child-b"
            ))
            .count(),
        1
    );

    let wait_b1 = normalize(
        &f,
        &mut state,
        collab_completed(
            "codex-reg-root",
            "lead-t1",
            "call-wait-b1",
            "wait",
            &["child-b"],
            json!({ "child-b": { "status": "completed", "message": "Summary B1" } }),
        ),
    );
    assert_eq!(
        wait_b1
            .iter()
            .filter(|(_, ev)| matches!(
                &ev.event,
                DriverEvent::AssistantSnapshot { text, .. } if text == "Summary B1"
            ))
            .count(),
        1
    );
    assert!(
        !wait_b1.iter().any(|(_, ev)| matches!(
            ev.event,
            DriverEvent::Subagent {
                event: SubagentEvent::Updated {
                    lifecycle_state: Some(SubagentLifecycleState::Idle),
                    ..
                }
            }
        )),
        "wait(completed) on already-idle child-b must not emit duplicate Idle"
    );

    let wait_b1_dup = normalize(
        &f,
        &mut state,
        collab_completed(
            "codex-reg-root",
            "lead-t1",
            "call-wait-b1-dup",
            "wait",
            &["child-b"],
            json!({ "child-b": { "status": "completed", "message": "Summary B1" } }),
        ),
    );
    assert!(
        wait_b1_dup.is_empty(),
        "repeated wait(completed) must not duplicate snapshot or Idle: {wait_b1_dup:?}"
    );

    let wake_b2 = normalize(
        &f,
        &mut state,
        json!({
            "method": "item/started",
            "params": {
                "threadId": "codex-reg-root",
                "turnId": "lead-t1",
                "item": {
                    "type": "collabAgentToolCall",
                    "id": "call-send-b2",
                    "tool": "sendInput",
                    "status": "inProgress",
                    "senderThreadId": "codex-reg-root",
                    "receiverThreadIds": ["child-b"]
                }
            }
        }),
    );
    assert!(wake_b2.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                lifecycle_state: Some(SubagentLifecycleState::Running),
                ..
            }
        } if child_id == "child-b"
    )));
    normalize(&f, &mut state, turn_started("child-b", "cb-2"));
    normalize(
        &f,
        &mut state,
        cmd_approval_request(704, "child-b", "cb-2", "cmd-cb2", "echo b2"),
    );

    // --- C. Lead turn/completed emits ApprovalResolvedExternally(701) before TurnTerminal, keeping 704 ---
    let lead_done = normalize(
        &f,
        &mut state,
        turn_completed("codex-reg-root", "lead-t1", "completed", json!([])),
    );
    let closed_701 = pos_wire(
        &lead_done,
        |(c, ev)| *c && ev.thread_scope == ThreadScope::Lead && is_approval_revoked(ev, &req_701),
        "lead turn/completed ApprovalResolvedExternally(701)",
    );
    let term_lead = pos_wire(
        &lead_done,
        |(_, ev)| matches!(&ev.event, DriverEvent::TurnTerminal { turn_id, .. } if turn_id == "lead-t1"),
        "lead TurnTerminal",
    );
    assert_strictly_increasing(
        &[closed_701, term_lead],
        "lead ApprovalResolvedExternally(701) < TurnTerminal",
        &lead_done,
    );
    assert!(
        !lead_done.iter().any(|(_, ev)| is_approval_revoked(ev, &req_704)),
        "lead turn/completed must not revoke child-b approval 704"
    );

    let cb2_done = normalize(
        &f,
        &mut state,
        turn_completed("child-b", "cb-2", "completed", json!([])),
    );
    let closed_704 = pos_wire(
        &cb2_done,
        |(c, ev)| {
            *c && matches!(&ev.thread_scope, ThreadScope::Child { child_id, .. } if child_id == "child-b")
                && is_approval_revoked(ev, &req_704)
        },
        "child turn/completed ApprovalResolvedExternally(704)",
    );
    let term_cb2 = pos_wire(
        &cb2_done,
        |(_, ev)| matches!(&ev.event, DriverEvent::TurnTerminal { turn_id, .. } if turn_id == "cb-2"),
        "child cb-2 TurnTerminal",
    );
    assert_strictly_increasing(
        &[closed_704, term_cb2],
        "child ApprovalResolvedExternally(704) < TurnTerminal",
        &cb2_done,
    );

    let wait_b2 = normalize(
        &f,
        &mut state,
        collab_completed(
            "codex-reg-root",
            "lead-t1",
            "call-wait-b2",
            "wait",
            &["child-b"],
            json!({ "child-b": { "status": "completed", "message": "Summary B2" } }),
        ),
    );
    assert_eq!(
        wait_b2
            .iter()
            .filter(|(_, ev)| matches!(
                &ev.event,
                DriverEvent::AssistantSnapshot { text, .. } if text == "Summary B2"
            ))
            .count(),
        1,
        "reused round 2 must still deliver its fresh fallback summary once"
    );
}
