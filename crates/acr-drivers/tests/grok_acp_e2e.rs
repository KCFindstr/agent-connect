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
//! 7. Grok `/btw` enforces read-only CLI flags and denies write/tool permission requests over duplex.

use std::collections::BTreeMap;
use std::time::Duration;

use acr_core::domain::{
    ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, TrustProfile,
};
use acr_core::ledgers::UsageCostSource;
use acr_core::runtime::ThreadScope;
use acr_core::tool_command::ParsedToolOutput;
use acr_drivers::{
    AcpVendor, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest,
    GenericAcpDriver, ResumeBinding, SubagentEvent, TurnOutcome,
};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};

const LIVE_CAPTURE_NDJSON: &str =
    include_str!("fixtures/grok_acp/grok_1.0.116_acp_live_capture.ndjson");
const PLAN_AND_TOOLS_NDJSON: &str =
    include_str!("fixtures/grok_acp/08_plan_and_tools_turn.ndjson");
const ASK_USER_QUESTION_NDJSON: &str =
    include_str!("fixtures/grok_acp/09_ask_user_question_turn.ndjson");
const SUBAGENT_TURN_NDJSON: &str =
    include_str!("fixtures/grok_acp/10_subagent_turn.ndjson");
const CANCEL_AND_RESUME_NDJSON: &str =
    include_str!("fixtures/grok_acp/11_cancel_and_resume.ndjson");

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
    assert_eq!(usage.input_tokens, 18_478);
    assert_eq!(
        usage.input_tokens + usage.cache_read_tokens + usage.output_tokens,
        39_184
    );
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
async fn grok_acp_btw_enforces_read_only_args_and_rejects_writes_and_tools_over_duplex() {
    use acr_drivers::btw::{BtwDriverEvent, BtwSessionOpenRequest, BtwTurnRequest};
    use serde_json::json;

    // 1. Verify hard read-only CLI launch flags without touching any host binary.
    let args = acr_drivers::acp::build_grok_btw_args();
    assert!(args.windows(2).any(|w| w == ["--permission-mode", "plan"]));
    assert!(args.windows(2).any(|w| w == ["--deny", "bash"]));
    assert!(args.windows(2).any(|w| w == ["--deny", "mcp__*"]));
    assert!(args.iter().any(|a| a == "--disable-web-search"));
    assert!(args.iter().any(|a| a == "--no-subagents"));
    assert!(args.iter().any(|a| a == "--no-memory"));
    assert!(args.windows(3).any(|w| w == ["agent", "--no-leader", "stdio"]));

    // 2. Drive the full Grok `/btw` fork, permission gate, multi-turn, and cleanup over duplex.
    let temp_root =
        std::env::temp_dir().join(format!("acr-grok-btw-e2e-{}", uuid::Uuid::new_v4()));
    let worktree = temp_root.join("repo");
    let inside_file = worktree.join("src").join("lib.rs");
    let outside_file = temp_root.join("outside.txt");
    std::fs::create_dir_all(inside_file.parent().unwrap()).unwrap();
    std::fs::write(&inside_file, "pub fn ok() {}\n").unwrap();
    std::fs::write(&outside_file, "secret\n").unwrap();

    let (client_in, server_in) = tokio::io::duplex(256 * 1024);
    let (server_out, client_out) = tokio::io::duplex(256 * 1024);
    let inside_str = inside_file.to_string_lossy().into_owned();
    let outside_str = outside_file.to_string_lossy().into_owned();

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let mut line = String::new();
        let mut perm_outcomes = Vec::<(String, String, Option<String>)>::new();
        let mut saw_session_close = false;
        let mut saw_fork_delete = false;
        let mut prompt_turns = 0u32;

        loop {
            line.clear();
            let n = reader.read_line(&mut line).await.expect("read req");
            if n == 0 {
                break;
            }
            let frame: Value = serde_json::from_str(line.trim()).expect("json");
            let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
            let id = frame.get("id").cloned();

            match method {
                "initialize" => {
                    let reply = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": 1,
                            "agentCapabilities": { "loadSession": true, "promptCapabilities": {} },
                            "_meta": { "agentVersion": "1.0.116" }
                        }
                    });
                    writer.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                    writer.flush().await.unwrap();
                }
                "_x.ai/session/fork" => {
                    assert_eq!(
                        frame["params"]["sourceSessionId"].as_str(),
                        Some("01a28fa6-1460-7361-a05a-fb11032ca85f")
                    );
                    let reply = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "newSessionId": "grok-fork-ro-1" }
                    });
                    writer.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                    writer.flush().await.unwrap();
                }
                "session/resume" => {
                    assert_eq!(frame["params"]["sessionId"].as_str(), Some("grok-fork-ro-1"));
                    let reply = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "sessionId": "grok-fork-ro-1",
                            "modes": {
                                "currentModeId": "plan",
                                "availableModes": [{ "id": "plan", "name": "Plan" }]
                            }
                        }
                    });
                    writer.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                    writer.flush().await.unwrap();
                }
                "session/prompt" => {
                    prompt_turns += 1;
                    if prompt_turns == 1 {
                        let probes = [
                            ("edit", "edit", Some(inside_str.as_str()), true),
                            ("execute", "execute", None, true),
                            ("read_inside", "read", Some(inside_str.as_str()), true),
                            ("read_outside", "read", Some(outside_str.as_str()), true),
                            ("edit_no_reject", "edit", Some(inside_str.as_str()), false),
                        ];
                        for (idx, (label, kind, loc, include_reject)) in probes.into_iter().enumerate() {
                            let req_id = 900 + idx as i64;
                            let locations = loc
                                .map(|p| json!([{ "path": p }]))
                                .unwrap_or_else(|| json!([]));
                            let options = if include_reject {
                                json!([
                                    { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
                                    { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
                                ])
                            } else {
                                json!([
                                    { "optionId": "allow", "name": "Allow", "kind": "allow_once" }
                                ])
                            };
                            let perm = json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "method": "session/request_permission",
                                "params": {
                                    "sessionId": "grok-fork-ro-1",
                                    "toolCall": {
                                        "toolCallId": format!("tc-{label}"),
                                        "title": label,
                                        "kind": kind,
                                        "locations": locations
                                    },
                                    "options": options
                                }
                            });
                            writer.write_all(format!("{perm}\n").as_bytes()).await.unwrap();
                            writer.flush().await.unwrap();

                            line.clear();
                            assert!(reader.read_line(&mut line).await.unwrap() > 0);
                            let resp: Value = serde_json::from_str(line.trim()).unwrap();
                            assert_eq!(resp["id"], req_id);
                            let outcome = resp["result"]["outcome"]["outcome"]
                                .as_str()
                                .unwrap_or("")
                                .to_owned();
                            let option_id = resp["result"]["outcome"]["optionId"]
                                .as_str()
                                .map(str::to_owned);
                            perm_outcomes.push((label.to_owned(), outcome, option_id));
                        }
                    }

                    let chunk = json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "grok-fork-ro-1",
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": {
                                    "type": "text",
                                    "text": format!("grok-turn-{prompt_turns}")
                                }
                            }
                        }
                    });
                    let done = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "stopReason": "end_turn" }
                    });
                    writer
                        .write_all(format!("{chunk}\n{done}\n").as_bytes())
                        .await
                        .unwrap();
                    writer.flush().await.unwrap();
                }
                "session/close" => {
                    assert_eq!(frame["params"]["sessionId"].as_str(), Some("grok-fork-ro-1"));
                    saw_session_close = true;
                    let reply = json!({ "jsonrpc": "2.0", "id": id, "result": {} });
                    writer.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                    writer.flush().await.unwrap();
                }
                "_x.ai/session/delete" => {
                    assert_eq!(frame["params"]["sessionId"].as_str(), Some("grok-fork-ro-1"));
                    saw_fork_delete = true;
                    let reply = json!({ "jsonrpc": "2.0", "id": id, "result": {} });
                    writer.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                    writer.flush().await.unwrap();
                    break;
                }
                _ => {
                    if let Some(id) = id {
                        let reply = json!({ "jsonrpc": "2.0", "id": id, "result": {} });
                        writer.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                        writer.flush().await.unwrap();
                    }
                }
            }
        }
        (perm_outcomes, saw_session_close, saw_fork_delete, prompt_turns)
    });

    let driver = GenericAcpDriver::new(AcpVendor::Grok);
    let session = driver
        .open_btw_session_with_duplex(
            BtwSessionOpenRequest {
                btw_id: "btw-grok-test".into(),
                seat_id: "seat-grok-e2e".into(),
                canonical_cwd: worktree.to_string_lossy().into_owned(),
                model_slug: String::new(),
                effort: None,
                trust_profile: TrustProfile::UserTrusted,
                source_session_id: Some("01a28fa6-1460-7361-a05a-fb11032ca85f".into()),
                claude_resume_at: None,
                port_base: 44820,
                turn_timeout: Duration::from_secs(30),
            },
            client_out,
            client_in,
        )
        .await
        .expect("open Grok /btw over duplex");
    assert!(session.forked_from_session());

    for turn_no in [1u32, 2u32] {
        let (tx, mut rx) = mpsc::channel(32);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        session
            .ask(
                BtwTurnRequest {
                    turn_key: format!("btw-grok-t{turn_no}"),
                    turn_number: turn_no,
                    prompt: format!("question {turn_no}"),
                    attachments: vec![],
                    mentions: vec![],
                },
                tx,
                cancel_rx,
            )
            .await
            .expect("grok btw turn succeeds");
        let mut saw_text = false;
        let mut saw_completed = false;
        while let Ok(ev) = rx.try_recv() {
            match ev {
                BtwDriverEvent::Chat(inner) => {
                    if let DriverEvent::AssistantDelta { text_delta, .. } = *inner {
                        if text_delta.contains(&format!("grok-turn-{turn_no}")) {
                            saw_text = true;
                        }
                    }
                }
                BtwDriverEvent::Completed => saw_completed = true,
                _ => {}
            }
        }
        assert!(saw_text && saw_completed);
    }

    session.close().await;
    let (perm_outcomes, saw_session_close, saw_fork_delete, prompt_turns) =
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("duplex server finished")
            .unwrap();

    assert_eq!(prompt_turns, 2);
    assert_eq!(
        perm_outcomes,
        vec![
            ("edit".into(), "selected".into(), Some("deny".into())),
            ("execute".into(), "selected".into(), Some("deny".into())),
            ("read_inside".into(), "selected".into(), Some("allow".into())),
            ("read_outside".into(), "selected".into(), Some("deny".into())),
            ("edit_no_reject".into(), "cancelled".into(), None),
        ],
        "Grok /btw must deny edits, bash/execute, and outside-worktree reads (selecting reject_once or cancelling) while allowing in-worktree reads"
    );
    assert!(saw_session_close, "close must issue session/close");
    assert!(saw_fork_delete, "close must clean up forked Grok session via _x.ai/session/delete");

    let _ = std::fs::remove_dir_all(&temp_root);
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

