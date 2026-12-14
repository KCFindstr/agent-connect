//! Playback regression tests derived from live `agy 1.5.27`, `codex 0.167`, and `claude`
//! wire traces:
//! - Interleaved text -> tool -> text ordering across all 3 CLIs
//! - Codex `itemsView: "summary"` NOT wiping earlier `phase: "commentary"` text
//! - Claude per-block `assistant` NOT clearing `stream_item_ids` prematurely + Bash `output_summary`
//! - Live subagent lifecycle for Agy (`invoke_subagent`), Codex (`subAgentActivity`), and Claude
//! - Claude built-in skill & `terminal_slash_commands` (`/doctor` `PtyOnly`) deduplication

use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use acr_core::commands::CommandExecClass;
use acr_core::domain::{ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, TrustProfile};
use acr_core::runtime::{SessionFence, ThreadScope};
use acr_drivers::acp::wire::{
    drain_active_subagent_events, is_acp_subagent_tool, normalize_acp_frame, AcpInboundFrame,
    AcpNormalizerState,
};
use acr_drivers::acp::{AcpVendor, GenericAcpDriver};
use acr_drivers::claude::wire::{
    normalize_claude_frame, parse_claude_command_rows, ClaudeInboundFrame, ClaudeNormalizerState,
};
use acr_drivers::codex::wire::{normalize_codex_frame, CodexInboundFrame, CodexNormalizerState};
use acr_drivers::protocol::{
    DriverEvent, DriverLaunchRequest, DriverRequest, EventOrigin, SubagentEvent, TurnOutcome,
};
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

fn fence(harness_session_id: &str) -> SessionFence {
    SessionFence {
        connection_id: "conn-playback".into(),
        seat_id: "seat-playback".into(),
        daemon_epoch: 1,
        conn_gen: 1,
        harness_session_id: Some(harness_session_id.into()),
    }
}

#[test]
fn agy_live_interleaved_turn_preserves_text_tool_text_order() {
    let mut state = AcpNormalizerState {
        bound_session_id: Some("agy-sess-1".into()),
        active_turn_id: Some("turn-1".into()),
        is_antigravity: true,
        ..Default::default()
    };
    let f = fence("agy-sess-1");

    let frames = vec![
        json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "agy-sess-1",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "I am about to inspect hello.txt."}
                }
            }
        }),
        json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "agy-sess-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call_read_1",
                    "name": "read_file",
                    "args": {"Path": "hello.txt"},
                    "status": "in_progress",
                    "kind": "read",
                    "title": "Read hello.txt",
                    "rawInput": {"Path": "hello.txt"}
                }
            }
        }),
        json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "agy-sess-1",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call_read_1",
                    "name": "read_file",
                    "args": {"Path": "hello.txt"},
                    "status": "completed",
                    "kind": "read",
                    "title": "Read hello.txt",
                    "rawOutput": "ACR_HELLO_WORLD_42"
                }
            }
        }),
        json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "agy-sess-1",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "The file contains ACR_HELLO_WORLD_42."}
                }
            }
        }),
    ];

    let mut labels = Vec::new();
    for raw in frames {
        let frame: AcpInboundFrame = serde_json::from_value(raw).unwrap();
        for (_, ev) in normalize_acp_frame(&f, &mut state, &frame).events {
            match ev.event {
                DriverEvent::AssistantDelta { text_delta, .. } => {
                    labels.push(format!("delta:{text_delta}"));
                }
                DriverEvent::ToolStarted { tool_name, .. } => {
                    labels.push(format!("tool_start:{tool_name}"));
                }
                DriverEvent::ToolCompleted {
                    succeeded: true,
                    output_summary,
                    ..
                } => {
                    labels.push(format!("tool_done:{}", output_summary.unwrap_or_default()));
                }
                _ => {}
            }
        }
    }

    assert_eq!(
        labels,
        vec![
            "delta:I am about to inspect hello.txt.",
            "tool_start:Read hello.txt",
            "tool_done:\"ACR_HELLO_WORLD_42\"",
            "delta:The file contains ACR_HELLO_WORLD_42.",
        ]
    );
}

#[test]
fn acp_identifies_launches_without_matching_tool_arguments_or_status_titles() {
    for (title, launches) in [
        ("Run invoke_subagent", true),
        ("Agent: Scout", true),
        ("spawn_agent", true),
        ("Subagent", true),
        ("Run wait_for_subagents", false),
        ("File src/SubagentsTab.tsx", false),
        ("Run rg spawn_agent", false),
    ] {
        let detected = is_acp_subagent_tool(None, Some(title), None, None);
        assert_eq!(detected, launches, "{title}");
    }
    assert!(!is_acp_subagent_tool(
        Some("agent_status"),
        Some("Subagent status"),
        Some("other"),
        None,
    ));
    assert!(is_acp_subagent_tool(
        None,
        None,
        Some("other"),
        Some(&json!({"Role": "Scout", "TypeName": "research"})),
    ));
}

#[test]
fn agy_live_subagent_stays_alive_past_launch_ack_without_orphan_tool_card_and_skips_replay() {
    let mut state = AcpNormalizerState {
        bound_session_id: Some("agy-sub-1".into()),
        active_turn_id: Some("turn-sub-1".into()),
        is_antigravity: true,
        ..Default::default()
    };
    let f = fence("agy-sub-1");

    // 1. Live `agy 1.5.27` `invoke_subagent` tool_call.
    let spawn_frame: AcpInboundFrame = serde_json::from_value(json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "agy-sub-1",
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "call_12094582542573895882",
                "name": "invoke_subagent",
                "args": {
                    "Model": "flash_lite",
                    "Prompt": "Read hello.txt and return its exact contents.",
                    "Role": "File Reader",
                    "TypeName": "research"
                },
                "status": "in_progress",
                "kind": "other",
                "title": "Run invoke_subagent",
                "rawInput": {
                    "Model": "flash_lite",
                    "Prompt": "Read hello.txt and return its exact contents.",
                    "Role": "File Reader",
                    "TypeName": "research"
                }
            }
        }
    }))
    .unwrap();
    let spawn_out = normalize_acp_frame(&f, &mut state, &spawn_frame);
    assert_eq!(spawn_out.events.len(), 2);
    assert!(spawn_out.events[0].0, "Subagent Spawned must be on control lane");
    assert!(matches!(
        &spawn_out.events[0].1.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Spawned {
                child_id,
                nickname,
                role_label,
                ..
            }
        } if child_id == "call_12094582542573895882"
            && nickname == "File Reader"
            && role_label == "research"
    ));
    assert!(spawn_out.events[1].0, "Subagent ChildPrompt must be on control lane");
    assert!(matches!(
        &spawn_out.events[1].1.event,
        DriverEvent::ChildPrompt {
            child_id,
            item_id: Some(item_id),
            text,
            ..
        } if child_id == "call_12094582542573895882"
            && item_id == "step-0"
            && text == "Read hello.txt and return its exact contents."
    ));
    assert!(state.active_subagents.contains_key("call_12094582542573895882"));

    // 2. 64ms later: `agy` marks `invoke_subagent` `tool_call_update` as `completed` (launch ack).
    let ack_frame: AcpInboundFrame = serde_json::from_value(json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "agy-sub-1",
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_12094582542573895882",
                "name": "invoke_subagent",
                "status": "completed",
                "kind": "other",
                "title": "Run invoke_subagent",
                "rawInput": {
                    "Model": "flash_lite",
                    "Role": "File Reader",
                    "TypeName": "research"
                }
            }
        }
    }))
    .unwrap();
    let ack_out = normalize_acp_frame(&f, &mut state, &ack_frame);
    // Must NEVER emit an orphaned ToolCompleted card or prematurely Complete the subagent!
    assert!(
        !ack_out
            .events
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::ToolCompleted { .. })),
        "invoke_subagent tool_call_update must not leak orphan ToolCompleted card"
    );
    assert!(
        !ack_out.events.iter().any(|(_, ev)| matches!(
            ev.event,
            DriverEvent::Subagent {
                event: SubagentEvent::Completed { .. }
            }
        )),
        "invoke_subagent launch ack must keep subagent alive until lead turn completes"
    );
    assert!(ack_out.events.iter().any(|(is_ctrl, ev)| {
        *is_ctrl
            && matches!(
                &ev.event,
                DriverEvent::Subagent {
                    event: SubagentEvent::Updated {
                        child_id,
                        status_label,
                        ..
                    }
                } if child_id == "call_12094582542573895882" && status_label == "Running"
            )
    }));
    assert!(state.active_subagents.contains_key("call_12094582542573895882"));

    // Synthetic follow-ups: a wait tool and a file title mentioning subagents are
    // ordinary lead calls. Neither should create a second child before turn end.
    for (id, name, title) in [
        ("wait", "wait_for_subagents", "Run wait_for_subagents"),
        ("read", "read_file", "File src/SubagentsTab.tsx"),
    ] {
        let tool: AcpInboundFrame = serde_json::from_value(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "agy-sub-1",
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": id,
                    "name": name,
                    "title": title,
                    "kind": "other",
                    "status": "in_progress"
                }
            }
        }))
        .unwrap();
        let result = normalize_acp_frame(&f, &mut state, &tool);
        assert_eq!(
            state.active_subagents.len(),
            1,
            "{name} spawned a phantom child"
        );
        assert!(matches!(
            &result.events[0].1.event,
            DriverEvent::ToolStarted { tool_call_id, child_id: None, .. } if tool_call_id == id
        ));
    }

    // 3. Lead turn ends -> reusable launched Antigravity async subagent transitions to Idle
    // (sleeping standby) instead of being prematurely retired, and wakes back to Running on send_message.
    let drained = drain_active_subagent_events(
        &f,
        &mut state,
        EventOrigin::LiveTurn,
        &TurnOutcome::Completed,
        Utc::now(),
    );
    assert_eq!(drained.len(), 1);
    assert!(drained[0].0);
    assert!(matches!(
        &drained[0].1.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                status_label,
                lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                ..
            }
        } if child_id == "call_12094582542573895882" && status_label == "Idle"
    ));
    assert!(state.active_subagents.contains_key("call_12094582542573895882"));
    assert!(state.active_subagents["call_12094582542573895882"].is_idle);

    // Subsequent unrelated lead turn end must not spam duplicate Idle updates.
    let drained_again = drain_active_subagent_events(
        &f,
        &mut state,
        EventOrigin::LiveTurn,
        &TurnOutcome::Completed,
        Utc::now(),
    );
    assert!(drained_again.is_empty());

    // 4. HistoryReplay must SKIP subagent spawning.
    state.active_subagents.clear();
    state.quarantining_load_replay = true;
    let replay_out = normalize_acp_frame(&f, &mut state, &spawn_frame);
    assert!(
        !replay_out
            .events
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::Subagent { .. })),
        "HistoryReplay must not spawn live subagents"
    );
    assert!(state.active_subagents.is_empty());
}

