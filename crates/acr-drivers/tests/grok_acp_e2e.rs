//! Live-captured E2E replay tests for `GenericAcpDriver::new(AcpVendor::Grok)` powered by
//! the official `agent-client-protocol` (`5.9.0`) Rust SDK.
//!
//! Replays the real sanitized 165-frame capture from `grok 1.0.116 agent stdio`
//! (`tests/fixtures/grok_acp/grok_1.0.116_acp_live_capture.ndjson`) over real `tokio::io::duplex`
//! pipes, verifying every Grok ACP quirk end-to-end:
//! 1. `initialize` omits `agentInfo` -> version from `_meta.agentVersion`, models from `_meta.modelState`, commands from `_meta.availableCommands`.
//! 2. `session/new` & `session/load` omit `modes` -> model & `reasoning_effort` handled via `configOptions`.
//! 3. Opening `tool_call` omits top-level `kind`/`status` -> resolved from `_meta["x.ai/tool"]` + `tool_call_update`.
//! 4. `session/load` replay frames carry `_meta.isReplay: true` -> suppressed cleanly without duplicating turns.
//! 5. `session/prompt` result `_meta.usage` (`inputTokens`, `outputTokens`, `cachedReadTokens`, `costUsdTicks`, `modelId`, `_meta.totalTokens`) -> emits `UsageReported` & `ContextMetricsUpdated`.
//! 6. `_x.ai/*` vendor notifications silently ignored.
//! 7. `run_btw` fails closed with `DriverError::Unsupported`.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

use acr_core::domain::{
    ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, TrustProfile,
};
use acr_core::ledgers::UsageCostSource;
use acr_core::runtime::ThreadScope;
use acr_drivers::btw::BtwDriverRequest;
use acr_drivers::{
    AcpVendor, AgentDriver, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest,
    GenericAcpDriver, ResumeBinding, TurnOutcome,
};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};

const LIVE_CAPTURE_NDJSON: &str =
    include_str!("fixtures/grok_acp/grok_1.0.116_acp_live_capture.ndjson");

struct CapturedEntry {
    dir: String,
    frame: Value,
}

fn load_capture() -> Vec<CapturedEntry> {
    LIVE_CAPTURE_NDJSON
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|line| {
            let v: Value = serde_json::from_str(line).expect("valid fixture json");
            CapturedEntry {
                dir: v["dir"].as_str().expect("dir").to_string(),
                frame: v["frame"].clone(),
            }
        })
        .collect()
}

/// Groups captured server (`dir == "in"`) frames by the client (`dir == "out"`) request they follow.
fn segment_capture_by_request(entries: &[CapturedEntry]) -> Vec<(String, Vec<Value>)> {
    let mut segments: Vec<(String, Vec<Value>)> = Vec::new();
    for entry in entries {
        if entry.dir == "out" {
            let method = entry
                .frame
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            segments.push((method, Vec::new()));
        } else if let Some(last) = segments.last_mut() {
            last.1.push(entry.frame.clone());
        }
    }
    segments
}

fn base_grok_launch_request(resume_binding: Option<ResumeBinding>) -> DriverLaunchRequest {
    DriverLaunchRequest {
        connection_id: "conn-grok-e2e".into(),
        seat_id: "seat-grok-e2e".into(),
        harness: HarnessKind::Grok,
        daemon_epoch: 1,
        conn_gen: 1,
        canonical_cwd: "/workspace/grok-e2e".into(),
        model_slug: String::new(),
        effort: None,
        approval_mode: ApprovalMode::Manual,
        autonomy_mode: AutonomyMode::WorkFocused,
        collaboration_mode: CollaborationMode::GuildSwarm,
        trust_profile: TrustProfile::UserTrusted,
        resume_binding,
        mcp_config_path: None,
        world_skill_dir: None,
        port_base: 44810,
        env_allowlist: BTreeMap::new(),
    }
}