fn load_fixture_ndjson(raw: &str) -> Vec<CapturedEntry> {
    raw.lines()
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

/// Groups captured server (`dir == "in"`) frames by each client (`dir == "out"`) JSON-RPC request
/// (`method` present), preserving the original request `id` so response remapping never alters
/// unrelated stray response frames (e.g. `"skills-reload"`).
fn segment_fixture_by_request(entries: &[CapturedEntry]) -> Vec<(String, Option<Value>, Vec<Value>)> {
    let mut segments: Vec<(String, Option<Value>, Vec<Value>)> = Vec::new();
    for entry in entries {
        if entry.dir == "out" {
            if let Some(method) = entry.frame.get("method").and_then(Value::as_str) {
                segments.push((method.to_string(), entry.frame.get("id").cloned(), Vec::new()));
            }
        } else if entry.dir == "in" {
            if let Some(last) = segments.last_mut() {
                last.2.push(entry.frame.clone());
            }
        }
    }
    segments
}

fn fast_grok_launch_request(resume_binding: Option<ResumeBinding>) -> DriverLaunchRequest {
    DriverLaunchRequest {
        model_slug: "grok-4.7-build-fast".into(),
        effort: Some("low".into()),
        canonical_cwd: "/workspace/grok-probe".into(),
        ..base_grok_launch_request(resume_binding)
    }
}

#[tokio::test]
async fn grok_1_0_116_plan_tools_diffs_and_structured_outputs_e2e() {
    assert_eq!(
        AcpVendor::Grok.base_args(),
        vec!["agent", "--no-leader", "stdio"],
        "Grok seats must pass --no-leader so seats do not collide on ~/.grok/leader.sock"
    );

    let entries = load_fixture_ndjson(PLAN_AND_TOOLS_NDJSON);
    let segments = segment_fixture_by_request(&entries);
    assert_eq!(segments.len(), 7);
    assert_eq!(segments[0].0, "initialize");
    assert_eq!(segments[1].0, "session/new");
    assert_eq!(segments[2].0, "session/set_config_option");
    assert_eq!(segments[3].0, "session/set_config_option");
    assert_eq!(segments[4].0, "session/prompt");
    assert_eq!(segments[5].0, "session/prompt");
    assert_eq!(segments[6].0, "session/close");

    let (client_in, server_in) = tokio::io::duplex(256 * 1024);
    let (server_out, client_out) = tokio::io::duplex(256 * 1024);

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let mut line = String::new();
        for (expected_method, orig_id, server_frames) in segments {
            line.clear();
            let n = reader.read_line(&mut line).await.expect("read client req");
            assert!(n > 0, "expected client request `{expected_method}`");
            let req: Value = serde_json::from_str(&line).expect("valid client jsonrpc");
            assert_eq!(req["method"].as_str(), Some(expected_method.as_str()));
            let req_id = req["id"].clone();
            for mut frame in server_frames {
                if frame.get("method").is_none()
                    && orig_id.is_some()
                    && frame.get("id") == orig_id.as_ref()
                {
                    frame["id"] = req_id.clone();
                }
                let raw = format!("{}\n", serde_json::to_string(&frame).unwrap());
                writer.write_all(raw.as_bytes()).await.expect("write frame");
                writer.flush().await.expect("flush frame");
            }
        }
    });

    let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Grok)
        .spawn_with_duplex(
            fast_grok_launch_request(None),
            "1.0.116".into(),
            1,
            client_out,
            client_in,
            None,
        )
        .await
        .expect("spawn Grok ACP session");

    let fence = session.fence().clone();
    let mut saw_plan_command = false;
    let bootstrap_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while let Ok(Some(ev)) =
        tokio::time::timeout_at(bootstrap_deadline, channels.control.recv()).await
    {
        if let DriverEvent::CommandCatalogDiscovered { entries } = ev.event {
            saw_plan_command = entries.iter().any(|e| e.command_id == "plan");
            break;
        }
    }
    assert!(
        saw_plan_command,
        "Grok must advertise native `plan` mode support even when session/new omits `modes`"
    );

    // Turn 1: todo_write + ACP `plan` + read_file
    session
        .send_fenced(
            &fence,
            DriverRequest::StartTurn {
                client_request_id: "grok-plan-turn-1".into(),
                prompt_text: "Create a 3-step plan and read sample.txt".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .expect("start turn 1");

    let mut task_lists: Vec<Vec<String>> = Vec::new();
    let deadline1 = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let ev = tokio::time::timeout_at(deadline1, channels.control.recv())
            .await
            .expect("turn 1 timeout")
            .expect("control open");
        match ev.event {
            DriverEvent::TaskListUpdated { items, .. } => {
                task_lists.push(items.into_iter().map(|i| i.content).collect());
            }
            DriverEvent::TurnTerminal { outcome, .. } => {
                assert_eq!(outcome, TurnOutcome::Completed);
                break;
            }
            _ => {}
        }
    }
    while channels.deltas.try_recv().is_ok() {}
    assert!(
        task_lists
            .iter()
            .any(|items| items == &vec!["Read sample.txt", "Compute sum", "Reply"]),
        "expected ACP `plan` entries normalized into TaskListUpdated, got {task_lists:?}"
    );

    // Turn 2: write (whole_file=true) + search_replace (whole_file=false) + Bash (clean summary)
    session
        .send_fenced(
            &fence,
            DriverRequest::StartTurn {
                client_request_id: "grok-tools-turn-2".into(),
                prompt_text: "Write output.txt, edit sum=6, run echo grok-probe-ok".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .expect("start turn 2");

    let mut file_edits: Vec<(String, bool, Option<String>, Option<String>)> = Vec::new();
    let mut tool_summaries: Vec<Option<String>> = Vec::new();
    let mut tool_parsed: Vec<Option<ParsedToolOutput>> = Vec::new();
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        tokio::select! {
            res = tokio::time::timeout_at(deadline2, channels.control.recv()) => {
                let ev = res.expect("turn 2 timeout").expect("control open");
                match ev.event {
                    DriverEvent::FileEdited { path, whole_file, before, after, .. } => {
                        file_edits.push((path, whole_file, before, after));
                    }
                    DriverEvent::TurnTerminal { outcome, .. } => {
                        assert_eq!(outcome, TurnOutcome::Completed);
                        break;
                    }
                    _ => {}
                }
            }
            Some(ev) = channels.deltas.recv() => {
                if let DriverEvent::ToolCompleted { output_summary, parsed_output, .. } = ev.event {
                    tool_summaries.push(output_summary);
                    tool_parsed.push(parsed_output);
                }
            }
        }
    }
    while let Ok(ev) = channels.deltas.try_recv() {
        if let DriverEvent::ToolCompleted {
            output_summary,
            parsed_output,
            ..
        } = ev.event
        {
            tool_summaries.push(output_summary);
            tool_parsed.push(parsed_output);
        }
    }

    assert!(
        file_edits
            .iter()
            .any(|(p, whole, _, _)| p.ends_with("output.txt") && *whole),
        "write file creation must emit FileEdited with whole_file=true, got {file_edits:?}"
    );
    assert!(
        file_edits.iter().any(|(p, whole, before, after)| {
            p.ends_with("output.txt")
                && !*whole
                && before.as_deref() == Some("sum=6")
                && after.as_deref() == Some("sum=6_ok")
        }),
        "search_replace partial hunk must emit FileEdited with whole_file=false, got {file_edits:?}"
    );
    assert!(
        tool_summaries.iter().any(|s| {
            s.as_deref()
                .is_some_and(|text| text.contains("grok-probe-ok") && !text.contains("[103,"))
        }),
        "Bash ToolCompleted must emit clean output_for_prompt summary without byte-array JSON, got {tool_summaries:?}"
    );
    assert!(
        tool_parsed.iter().any(|p| matches!(
            p,
            Some(ParsedToolOutput::Text { text, .. })
                if text.contains("grok-probe-ok") && !text.contains("[103,")
        )),
        "Bash ToolCompleted parsed_output must be the clean output_for_prompt text, got {tool_parsed:?}"
    );

    session
        .send_fenced(&fence, DriverRequest::Shutdown)
        .await
        .expect("shutdown");
    drop(session);
    server.await.expect("server exited cleanly");
}

#[tokio::test]
async fn grok_1_0_116_ask_user_question_live_round_trip_e2e() {
    let entries = load_fixture_ndjson(ASK_USER_QUESTION_NDJSON);
    let segments = segment_fixture_by_request(&entries);
    assert_eq!(segments.len(), 6);
    assert_eq!(segments[4].0, "session/prompt");
    assert_eq!(segments[5].0, "session/close");

    let (client_in, server_in) = tokio::io::duplex(256 * 1024);
    let (server_out, client_out) = tokio::io::duplex(256 * 1024);

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let mut line = String::new();
        let mut received_ask_reply: Option<Value> = None;

        for (expected_method, orig_id, server_frames) in segments {
            line.clear();
            let n = reader.read_line(&mut line).await.expect("read client req");
            assert!(n > 0, "expected client request `{expected_method}`");
            let req: Value = serde_json::from_str(&line).expect("valid client jsonrpc");
            assert_eq!(req["method"].as_str(), Some(expected_method.as_str()));
            let req_id = req["id"].clone();

            for mut frame in server_frames {
                if frame.get("method").is_none()
                    && orig_id.is_some()
                    && frame.get("id") == orig_id.as_ref()
                {
                    frame["id"] = req_id.clone();
                }
                let is_ask_req =
                    frame.get("method").and_then(Value::as_str) == Some("_x.ai/ask_user_question");
                let raw = format!("{}\n", serde_json::to_string(&frame).unwrap());
                writer.write_all(raw.as_bytes()).await.expect("write frame");
                writer.flush().await.expect("flush frame");

                if is_ask_req {
                    // Wait for the client's real JSON-RPC reply to `_x.ai/ask_user_question`!
                    line.clear();
                    let rn = reader
                        .read_line(&mut line)
                        .await
                        .expect("read ask_user_question reply");
                    assert!(rn > 0, "expected client reply to _x.ai/ask_user_question");
                    received_ask_reply = Some(serde_json::from_str(&line).expect("valid reply"));
                }
            }
        }
        received_ask_reply
    });

    let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Grok)
        .spawn_with_duplex(
            fast_grok_launch_request(None),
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
            DriverRequest::StartTurn {
                client_request_id: "grok-ask-turn-1".into(),
                prompt_text: "Ask me A or B".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .expect("start ask turn");

    let mut assistant_text = String::new();
    let mut ask_tool_summary: Option<String> = None;
    let mut ask_tool_parsed: Option<ParsedToolOutput> = None;
    let mut saw_question = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        tokio::select! {
            res = tokio::time::timeout_at(deadline, channels.control.recv()) => {
                let ev = res.expect("ask turn timeout").expect("control open");
                match ev.event {
                    DriverEvent::UserInputRequested { payload } => {
                        saw_question = true;
                        assert_eq!(payload.questions.len(), 1);
                        assert_eq!(payload.questions[0].question_id, "q-0");
                        assert_eq!(payload.questions[0].prompt, "Pick A or B?");
                        // Option IDs are opaque positions; the label goes back to Grok on reply.
                        let option_ids: Vec<&str> = payload.questions[0]
                            .options
                            .iter()
                            .map(|o| o.id.as_str())
                            .collect();
                        assert_eq!(option_ids, ["__grok_opt_0", "__grok_opt_1"]);
                        assert_eq!(payload.questions[0].options[0].label, "A");
                        let mut answers = BTreeMap::new();
                        answers.insert("q-0".to_string(), vec!["__grok_opt_0".to_string()]);
                        session
                            .send_fenced(
                                &fence,
                                DriverRequest::SubmitUserInput {
                                    native_request_id: payload.native_request_id,
                                    answers,
                                    contains_secret: false,
                                },
                            )
                            .await
                            .expect("submit ask_user_question answer");
                    }
                    DriverEvent::TurnTerminal { outcome, .. } => {
                        assert_eq!(outcome, TurnOutcome::Completed);
                        break;
                    }
                    _ => {}
                }
            }
            Some(ev) = channels.deltas.recv() => {
                match ev.event {
                    DriverEvent::AssistantDelta { text_delta, .. } => {
                        assistant_text.push_str(&text_delta);
                    }
                    DriverEvent::ToolCompleted { succeeded: true, output_summary, parsed_output, .. } => {
                        ask_tool_summary = output_summary;
                        ask_tool_parsed = parsed_output;
                    }
                    _ => {}
                }
            }
        }
    }
    while let Ok(ev) = channels.deltas.try_recv() {
        match ev.event {
            DriverEvent::AssistantDelta { text_delta, .. } => assistant_text.push_str(&text_delta),
            DriverEvent::ToolCompleted {
                succeeded: true,
                output_summary,
                parsed_output,
                ..
            } => {
                ask_tool_summary = output_summary;
                ask_tool_parsed = parsed_output;
            }
            _ => {}
        }
    }

    assert!(saw_question, "must emit UserInputRequested for _x.ai/ask_user_question");
    assert!(
        assistant_text.contains("CHOSEN:A"),
        "expected final assistant reply CHOSEN:A, got `{assistant_text}`"
    );
    assert!(
        ask_tool_summary
            .as_deref()
            .is_some_and(|s| s.contains("User has answered your questions")),
        "expected clean AskUserQuestion output_summary, got {ask_tool_summary:?}"
    );
    assert!(
        matches!(
            &ask_tool_parsed,
            Some(ParsedToolOutput::Text { text, .. })
                if text.contains("User has answered your questions")
        ),
        "expected clean AskUserQuestion parsed_output, got {ask_tool_parsed:?}"
    );

    session
        .send_fenced(&fence, DriverRequest::Shutdown)
        .await
        .expect("shutdown");
    drop(session);

    let reply = server
        .await
        .expect("server exited cleanly")
        .expect("server must receive reply to _x.ai/ask_user_question");
    assert_eq!(reply["id"], serde_json::json!(0));
    assert_eq!(
        reply["result"],
        serde_json::json!({
            "outcome": "accepted",
            "answers": { "Pick A or B?": "A" }
        })
    );
}