#[test]
fn agy_confirmed_stops_retire_only_the_requested_async_children() {
    let mut state = AcpNormalizerState {
        bound_session_id: Some("agy-stop".into()),
        active_turn_id: Some("turn".into()),
        is_antigravity: true,
        ..Default::default()
    };
    let f = fence("agy-stop");
    let send = |state: &mut AcpNormalizerState, update: Value| {
        let frame = serde_json::from_value(json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": "agy-stop", "update": update}
        }))
        .unwrap();
        normalize_acp_frame(&f, state, &frame).events
    };
    let launch = |state: &mut AcpNormalizerState, id: &str, output: Value| {
        send(
            state,
            json!({
                "sessionUpdate": "tool_call", "toolCallId": id,
                "name": "invoke_subagent", "status": "in_progress"
            }),
        );
        send(
            state,
            json!({
                "sessionUpdate": "tool_call_update", "toolCallId": id,
                "status": "completed", "rawOutput": output
            }),
        );
    };
    let manage = |id: &str, action: &str| {
        json!({
            "sessionUpdate": "tool_call", "toolCallId": id, "name": "manage_subagents",
            "status": "in_progress", "args": {"Action": action, "ConversationIds": ["conv-b"]}
        })
    };
    let result = |id: &str, status: &str| {
        json!({
            "sessionUpdate": "tool_call_update", "toolCallId": id, "status": status,
            "content": [{"content":{"text":"Successfully killed 1 subagent(s) and their descendants."}}]
        })
    };
    launch(&mut state, "a", json!({"conversationId":"conv-a"}));
    launch(&mut state, "b", json!("conversationId: \"conv-b\""));
    send(&mut state, manage("list", "list"));
    assert!(state.pending_subagent_stops.is_empty());
    let mut unknown = manage("unknown", "kill");
    unknown["args"]["ConversationIds"] = json!(["missing"]);
    send(&mut state, unknown);
    send(&mut state, result("unknown", "completed"));
    send(&mut state, manage("partial", "kill_all"));
    send(&mut state, result("partial", "completed"));
    state.quarantining_load_replay = true;
    send(&mut state, manage("old", "kill"));
    state.quarantining_load_replay = false;
    send(&mut state, result("old", "completed"));
    send(&mut state, manage("failed", "kill"));
    send(&mut state, result("failed", "failed"));
    assert!(state.pending_subagent_stops.is_empty());
    send(&mut state, manage("stop", "kill"));
    assert_eq!(state.active_subagents.len(), 2);
    let events = send(&mut state, result("stop", "completed"));
    assert!(events.iter().any(|(control, e)| *control && matches!(
        &e.event,
        DriverEvent::Subagent { event: SubagentEvent::Completed { child_id, .. } } if child_id == "b"
    )));
    assert!(events
        .iter()
        .any(|(_, e)| matches!(e.event, DriverEvent::ToolCompleted { .. })));
    assert_eq!(state.active_subagents.len(), 1);
    assert!(state.active_subagents.contains_key("a"));

    send(&mut state, manage("all", "kill_all"));
    launch(&mut state, "later", Value::Null);
    send(&mut state, result("all", "completed"));
    assert_eq!(state.active_subagents.len(), 1);
    assert!(state.active_subagents.contains_key("later"));
    send(&mut state, manage("pending", "kill_all"));
    let remaining = drain_active_subagent_events(
        &f,
        &mut state,
        EventOrigin::LiveTurn,
        &TurnOutcome::Completed,
        Utc::now(),
    );
    assert_eq!(remaining.len(), 1);
    assert!(matches!(
        &remaining[0].1.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                ..
            }
        } if child_id == "later"
    ));
    assert!(state.pending_subagent_stops.is_empty());
    // Explicit kill_all on a later turn retires the idle child cleanly.
    send(&mut state, manage("kill-idle", "kill_all"));
    let killed = send(&mut state, result("kill-idle", "completed"));
    assert!(killed.iter().any(|(control, ev)| *control && matches!(
        &ev.event,
        DriverEvent::Subagent { event: SubagentEvent::Completed { child_id, .. } } if child_id == "later"
    )));
    assert!(state.active_subagents.is_empty());
}