#[tokio::test]
async fn grok_1_0_116_live_capture_full_e2e_turn_tools_usage_and_close() {
    let entries = load_capture();
    assert_eq!(entries.len(), 165, "expected full 165-frame live capture");
    let segments = segment_capture_by_request(&entries);
    // Segments 0..=4 are: initialize, session/new, session/prompt #1, session/prompt #2, session/close
    assert_eq!(segments[0].0, "initialize");
    assert_eq!(segments[1].0, "session/new");
    assert_eq!(segments[2].0, "session/prompt");
    assert_eq!(segments[3].0, "session/prompt");
    assert_eq!(segments[4].0, "session/close");

    let replay_segments: Vec<(String, Vec<Value>)> = segments[0..=4].to_vec();
    let (client_in, server_in) = tokio::io::duplex(256 * 1024);
    let (server_out, client_out) = tokio::io::duplex(256 * 1024);

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let mut line = String::new();
        let mut seen_methods = Vec::new();

        for (expected_method, server_frames) in replay_segments {
            line.clear();
            let n = reader.read_line(&mut line).await.expect("read client req");
            assert!(n > 0, "expected client request `{expected_method}`");
            let req: Value = serde_json::from_str(&line).expect("valid client jsonrpc");
            let method = req["method"].as_str().unwrap_or("").to_string();
            assert_eq!(
                method, expected_method,
                "client sent `{method}` instead of `{expected_method}`"
            );
            seen_methods.push(method);
            let req_id = req["id"].clone();

            for mut frame in server_frames {
                if frame.get("id").is_some() && frame.get("method").is_none() {
                    frame["id"] = req_id.clone();
                }
                let raw = format!("{}\n", serde_json::to_string(&frame).unwrap());
                writer.write_all(raw.as_bytes()).await.expect("write frame");
                writer.flush().await.expect("flush frame");
            }
        }
        seen_methods
    });

    let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Grok)
        .spawn_with_duplex(
            base_grok_launch_request(None),
            "1.0.116".into(),
            1,
            client_out,
            client_in,
            None,
        )
        .await
        .expect("spawn Grok ACP session over SDK transport");

    let fence = session.fence().clone();
    assert_eq!(
        fence.harness_session_id.as_deref(),
        Some("01a28fa6-1460-7361-a05a-fb11032ca85f")
    );

    // Verify bootstrap SessionBound & CommandCatalogDiscovered (from _meta.availableCommands)
    let mut saw_bound = false;
    let mut discovered_commands = Vec::new();
    let bootstrap_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while let Ok(Some(ev)) =
        tokio::time::timeout_at(bootstrap_deadline, channels.control.recv()).await
    {
        match ev.event {
            DriverEvent::SessionBound {
                harness_session_id,
                cli_version,
                ..
            } => {
                assert_eq!(harness_session_id, "01a28fa6-1460-7361-a05a-fb11032ca85f");
                assert_eq!(cli_version, "1.0.116");
                saw_bound = true;
            }
            DriverEvent::CommandCatalogDiscovered { entries } => {
                discovered_commands.extend(entries.into_iter().map(|e| e.command_id));
                break;
            }
            _ => {}
        }
    }
    assert!(saw_bound, "must emit SessionBound with _meta.agentVersion");
    assert!(
        discovered_commands.iter().any(|c| c == "skill:compact"),
        "must discover Grok _meta.availableCommands (`compact`), got {discovered_commands:?}"
    );
    assert!(
        discovered_commands.iter().any(|c| c == "skill:deep-research"),
        "must discover Grok _meta.availableCommands (`deep-research`), got {discovered_commands:?}"
    );

    // Turn 1: triggers read_file tool call (kind resolved from _meta["x.ai/tool"]),
    // agent_thought_chunk, agent_message_chunk, _x.ai/* vendor notifications, and _meta.usage!
    session
        .send_fenced(
            &fence,
            DriverRequest::StartTurn {
                client_request_id: "grok-turn-1".into(),
                prompt_text: "Read Cargo.toml and summarize".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .expect("start turn 1");

    let turn1_terminal;
    let mut turn1_usage = None;
    let mut turn1_context = None;
    let mut turn1_model = None;
    let mut turn1_tools_started = Vec::new();
    let mut turn1_tools_completed = Vec::new();
    let mut turn1_thinking = String::new();
    let mut turn1_assistant = String::new();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        tokio::select! {
            res = tokio::time::timeout_at(deadline, channels.control.recv()) => {
                let ev = res.expect("turn 1 control timeout").expect("control open");
                match ev.event {
                    DriverEvent::TurnModelReported { actual_model, .. } => {
                        turn1_model = Some(actual_model);
                    }
                    DriverEvent::UsageReported { sample } => {
                        turn1_usage = Some(sample);
                    }
                    DriverEvent::ContextMetricsUpdated { metrics } => {
                        turn1_context = Some(metrics);
                    }
                    DriverEvent::TurnTerminal { turn_id, outcome } => {
                        turn1_terminal = Some((turn_id, outcome));
                        break;
                    }
                    _ => {}
                }
            }
            Some(ev) = channels.deltas.recv() => {
                match ev.event {
                    DriverEvent::ToolStarted { tool_name, category, .. } => {
                        turn1_tools_started.push((tool_name, category));
                    }
                    DriverEvent::ToolCompleted { tool_call_id, succeeded, .. } => {
                        turn1_tools_completed.push((tool_call_id, succeeded));
                    }
                    DriverEvent::Thinking { text, .. } => {
                        turn1_thinking.push_str(&text);
                    }
                    DriverEvent::AssistantDelta { text_delta, .. } => {
                        turn1_assistant.push_str(&text_delta);
                    }
                    _ => {}
                }
            }
        }
    }
    // Drain any buffered display deltas queued ahead of TurnTerminal.
    while let Ok(ev) = channels.deltas.try_recv() {
        match ev.event {
            DriverEvent::ToolStarted {
                tool_name,
                category,
                ..
            } => {
                turn1_tools_started.push((tool_name, category));
            }
            DriverEvent::ToolCompleted {
                tool_call_id,
                succeeded,
                ..
            } => {
                turn1_tools_completed.push((tool_call_id, succeeded));
            }
            DriverEvent::Thinking { text, .. } => {
                turn1_thinking.push_str(&text);
            }
            DriverEvent::AssistantDelta { text_delta, .. } => {
                turn1_assistant.push_str(&text_delta);
            }
            _ => {}
        }
    }

    assert_eq!(
        turn1_terminal,
        Some(("grok-turn-1".into(), TurnOutcome::Completed))
    );
    assert_eq!(turn1_model.as_deref(), Some("grok-4.6"));
    assert!(
        turn1_tools_started
            .iter()
            .any(|(name, kind)| name == "read_file" && kind.as_deref() == Some("read")),
        "expected read_file with kind `read` from _meta[x.ai/tool], got {turn1_tools_started:?}"
    );
    assert!(
        turn1_tools_completed.iter().any(|(_, ok)| *ok),
        "expected completed read_file tool call, got {turn1_tools_completed:?}"
    );
    assert!(
        !turn1_thinking.is_empty(),
        "expected agent_thought_chunk deltas"
    );
    assert!(
        !turn1_assistant.is_empty(),
        "expected agent_message_chunk deltas"
    );

    let usage = turn1_usage.expect("must extract _meta.usage from session/prompt response");
    assert_eq!(usage.harness, HarnessKind::Grok);
    assert_eq!(usage.input_tokens, 38_958);
    assert_eq!(usage.output_tokens, 226);
    assert_eq!(usage.cache_read_tokens, 20_480);
    assert_eq!(usage.cost_source, UsageCostSource::Reported);
    let cost = usage.estimated_cost_usd.expect("costUsdTicks -> USD");
    assert!(
        (cost - 0.01650768).abs() < 1e-9,
        "unexpected cost USD: {cost}"
    );

    let ctx = turn1_context.expect("must emit ContextMetricsUpdated from _meta.totalTokens");
    assert_eq!(ctx.context_tokens_used, 19_790);
    assert_eq!(ctx.context_window_limit, 256_000);

    // Turn 2: triggers run_terminal_command + streaming in_progress updates + completion + usage!
    session
        .send_fenced(
            &fence,
            DriverRequest::StartTurn {
                client_request_id: "grok-turn-2".into(),
                prompt_text: "Run echo hi".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .expect("start turn 2");

    let turn2_terminal;
    let mut turn2_usage = None;
    let mut turn2_tools_started = Vec::new();
    let mut turn2_tools_completed = Vec::new();
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        tokio::select! {
            res = tokio::time::timeout_at(deadline2, channels.control.recv()) => {
                let ev = res.expect("turn 2 control timeout").expect("control open");
                match ev.event {
                    DriverEvent::UsageReported { sample } => turn2_usage = Some(sample),
                    DriverEvent::TurnTerminal { turn_id, outcome } => {
                        turn2_terminal = Some((turn_id, outcome));
                        break;
                    }
                    _ => {}
                }
            }
            Some(ev) = channels.deltas.recv() => {
                match ev.event {
                    DriverEvent::ToolStarted { tool_name, category, .. } => {
                        turn2_tools_started.push((tool_name, category));
                    }
                    DriverEvent::ToolCompleted { tool_call_id, succeeded, .. } => {
                        turn2_tools_completed.push((tool_call_id, succeeded));
                    }
                    _ => {}
                }
            }
        }
    }
    while let Ok(ev) = channels.deltas.try_recv() {
        match ev.event {
            DriverEvent::ToolStarted {
                tool_name,
                category,
                ..
            } => {
                turn2_tools_started.push((tool_name, category));
            }
            DriverEvent::ToolCompleted {
                tool_call_id,
                succeeded,
                ..
            } => {
                turn2_tools_completed.push((tool_call_id, succeeded));
            }
            _ => {}
        }
    }
    assert_eq!(
        turn2_terminal,
        Some(("grok-turn-2".into(), TurnOutcome::Completed))
    );
    assert!(turn2_usage.is_some(), "expected usage telemetry on turn 2");
    assert!(
        turn2_tools_started
            .iter()
            .any(|(name, _)| name == "run_terminal_command"),
        "expected run_terminal_command ToolStarted, got {turn2_tools_started:?}"
    );
    assert!(
        turn2_tools_completed.iter().any(|(_, ok)| *ok),
        "expected run_terminal_command ToolCompleted"
    );

    // Shutdown sends native `session/close`!
    session
        .send_fenced(&fence, DriverRequest::Shutdown)
        .await
        .expect("shutdown sends session/close");
    drop(session);

    let seen = server.await.expect("replay server exited cleanly");
    assert_eq!(
        seen,
        vec![
            "initialize",
            "session/new",
            "session/prompt",
            "session/prompt",
            "session/close",
        ]
    );
}

#[tokio::test]
async fn grok_1_0_116_live_capture_session_load_suppresses_is_replay_chunks() {
    let entries = load_capture();
    let segments = segment_capture_by_request(&entries);
    assert_eq!(segments[0].0, "initialize");
    assert_eq!(segments[5].0, "session/load");
    assert_eq!(segments[6].0, "session/close");

    // Strip `sessionCapabilities.resume` on initialize so the driver exercises `session/load`
    // against the exact captured lines 145..=165!
    let mut init_frames = segments[0].1.clone();
    if let Some(res) = init_frames[0].get_mut("result") {
        if let Some(sc) = res
            .get_mut("agentCapabilities")
            .and_then(|c| c.get_mut("sessionCapabilities"))
            .and_then(Value::as_object_mut)
        {
            sc.remove("resume");
        }
    }
    let replay_segments = vec![
        ("initialize".to_string(), init_frames),
        segments[5].clone(),
        segments[6].clone(),
    ];

    let (client_in, server_in) = tokio::io::duplex(256 * 1024);
    let (server_out, client_out) = tokio::io::duplex(256 * 1024);

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let mut line = String::new();
        for (expected_method, server_frames) in replay_segments {
            line.clear();
            let n = reader.read_line(&mut line).await.expect("read client req");
            assert!(n > 0, "expected client request `{expected_method}`");
            let req: Value = serde_json::from_str(&line).expect("valid client jsonrpc");
            assert_eq!(req["method"].as_str(), Some(expected_method.as_str()));
            let req_id = req["id"].clone();
            for mut frame in server_frames {
                if frame.get("id").is_some() && frame.get("method").is_none() {
                    frame["id"] = req_id.clone();
                }
                let raw = format!("{}\n", serde_json::to_string(&frame).unwrap());
                writer.write_all(raw.as_bytes()).await.expect("write frame");
                writer.flush().await.expect("flush frame");
            }
        }
    });

    let resume = ResumeBinding {
        harness_session_id: "01a28fa6-1460-7361-a05a-fb11032ca85f".into(),
        canonical_cwd: "/workspace/grok-e2e".into(),
        trust_profile: TrustProfile::UserTrusted,
        fork_session: false,
        claude_fork: None,
    };

    let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Grok)
        .spawn_with_duplex(
            base_grok_launch_request(Some(resume)),
            "1.0.116".into(),
            1,
            client_out,
            client_in,
            None,
        )
        .await
        .expect("session/load replay should succeed cleanly");

    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        while !*channels.startup_done.borrow() {
            if channels.startup_done.changed().await.is_err() {
                break;
            }
        }
    })
    .await;

    // Assert ZERO replayed assistant/thinking/tool deltas leaked from `_meta.isReplay: true`!
    while let Ok(ev) = channels.deltas.try_recv() {
        panic!(
            "replayed session/load chunk with `_meta.isReplay: true` must be suppressed, got {:?}",
            ev.event
        );
    }

    let fence = session.fence().clone();
    session
        .send_fenced(&fence, DriverRequest::Shutdown)
        .await
        .expect("shutdown after session/load");
    drop(session);
    server.await.expect("load replay server exited cleanly");
}