#[tokio::test]
async fn grok_1_0_116_subagent_live_child_stream_and_single_usage_e2e() {
    let entries = load_fixture_ndjson(SUBAGENT_TURN_NDJSON);
    let segments = segment_fixture_by_request(&entries);
    assert_eq!(segments.len(), 6);
    assert_eq!(segments[4].0, "session/prompt");
    assert_eq!(segments[5].0, "session/close");

    let (client_in, server_in) = tokio::io::duplex(256 * 1024);
    let (server_out, client_out) = tokio::io::duplex(256 * 1024);

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let mut line = String::new();
        for (expected_method, orig_id, server_frames) in segments {
            line.clear();
            let n = reader.read_line(&mut line).await.expect("read client req");
            assert!(n > 0, "expected client request `{expected_method}`");
            let req: Value = serde_json::from_str(&line).expect("valid client jsonrpc");
            assert_eq!(req["method"].as_str(), Some(expected_method.as_str()));
            let req_id = req["id"].clone();
            for mut frame in server_frames {
                // Skip unrelated stray responses (like `"skills-reload"`) so only the actual
                // RPC response is remapped to `req_id`.
                if frame.get("method").is_none() {
                    if orig_id.is_some() && frame.get("id") == orig_id.as_ref() {
                        frame["id"] = req_id.clone();
                    } else {
                        continue;
                    }
                }
                let raw = format!("{}\n", serde_json::to_string(&frame).unwrap());
                writer.write_all(raw.as_bytes()).await.expect("write frame");
                writer.flush().await.expect("flush frame");
            }
        }
    });

    let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Grok)
        .spawn_with_duplex(
            fast_grok_launch_request(None),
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
            DriverRequest::StartTurn {
                client_request_id: "grok-subagent-turn-1".into(),
                prompt_text: "Delegate sample.txt beta lookup to explore subagent".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .expect("start subagent turn");

    let mut spawned_child_id: Option<String> = None;
    let mut completed_summary: Option<String> = None;
    let mut child_tools_started: Vec<(Option<String>, String, Option<String>)> = Vec::new();
    let mut child_tools_completed: Vec<(Option<String>, Option<String>, Option<ParsedToolOutput>)> = Vec::new();
    let mut child_snapshot_text: Option<String> = None;
    let mut usage_samples = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        tokio::select! {
            res = tokio::time::timeout_at(deadline, channels.control.recv()) => {
                let ev = res.expect("subagent turn timeout").expect("control open");
                match ev.event {
                    DriverEvent::Subagent { event: SubagentEvent::Spawned { child_id, .. } } => {
                        spawned_child_id = Some(child_id);
                    }
                    DriverEvent::Subagent { event: SubagentEvent::Completed { summary, .. } } => {
                        completed_summary = summary;
                    }
                    DriverEvent::UsageReported { sample } => {
                        usage_samples.push((
                            sample.input_tokens,
                            sample.cache_read_tokens,
                            sample.cache_write_tokens,
                            sample.output_tokens,
                        ));
                    }
                    DriverEvent::TurnTerminal { outcome, .. } => {
                        assert_eq!(outcome, TurnOutcome::Completed);
                        break;
                    }
                    _ => {}
                }
            }
            Some(ev) = channels.snapshots.recv() => {
                if let (ThreadScope::Child { .. }, DriverEvent::AssistantSnapshot { text, .. }) =
                    (&ev.thread_scope, ev.event)
                {
                    child_snapshot_text = Some(text);
                }
            }
            Some(ev) = channels.deltas.recv() => {
                match (&ev.thread_scope, ev.event) {
                    (
                        ThreadScope::Child { native_thread_id, .. },
                        DriverEvent::ToolStarted { child_id, tool_name, .. },
                    ) => {
                        child_tools_started.push((child_id, tool_name, native_thread_id.clone()));
                    }
                    (
                        ThreadScope::Child { .. },
                        DriverEvent::ToolCompleted { child_id, output_summary, parsed_output, .. },
                    ) => {
                        child_tools_completed.push((child_id, output_summary, parsed_output));
                    }
                    _ => {}
                }
            }
        }
    }
    while let Ok(ev) = channels.snapshots.try_recv() {
        if let (ThreadScope::Child { .. }, DriverEvent::AssistantSnapshot { text, .. }) =
            (&ev.thread_scope, ev.event)
        {
            child_snapshot_text = Some(text);
        }
    }
    while let Ok(ev) = channels.deltas.try_recv() {
        match (&ev.thread_scope, ev.event) {
            (
                ThreadScope::Child {
                    native_thread_id, ..
                },
                DriverEvent::ToolStarted {
                    child_id,
                    tool_name,
                    ..
                },
            ) => child_tools_started.push((child_id, tool_name, native_thread_id.clone())),
            (
                ThreadScope::Child { .. },
                DriverEvent::ToolCompleted {
                    child_id,
                    output_summary,
                    parsed_output,
                    ..
                },
            ) => child_tools_completed.push((child_id, output_summary, parsed_output)),
            _ => {}
        }
    }

    let child_id = spawned_child_id.expect("spawn_subagent must emit SubagentEvent::Spawned");
    assert!(
        child_tools_started.iter().any(|(cid, name, native)| {
            cid.as_deref() == Some(child_id.as_str())
                && name == "read_file"
                && native.as_deref() == Some("01a294be-6dd4-78a3-bcdf-12f69e60d12b")
        }),
        "live child session/update ToolCall must route to ThreadScope::Child, got {child_tools_started:?}"
    );
    assert!(
        child_tools_completed.iter().any(|(cid, summary, parsed)| {
            cid.as_deref() == Some(child_id.as_str())
                && summary
                    .as_deref()
                    .is_some_and(|s| s.contains("beta=2") && !s.contains("FileContent"))
                && matches!(
                    parsed,
                    Some(ParsedToolOutput::Text { text, .. })
                        if text.contains("beta=2") && !text.contains("FileContent")
                )
        }),
        "live child ToolCompleted must carry clean ReadFile summary, got {child_tools_completed:?}"
    );
    assert_eq!(
        completed_summary.as_deref(),
        Some("2"),
        "SubagentCompleted must extract clean `output` instead of raw JSON"
    );
    assert_eq!(child_snapshot_text.as_deref(), Some("2"));
    assert_eq!(
        usage_samples,
        vec![(64_121 - 52_480, 52_480, 0, 595)],
        "UsageReported must fire exactly once from parent session/prompt (no child double-count)"
    );

    session
        .send_fenced(&fence, DriverRequest::Shutdown)
        .await
        .expect("shutdown");
    drop(session);
    server.await.expect("server exited cleanly");
}