#[tokio::test]
async fn agy_duplex_subagent_completes_on_end_turn_before_turn_terminal() {
    let (client_in, mut server_out) = tokio::io::duplex(64 * 1024);
    let (mut server_in, client_out) = tokio::io::duplex(64 * 1024);

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(&mut server_in).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            let frame: Value = serde_json::from_str(&line).unwrap();
            let Some(method) = frame.get("method").and_then(Value::as_str) else {
                continue;
            };
            let Some(id) = frame.get("id").cloned() else {
                continue;
            };
            match method {
                "initialize" => {
                    let reply = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": 1,
                            "agentInfo": {"name": "Antigravity ACP Server", "version": "1.5.27"},
                            "agentCapabilities": {"loadSession": true, "sessionCapabilities": {"resume": {}}}
                        }
                    });
                    server_out
                        .write_all(format!("{reply}\n").as_bytes())
                        .await
                        .unwrap();
                }
                "session/new" => {
                    let reply = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "sessionId": "agy-duplex-sub",
                            "configOptions": []
                        }
                    });
                    server_out
                        .write_all(format!("{reply}\n").as_bytes())
                        .await
                        .unwrap();
                }
                "session/prompt" => {
                    for note in [
                        json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": "agy-duplex-sub",
                                "update": {
                                    "sessionUpdate": "tool_call",
                                    "toolCallId": "call_sub_duplex",
                                    "name": "invoke_subagent",
                                    "status": "in_progress",
                                    "kind": "other",
                                    "title": "Run invoke_subagent",
                                    "rawInput": {"Role": "File Reader", "TypeName": "research"}
                                }
                            }
                        }),
                        json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": "agy-duplex-sub",
                                "update": {
                                    "sessionUpdate": "tool_call_update",
                                    "toolCallId": "call_sub_duplex",
                                    "name": "invoke_subagent",
                                    "status": "completed",
                                    "kind": "other",
                                    "title": "Run invoke_subagent"
                                }
                            }
                        }),
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {"stopReason": "end_turn"}
                        }),
                    ] {
                        server_out
                            .write_all(format!("{note}\n").as_bytes())
                            .await
                            .unwrap();
                    }
                }
                _ => {
                    let reply = json!({"jsonrpc": "2.0", "id": id, "result": {}});
                    server_out
                        .write_all(format!("{reply}\n").as_bytes())
                        .await
                        .unwrap();
                }
            }
            server_out.flush().await.unwrap();
        }
    });

    let req = DriverLaunchRequest {
        connection_id: "conn-agy-sub".into(),
        seat_id: "seat-agy-sub".into(),
        harness: HarnessKind::Acp,
        daemon_epoch: 1,
        conn_gen: 1,
        canonical_cwd: "/tmp/agy-sub".into(),
        model_slug: String::new(),
        effort: None,
        approval_mode: ApprovalMode::Manual,
        autonomy_mode: AutonomyMode::WorkFocused,
        collaboration_mode: CollaborationMode::GuildSwarm,
        trust_profile: TrustProfile::UserTrusted,
        resume_binding: None,
        mcp_config_path: None,
        world_skill_dir: None,
        port_base: 44200,
        env_allowlist: BTreeMap::new(),
    };

    let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Antigravity)
        .spawn_with_duplex(req, "1.5.27".into(), 1, client_in, client_out, None)
        .await
        .expect("spawn agy duplex");

    session
        .send_fenced(
            session.fence(),
            DriverRequest::StartTurn {
                client_request_id: "req-1".into(),
                prompt_text: "Spawn subagent".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .expect("start_turn");

    let mut control_events = Vec::new();
    while let Ok(Some(ev)) =
        tokio::time::timeout(Duration::from_secs(2), channels.control.recv()).await
    {
        let done = matches!(ev.event, DriverEvent::TurnTerminal { .. });
        control_events.push(ev.event);
        if done {
            break;
        }
    }
    let mut delta_events = Vec::new();
    while let Ok(ev) = channels.deltas.try_recv() {
        delta_events.push(ev.event);
    }

    assert!(
        !delta_events
            .iter()
            .any(|ev| matches!(ev, DriverEvent::ToolCompleted { .. })),
        "no orphan ToolCompleted should leak on delta lane: {delta_events:?}"
    );
    let spawned_idx = control_events
        .iter()
        .position(|ev| {
            matches!(
                ev,
                DriverEvent::Subagent {
                    event: SubagentEvent::Spawned {
                        child_id,
                        nickname,
                        role_label,
                        ..
                    }
                } if child_id == "call_sub_duplex"
                    && nickname == "File Reader"
                    && role_label == "research"
            )
        })
        .expect("SubagentEvent::Spawned missing");
    let idle_idx = control_events
        .iter()
        .position(|ev| {
            matches!(
                ev,
                DriverEvent::Subagent {
                    event: SubagentEvent::Updated {
                        child_id,
                        lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                        ..
                    }
                } if child_id == "call_sub_duplex"
            )
        })
        .expect("SubagentEvent::Updated(Idle) missing");
    let terminal_idx = control_events
        .iter()
        .position(|ev| {
            matches!(
                ev,
                DriverEvent::TurnTerminal {
                    outcome: TurnOutcome::Completed,
                    ..
                }
            )
        })
        .expect("TurnTerminal missing");
    assert!(spawned_idx < idle_idx && idle_idx < terminal_idx);

    drop(session);
    let _ = tokio::time::timeout(Duration::from_millis(500), server).await;
}

#[test]
fn codex_live_interleaved_turn_summary_view_never_wipes_commentary() {
    let mut state = CodexNormalizerState {
        root_thread_id: Some("thread-lead".into()),
        ..Default::default()
    };
    let f = fence("thread-lead");

    let frames = vec![
        json!({
            "method": "turn/started",
            "params": {"threadId": "thread-lead", "turn": {"id": "turn-1", "status": "inProgress"}}
        }),
        json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "thread-lead",
                "turnId": "turn-1",
                "itemId": "msg_commentary",
                "delta": "Checking hello.txt now."
            }
        }),
        json!({
            "method": "item/completed",
            "params": {
                "threadId": "thread-lead",
                "turnId": "turn-1",
                "item": {
                    "type": "agentMessage",
                    "id": "msg_commentary",
                    "phase": "commentary",
                    "text": "Checking hello.txt now."
                }
            }
        }),
        json!({
            "method": "item/started",
            "params": {
                "threadId": "thread-lead",
                "turnId": "turn-1",
                "item": {
                    "type": "commandExecution",
                    "id": "exec-1",
                    "command": "Write-Output 'ACR_TOOL_CHECK'",
                    "status": "inProgress"
                }
            }
        }),
        json!({
            "method": "item/completed",
            "params": {
                "threadId": "thread-lead",
                "turnId": "turn-1",
                "item": {
                    "type": "commandExecution",
                    "id": "exec-1",
                    "status": "completed",
                    "aggregatedOutput": "ACR_TOOL_CHECK\nHELLO_42"
                }
            }
        }),
        json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "thread-lead",
                "turnId": "turn-1",
                "itemId": "msg_final",
                "delta": "hello.txt contains HELLO_42."
            }
        }),
        json!({
            "method": "item/completed",
            "params": {
                "threadId": "thread-lead",
                "turnId": "turn-1",
                "item": {
                    "type": "agentMessage",
                    "id": "msg_final",
                    "phase": "final_answer",
                    "text": "hello.txt contains HELLO_42."
                }
            }
        }),
        json!({
            "method": "turn/completed",
            "params": {
                "threadId": "thread-lead",
                "turn": {
                    "id": "turn-1",
                    "itemsView": "summary",
                    "status": "completed",
                    "items": [
                        {
                            "type": "agentMessage",
                            "id": "msg_final",
                            "phase": "final_answer",
                            "text": "hello.txt contains HELLO_42."
                        }
                    ]
                }
            }
        }),
    ];

    let mut events = Vec::new();
    for raw in frames {
        let frame: CodexInboundFrame = serde_json::from_value(raw).unwrap();
        events.extend(normalize_codex_frame(&f, &mut state, &frame));
    }

    // Must NEVER emit a turn-wide `item_id: None` AssistantSnapshot that would wipe commentary!
    assert!(
        !events.iter().any(|(_, ev)| matches!(
            ev.event,
            DriverEvent::AssistantSnapshot { item_id: None, .. }
        )),
        "turn/completed itemsView=summary must not emit item_id: None snapshot"
    );

    let commentary_idx = events
        .iter()
        .position(|(_, ev)| {
            matches!(
                &ev.event,
                DriverEvent::AssistantSnapshot { item_id: Some(id), text, .. }
                    if id == "msg_commentary" && text == "Checking hello.txt now."
            )
        })
        .expect("commentary snapshot missing");
    let tool_idx = events
        .iter()
        .position(|(_, ev)| matches!(&ev.event, DriverEvent::ToolStarted { tool_call_id, .. } if tool_call_id == "exec-1"))
        .expect("tool started missing");
    let final_idx = events
        .iter()
        .position(|(_, ev)| {
            matches!(
                &ev.event,
                DriverEvent::AssistantSnapshot { item_id: Some(id), text, .. }
                    if id == "msg_final" && text == "hello.txt contains HELLO_42."
            )
        })
        .expect("final snapshot missing");
    assert!(commentary_idx < tool_idx && tool_idx < final_idx);
}