#[tokio::test]
async fn grok_acp_run_btw_fails_closed_as_unsupported() {
    let driver = GenericAcpDriver::new(AcpVendor::Grok);
    let (tx, _rx) = mpsc::channel(8);
    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let req = BtwDriverRequest {
        btw_id: "btw-grok-test".into(),
        seat_id: "seat-grok-e2e".into(),
        prompt: "What does this file do?".into(),
        canonical_cwd: PathBuf::from("/workspace/grok-e2e")
            .to_string_lossy()
            .into_owned(),
        model_slug: "grok-4.6".into(),
        effort: None,
        trust_profile: TrustProfile::UserTrusted,
        source_session_id: Some("01a28fa6-1460-7361-a05a-fb11032ca85f".into()),
        claude_resume_at: None,
        port_base: 44820,
    };
    let err = driver
        .run_btw(req, tx, cancel_rx)
        .await
        .expect_err("Grok ACP /btw must fail closed");
    assert!(
        matches!(err, DriverError::Unsupported(_)),
        "expected DriverError::Unsupported, got {err:?}"
    );
}

#[tokio::test]
async fn grok_initialize_meta_commands_are_dispatchable_before_first_prompt_and_cancel_request_releases_permission() {
    let entries = load_capture();
    let segments = segment_capture_by_request(&entries);
    let init_frames = segments[0].1.clone();
    let new_frames = segments[1].1.clone();

    let (client_in, server_in) = tokio::io::duplex(256 * 1024);
    let (server_out, client_out) = tokio::io::duplex(256 * 1024);

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let mut line = String::new();
        let mut saw_compact_prompt = false;
        let mut saw_cancelled_permission_reply = false;
        let mut saw_spurious_error_reply = false;

        // 1) initialize + session/new
        for (expected_method, server_frames) in [
            ("initialize", init_frames),
            ("session/new", new_frames),
        ] {
            line.clear();
            let n = reader.read_line(&mut line).await.expect("read req");
            assert!(n > 0);
            let req: Value = serde_json::from_str(&line).expect("json");
            assert_eq!(req["method"].as_str(), Some(expected_method));
            let req_id = req["id"].clone();
            for mut frame in server_frames {
                if frame.get("id").is_some() && frame.get("method").is_none() {
                    frame["id"] = req_id.clone();
                }
                let raw = format!("{}\n", serde_json::to_string(&frame).unwrap());
                writer.write_all(raw.as_bytes()).await.unwrap();
                writer.flush().await.unwrap();
            }
        }

        // 2) Expect `/compact` dispatched via `session/prompt` BEFORE any `available_commands_update`!
        line.clear();
        let n = reader.read_line(&mut line).await.expect("read compact prompt");
        assert!(n > 0);
        let req: Value = serde_json::from_str(&line).expect("json");
        assert_eq!(req["method"].as_str(), Some("session/prompt"));
        let prompt_text = req["params"]["prompt"][0]["text"].as_str().unwrap_or("");
        if prompt_text.starts_with("/compact") {
            saw_compact_prompt = true;
        }
        let prompt_id = req["id"].clone();

        // Send a permission request and immediately cancel it with standard ACP `$/cancel_request`
        // (`requestId`). Cooperative ACP requires a `{ outcome: { outcome: "cancelled" } }` reply
        // to the permission request BEFORE the peer sends the prompt result!
        let perm_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 9001,
            "method": "session/request_permission",
            "params": {
                "sessionId": "01a28fa6-1460-7361-a05a-fb11032ca85f",
                "toolCall": {
                    "toolCallId": "tc-cancel-9001",
                    "title": "Run shell command",
                    "kind": "execute"
                },
                "options": [
                    { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                    { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
                ]
            }
        });
        let cancel_notif = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "$/cancel_request",
            "params": { "requestId": 9001 }
        });
        for frame in [perm_req, cancel_notif] {
            let raw = format!("{}\n", serde_json::to_string(&frame).unwrap());
            writer.write_all(raw.as_bytes()).await.unwrap();
            writer.flush().await.unwrap();
        }

        // Wait for the client's cooperative cancelled reply to permission 9001 BEFORE sending the
        // prompt completion!
        line.clear();
        let n = tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
            .await
            .expect("timed out waiting for cancelled permission response")
            .expect("read permission reply");
        assert!(n > 0, "expected cancelled permission reply on wire");
        let reply: Value = serde_json::from_str(&line).expect("valid json reply");
        assert_eq!(reply.get("id"), Some(&serde_json::json!(9001)));
        if reply.get("error").is_some() {
            saw_spurious_error_reply = true;
        }
        if reply.pointer("/result/outcome/outcome").and_then(Value::as_str) == Some("cancelled") {
            saw_cancelled_permission_reply = true;
        }

        let prompt_res = serde_json::json!({
            "jsonrpc": "2.0",
            "id": prompt_id,
            "result": { "stopReason": "end_turn" }
        });
        let raw = format!("{}\n", serde_json::to_string(&prompt_res).unwrap());
        writer.write_all(raw.as_bytes()).await.unwrap();
        writer.flush().await.unwrap();

        // Read until shutdown (`session/close` or EOF) and ensure no spurious error reply for 9001.
        loop {
            line.clear();
            let n = reader.read_line(&mut line).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            if let Ok(val) = serde_json::from_str::<Value>(&line) {
                if val.get("id") == Some(&serde_json::json!(9001)) && val.get("error").is_some() {
                    saw_spurious_error_reply = true;
                }
                if val.get("method").and_then(Value::as_str) == Some("session/close") {
                    let close_res = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": val["id"],
                        "result": {}
                    });
                    let raw = format!("{}\n", serde_json::to_string(&close_res).unwrap());
                    let _ = writer.write_all(raw.as_bytes()).await;
                    let _ = writer.flush().await;
                    break;
                }
            }
        }
        (
            saw_compact_prompt,
            saw_cancelled_permission_reply,
            saw_spurious_error_reply,
        )
    });

    let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Grok)
        .spawn_with_duplex(
            base_grok_launch_request(None),
            "1.0.116".into(),
            1,
            client_out,
            client_in,
            None,
        )
        .await
        .expect("spawn Grok ACP session");

    let fence = session.fence().clone();
    session
        .send_fenced(
            &fence,
            DriverRequest::InvokeMappedRpc {
                command_id: "skill:compact".into(),
                args: String::new(),
                client_request_id: "compact-before-first-prompt".into(),
            },
        )
        .await
        .expect("initialize._meta.availableCommands `/compact` must be dispatchable immediately");

    let mut saw_external_cancel = false;
    let mut saw_terminal = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, channels.control.recv()).await {
        match ev.event {
            DriverEvent::ApprovalResolvedExternally { .. } => {
                saw_external_cancel = true;
            }
            DriverEvent::TurnTerminal { outcome, .. } => {
                assert_eq!(outcome, TurnOutcome::Completed);
                saw_terminal = true;
                break;
            }
            _ => {}
        }
    }
    assert!(
        saw_external_cancel,
        "standard ACP `$/cancel_request` with `requestId` must emit ApprovalResolvedExternally"
    );
    assert!(saw_terminal, "compact turn must complete cleanly");

    session
        .send_fenced(&fence, DriverRequest::Shutdown)
        .await
        .expect("shutdown");
    drop(session);

    let (saw_compact_prompt, saw_cancelled_permission_reply, saw_spurious_error_reply) =
        server.await.expect("server task");
    assert!(saw_compact_prompt, "expected `/compact` prompt on wire");
    assert!(
        saw_cancelled_permission_reply,
        "client must reply with cancelled permission outcome before prompt result"
    );
    assert!(
        !saw_spurious_error_reply,
        "releasing cancelled SDK permission responder must never send a spurious JSON-RPC error"
    );
}