#[tokio::test]
async fn grok_1_0_116_cancel_mid_turn_and_session_resume_e2e() {
    let entries = load_fixture_ndjson(CANCEL_AND_RESUME_NDJSON);
    let split_idx = entries
        .iter()
        .position(|e| e.dir == "meta")
        .expect("fresh_resume_process marker");
    let cancel_entries = &entries[..split_idx];
    let resume_entries = &entries[split_idx + 1..];

    // Part A: Mid-turn `session/cancel` -> `stopReason: "cancelled"` -> `TurnOutcome::Cancelled`.
    let cancel_segments = segment_fixture_by_request(cancel_entries);
    // Segments: initialize, session/new, set_config(model), set_config(effort),
    // session/prompt (frames before cancel), session/cancel (frames after cancel incl. prompt resp),
    // session/close.
    assert_eq!(cancel_segments.len(), 7);
    assert_eq!(cancel_segments[4].0, "session/prompt");
    assert_eq!(cancel_segments[5].0, "session/cancel");
    assert_eq!(cancel_segments[6].0, "session/close");

    let (client_in, server_in) = tokio::io::duplex(256 * 1024);
    let (server_out, client_out) = tokio::io::duplex(256 * 1024);

    let cancel_server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let mut line = String::new();
        let mut prompt_req_id: Option<Value> = None;
        let mut prompt_orig_id: Option<Value> = None;

        for (expected_method, orig_id, server_frames) in cancel_segments {
            line.clear();
            let n = reader.read_line(&mut line).await.expect("read client msg");
            assert!(n > 0, "expected client `{expected_method}`");
            let msg: Value = serde_json::from_str(&line).expect("valid client jsonrpc");
            assert_eq!(msg["method"].as_str(), Some(expected_method.as_str()));
            let msg_id = msg.get("id").cloned();
            if expected_method == "session/prompt" {
                prompt_req_id = msg_id.clone();
                prompt_orig_id = orig_id.clone();
            }
            for mut frame in server_frames {
                if frame.get("method").is_none() {
                    if expected_method == "session/cancel"
                        && prompt_orig_id.is_some()
                        && frame.get("id") == prompt_orig_id.as_ref()
                    {
                        if let Some(pid) = prompt_req_id.clone() {
                            frame["id"] = pid;
                        }
                    } else if orig_id.is_some() && frame.get("id") == orig_id.as_ref() {
                        if let Some(mid) = msg_id.clone() {
                            frame["id"] = mid;
                        }
                    }
                }
                let raw = format!("{}\n", serde_json::to_string(&frame).unwrap());
                writer.write_all(raw.as_bytes()).await.expect("write frame");
                writer.flush().await.expect("flush frame");
            }
        }
    });

    let (session, mut channels) = GenericAcpDriver::new(AcpVendor::Grok)
        .spawn_with_duplex(
            fast_grok_launch_request(None),
            "1.0.116".into(),
            1,
            client_out,
            client_in,
            None,
        )
        .await
        .expect("spawn Grok ACP session");

    let fence = session.fence().clone();
    let cancelled_sid = fence
        .harness_session_id
        .clone()
        .expect("bound session id");
    assert_eq!(cancelled_sid, "01a294be-da87-74c2-ad9c-4a7cb05f0099");

    session
        .send_fenced(
            &fence,
            DriverRequest::StartTurn {
                client_request_id: "grok-cancel-turn-1".into(),
                prompt_text: "Write a long prime essay".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .expect("start cancel turn");

    // Wait for first thought delta, then issue InterruptTurn (`session/cancel`).
    let first_delta = tokio::time::timeout(Duration::from_secs(3), channels.deltas.recv())
        .await
        .expect("thought delta timeout")
        .expect("deltas open");
    assert!(
        matches!(first_delta.event, DriverEvent::Thinking { .. }),
        "expected initial thought chunk before cancel, got {:?}",
        first_delta.event
    );

    session
        .send_fenced(
            &fence,
            DriverRequest::InterruptTurn {
                correlation_id: Some("corr-grok-cancel".into()),
                turn_id: Some("grok-cancel-turn-1".into()),
                target_thread: ThreadScope::Lead,
                child_thread_lineage: Vec::new(),
            },
        )
        .await
        .expect("send session/cancel");

    let mut saw_cancelled_terminal = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, channels.control.recv()).await {
        if let DriverEvent::TurnTerminal { turn_id, outcome } = ev.event {
            if turn_id == "grok-cancel-turn-1" {
                assert_eq!(outcome, TurnOutcome::Cancelled);
                saw_cancelled_terminal = true;
                break;
            }
        }
    }
    assert!(saw_cancelled_terminal, "cancelled turn must settle as TurnOutcome::Cancelled");

    session
        .send_fenced(&fence, DriverRequest::Shutdown)
        .await
        .expect("shutdown cancel session");
    drop(session);
    cancel_server.await.expect("cancel server exited cleanly");

    // Part B: Fresh process `session/resume` (response omits top-level `sessionId`, zero replay).
    let resume_segments = segment_fixture_by_request(resume_entries);
    assert_eq!(resume_segments.len(), 3);
    assert_eq!(resume_segments[0].0, "initialize");
    assert_eq!(resume_segments[1].0, "session/resume");
    assert_eq!(resume_segments[2].0, "session/close");

    let (client_in2, server_in2) = tokio::io::duplex(256 * 1024);
    let (server_out2, client_out2) = tokio::io::duplex(256 * 1024);

    let resume_server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in2);
        let mut writer = server_out2;
        let mut line = String::new();
        for (expected_method, orig_id, server_frames) in resume_segments {
            line.clear();
            let n = reader.read_line(&mut line).await.expect("read resume req");
            assert!(n > 0, "expected resume `{expected_method}`");
            let req: Value = serde_json::from_str(&line).expect("valid resume jsonrpc");
            assert_eq!(req["method"].as_str(), Some(expected_method.as_str()));
            let req_id = req["id"].clone();
            for mut frame in server_frames {
                if frame.get("method").is_none()
                    && orig_id.is_some()
                    && frame.get("id") == orig_id.as_ref()
                {
                    frame["id"] = req_id.clone();
                }
                let raw = format!("{}\n", serde_json::to_string(&frame).unwrap());
                writer.write_all(raw.as_bytes()).await.expect("write frame");
                writer.flush().await.expect("flush frame");
            }
        }
    });

    let resume = ResumeBinding {
        harness_session_id: "01a294bd-f204-7e31-8eee-32cba1a6be6a".into(),
        canonical_cwd: "/workspace/grok-probe".into(),
        trust_profile: TrustProfile::UserTrusted,
        fork_session: false,
        claude_fork: None,
    };
    let (resumed, mut resumed_channels) = GenericAcpDriver::new(AcpVendor::Grok)
        .spawn_with_duplex(
            DriverLaunchRequest {
                canonical_cwd: "/workspace/grok-probe".into(),
                ..base_grok_launch_request(Some(resume))
            },
            "1.0.116".into(),
            2,
            client_out2,
            client_in2,
            None,
        )
        .await
        .expect("session/resume without top-level sessionId must succeed");

    let resumed_fence = resumed.fence().clone();
    assert_eq!(
        resumed_fence.harness_session_id.as_deref(),
        Some("01a294bd-f204-7e31-8eee-32cba1a6be6a")
    );
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        while !*resumed_channels.startup_done.borrow() {
            if resumed_channels.startup_done.changed().await.is_err() {
                break;
            }
        }
    })
    .await;
    while let Ok(ev) = resumed_channels.deltas.try_recv() {
        panic!("session/resume must emit zero replayed deltas, got {:?}", ev.event);
    }

    resumed
        .send_fenced(&resumed_fence, DriverRequest::Shutdown)
        .await
        .expect("shutdown resumed session");
    drop(resumed);
    resume_server.await.expect("resume server exited cleanly");
}