#[test]
fn codex_live_subagent_activity_lifecycle_and_lineage() {
    let mut state = CodexNormalizerState {
        root_thread_id: Some("thread-root".into()),
        ..Default::default()
    };
    let f = fence("thread-root");

    let start_item_started: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-root",
            "turnId": "turn-root-1",
            "item": {
                "type": "subAgentActivity",
                "id": "call_spawn_1",
                "kind": "started",
                "agentThreadId": "thread-child-1",
                "agentPath": "/root/read_hello",
                "model": "gpt-6-luna",
                "reasoningEffort": "low"
            }
        }
    }))
    .unwrap();
    let start_item_completed: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/completed",
        "params": {
            "threadId": "thread-root",
            "turnId": "turn-root-1",
            "item": {
                "type": "subAgentActivity",
                "id": "call_spawn_1",
                "kind": "started",
                "agentThreadId": "thread-child-1",
                "agentPath": "/root/read_hello",
                "model": "gpt-6-luna",
                "reasoningEffort": "low"
            }
        }
    }))
    .unwrap();

    let evs1 = normalize_codex_frame(&f, &mut state, &start_item_started);
    let evs2 = normalize_codex_frame(&f, &mut state, &start_item_completed);
    assert_eq!(evs1.len(), 1);
    assert!(evs1[0].0, "SubagentEvent::Spawned must be on control lane");
    assert!(matches!(
        &evs1[0].1.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Spawned {
                child_id,
                nickname,
                role_label,
                ..
            }
        } if child_id == "thread-child-1"
            && nickname == "read_hello"
            && role_label == "gpt-6-luna (low)"
    ));
    assert!(
        evs2.is_empty(),
        "item/completed for same started subAgentActivity must be deduplicated"
    );
    assert!(
        state.is_known_lineage_thread("thread-child-1"),
        "subAgentActivity started must register child in parent_to_children lineage"
    );

    // Child executes a tool while active.
    let child_tool: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-child-1",
            "turnId": "turn-child-1",
            "item": {
                "type": "commandExecution",
                "id": "exec-child-1",
                "command": "Get-Content hello.txt",
                "status": "inProgress"
            }
        }
    }))
    .unwrap();
    let child_evs = normalize_codex_frame(&f, &mut state, &child_tool);
    assert!(child_evs.iter().any(|(_, ev)| {
        matches!(&ev.thread_scope, ThreadScope::Child { child_id, .. } if child_id == "thread-child-1")
            && matches!(&ev.event, DriverEvent::ToolStarted { child_id: Some(cid), .. } if cid == "thread-child-1")
    }));

    // Completion arrives on both item/started and item/completed.
    let done_started: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-root",
            "turnId": "turn-root-1",
            "item": {
                "type": "subAgentActivity",
                "id": "subagent-completed-1",
                "kind": "completed",
                "agentThreadId": "thread-child-1",
                "agentPath": "/root/read_hello"
            }
        }
    }))
    .unwrap();
    let done_completed: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/completed",
        "params": {
            "threadId": "thread-root",
            "turnId": "turn-root-1",
            "item": {
                "type": "subAgentActivity",
                "id": "subagent-completed-1",
                "kind": "completed",
                "agentThreadId": "thread-child-1",
                "agentPath": "/root/read_hello"
            }
        }
    }))
    .unwrap();

    // `completed` ends one child turn; the agent stays listed and messageable, so it parks idle.
    let evs3 = normalize_codex_frame(&f, &mut state, &done_started);
    let evs4 = normalize_codex_frame(&f, &mut state, &done_completed);
    assert_eq!(evs3.len(), 1);
    assert!(evs3[0].0, "the idle transition must be on control lane");
    assert!(matches!(
        &evs3[0].1.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                ..
            }
        } if child_id == "thread-child-1"
    ));
    assert!(
        evs4.is_empty(),
        "item/completed for same completed subAgentActivity must be deduplicated"
    );
    assert!(
        state.is_known_lineage_thread("thread-child-1"),
        "an idle child stays in parent_to_children"
    );

    // `close_agent` reports `interrupted`, which retires the child and its lineage.
    let closed: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/completed",
        "params": {
            "threadId": "thread-root",
            "turnId": "turn-root-2",
            "item": {
                "type": "subAgentActivity",
                "id": "call_close_1",
                "kind": "interrupted",
                "agentThreadId": "thread-child-1",
                "agentPath": "/root/read_hello"
            }
        }
    }))
    .unwrap();
    let evs5 = normalize_codex_frame(&f, &mut state, &closed);
    assert!(evs5.iter().any(|(ctrl, ev)| *ctrl
        && matches!(
            &ev.event,
            DriverEvent::Subagent { event: SubagentEvent::Completed { child_id, .. } }
                if child_id == "thread-child-1"
        )));
    assert!(
        !state.is_known_lineage_thread("thread-child-1"),
        "interrupted subAgentActivity must prune child from parent_to_children"
    );

    // Fallback: `thread/started` using `thread.source.subagent.thread_spawn.parent_thread_id`.
    let nested_thread_started: CodexInboundFrame = serde_json::from_value(json!({
        "method": "thread/started",
        "params": {
            "thread": {
                "id": "thread-child-2",
                "source": {
                    "subagent": {
                        "thread_spawn": {
                            "parent_thread_id": "thread-root"
                        }
                    }
                },
                "agentNickname": "FallbackWorker",
                "agentRole": "explorer"
            }
        }
    }))
    .unwrap();
    let fallback_evs = normalize_codex_frame(&f, &mut state, &nested_thread_started);
    assert!(fallback_evs.iter().any(|(is_ctrl, ev)| {
        *is_ctrl
            && matches!(
                &ev.event,
                DriverEvent::Subagent {
                    event: SubagentEvent::Spawned {
                        child_id,
                        nickname,
                        ..
                    }
                } if child_id == "thread-child-2" && nickname == "FallbackWorker"
            )
    }));
    assert!(state.is_known_lineage_thread("thread-child-2"));

    // Closing a parent subagent must emit Completed for BOTH its live grandchild and itself.
    let grandchild_started: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-child-2",
            "turnId": "turn-child-2",
            "item": {
                "type": "subAgentActivity",
                "id": "call_grandchild",
                "kind": "started",
                "agentThreadId": "thread-grandchild-1",
                "agentPath": "/root/fallback/leaf_worker",
                "model": "gpt-6-luna",
                "reasoningEffort": "low"
            }
        }
    }))
    .unwrap();
    let gc_spawn = normalize_codex_frame(&f, &mut state, &grandchild_started);
    assert!(gc_spawn.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Spawned { child_id, parent_child_id, .. }
        } if child_id == "thread-grandchild-1" && parent_child_id.as_deref() == Some("thread-child-2")
    )));
    assert!(state.is_known_lineage_thread("thread-grandchild-1"));

    let parent_closed: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-root",
            "turnId": "turn-root-2",
            "item": {
                "type": "subAgentActivity",
                "id": "call_close_parent",
                "kind": "interrupted",
                "agentThreadId": "thread-child-2",
                "agentPath": "/root/fallback"
            }
        }
    }))
    .unwrap();
    let close_evs = normalize_codex_frame(&f, &mut state, &parent_closed);
    let completed_ids: Vec<&str> = close_evs
        .iter()
        .filter_map(|(is_ctrl, ev)| match (&ev.event, *is_ctrl) {
            (
                DriverEvent::Subagent {
                    event: SubagentEvent::Completed { child_id, .. },
                },
                true,
            ) => Some(child_id.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(completed_ids, vec!["thread-grandchild-1", "thread-child-2"]);
    assert!(!state.is_known_lineage_thread("thread-child-2"));
    assert!(!state.is_known_lineage_thread("thread-grandchild-1"));
}

#[test]
fn claude_live_interleaved_turn_keeps_stream_item_id_populates_output_summary_and_clears_pending() {
    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("claude-sess-1".into()),
        active_human_turn_uuid: Some("turn-claude-1".into()),
        human_turn_started_on_wire: true,
        ..Default::default()
    };
    let f = fence("claude-sess-1");

    let frames = vec![
        json!({
            "type": "stream_event",
            "session_id": "claude-sess-1",
            "parent_tool_use_id": null,
            "event": {
                "type": "message_start",
                "message": {"id": "msg_interleaved_1", "role": "assistant", "content": []}
            }
        }),
        // Per-block assistant frame #1: thinking (must NOT clear stream_item_ids!)
        json!({
            "type": "assistant",
            "session_id": "claude-sess-1",
            "parent_tool_use_id": null,
            "message": {
                "id": "msg_interleaved_1",
                "content": [{"type": "thinking", "thinking": "Inspecting workspace"}]
            }
        }),
        // Subsequent text delta for the SAME message must STILL carry `item_id: Some("msg_interleaved_1")`!
        json!({
            "type": "stream_event",
            "session_id": "claude-sess-1",
            "parent_tool_use_id": null,
            "event": {
                "type": "content_block_delta",
                "index": 1,
                "delta": {"type": "text_delta", "text": "Checking workspace now."}
            }
        }),
        // Per-block assistant frame #2: text
        json!({
            "type": "assistant",
            "session_id": "claude-sess-1",
            "parent_tool_use_id": null,
            "message": {
                "id": "msg_interleaved_1",
                "content": [{"type": "text", "text": "Checking workspace now."}]
            }
        }),
        // Per-block assistant frame #3: tool_use (Bash) + pending Edit that never gets a tool_result
        json!({
            "type": "assistant",
            "session_id": "claude-sess-1",
            "parent_tool_use_id": null,
            "message": {
                "id": "msg_interleaved_1",
                "content": [
                    {"type": "tool_use", "id": "toolu_bash_1", "name": "Bash", "input": {"command": "echo ACR_TOOL_CHECK"}},
                    {"type": "tool_use", "id": "toolu_edit_denied", "name": "Edit", "input": {"file_path": "hello.txt", "old_string": "a", "new_string": "b"}}
                ]
            }
        }),
        // `message_stop` clears `stream_item_ids`.
        json!({
            "type": "stream_event",
            "session_id": "claude-sess-1",
            "parent_tool_use_id": null,
            "event": {"type": "message_stop"}
        }),
        // Live Bash tool_result with stdout.
        json!({
            "type": "user",
            "session_id": "claude-sess-1",
            "parent_tool_use_id": null,
            "message": {
                "role": "user",
                "content": [
                    {"tool_use_id": "toolu_bash_1", "type": "tool_result", "content": "ACR_TOOL_CHECK", "is_error": false}
                ]
            },
            "tool_use_result": {"stdout": "ACR_TOOL_CHECK", "stderr": "", "interrupted": false}
        }),
        // Final assistant message.
        json!({
            "type": "assistant",
            "session_id": "claude-sess-1",
            "parent_tool_use_id": null,
            "message": {
                "id": "msg_interleaved_2",
                "content": [{"type": "text", "text": "Done: ACR_TOOL_CHECK."}]
            }
        }),
    ];

    let mut all_events = Vec::new();
    for raw in frames {
        let frame: ClaudeInboundFrame = serde_json::from_value(raw).unwrap();
        all_events.extend(normalize_claude_frame(&f, &mut state, frame).unwrap());
    }

    // Verify stream_item_ids was NOT cleared prematurely before text delta, and WAS cleared on message_stop.
    assert!(all_events.iter().any(|(_, ev)| {
        matches!(
            &ev.event,
            DriverEvent::AssistantDelta {
                item_id: Some(id),
                text_delta,
                ..
            } if id == "msg_interleaved_1" && text_delta == "Checking workspace now."
        )
    }));
    assert!(state.stream_item_ids.is_empty());

    // Verify Bash ToolCompleted populates `output_summary`.
    assert!(all_events.iter().any(|(_, ev)| {
        matches!(
            &ev.event,
            DriverEvent::ToolCompleted {
                tool_call_id,
                succeeded: true,
                output_summary: Some(summary),
                ..
            } if tool_call_id == "toolu_bash_1" && summary == "ACR_TOOL_CHECK"
        )
    }));

    // Verify ordering: text -> tool -> text.
    let first_text_idx = all_events
        .iter()
        .position(|(_, ev)| matches!(&ev.event, DriverEvent::AssistantSnapshot { text, .. } if text == "Checking workspace now."))
        .unwrap();
    let bash_done_idx = all_events
        .iter()
        .position(|(_, ev)| matches!(&ev.event, DriverEvent::ToolCompleted { tool_call_id, .. } if tool_call_id == "toolu_bash_1"))
        .unwrap();
    let final_text_idx = all_events
        .iter()
        .position(|(_, ev)| matches!(&ev.event, DriverEvent::AssistantSnapshot { text, .. } if text == "Done: ACR_TOOL_CHECK."))
        .unwrap();
    assert!(first_text_idx < bash_done_idx && bash_done_idx < final_text_idx);

    // Before Result, denied Edit is still tracked in `pending_edits`.
    assert!(state.pending_edits.contains_key("toolu_edit_denied"));
    let result_frame: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "result",
        "subtype": "success",
        "session_id": "claude-sess-1",
        "stop_reason": "end_turn"
    }))
    .unwrap();
    let _ = normalize_claude_frame(&f, &mut state, result_frame).unwrap();
    assert!(
        state.pending_edits.is_empty() && state.pending_bg_tools.is_empty(),
        "Result must clear pending_edits and pending_bg_tools"
    );
}

#[test]
fn claude_live_subagent_routes_task_progress_to_control_and_handles_missing_tool_use_id() {
    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("claude-sub-1".into()),
        active_human_turn_uuid: Some("turn-sub-1".into()),
        human_turn_started_on_wire: true,
        ..Default::default()
    };
    let f = fence("claude-sub-1");

    let frames = vec![
        json!({
            "type": "assistant",
            "session_id": "claude-sub-1",
            "parent_tool_use_id": null,
            "message": {
                "id": "msg_agent_1",
                "content": [{
                    "type": "tool_use",
                    "id": "toolu_agent_1",
                    "name": "Agent",
                    "input": {"description": "Read hello.txt contents", "subagent_type": "Explore"}
                }]
            }
        }),
        json!({
            "type": "system",
            "subtype": "task_started",
            "task_id": "task_sub_1",
            "tool_use_id": "toolu_agent_1",
            "description": "Read hello.txt contents",
            "subagent_type": "Explore",
            "is_backgrounded": false,
            "spawn_depth": 1,
            "task_type": "local_agent"
        }),
        json!({
            "type": "system",
            "subtype": "task_progress",
            "task_id": "task_sub_1",
            "tool_use_id": "toolu_agent_1",
            "description": "Reading hello.txt",
            "last_tool_name": "Read"
        }),
        json!({
            "type": "system",
            "subtype": "task_updated",
            "task_id": "task_sub_1",
            "patch": {"status": "completed", "end_time": 1797018024015u64}
        }),
        // Omit `tool_use_id` to verify fallback lookup by `task_id` cleans up `known_subagents`!
        json!({
            "type": "system",
            "subtype": "task_notification",
            "task_id": "task_sub_1",
            "status": "completed",
            "summary": "Hello from ACR live verification!"
        }),
    ];

    let mut events = Vec::new();
    for raw in frames {
        let frame: ClaudeInboundFrame = serde_json::from_value(raw).unwrap();
        events.extend(normalize_claude_frame(&f, &mut state, frame).unwrap());
    }

    assert!(events.iter().any(|(is_ctrl, ev)| {
        *is_ctrl
            && matches!(
                &ev.event,
                DriverEvent::Subagent {
                    event: SubagentEvent::Spawned {
                        child_id,
                        nickname,
                        role_label,
                        ..
                    }
                } if child_id == "task_sub_1"
                    && nickname == "Read hello.txt contents"
                    && role_label == "Explore"
            )
    }));
    assert!(
        events.iter().any(|(is_ctrl, ev)| {
            *is_ctrl
                && matches!(
                    &ev.event,
                    DriverEvent::Subagent {
                        event: SubagentEvent::Updated {
                            child_id,
                            status_label,
                            active_tool,
                            ..
                        }
                    } if child_id == "task_sub_1"
                        && status_label == "Reading hello.txt"
                        && active_tool.as_deref() == Some("Read")
                )
        }),
        "task_progress must route SubagentEvent::Updated to control lane (is_control = true)"
    );
    assert!(events.iter().any(|(is_ctrl, ev)| {
        *is_ctrl
            && matches!(
                &ev.event,
                DriverEvent::Subagent {
                    event: SubagentEvent::Completed {
                        child_id,
                        summary: Some(summary),
                    }
                } if child_id == "task_sub_1" && summary == "Hello from ACR live verification!"
            )
    }));
    assert!(
        state.known_subagents.is_empty(),
        "task_notification without tool_use_id must still clear known_subagents"
    );
}

#[test]
fn claude_builtin_skills_and_terminal_commands_are_deduplicated_with_pty_only_precedence() {
    let init_rows = vec![
        json!({"name": "deep-research", "description": "Deep research harness", "builtin": true}),
        json!({"name": "design", "description": "Design projects", "argumentHint": "consent | revoke", "builtin": true}),
        json!({"name": "doctor", "description": "Check Claude Code health", "builtin": true}),
        json!({"name": "compact", "description": "Compact conversation", "builtin": true}),
        json!({"name": "unity-cli", "description": "Controls the Unity Editor"}),
    ];

    let mut state = ClaudeNormalizerState {
        command_entries: parse_claude_command_rows(&init_rows),
        command_catalog_reported: true,
        ..Default::default()
    };
    let f = fence("claude-cmd-1");

    // 1. Live `system/init` arrives listing `doctor`, `deep-research`, `design` in BOTH
    // `slash_commands` and `skills`, plus `doctor` in `terminal_slash_commands`.
    let init_frame: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "system",
        "subtype": "init",
        "session_id": "claude-cmd-1",
        "cwd": "/tmp/claude-cmd",
        "model": "claude-opus-5-5",
        "claude_code_version": "2.1.330",
        "slash_commands": ["deep-research", "design", "doctor", "compact", "color", "focus"],
        "terminal_slash_commands": ["doctor", "color", "focus", "reload-plugins"],
        "skills": ["deep-research", "design", "doctor"]
    }))
    .unwrap();
    let evs = normalize_claude_frame(&f, &mut state, init_frame).unwrap();
    let catalog = evs
        .iter()
        .find_map(|(_, ev)| match &ev.event {
            DriverEvent::CommandCatalogDiscovered { entries } => Some(entries),
            _ => None,
        })
        .expect("system/init should publish merged CommandCatalogDiscovered");

    let mut spellings = HashSet::new();
    for entry in catalog {
        assert!(
            spellings.insert(entry.native_spelling.clone()),
            "duplicate command spelling `{}` in catalog: {catalog:?}",
            entry.native_spelling
        );
    }

    let doctor_matches: Vec<_> = catalog
        .iter()
        .filter(|e| e.native_spelling == "/doctor")
        .collect();
    assert_eq!(doctor_matches.len(), 1, "/doctor must appear exactly once");
    assert_eq!(doctor_matches[0].exec_class, CommandExecClass::PtyOnly);
    assert_eq!(
        doctor_matches[0].description.as_deref(),
        Some("Check Claude Code health")
    );

    let deep_research_matches: Vec<_> = catalog
        .iter()
        .filter(|e| e.native_spelling == "/deep-research")
        .collect();
    assert_eq!(
        deep_research_matches.len(),
        1,
        "built-in skill /deep-research must not be duplicated as claude:* and skill:*"
    );

    // 2. Subsequent `system:commands_changed` must update cleanly without downgrading `/doctor`.
    let changed_frame: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "system",
        "subtype": "commands_changed",
        "commands": [
            {"name": "doctor", "description": "Check Claude Code health", "builtin": true},
            {"name": "unity:using-unity", "description": "Unity guide"}
        ]
    }))
    .unwrap();
    let changed_evs = normalize_claude_frame(&f, &mut state, changed_frame).unwrap();
    let updated_catalog = changed_evs
        .iter()
        .find_map(|(_, ev)| match &ev.event {
            DriverEvent::CommandCatalogDiscovered { entries } => Some(entries),
            _ => None,
        })
        .expect("commands_changed should publish updated CommandCatalogDiscovered");
    let doctor = updated_catalog
        .iter()
        .find(|e| e.native_spelling == "/doctor")
        .expect("/doctor should remain in updated catalog");
    assert_eq!(doctor.exec_class, CommandExecClass::PtyOnly);
    assert!(updated_catalog
        .iter()
        .any(|e| e.command_id == "plugin:unity:using-unity"));
}

#[test]
fn claude_child_summary_fallback_respects_thinking_only_and_snapshot_only_children() {
    let mut state = ClaudeNormalizerState::default();
    let f = fence("claude-sess-fallback");

    // 1. Child A: emits ONLY thinking, then TaskNotification with summary -> summary MUST emit!
    let start_a: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "system",
        "subtype": "task_started",
        "task_id": "task-think-only",
        "tool_use_id": "tu-think-only",
        "description": "Analyze logs"
    }))
    .unwrap();
    normalize_claude_frame(&f, &mut state, start_a).unwrap();

    let think_a: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "stream_event",
        "parent_tool_use_id": "tu-think-only",
        "event": {
            "type": "content_block_delta",
            "delta": { "type": "thinking_delta", "thinking": "Scanning traces..." }
        }
    }))
    .unwrap();
    let think_evs = normalize_claude_frame(&f, &mut state, think_a).unwrap();
    assert!(think_evs
        .iter()
        .any(|(_, ev)| matches!(ev.event, DriverEvent::Thinking { .. })));

    let notify_a: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "system",
        "subtype": "task_notification",
        "task_id": "task-think-only",
        "status": "completed",
        "summary": "Found 2 errors in trace."
    }))
    .unwrap();
    let notify_a_evs = normalize_claude_frame(&f, &mut state, notify_a).unwrap();
    assert!(
        notify_a_evs.iter().any(|(_, ev)| matches!(
            (&ev.thread_scope, &ev.event),
            (
                ThreadScope::Child { child_id, .. },
                DriverEvent::AssistantSnapshot { text, .. }
            ) if child_id == "task-think-only" && text == "Found 2 errors in trace."
        )),
        "thinking-only child must still emit TaskNotification summary as AssistantSnapshot"
    );

    // 2. Child B: emits Assistant snapshot WITHOUT prior text deltas -> TaskNotification summary MUST NOT duplicate!
    let start_b: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "system",
        "subtype": "task_started",
        "task_id": "task-snap-only",
        "tool_use_id": "tu-snap-only",
        "description": "Summarize diff"
    }))
    .unwrap();
    normalize_claude_frame(&f, &mut state, start_b).unwrap();

    let snap_b: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "assistant",
        "parent_tool_use_id": "tu-snap-only",
        "message": {
            "id": "msg-child-b",
            "content": [{ "type": "text", "text": "Diff looks clean." }]
        }
    }))
    .unwrap();
    let snap_b_evs = normalize_claude_frame(&f, &mut state, snap_b).unwrap();
    assert!(snap_b_evs.iter().any(|(_, ev)| matches!(
        (&ev.thread_scope, &ev.event),
        (
            ThreadScope::Child { child_id, .. },
            DriverEvent::AssistantSnapshot { text, .. }
        ) if child_id == "task-snap-only" && text == "Diff looks clean."
    )));

    let notify_b: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "system",
        "subtype": "task_notification",
        "task_id": "task-snap-only",
        "status": "completed",
        "summary": "Diff looks clean."
    }))
    .unwrap();
    let notify_b_evs = normalize_claude_frame(&f, &mut state, notify_b).unwrap();
    assert!(
        !notify_b_evs
            .iter()
            .any(|(_, ev)| matches!(ev.event, DriverEvent::AssistantSnapshot { .. })),
        "child that already emitted an Assistant snapshot must not get duplicate summary snapshot"
    );
}