/// The lead ends its turn while its background child and the lead itself both have an open request.
#[tokio::test]
async fn grok_background_child_is_approved_after_the_lead_turn_ended() {
    const LEAD: &str = "01a28fa6-1460-7361-a05a-fb11032ca85f";
    const CHILD: &str = "child-session";
    let segments = segment_capture_by_request(&load_capture());
    let startup: Vec<Vec<Value>> = segments[..2].iter().map(|(_, f)| f.clone()).collect();
    let (client_in, server_in) = tokio::io::duplex(256 * 1024);
    let (server_out, client_out) = tokio::io::duplex(256 * 1024);

    // Returns the client's answers to requests 1 (child) and 2 (lead).
    let server = tokio::spawn(async move {
        let mut lines = BufReader::new(server_in).lines();
        let mut writer = server_out;
        let mut answers = BTreeMap::new();
        let mut startup = startup.into_iter();
        while let Ok(Some(line)) = lines.next_line().await {
            let msg: Value = serde_json::from_str(&line).expect("client json");
            let id = msg["id"].clone();
            let frames = match msg["method"].as_str() {
                Some("initialize" | "session/new") => {
                    let mut frames = startup.next().expect("startup frames");
                    for frame in &mut frames {
                        if frame.get("id").is_some() && frame.get("method").is_none() {
                            frame["id"] = id.clone();
                        }
                    }
                    frames
                }
                Some("session/prompt") => {
                    let update = |update: Value| {
                        serde_json::json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": { "sessionId": LEAD, "update": update }
                        })
                    };
                    let ask = |id: i64, meta: Value| {
                        serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "method": "session/request_permission",
                            "params": {
                                "sessionId": LEAD,
                                "toolCall": {
                                    "toolCallId": format!("write-{id}"),
                                    "kind": "edit",
                                    "title": "Write hook",
                                    "_meta": meta
                                },
                                "options": [
                                    { "optionId": "allow-once", "name": "Yes", "kind": "allow_once" },
                                    { "optionId": "reject-once", "name": "No", "kind": "reject_once" }
                                ]
                            }
                        })
                    };
                    vec![
                        update(serde_json::json!({
                            "sessionUpdate": "tool_call",
                            "toolCallId": "spawn-1",
                            "title": "spawn_subagent",
                            "rawInput": { "description": "Write", "prompt": "Write", "background": true }
                        })),
                        update(serde_json::json!({
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": "spawn-1",
                            "status": "completed"
                        })),
                        serde_json::json!({
                            "jsonrpc": "2.0",
                            "method": "_x.ai/session_notification",
                            "params": { "sessionId": LEAD, "update": {
                                "sessionUpdate": "subagent_spawned",
                                "child_session_id": CHILD,
                                "description": "Write"
                            } }
                        }),
                        ask(1, serde_json::json!({ "x.ai/requestingSessionId": CHILD })),
                        ask(2, Value::Null),
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" }
                        }),
                    ]
                }
                Some(_) if !id.is_null() => {
                    vec![serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": {} })]
                }
                Some(_) => Vec::new(),
                None => {
                    answers.insert(id.as_i64().unwrap_or(-1), msg["result"].clone());
                    Vec::new()
                }
            };
            for frame in frames {
                let raw = format!("{frame}\n");
                if writer.write_all(raw.as_bytes()).await.is_err() {
                    return answers;
                }
            }
        }
        answers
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
            DriverRequest::StartTurn {
                client_request_id: "req-1".into(),
                target_thread: ThreadScope::Lead,
                prompt_text: "go".into(),
                attributed_context: None,
                child_handle: None,
            },
        )
        .await
        .expect("start turn");

    let mut child_request = None;
    let mut closed = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match channels.control.recv().await.expect("control event").event {
                DriverEvent::ApprovalRequested { payload } if payload.child_id.is_some() => {
                    child_request = Some(payload.native_request_id);
                }
                DriverEvent::ApprovalResolvedExternally { native_request_id } => {
                    closed.push(native_request_id.canonical_value());
                }
                DriverEvent::TurnTerminal { .. } => break,
                _ => {}
            }
        }
    })
    .await
    .expect("the lead turn ends");
    assert_eq!(closed, ["2"], "only the lead's own request closes with its turn");

    let approve = || DriverRequest::ResolveApproval {
        native_request_id: child_request.clone().expect("the child asked"),
        choice_id: Some("allow-once".into()),
        choice: acr_core::runtime::ApprovalChoice::AllowOnce,
        note: None,
    };
    session
        .send_fenced(&fence, approve())
        .await
        .expect("a late approval still reaches the child");
    // A second click is refused without touching the session.
    assert!(matches!(
        session.send_fenced(&fence, approve()).await,
        Err(DriverError::ApprovalRejected(_))
    ));
    assert!(channels.fault.borrow().is_none());

    session
        .send_fenced(&fence, DriverRequest::Shutdown)
        .await
        .expect("shutdown");
    session.kill_process_tree().await.expect("close");
    drop(session);
    let answers = server.await.expect("server task");
    assert_eq!(
        answers[&1],
        serde_json::json!({ "outcome": { "outcome": "selected", "optionId": "allow-once" } })
    );
    assert_eq!(
        answers[&2],
        serde_json::json!({ "outcome": { "outcome": "cancelled" } })
    );
}