#[test]
fn codex_collab_completion_does_not_duplicate_already_streamed_child_reply() {
    let mut state = CodexNormalizerState {
        root_thread_id: Some("thread-root".into()),
        ..Default::default()
    };
    let f = fence("thread-root");

    // Register two child threads via collabAgentToolCall start.
    let spawn_collab: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/started",
        "params": {
            "threadId": "thread-root",
            "turnId": "turn-root",
            "item": {
                "type": "collabAgentToolCall",
                "id": "call-collab-1",
                "tool": "spawn_agent",
                "status": "inProgress",
                "senderThreadId": "thread-root",
                "receiverThreadIds": ["child-streamed", "child-silent"],
                "prompt": "Check both modules"
            }
        }
    }))
    .unwrap();
    normalize_codex_frame(&f, &mut state, &spawn_collab);

    // Child 1 streams an agentMessage delta and finishes its own turn BEFORE parent collab completes.
    let child_delta: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "threadId": "child-streamed",
            "turnId": "turn-child-1",
            "itemId": "item-child-1",
            "delta": "Streamed answer from child 1"
        }
    }))
    .unwrap();
    let delta_evs = normalize_codex_frame(&f, &mut state, &child_delta);
    assert!(delta_evs.iter().any(|(_, ev)| matches!(
        (&ev.thread_scope, &ev.event),
        (
            ThreadScope::Child { child_id, .. },
            DriverEvent::AssistantDelta { text_delta, .. }
        ) if child_id == "child-streamed" && text_delta == "Streamed answer from child 1"
    )));

    let child_turn_done: CodexInboundFrame = serde_json::from_value(json!({
        "method": "turn/completed",
        "params": {
            "threadId": "child-streamed",
            "turn": {
                "id": "turn-child-1",
                "status": "completed",
                "items": []
            }
        }
    }))
    .unwrap();
    normalize_codex_frame(&f, &mut state, &child_turn_done);

    // Later, parent collabAgentToolCall completes with final messages for both children.
    let collab_done: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/completed",
        "params": {
            "threadId": "thread-root",
            "turnId": "turn-root",
            "item": {
                "type": "collabAgentToolCall",
                "id": "call-collab-1",
                "tool": "wait",
                "status": "completed",
                "senderThreadId": "thread-root",
                "receiverThreadIds": ["child-streamed", "child-silent"],
                "agentsStates": {
                    "child-streamed": {
                        "status": "completed",
                        "message": "Streamed answer from child 1"
                    },
                    "child-silent": {
                        "status": "completed",
                        "message": "Fallback answer from child 2"
                    }
                }
            }
        }
    }))
    .unwrap();
    let collab_done_evs = normalize_codex_frame(&f, &mut state, &collab_done);

    assert!(
        !collab_done_evs.iter().any(|(_, ev)| matches!(
            (&ev.thread_scope, &ev.event),
            (
                ThreadScope::Child { child_id, .. },
                DriverEvent::AssistantSnapshot { .. }
            ) if child_id == "child-streamed"
        )),
        "already-streamed child must not receive duplicate collab AssistantSnapshot after turn/completed"
    );
    assert!(
        collab_done_evs.iter().any(|(_, ev)| matches!(
            (&ev.thread_scope, &ev.event),
            (
                ThreadScope::Child { child_id, .. },
                DriverEvent::AssistantSnapshot { text, .. }
            ) if child_id == "child-silent" && text == "Fallback answer from child 2"
        )),
        "child that never streamed directly must receive fallback collab AssistantSnapshot"
    );
    // `wait(completed)` keeps reusable Codex collab threads alive in Idle standby until `close_agent`.
    assert!(
        collab_done_evs.iter().any(|(ctrl, ev)| *ctrl && matches!(
            &ev.event,
            DriverEvent::Subagent {
                event: SubagentEvent::Updated {
                    child_id,
                    lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                    ..
                }
            } if child_id == "child-streamed"
        )),
        "Codex wait(completed) must keep reusable collab child idle instead of retiring it"
    );
    assert!(
        !collab_done_evs.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::Subagent { event: SubagentEvent::Completed { .. } }
        )),
        "Codex wait(completed) must not prematurely emit SubagentEvent::Completed"
    );

    // Explicit `close_agent` retires the child cleanly.
    let close_collab: CodexInboundFrame = serde_json::from_value(json!({
        "method": "item/completed",
        "params": {
            "threadId": "thread-root",
            "turnId": "turn-root",
            "item": {
                "type": "collabAgentToolCall",
                "id": "call-collab-close",
                "tool": "close_agent",
                "status": "completed",
                "senderThreadId": "thread-root",
                "receiverThreadIds": ["child-streamed"],
                "agentsStates": {
                    "child-streamed": { "status": "shutdown" }
                }
            }
        }
    }))
    .unwrap();
    let close_evs = normalize_codex_frame(&f, &mut state, &close_collab);
    assert!(
        close_evs.iter().any(|(ctrl, ev)| *ctrl && matches!(
            &ev.event,
            DriverEvent::Subagent { event: SubagentEvent::Completed { child_id, .. } } if child_id == "child-streamed"
        )),
        "Codex close_agent must retire the child with SubagentEvent::Completed"
    );
}

#[test]
fn agy_idle_subagent_wakes_on_send_message_and_one_shot_child_retires_on_turn_end() {
    let mut state = AcpNormalizerState {
        bound_session_id: Some("agy-wake".into()),
        active_turn_id: Some("turn-1".into()),
        is_antigravity: true,
        ..Default::default()
    };
    let f = fence("agy-wake");
    let send = |state: &mut AcpNormalizerState, update: Value| {
        let frame = serde_json::from_value(json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": "agy-wake", "update": update}
        }))
        .unwrap();
        normalize_acp_frame(&f, state, &frame).events
    };

    // Launch reusable async child + receive launch ACK with conversationId.
    send(
        &mut state,
        json!({
            "sessionUpdate": "tool_call", "toolCallId": "sub-async",
            "name": "invoke_subagent", "status": "in_progress",
            "rawInput": {"Role": "Scout", "TypeName": "research"}
        }),
    );
    send(
        &mut state,
        json!({
            "sessionUpdate": "tool_call_update", "toolCallId": "sub-async",
            "status": "completed", "rawOutput": {"conversationId": "conv-scout-1"}
        }),
    );

    // Also launch an unacked/one-shot child (no launch ACK received before turn end).
    send(
        &mut state,
        json!({
            "sessionUpdate": "tool_call", "toolCallId": "sub-oneshot",
            "name": "task", "status": "in_progress",
            "rawInput": {"subagent_type": "explore", "description": "One-shot helper"}
        }),
    );

    let turn_end = drain_active_subagent_events(
        &f,
        &mut state,
        EventOrigin::LiveTurn,
        &TurnOutcome::Completed,
        Utc::now(),
    );
    assert!(turn_end.iter().any(|(ctrl, ev)| *ctrl && matches!(
        &ev.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                ..
            }
        } if child_id == "sub-async"
    )));
    assert!(turn_end.iter().any(|(ctrl, ev)| *ctrl && matches!(
        &ev.event,
        DriverEvent::Subagent { event: SubagentEvent::Completed { child_id, .. } } if child_id == "sub-oneshot"
    )));
    assert!(state.active_subagents.contains_key("sub-async"));
    assert!(!state.active_subagents.contains_key("sub-oneshot"));

    // Next turn: lead calls send_message targeting `conv-scout-1` -> wakes child back to Running!
    state.active_turn_id = Some("turn-2".into());
    let wake_evs = send(
        &mut state,
        json!({
            "sessionUpdate": "tool_call", "toolCallId": "call-msg-1",
            "name": "send_message", "status": "in_progress",
            "rawInput": {"Recipient": "conv-scout-1", "Message": "Check one more file"}
        }),
    );
    assert!(wake_evs.iter().any(|(ctrl, ev)| *ctrl && matches!(
        &ev.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Running),
                ..
            }
        } if child_id == "sub-async"
    )));
    assert!(!state.active_subagents["sub-async"].is_idle);
    assert_eq!(
        state.subagent_wake_requests,
        vec![("sub-async".to_string(), "turn-2".to_string())]
    );
}

#[test]
fn codex_idle_collab_children_evict_oldest_beyond_cap() {
    let f = fence("seat-codex-idle-cap");
    let mut state = CodexNormalizerState {
        root_thread_id: Some("thread-root".to_string()),
        ..Default::default()
    };

    let mut evicted_ids = Vec::new();
    for idx in 0..18 {
        let child_id = format!("thread-idle-{idx:02}");
        let spawned: CodexInboundFrame = serde_json::from_value(json!({
            "method": "thread/started",
            "params": {
                "thread": {
                    "id": child_id,
                    "source": {
                        "subagent": {
                            "thread_spawn": {
                                "parent_thread_id": "thread-root"
                            }
                        }
                    },
                    "agentNickname": format!("Worker-{idx:02}"),
                    "agentRole": "explorer"
                }
            }
        }))
        .unwrap();
        normalize_codex_frame(&f, &mut state, &spawned);

        let completed: CodexInboundFrame = serde_json::from_value(json!({
            "method": "item/completed",
            "params": {
                "threadId": "thread-root",
                "turnId": format!("turn-{idx:02}"),
                "item": {
                    "type": "collabAgentToolCall",
                    "id": format!("call-{idx:02}"),
                    "tool": "wait",
                    "status": "completed",
                    "senderThreadId": "thread-root",
                    "receiverThreadIds": [child_id],
                    "agentsStates": {
                        child_id.clone(): {
                            "status": "completed",
                            "message": "done"
                        }
                    }
                }
            }
        }))
        .unwrap();
        let evs = normalize_codex_frame(&f, &mut state, &completed);
        for (is_ctrl, ev) in evs {
            if is_ctrl {
                if let DriverEvent::Subagent {
                    event: SubagentEvent::Completed { child_id, .. },
                } = ev.event
                {
                    evicted_ids.push(child_id);
                }
            }
        }
    }

    assert_eq!(state.idle_collab_threads.len(), 16);
    assert_eq!(
        evicted_ids,
        vec!["thread-idle-00".to_string(), "thread-idle-01".to_string()],
        "oldest idle collab threads must be evicted once cap (16) is exceeded"
    );
    assert!(!state.is_known_lineage_thread("thread-idle-00"));
    assert!(!state.is_known_lineage_thread("thread-idle-01"));
    assert!(state.is_known_lineage_thread("thread-idle-17"));
}

/// Live `claude 2.1.346` trace (sanitized IDs): a background subagent with `accepts_messages`
/// finishes, then `SendMessage` resumes it under the same `task_id` with a new `tool_use_id`
/// while its handback frames still name the first `tool_use_id`.
#[test]
fn claude_resumable_subagent_parks_idle_on_completion_and_resumes_on_send_message() {
    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("claude-resume-1".into()),
        active_human_turn_uuid: Some("turn-resume-1".into()),
        human_turn_started_on_wire: true,
        ..Default::default()
    };
    let f = fence("claude-resume-1");
    let mut run = |raw: Value| {
        let frame: ClaudeInboundFrame = serde_json::from_value(raw).unwrap();
        normalize_claude_frame(&f, &mut state, frame).unwrap()
    };
    let is_child = |ev: &acr_drivers::protocol::FencedDriverEvent| matches!(&ev.thread_scope, ThreadScope::Child { child_id, .. } if child_id == "task_r1");

    run(json!({
        "type": "assistant",
        "session_id": "claude-resume-1",
        "parent_tool_use_id": null,
        "message": {
            "id": "msg_lead_1",
            "content": [{
                "type": "tool_use",
                "id": "toolu_spawn_1",
                "name": "Agent",
                "input": {"description": "Reply with pong", "run_in_background": true}
            }]
        }
    }));
    let started = run(json!({
        "type": "system",
        "subtype": "task_started",
        "task_id": "task_r1",
        "run_id": "run-1",
        "tool_use_id": "toolu_spawn_1",
        "description": "Reply with pong",
        "subagent_type": "general-purpose",
        "is_backgrounded": true,
        "spawn_depth": 1,
        "task_type": "local_agent",
        "prompt": "Reply with exactly the word pong.",
        "accepts_messages": true
    }));
    assert!(started.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::Subagent { event: SubagentEvent::Spawned { child_id, .. } } if child_id == "task_r1"
    )));

    let finished = run(json!({
        "type": "system",
        "subtype": "task_notification",
        "task_id": "task_r1",
        "run_id": "run-1",
        "tool_use_id": "toolu_spawn_1",
        "status": "completed",
        "summary": "Report delivered."
    }));
    assert!(
        finished.iter().any(|(is_ctrl, ev)| *is_ctrl
            && matches!(
                &ev.event,
                DriverEvent::Subagent {
                    event: SubagentEvent::Updated {
                        child_id,
                        lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                        ..
                    }
                } if child_id == "task_r1"
            )),
        "a completed resumable subagent must park as idle"
    );
    assert!(
        !finished.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::Subagent {
                event: SubagentEvent::Completed { .. }
            }
        )),
        "a completed resumable subagent must stay on the roster"
    );
    assert!(finished.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::BackgroundTaskEnded { task_id, .. } if task_id == "task_r1"
    )));

    let resumed = run(json!({
        "type": "system",
        "subtype": "task_started",
        "task_id": "task_r1",
        "run_id": "run-2",
        "tool_use_id": "toolu_send_2",
        "description": "Reply with pong",
        "subagent_type": "general-purpose",
        "is_backgrounded": true,
        "spawn_depth": 1,
        "task_type": "local_agent",
        "prompt": "Reply with exactly the word ping.",
        "accepts_messages": true
    }));
    assert!(
        !resumed.iter().any(|(_, ev)| matches!(
            &ev.event,
            DriverEvent::Subagent {
                event: SubagentEvent::Spawned { .. }
            }
        )),
        "a resume must not spawn a second roster entry"
    );
    assert!(resumed.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Running),
                ..
            }
        } if child_id == "task_r1"
    )));
    assert!(resumed.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::ChildPrompt { child_id, text, item_id: Some(item), .. }
            if child_id == "task_r1"
                && text == "Reply with exactly the word ping."
                && item == "resume-toolu_send_2"
    )));

    // The resumed run's handback still names the first spawn `tool_use_id`.
    let handback = run(json!({
        "type": "assistant",
        "session_id": "claude-resume-1",
        "parent_tool_use_id": "toolu_spawn_1",
        "message": {
            "id": "msg_child_2",
            "content": [{"type": "text", "text": "ping"}]
        }
    }));
    assert!(
        !handback.is_empty() && handback.iter().all(|(_, ev)| is_child(&ev)),
        "frames naming the first tool_use_id must route to the resumed child"
    );

    let refinished = run(json!({
        "type": "system",
        "subtype": "task_notification",
        "task_id": "task_r1",
        "run_id": "run-2",
        "tool_use_id": "toolu_send_2",
        "status": "completed",
        "summary": "Report delivered."
    }));
    assert!(refinished.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                ..
            }
        }
    )));

    let stopped = run(json!({
        "type": "system",
        "subtype": "task_notification",
        "task_id": "task_r1",
        "tool_use_id": "toolu_send_2",
        "status": "killed",
        "summary": "Stopped"
    }));
    assert!(stopped.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::Subagent { event: SubagentEvent::Completed { child_id, .. } } if child_id == "task_r1"
    )));
    assert!(state.known_subagents.is_empty());
    assert!(state.idle_subagents.is_empty());
    assert!(state.resumable_subagents.is_empty());
}

#[test]
fn claude_idle_subagents_retire_oldest_beyond_cap() {
    use acr_drivers::claude::wire::MAX_IDLE_CLAUDE_SUBAGENTS;
    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("claude-cap-1".into()),
        active_human_turn_uuid: Some("turn-cap-1".into()),
        human_turn_started_on_wire: true,
        ..Default::default()
    };
    let f = fence("claude-cap-1");
    let mut retired = Vec::new();
    for i in 0..=MAX_IDLE_CLAUDE_SUBAGENTS {
        for raw in [
            json!({
                "type": "system",
                "subtype": "task_started",
                "task_id": format!("task_cap_{i:02}"),
                "tool_use_id": format!("toolu_cap_{i:02}"),
                "description": "Idle helper",
                "is_backgrounded": true,
                "task_type": "local_agent",
                "accepts_messages": true
            }),
            json!({
                "type": "system",
                "subtype": "task_notification",
                "task_id": format!("task_cap_{i:02}"),
                "tool_use_id": format!("toolu_cap_{i:02}"),
                "status": "completed"
            }),
        ] {
            let frame: ClaudeInboundFrame = serde_json::from_value(raw).unwrap();
            for (_, ev) in normalize_claude_frame(&f, &mut state, frame).unwrap() {
                if let DriverEvent::Subagent {
                    event: SubagentEvent::Completed { child_id, .. },
                } = ev.event
                {
                    retired.push(child_id);
                }
            }
        }
    }
    assert_eq!(retired, vec!["task_cap_00".to_owned()]);
    assert_eq!(state.idle_subagents.len(), MAX_IDLE_CLAUDE_SUBAGENTS);
    assert!(!state.known_subagents.values().any(|id| id == "task_cap_00"));
}

/// Live Codex 26.1209 app-server trace (sanitized IDs): camelCase collab tools, no child
/// `thread/started`, and a `sendInput` snapshot that still reads the previous run's `completed`.
#[test]
fn codex_camel_case_collab_tools_spawn_idle_wake_and_close_child() {
    let mut state = CodexNormalizerState {
        root_thread_id: Some("thread-root".into()),
        ..Default::default()
    };
    let f = fence("thread-root");
    let collab = |method: &str, tool: &str, receivers: Value, states: Value| {
        json!({
            "method": method,
            "params": {
                "threadId": "thread-root",
                "turnId": "turn-root-1",
                "item": {
                    "type": "collabAgentToolCall",
                    "id": format!("exec-{tool}"),
                    "tool": tool,
                    "status": if method == "item/started" { "inProgress" } else { "completed" },
                    "senderThreadId": "thread-root",
                    "receiverThreadIds": receivers,
                    "prompt": if tool == "spawnAgent" { Some("Reply with exactly the word pong.") } else { None },
                    "model": if tool == "spawnAgent" { "gpt-5.6-luna" } else { "" },
                    "reasoningEffort": "low",
                    "agentsStates": states
                }
            }
        })
    };
    let mut subagent_events = |raw: Value| -> Vec<SubagentEvent> {
        let frame: CodexInboundFrame = serde_json::from_value(raw).unwrap();
        normalize_codex_frame(&f, &mut state, &frame)
            .into_iter()
            .filter_map(|(_, ev)| match ev.event {
                DriverEvent::Subagent { event } => Some(event),
                _ => None,
            })
            .collect()
    };

    subagent_events(collab("item/started", "spawnAgent", json!([]), json!({})));
    let spawned = subagent_events(collab(
        "item/completed",
        "spawnAgent",
        json!(["thread-kid"]),
        json!({"thread-kid": {"status": "pendingInit", "message": null}}),
    ));
    assert!(
        spawned.iter().any(|ev| matches!(
            ev,
            SubagentEvent::Spawned { child_id, nickname, role_label, .. }
                if child_id == "thread-kid"
                    && nickname == "Reply with exactly the word pong."
                    && role_label == "gpt-5.6-luna (low)"
        )),
        "a completed spawnAgent must register the child: {spawned:?}"
    );

    let waited = subagent_events(collab(
        "item/completed",
        "wait",
        json!(["thread-kid"]),
        json!({"thread-kid": {"status": "completed", "message": "pong"}}),
    ));
    assert!(waited.iter().any(|ev| matches!(
        ev,
        SubagentEvent::Updated { lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle), .. }
    )));

    let woke = subagent_events(collab(
        "item/started",
        "sendInput",
        json!(["thread-kid"]),
        json!({}),
    ));
    assert!(woke.iter().any(|ev| matches!(
        ev,
        SubagentEvent::Updated { lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Running), .. }
    )));
    let sent = subagent_events(collab(
        "item/completed",
        "sendInput",
        json!(["thread-kid"]),
        json!({"thread-kid": {"status": "completed", "message": "pong"}}),
    ));
    assert!(
        !sent.iter().any(|ev| matches!(
            ev,
            SubagentEvent::Updated { lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle), .. }
                | SubagentEvent::Completed { .. }
        )),
        "a stale sendInput snapshot must not settle the woken child: {sent:?}"
    );

    let closed = subagent_events(collab(
        "item/completed",
        "closeAgent",
        json!(["thread-kid"]),
        json!({"thread-kid": {"status": "completed", "message": "ping"}}),
    ));
    assert!(
        closed.iter().any(|ev| matches!(
            ev,
            SubagentEvent::Completed { child_id, .. } if child_id == "thread-kid"
        )),
        "closeAgent must retire the child even when its state reads completed: {closed:?}"
    );
    assert!(!state.is_known_lineage_thread("thread-kid"));
}

/// Live `claude 2.1.346`: a subagent reports through `SubagentHandback`, and the parent-only
/// `task_notification` summary merely points at that report.
#[test]
fn claude_subagent_handback_renders_as_child_reply_before_idle() {
    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("claude-handback-1".into()),
        active_human_turn_uuid: Some("turn-handback-1".into()),
        human_turn_started_on_wire: true,
        ..Default::default()
    };
    let f = fence("claude-handback-1");
    let mut run = |raw: Value| {
        let frame: ClaudeInboundFrame = serde_json::from_value(raw).unwrap();
        normalize_claude_frame(&f, &mut state, frame).unwrap()
    };
    run(json!({
        "type": "system",
        "subtype": "task_started",
        "task_id": "task_h1",
        "tool_use_id": "toolu_spawn_h1",
        "description": "Read-only check",
        "is_backgrounded": true,
        "task_type": "local_agent",
        "accepts_messages": true
    }));
    let handback = run(json!({
        "type": "assistant",
        "session_id": "claude-handback-1",
        "parent_tool_use_id": "toolu_spawn_h1",
        "message": {
            "id": "msg_child_h1",
            "content": [{
                "type": "tool_use",
                "id": "toolu_handback_h1",
                "name": "SubagentHandback",
                "input": {"message": "Two tray items: Show and Quit."}
            }]
        }
    }));
    assert!(
        handback.iter().any(|(is_ctrl, ev)| *is_ctrl
            && matches!(
                &ev.event,
                DriverEvent::AssistantSnapshot { text, .. } if text == "Two tray items: Show and Quit."
            )),
        "the handback report must render as the child's reply: {handback:?}"
    );
    assert!(
        !handback
            .iter()
            .any(|(_, ev)| matches!(&ev.event, DriverEvent::ToolStarted { .. })),
        "the handback must not render as a tool card"
    );
    let result = run(json!({
        "type": "user",
        "session_id": "claude-handback-1",
        "parent_tool_use_id": "toolu_spawn_h1",
        "message": {
            "role": "user",
            "content": [{
                "type": "tool_result",
                "tool_use_id": "toolu_handback_h1",
                "content": "Report delivered to your caller."
            }]
        }
    }));
    assert!(!result
        .iter()
        .any(|(_, ev)| matches!(&ev.event, DriverEvent::ToolCompleted { .. })));
    let finished = run(json!({
        "type": "system",
        "subtype": "task_notification",
        "task_id": "task_h1",
        "tool_use_id": "toolu_spawn_h1",
        "status": "completed",
        "summary": "This agent's report was delivered to you as a message. Read it there."
    }));
    assert!(
        !finished
            .iter()
            .any(|(_, ev)| matches!(&ev.event, DriverEvent::AssistantSnapshot { .. })),
        "the parent-only pointer summary must not be added to the child's chat"
    );
    assert!(finished.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                ..
            }
        }
    )));
}

/// Live Codex 26.1209 multi-agent v2 trace (`gpt-6-luna`, sanitized IDs): `completed` after each
/// child turn, `interacted` for a follow-up message, and `interrupted` for `close_agent`.
#[test]
fn codex_v2_subagent_parks_idle_wakes_on_interacted_and_retires_on_close() {
    let mut state = CodexNormalizerState {
        root_thread_id: Some("thread-root".into()),
        ..Default::default()
    };
    let f = fence("thread-root");
    let mut activity = |kind: &str, id: &str| -> Vec<SubagentEvent> {
        let frame: CodexInboundFrame = serde_json::from_value(json!({
            "method": "item/completed",
            "params": {
                "threadId": "thread-root",
                "turnId": "turn-root-1",
                "item": {
                    "type": "subAgentActivity",
                    "id": id,
                    "kind": kind,
                    "model": if kind == "started" { Some("gpt-6-luna") } else { None },
                    "reasoningEffort": if kind == "started" { Some("low") } else { None },
                    "agentThreadId": "thread-pong",
                    "agentPath": "/root/pong"
                }
            }
        }))
        .unwrap();
        normalize_codex_frame(&f, &mut state, &frame)
            .into_iter()
            .filter_map(|(_, ev)| match ev.event {
                DriverEvent::Subagent { event } => Some(event),
                _ => None,
            })
            .collect()
    };
    let lifecycle = |events: &[SubagentEvent]| -> Vec<String> {
        events
            .iter()
            .map(|ev| match ev {
                SubagentEvent::Spawned { nickname, .. } => format!("spawned:{nickname}"),
                SubagentEvent::Updated { lifecycle_state, .. } => format!("{lifecycle_state:?}"),
                SubagentEvent::Completed { .. } => "retired".to_owned(),
            })
            .collect()
    };

    assert_eq!(lifecycle(&activity("started", "call_spawn")), ["spawned:pong"]);
    assert_eq!(lifecycle(&activity("completed", "subagent-completed-1")), ["Some(Idle)"]);
    assert_eq!(lifecycle(&activity("interacted", "call_followup")), ["Some(Running)"]);
    assert_eq!(lifecycle(&activity("completed", "subagent-completed-2")), ["Some(Idle)"]);
    assert_eq!(lifecycle(&activity("interrupted", "call_close")), ["retired"]);
    // A follow-up to a closed agent puts it back on the roster.
    assert_eq!(lifecycle(&activity("interacted", "call_followup_2")), ["spawned:pong"]);
}
