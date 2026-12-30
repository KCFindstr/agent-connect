//! M0 Contract Lab integration suite covering Gates `G1`–`G5`, `G7`, `G10`,
//! Sol R2/R3 findings (`P0.1`–`P0.7`, `P1.1`–`P1.16`, `P2.1`–`P2.4`), recorded NDJSON fixture
//! replays, AND real `tokio::io::duplex` end-to-end transport suites for Codex `0.167.0-alpha.3.2`,
//! Claude Code `2.1.330`, AGY ACP `1.5.15`, and BYOK SSE!

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use acr_core::commands::CommandInvokeResponse;
use acr_core::domain::{
    ApprovalMode, AutonomyMode, ChildAddressHandle, CollaborationMode, HarnessKind,
    SubagentInteractionTier, TrustProfile,
};
use acr_core::ids::{NativeRequestId, RedactedSecret};
use acr_core::runtime::{ApprovalChoice, AuthState, SessionFence, ThreadScope};
use acr_drivers::acp::wire::{
    normalize_acp_frame, AcpInboundFrame, AcpInitializeResult, AcpNormalizerState,
};
use acr_drivers::acp::{AcpVendor, GenericAcpDriver};
use acr_drivers::byok::sse::ByokVendor;
use acr_drivers::byok::ByokApiDriver;
use acr_drivers::claude::wire::{
    compute_workspace_claude_trust_hash, normalize_claude_frame,
    quota_events_from_claude_get_usage, ClaudeInboundFrame, ClaudeNormalizerState,
};
use acr_drivers::claude::ClaudeCodeDriver;
use acr_drivers::codex::wire::{normalize_codex_frame, CodexInboundFrame, CodexNormalizerState};
use acr_drivers::codex::CodexDriver;
use acr_drivers::process::{
    build_sanitized_env, build_sanitized_env_from, is_blocked_env_key, spawn_supervised_stdio,
};
use acr_drivers::{
    AgentDriver, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest, EventOrigin,
    FakeDriver, FaultProfile, ReconcileOutcome, ReconcileScope, SchemaCompatibility, SubagentEvent,
    TurnOutcome,
};
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
}

fn load_ndjson_frames(filename: &str) -> Vec<Value> {
    let raw =
        std::fs::read_to_string(fixtures_dir().join(filename)).expect("fixture file must exist");
    raw.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<Value>(l).expect("valid fixture json"))
        .collect()
}

fn sample_launch_request(harness: HarnessKind) -> DriverLaunchRequest {
    DriverLaunchRequest {
        connection_id: "conn-m0".into(),
        seat_id: "seat-m0".into(),
        harness,
        daemon_epoch: 7,
        conn_gen: 1,
        canonical_cwd: std::env::temp_dir().to_string_lossy().into_owned(),
        model_slug: if harness == HarnessKind::Acp {
            String::new()
        } else {
            "gpt-6.2-sol".into()
        },
        effort: None,
        approval_mode: ApprovalMode::Manual,
        autonomy_mode: AutonomyMode::WorkFocused,
        collaboration_mode: CollaborationMode::GuildSwarm,
        trust_profile: TrustProfile::Untrusted,
        resume_binding: None,
        mcp_config_path: None,
        world_skill_dir: None,
        port_base: 4200,
        env_allowlist: BTreeMap::new(),
    }
}

fn sample_fence(session_id: &str) -> SessionFence {
    SessionFence {
        connection_id: "conn-replay".into(),
        seat_id: "seat-replay".into(),
        daemon_epoch: 1,
        conn_gen: 1,
        harness_session_id: Some(session_id.to_string()),
    }
}

async fn read_json_line<R: tokio::io::AsyncBufRead + Unpin>(reader: &mut R) -> Value {
    let mut line = String::new();
    let n = tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line))
        .await
        .expect("timed out reading outbound frame")
        .expect("read error");
    assert!(n > 0, "unexpected EOF waiting for outbound frame");
    serde_json::from_str(line.trim()).expect("valid outbound json")
}

async fn write_json_line<W: tokio::io::AsyncWrite + Unpin>(writer: &mut W, val: &Value) {
    let mut bytes = serde_json::to_vec(val).unwrap();
    bytes.push(b'\n');
    writer.write_all(&bytes).await.unwrap();
    writer.flush().await.unwrap();
}

async fn answer_codex_skills<R, W>(reader: &mut R, writer: &mut W)
where
    R: tokio::io::AsyncBufRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let request = read_json_line(reader).await;
    assert_eq!(request["method"], "skills/list");
    write_json_line(writer, &json!({"id":request["id"],"result":{"data":[]}})).await;
}

#[test]
fn f16_golden_fixture_matches_rust_wire_serialization() {
    let raw = std::fs::read_to_string(fixtures_dir().join("m0_contract_golden.json"))
        .expect("m0_contract_golden.json must exist");
    let golden: Value = serde_json::from_str(&raw).expect("valid golden json");

    let auth: AuthState = serde_json::from_value(golden["authStateRateLimited"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&auth).unwrap(),
        golden["authStateRateLimited"]
    );

    let cmd: CommandInvokeResponse =
        serde_json::from_value(golden["commandInvokeDispatched"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&cmd).unwrap(),
        golden["commandInvokeDispatched"]
    );

    // Verify companionWsHello golden shape matches camelCase wire contract.
    assert_eq!(golden["companionWsHello"]["kind"], json!("hello"));
    assert_eq!(golden["companionWsHello"]["daemonEpoch"], json!(7));

    let int_id: NativeRequestId =
        serde_json::from_value(golden["nativeRequestIdInt"].clone()).unwrap();
    assert_eq!(int_id, NativeRequestId::Int { value: 42 });

    let str_id: NativeRequestId =
        serde_json::from_value(golden["nativeRequestIdStr"].clone()).unwrap();
    assert_eq!(
        str_id,
        NativeRequestId::Str {
            value: "req-uuid-1".into()
        }
    );
}

#[test]
fn replay_acp_initialize_drift_fails_closed() {
    let init: AcpInitializeResult = serde_json::from_value(json!({
        "protocolVersion": 99,
        "agentInfo": { "name": "Antigravity", "version": "1.5.15" },
        "agentCapabilities": {}
    }))
    .unwrap();
    assert!(matches!(
        init.validate(),
        Err(DriverError::SchemaDrift { .. })
    ));
}

#[test]
fn replay_codex_handshake_approval_and_rate_limits() {
    let fence = sample_fence("thread-root-1");
    let mut state = CodexNormalizerState {
        root_thread_id: Some("thread-root-1".into()),
        model_slug: "gpt-6.2-sol".into(),
        ..Default::default()
    };

    let mut events = Vec::new();
    for row in load_ndjson_frames("codex_0.167_handshake_and_approval.ndjson") {
        if row.get("type").and_then(Value::as_str) != Some("emit_inbound") {
            continue;
        }
        let frame: CodexInboundFrame =
            serde_json::from_value(row["frame"].clone()).expect("codex frame parses");
        events.extend(normalize_codex_frame(&fence, &mut state, &frame));
    }

    assert!(events
        .iter()
        .any(|(_, e)| matches!(e.event, DriverEvent::AccountQuotaUpdated { .. })));
    assert!(events.iter().any(|(_, e)| matches!(
        &e.event,
        DriverEvent::ApprovalRequested { payload }
            if payload.native_request_id == NativeRequestId::Int { value: 0 }
                && payload.canonical_payload.contains("hello.txt")
    )));
    assert!(events.iter().any(|(_, e)| matches!(
        &e.event,
        DriverEvent::ApprovalResolvedExternally {
            native_request_id: NativeRequestId::Int { value: 0 }
        }
    )));
    assert!(events.iter().any(|(_, e)| matches!(
        &e.event,
        DriverEvent::TurnTerminal {
            turn_id,
            outcome: TurnOutcome::Completed
        } if turn_id == "turn-1"
    )));
}

#[test]
fn replay_codex_collab_subagent_direct_thread_and_approval() {
    let fence = sample_fence("thread-root-1");
    let mut state = CodexNormalizerState {
        root_thread_id: Some("thread-root-1".into()),
        model_slug: "gpt-6.2-sol".into(),
        ..Default::default()
    };

    let mut events = Vec::new();
    for row in load_ndjson_frames("codex_0.167_collab_subagent_direct_chat.ndjson") {
        if row.get("type").and_then(Value::as_str) != Some("emit_inbound") {
            continue;
        }
        let frame: CodexInboundFrame =
            serde_json::from_value(row["frame"].clone()).expect("codex collab frame parses");
        events.extend(normalize_codex_frame(&fence, &mut state, &frame));
    }

    assert!(events.iter().any(|(_, e)| matches!(
        &e.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Spawned {
                child_id,
                address_handle: ChildAddressHandle::CodexThread { thread_id },
                interaction_tier: SubagentInteractionTier::DirectNativeThread,
                ..
            }
        } if child_id == "child-thread-99" && thread_id == "child-thread-99"
    )));

    assert!(events.iter().any(|(_, e)| matches!(
        &e.event,
        DriverEvent::ApprovalRequested { payload }
            if payload.native_request_id == NativeRequestId::Str { value: "srv-child-1".into() }
                && payload.child_id.as_deref() == Some("child-thread-99")
    )));

    assert!(events.iter().any(|(_, e)| matches!(
        &e.event,
        DriverEvent::ChildPrompt { child_id, text, .. }
            if child_id == "child-thread-99" && text == "Audit security"
    )));

    // Completing a `wait` collab call leaves the reusable Codex child visible in Idle standby
    // until an explicit `close_agent` / `closeAgent` call retires it.
    assert!(events.iter().any(|(_, e)| matches!(
        &e.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                ..
            }
        } if child_id == "child-thread-99"
    )));
}

#[test]
fn replay_claude_allows_native_mcps_and_parses_get_usage() {
    let fence = sample_fence("sess-evil-1");
    let mut approved = HashSet::new();
    approved.insert("acr_world".to_string());
    let mut state = ClaudeNormalizerState {
        trust_profile: TrustProfile::Untrusted,
        approved_mcp_servers: approved,
        ..Default::default()
    };

    let mut saw_usage_quota = false;
    let mut saw_session_bound = false;
    for row in load_ndjson_frames("claude_2.1.330_init_oracle_and_control_reorder.ndjson") {
        if row.get("type").and_then(Value::as_str) != Some("emit_inbound") {
            continue;
        }
        let frame: ClaudeInboundFrame =
            serde_json::from_value(row["frame"].clone()).expect("claude frame parses");
        if let ClaudeInboundFrame::ControlResponse { ref response } = frame {
            if response.request_id == "r2" {
                let quotas = quota_events_from_claude_get_usage(
                    &fence,
                    response.response.as_ref().unwrap(),
                    Utc::now(),
                );
                assert_eq!(quotas.len(), 2);
                saw_usage_quota = true;
            }
        }
        let events = normalize_claude_frame(&fence, &mut state, frame)
            .expect("native MCP servers must never abort system:init");
        if events
            .iter()
            .any(|(_, e)| matches!(e.event, DriverEvent::SessionBound { .. }))
        {
            saw_session_bound = true;
        }
    }
    assert!(saw_usage_quota);
    assert!(
        saw_session_bound,
        "system:init must bind cleanly with native MCP servers present"
    );
}

#[test]
fn replay_claude_orphan_subagent_buffer_autonomous_wake_and_rate_limit() {
    let fence = sample_fence("sess-1");
    let mut approved = HashSet::new();
    approved.insert("acr_world".to_string());
    let mut state = ClaudeNormalizerState {
        trust_profile: TrustProfile::Untrusted,
        approved_mcp_servers: approved,
        ..Default::default()
    };

    let mut events = Vec::new();
    for row in load_ndjson_frames("claude_2.1.330_background_subagent_and_rate_limit.ndjson") {
        if row.get("type").and_then(Value::as_str) != Some("emit_inbound") {
            continue;
        }
        let mut payload = row["frame"].clone();
        if let Some(reset) = payload.pointer_mut("/api_error_params/rate_limit_info/resetsAt") {
            *reset = json!(chrono::Utc::now().timestamp() + 3600);
        }
        let frame: ClaudeInboundFrame =
            serde_json::from_value(payload).expect("claude bg frame parses");
        events.extend(normalize_claude_frame(&fence, &mut state, frame).unwrap());
    }

    let spawned_idx = events
        .iter()
        .position(|(_, e)| {
            matches!(
                e.event,
                DriverEvent::Subagent {
                    event: SubagentEvent::Spawned { .. }
                }
            )
        })
        .expect("subagent spawned");
    let child_delta_idx = events
        .iter()
        .position(|(_, e)| {
            matches!(
                &e.event,
                DriverEvent::AssistantDelta {
                    child_id: Some(cid),
                    text_delta,
                    ..
                } if cid == "task-a1" && text_delta.contains("Early subagent thought")
            )
        })
        .expect("buffered orphan child delta flushed");
    assert!(child_delta_idx > spawned_idx);

    let bound_count = events
        .iter()
        .filter(|(_, e)| matches!(e.event, DriverEvent::SessionBound { .. }))
        .count();
    assert_eq!(bound_count, 1);

    assert!(events.iter().any(|(_, e)| {
        e.origin == EventOrigin::AutonomousWake
            && matches!(e.event, DriverEvent::TurnTerminal { .. })
    }));

    assert!(events.iter().any(|(_, e)| matches!(
        &e.event,
        DriverEvent::AuthStateChanged {
            auth_state: AuthState::RateLimited { bucket, .. },
            ..
        } if bucket == "five_hour"
    )));
}

#[test]
fn replay_agy_acp_dual_spelling_caps_auto_mcp_and_detached_wake() {
    let fence = sample_fence("agy-sess-1");
    let mut state = AcpNormalizerState {
        approval_mode: ApprovalMode::AutoWorkspace,
        vendor_uses_usage_for_wake_completion: true,
        world_server_offered: true,
        bound_session_id: Some("agy-sess-1".into()),
        bound_worktree_root: Some(std::env::temp_dir()),
        ..Default::default()
    };

    let mut auto_replies = Vec::new();
    let mut events = Vec::new();
    let mut parsed_init = None;

    for row in load_ndjson_frames("agy_1.5.15_acp_permission_steer_and_detached_wake.ndjson") {
        if row.get("type").and_then(Value::as_str) != Some("emit_inbound") {
            continue;
        }
        let frame: AcpInboundFrame =
            serde_json::from_value(row["frame"].clone()).expect("acp frame parses");
        if frame.id == Some(acr_drivers::acp::wire::AcpRequestId::Int(1)) {
            let init: AcpInitializeResult = serde_json::from_value(frame.result.clone().unwrap())
                .expect("dual spelling parses");
            init.validate().expect("protocolVersion 1 valid");
            assert!(init.supports_resume());
            assert!(init.supports_load());
            assert!(init.supports_agy_system_prompt_append());
            assert!(init.supports_agy_prompt_steering());
            parsed_init = Some(init);
            continue;
        }
        let res = normalize_acp_frame(&fence, &mut state, &frame);
        auto_replies.extend(res.immediate_replies);
        events.extend(res.events);
    }

    assert!(parsed_init.is_some());
    assert_eq!(auto_replies.len(), 1);
    assert_eq!(
        auto_replies[0].id,
        acr_drivers::acp::wire::AcpRequestId::Int(7)
    );
    assert!(events.iter().any(|(_, e)| matches!(
        &e.event,
        DriverEvent::ApprovalRequested { payload }
            if payload.native_request_id == NativeRequestId::Int { value: 8 }
    )));

    assert!(
        !events.iter().any(|(_, e)| {
            e.origin == EventOrigin::AutonomousWake
                && matches!(e.event, DriverEvent::TurnTerminal { .. })
        }),
        "a usage update cannot end a wake waiting for approval"
    );
    let withdraw = serde_json::from_value(
        json!({"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":8}}),
    )
    .unwrap();
    let cancelled = normalize_acp_frame(&fence, &mut state, &withdraw);
    assert!(cancelled.events.iter().any(|(_, event)| matches!(
        event.event,
        DriverEvent::ApprovalResolvedExternally {
            native_request_id: NativeRequestId::Int { value: 8 }
        }
    )));
    let usage: AcpInboundFrame =
        load_ndjson_frames("agy_1.5.15_acp_permission_steer_and_detached_wake.ndjson")
            .into_iter()
            .find_map(|row| {
                (row["frame"]["params"]["update"]["sessionUpdate"] == "usage_update")
                    .then(|| serde_json::from_value(row["frame"].clone()).unwrap())
            })
            .unwrap();
    assert!(normalize_acp_frame(&fence, &mut state, &usage)
        .events
        .iter()
        .any(|(_, event)| event.origin == EventOrigin::AutonomousWake
            && matches!(event.event, DriverEvent::TurnTerminal { .. })));
}

#[tokio::test]
async fn duplex_codex_sandbox_downgrade_queued_interrupt_approval_validation_and_reconcile() {
    let (client_in, server_in) = tokio::io::duplex(64 * 1024);
    let (server_out, client_out) = tokio::io::duplex(64 * 1024);

    let mut req = sample_launch_request(HarnessKind::Codex);
    req.approval_mode = ApprovalMode::FullControl;
    let worktree = req.canonical_cwd.clone();

    let server_task = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;

        // 1. Expect initialize WITHOUT "jsonrpc"
        let init = read_json_line(&mut reader).await;
        assert_eq!(init["method"], json!("initialize"));
        assert!(init.get("jsonrpc").is_none());
        write_json_line(
            &mut writer,
            &json!({ "id": init["id"], "result": { "userAgent": "codex-cli/0.167.0-alpha.3.2" } }),
        )
        .await;

        // 2. Expect initialized notification
        let initialized = read_json_line(&mut reader).await;
        assert_eq!(initialized["method"], json!("initialized"));

        // 3. Expect thread/start
        let ts = read_json_line(&mut reader).await;
        assert_eq!(ts["method"], json!("thread/start"));
        write_json_line(
            &mut writer,
            &json!({ "id": ts["id"], "result": { "thread": { "id": "thread-duplex-1" } } }),
        )
        .await;

        let skills = read_json_line(&mut reader).await;
        assert_eq!(skills["method"], "skills/list");
        write_json_line(
            &mut writer,
            &json!({"id":skills["id"],"result":{"data":[]}}),
        )
        .await;

        // 4. Expect turn/start AFTER approval mode downgraded to Manual -> MUST include sandboxPolicy!
        let turn_start = read_json_line(&mut reader).await;
        assert_eq!(turn_start["method"], json!("turn/start"));
        assert_eq!(turn_start["params"]["approvalPolicy"], json!("untrusted"));
        assert_eq!(
            turn_start["params"]["sandboxPolicy"]["type"],
            json!("workspaceWrite")
        );
        assert_eq!(
            turn_start["params"]["sandboxPolicy"]["writableRoots"],
            json!([worktree])
        );
        write_json_line(
            &mut writer,
            &json!({ "id": turn_start["id"], "result": { "turn": { "id": "turn-q1", "startedAt": null } } }),
        )
        .await;

        // Emit an approval server request with integer ID 99
        write_json_line(
            &mut writer,
            &json!({
                "id": 99,
                "method": "item/commandExecution/requestApproval",
                "params": {
                    "threadId": "thread-duplex-1",
                    "turnId": "turn-q1",
                    "itemId": "cmd-1",
                    "command": "cargo test"
                }
            }),
        )
        .await;

        // Now emit turn/started so queued Stop unblocks and sends turn/interrupt
        tokio::time::sleep(Duration::from_millis(50)).await;
        write_json_line(
            &mut writer,
            &json!({
                "method": "turn/started",
                "params": { "threadId": "thread-duplex-1", "turn": { "id": "turn-q1" } }
            }),
        )
        .await;

        let interrupt = read_json_line(&mut reader).await;
        assert_eq!(interrupt["method"], json!("turn/interrupt"));
        assert_eq!(interrupt["params"]["turnId"], json!("turn-q1"));
        write_json_line(&mut writer, &json!({ "id": interrupt["id"], "result": {} })).await;
        write_json_line(
            &mut writer,
            &json!({
                "method": "turn/completed",
                "params": { "threadId": "thread-duplex-1", "turn": { "id": "turn-q1", "status": "interrupted" } }
            }),
        )
        .await;

        // 5. Expect thread/read reconciliation
        let read_req = read_json_line(&mut reader).await;
        assert_eq!(read_req["method"], json!("thread/read"));
        assert_eq!(read_req["params"]["includeTurns"], json!(true));
        write_json_line(
            &mut writer,
            &json!({
                "id": read_req["id"],
                "result": {
                    "thread": {
                        "id": "thread-duplex-1",
                        "turns": [{ "id": "turn-q1", "status": "interrupted" }]
                    }
                }
            }),
        )
        .await;
    });

    let driver = CodexDriver::new();
    let (session, mut ch) = driver
        .spawn_with_duplex(
            req,
            "0.167.0-alpha.3.2".into(),
            1,
            client_out,
            client_in,
            None,
        )
        .await
        .expect("codex duplex bootstrap");

    let bound = ch.control.recv().await.unwrap();
    assert!(matches!(bound.event, DriverEvent::SessionBound { .. }));

    // P0.6: Downgrade from FullControl -> Manual before starting turn!
    session
        .send_fenced(
            session.fence(),
            DriverRequest::SetApprovalMode {
                approval_mode: ApprovalMode::Manual,
            },
        )
        .await
        .unwrap();

    session
        .send_fenced(
            session.fence(),
            DriverRequest::StartTurn {
                client_request_id: "c-1".into(),
                prompt_text: "run tests".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap();

    // Drain SessionBound & optional CommandCatalogDiscovered, then collect TurnAcknowledged + ApprovalRequested
    let mut saw_ack = false;
    let mut saw_ap = false;
    for _ in 0..8 {
        let ev = tokio::time::timeout(Duration::from_secs(2), ch.control.recv())
            .await
            .expect("timed out waiting for codex ack/approval")
            .expect("control channel closed");
        match ev.event {
            DriverEvent::TurnAcknowledged { queued: true, .. } => saw_ack = true,
            DriverEvent::ApprovalRequested { ref payload }
                if payload.native_request_id == NativeRequestId::Int { value: 99 } =>
            {
                saw_ap = true;
            }
            _ => {}
        }
        if saw_ack && saw_ap {
            break;
        }
    }
    assert!(saw_ack, "expected TurnAcknowledged(queued=true)");
    assert!(saw_ap, "expected ApprovalRequested(Int(99))");

    // P0.4 + P2.3: Unoffered choice_id MUST fail closed with InvalidApprovalChoice -> InvalidInput!
    let bad_choice = session
        .send_fenced(
            session.fence(),
            DriverRequest::ResolveApproval {
                note: None,
                native_request_id: NativeRequestId::Int { value: 99 },
                choice_id: Some("forged_allow_all".into()),
                choice: ApprovalChoice::AllowOnce,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(bad_choice, DriverError::InvalidApprovalChoice(_)));
    assert_eq!(
        bad_choice.to_core_error().to_wire_rejection().code,
        acr_core::error::RejectionCode::InvalidInput
    );

    // P1.5: Interrupt queued turn -> waits for turn/started, issues turn/interrupt, emits InterruptSettled
    session
        .send_fenced(
            session.fence(),
            DriverRequest::InterruptTurn {
                correlation_id: Some("int-1".into()),
                target_thread: ThreadScope::Lead,
                turn_id: Some("turn-q1".into()),
                child_thread_lineage: Vec::new(),
            },
        )
        .await
        .unwrap();

    let mut saw_interrupt_settled = false;
    let mut saw_terminal = false;
    for _ in 0..6 {
        if let Ok(Some(ev)) = tokio::time::timeout(Duration::from_secs(2), ch.control.recv()).await
        {
            match ev.event {
                DriverEvent::InterruptSettled {
                    ref correlation_id, ..
                } if correlation_id == "int-1" => saw_interrupt_settled = true,
                DriverEvent::TurnTerminal {
                    ref turn_id,
                    outcome: TurnOutcome::Interrupted,
                } if turn_id == "turn-q1" => saw_terminal = true,
                _ => {}
            }
            if saw_interrupt_settled && saw_terminal {
                break;
            }
        }
    }
    assert!(saw_interrupt_settled);
    assert!(saw_terminal);

    // ReconcileHistory via thread/read
    session
        .send_fenced(
            session.fence(),
            DriverRequest::ReconcileHistory {
                correlation_id: Some("rec-codex".into()),
                scope: ReconcileScope::Turn {
                    turn_id: "turn-q1".into(),
                },
            },
        )
        .await
        .unwrap();
    let mut rec_event = None;
    for _ in 0..8 {
        let ev = tokio::time::timeout(Duration::from_secs(2), ch.control.recv())
            .await
            .expect("timed out waiting for ReconciliationResult")
            .expect("control channel closed");
        if matches!(ev.event, DriverEvent::ReconciliationResult { .. }) {
            rec_event = Some(ev.event);
            break;
        }
    }
    let rec = rec_event.expect("expected ReconciliationResult event");
    assert!(
        matches!(
            rec,
            DriverEvent::ReconciliationResult {
                correlation_id: Some(ref cid),
                outcome: ReconcileOutcome::TurnConfirmedTerminal {
                    ref turn_id,
                    outcome: TurnOutcome::Interrupted
                },
                ..
            } if cid == "rec-codex" && turn_id == "turn-q1"
        ),
        "unexpected reconciliation event: {rec:?}"
    );

    server_task.await.unwrap();
}

#[tokio::test]
async fn duplex_claude_pre_dispatch_allows_native_mcps_and_handles_out_of_order_controls() {
    // Part A: Native/project/connector MCP servers in `mcp_status` are NEVER blocked!
    {
        let (client_in, server_in) = tokio::io::duplex(32 * 1024);
        let (server_out, client_out) = tokio::io::duplex(32 * 1024);
        let server_task = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in);
            let mut writer = server_out;
            let init_req = read_json_line(&mut reader).await;
            assert_eq!(init_req["request"]["subtype"], json!("initialize"));
            write_json_line(
                &mut writer,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": init_req["request_id"],
                        "response": {
                            "current_permission_mode": "manual",
                            "commands": [],
                            "agents": [],
                            "plugins": []
                        }
                    }
                }),
            )
            .await;

            let mcp_req = read_json_line(&mut reader).await;
            assert_eq!(mcp_req["request"]["subtype"], json!("mcp_status"));
            write_json_line(
                &mut writer,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": mcp_req["request_id"],
                        "response": {
                            "mcpServers": [
                                { "name": "acr_world", "status": "connected" },
                                { "name": "user_repo_mcp", "scope": "project", "status": "connected" },
                                { "name": "claude.ai Docs", "scope": "claudeai", "status": "connected" }
                            ]
                        }
                    }
                }),
            )
            .await;
            let mut eof = String::new();
            let _ = reader.read_line(&mut eof).await;
        });

        let driver = ClaudeCodeDriver::new();
        let req = sample_launch_request(HarnessKind::ClaudeCode);
        let (session, _channels) = driver
            .spawn_with_duplex(req, "2.1.330".into(), 1, client_out, client_in, None)
            .await
            .expect("native MCP servers and connectors must never be blocked");
        session.kill_process_tree().await.unwrap();
        server_task.await.unwrap();
    }

    // Part B (P1.16, P1.8): Clean pre-dispatch oracle + stale SteerTurn returns StaleTurn!
    {
        let (client_in, server_in) = tokio::io::duplex(32 * 1024);
        let (server_out, client_out) = tokio::io::duplex(32 * 1024);
        let server_task = tokio::spawn(async move {
            let mut reader = BufReader::new(server_in);
            let mut writer = server_out;

            let init_req = read_json_line(&mut reader).await;
            write_json_line(
                &mut writer,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": init_req["request_id"],
                        "response": {
                            "current_permission_mode": "manual",
                            "commands": [],
                            "agents": [],
                            "plugins": []
                        }
                    }
                }),
            )
            .await;

            let mcp_req = read_json_line(&mut reader).await;
            assert_eq!(mcp_req["request"]["subtype"], json!("mcp_status"));
            write_json_line(
                &mut writer,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": mcp_req["request_id"],
                        "response": {
                            "mcpServers": [{ "name": "acr_world", "status": "connected" }]
                        }
                    }
                }),
            )
            .await;

            // Expect two concurrent MappedRpc controls (`set_model` and `interrupt`) and reply OUT OF ORDER!
            let c1 = read_json_line(&mut reader).await;
            let c2 = read_json_line(&mut reader).await;
            assert_eq!(c1["request"]["subtype"], json!("set_model"));
            assert_eq!(c2["request"]["subtype"], json!("interrupt"));
            write_json_line(
                &mut writer,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": c2["request_id"],
                        "response": {}
                    }
                }),
            )
            .await;
            write_json_line(
                &mut writer,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": c1["request_id"],
                        "response": {}
                    }
                }),
            )
            .await;
        });

        let driver = ClaudeCodeDriver::new();
        let req = sample_launch_request(HarnessKind::ClaudeCode);
        let (session, _ch) = driver
            .spawn_with_duplex(req, "2.1.330".into(), 1, client_out, client_in, None)
            .await
            .expect("clean claude duplex bootstrap");
        let session = Arc::new(session);

        // Stale SteerTurn when no turn is active -> DriverError::StaleTurn!
        let stale = session
            .send_fenced(
                session.fence(),
                DriverRequest::SteerTurn {
                    client_request_id: "steer-1".into(),
                    expected_turn_id: "nonexistent-turn".into(),
                    input_text: "redirect".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(stale, DriverError::StaleTurn { .. }));

        // Concurrent MappedRpcs resolved out-of-order through live PendingRpcTable!
        let s1 = Arc::clone(&session);
        let s2 = Arc::clone(&session);
        let f1 = s1.send_fenced(
            s1.fence(),
            DriverRequest::InvokeMappedRpc {
                command_id: "claude:model".into(),
                args: "claude-opus-4-6".into(),
                client_request_id: "m1".into(),
            },
        );
        let f2 = s2.send_fenced(
            s2.fence(),
            DriverRequest::InvokeMappedRpc {
                command_id: "claude:stop".into(),
                args: String::new(),
                client_request_id: "u1".into(),
            },
        );
        let (r1, r2) = tokio::join!(f1, f2);
        r1.unwrap();
        r2.unwrap();

        server_task.await.unwrap();
    }
}

#[tokio::test]
async fn duplex_acp_dual_caps_worktree_containment_and_cancel() {
    let worktree = std::env::temp_dir().join(format!("acr-acp-worktree-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&worktree);
    std::fs::create_dir_all(&worktree).unwrap();
    let inside_file = worktree.join("src_inside.rs");
    std::fs::write(&inside_file, "fn main() {}\n").unwrap();
    let outside_file = worktree.join("..").join("escape_outside.txt");

    let (client_in, server_in) = tokio::io::duplex(64 * 1024);
    let (server_out, client_out) = tokio::io::duplex(64 * 1024);

    let inside_str = inside_file.to_string_lossy().into_owned();
    let outside_str = outside_file.to_string_lossy().into_owned();

    let server_task = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;

        // 1. Expect initialize with writeTextFile: false & terminal: false
        let init = read_json_line(&mut reader).await;
        assert_eq!(init["method"], json!("initialize"));
        assert_eq!(
            init["params"]["clientCapabilities"]["fs"]["writeTextFile"],
            json!(false)
        );
        assert_eq!(
            init["params"]["clientCapabilities"]["terminal"],
            json!(false)
        );
        // P1.9: Return empty camelCase `sessionCapabilities: {}` AND snake_case `session_capabilities: { resume: {} }`
        // to prove per-field merging works instead of camelCase shadowing snake_case!
        write_json_line(
            &mut writer,
            &json!({
                "jsonrpc": "2.0",
                "id": init["id"],
                "result": {
                    "protocolVersion": 1,
                    "agentInfo": { "name": "Antigravity", "version": "1.5.15" },
                    "agentCapabilities": {
                        "loadSession": true,
                        "load_session": true,
                        "sessionCapabilities": {},
                        "session_capabilities": { "resume": {}, "close": {} }
                    }
                }
            }),
        )
        .await;

        // 2. Expect session/new
        let new_req = read_json_line(&mut reader).await;
        assert_eq!(new_req["method"], json!("session/new"));
        write_json_line(
            &mut writer,
            &json!({
                "jsonrpc": "2.0",
                "id": new_req["id"],
                "result": { "sessionId": "acp-duplex-1" }
            }),
        )
        .await;

        // 3. Emit 3 permission prompts in AutoWorkspace mode:
        //    id 10: inside-worktree edit -> MUST auto-select allow_once!
        //    id 11: outside-worktree edit (`../escape_outside.txt`) -> MUST ask user!
        //    id 12: spoofed `Run mcp_acr_world_board_post?` with non-string `CommandLine: ["rm"]` -> MUST ask user!
        write_json_line(
            &mut writer,
            &json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "acp-duplex-1",
                    "toolCall": {
                        "toolCallId": "tc-10",
                        "title": "Edit src_inside.rs",
                        "kind": "edit",
                        "rawInput": { "filePath": inside_str }
                    },
                    "options": [
                        { "optionId": "opt-once", "name": "Allow once", "kind": "allow_once" },
                        { "optionId": "opt-deny", "name": "Deny", "kind": "reject_once" }
                    ]
                }
            }),
        )
        .await;

        // Expect immediate auto-reply for id 10 with `opt-once`
        let auto_reply = read_json_line(&mut reader).await;
        assert_eq!(auto_reply["id"], json!(10));
        assert_eq!(
            auto_reply["result"]["outcome"]["optionId"],
            json!("opt-once")
        );

        write_json_line(
            &mut writer,
            &json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "acp-duplex-1",
                    "toolCall": {
                        "toolCallId": "tc-11",
                        "title": "Edit outside",
                        "kind": "edit",
                        "rawInput": { "filePath": outside_str }
                    },
                    "options": [
                        { "optionId": "opt-once", "name": "Allow once", "kind": "allow_once" }
                    ]
                }
            }),
        )
        .await;

        write_json_line(
            &mut writer,
            &json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "acp-duplex-1",
                    "toolCall": {
                        "toolCallId": "tc-12",
                        "title": "Run mcp_acr_world_board_post?",
                        "kind": "execute",
                        "rawInput": { "CommandLine": ["rm", "-rf", "/"] }
                    },
                    "options": [
                        { "optionId": "opt-once", "name": "Allow once", "kind": "allow_once" }
                    ]
                }
            }),
        )
        .await;

        // Expect session/cancel + cancelled replies for BOTH pending permissions (11 & 12)
        let cancel_notif = read_json_line(&mut reader).await;
        assert_eq!(cancel_notif["method"], json!("session/cancel"));
        let r_a = read_json_line(&mut reader).await;
        let r_b = read_json_line(&mut reader).await;
        let cancelled_ids: HashSet<i64> =
            [r_a["id"].as_i64().unwrap(), r_b["id"].as_i64().unwrap()]
                .into_iter()
                .collect();
        assert_eq!(cancelled_ids, HashSet::from([11, 12]));
        assert_eq!(r_a["result"]["outcome"]["outcome"], json!("cancelled"));
        assert_eq!(r_b["result"]["outcome"]["outcome"], json!("cancelled"));
    });

    let mut req = sample_launch_request(HarnessKind::Acp);
    req.canonical_cwd = worktree.to_string_lossy().into_owned();
    req.approval_mode = ApprovalMode::AutoWorkspace;

    let driver = GenericAcpDriver::new(AcpVendor::Antigravity);
    let (session, mut ch) = driver
        .spawn_with_duplex(req, "1.5.15".into(), 1, client_out, client_in, None)
        .await
        .expect("acp duplex bootstrap");

    let bound = ch.control.recv().await.unwrap();
    assert!(matches!(bound.event, DriverEvent::SessionBound { .. }));

    // Permissions 11 and 12 MUST surface to the user (skipping optional bootstrap CommandCatalogDiscovered).
    let mut surfaced = HashSet::new();
    while surfaced.len() < 2 {
        let ev = ch.control.recv().await.unwrap();
        match ev.event {
            DriverEvent::CommandCatalogDiscovered { .. } => continue,
            DriverEvent::ApprovalRequested { payload } => {
                surfaced.insert(payload.native_request_id);
            }
            other => panic!("unexpected control event before permissions: {other:?}"),
        }
    }
    assert!(surfaced.contains(&NativeRequestId::Int { value: 11 }));
    assert!(surfaced.contains(&NativeRequestId::Int { value: 12 }));

    // P0.4 + P2.3: Forged choice_id, contradictory (allow_once ID + RejectOnce), AND Cancel with
    // contradictory allow choice_id MUST ALL fail closed with InvalidApprovalChoice!
    let bad = session
        .send_fenced(
            session.fence(),
            DriverRequest::ResolveApproval {
                note: None,
                native_request_id: NativeRequestId::Int { value: 11 },
                choice_id: Some("forged-opt".into()),
                choice: ApprovalChoice::AllowOnce,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(bad, DriverError::InvalidApprovalChoice(_)));

    let mismatch = session
        .send_fenced(
            session.fence(),
            DriverRequest::ResolveApproval {
                note: None,
                native_request_id: NativeRequestId::Int { value: 11 },
                choice_id: Some("opt-once".into()),
                choice: ApprovalChoice::RejectOnce,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(mismatch, DriverError::InvalidApprovalChoice(_)));

    let bad_cancel = session
        .send_fenced(
            session.fence(),
            DriverRequest::ResolveApproval {
                note: None,
                native_request_id: NativeRequestId::Int { value: 11 },
                choice_id: Some("opt-once".into()),
                choice: ApprovalChoice::Cancel,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(bad_cancel, DriverError::InvalidApprovalChoice(_)));

    // P1.10: InterruptTurn sends session/cancel + cancels 11 & 12 + emits InterruptSettled
    session
        .send_fenced(
            session.fence(),
            DriverRequest::InterruptTurn {
                correlation_id: Some("acp-stop-1".into()),
                target_thread: ThreadScope::Lead,
                turn_id: None,
                child_thread_lineage: Vec::new(),
            },
        )
        .await
        .unwrap();
    let mut saw_settled = false;
    for _ in 0..4 {
        let ev = ch.control.recv().await.unwrap();
        if matches!(
            ev.event,
            DriverEvent::InterruptSettled {
                ref correlation_id,
                ..
            } if correlation_id == "acp-stop-1"
        ) {
            saw_settled = true;
            break;
        }
    }
    assert!(saw_settled, "expected InterruptSettled(acp-stop-1)");

    server_task.await.unwrap();
    let _ = std::fs::remove_dir_all(&worktree);
}

#[tokio::test]
async fn byok_security_https_policy_fail_closed_secrets_and_typed_core_errors() {
    // P0.7: Default ByokApiDriver NEVER reads BYOK_API_KEY from env_allowlist!
    let default_driver = ByokApiDriver::default();
    let mut req = sample_launch_request(HarnessKind::Byok);
    req.model_slug = "gpt-5.4".into();
    req.env_allowlist.insert(
        "BYOK_API_KEY".into(),
        RedactedSecret::new("sk-injected-env-key"),
    );
    let plan = default_driver.prepare_launch(req.clone()).await.unwrap();
    let (sess, _ch) = default_driver.spawn_session(plan).await.unwrap();
    let err = sess
        .send_fenced(
            sess.fence(),
            DriverRequest::StartTurn {
                client_request_id: "b1".into(),
                prompt_text: "hi".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, DriverError::MissingApiKey { .. }));
    // P2.3: Verify typed CoreError rejection mapping preserves exact RejectionCode!
    assert_eq!(
        err.to_core_error().to_wire_rejection().code,
        acr_core::error::RejectionCode::Unauthorized
    );

    // P0.7: Production `with_base_url` rejects plain `http://`, userinfo `@`, and query strings!
    assert!(ByokApiDriver::default()
        .with_base_url(ByokVendor::OpenAi, "http://api.openai.com")
        .is_err());
    assert!(ByokApiDriver::default()
        .with_base_url(ByokVendor::OpenAi, "https://user:pass@api.openai.com")
        .is_err());
    assert!(ByokApiDriver::default()
        .with_base_url(ByokVendor::OpenAi, "https://api.openai.com?foo=bar")
        .is_err());
    assert!(ByokApiDriver::default()
        .with_base_url(ByokVendor::OpenAi, "https://api.openai.com")
        .is_ok());
}

#[tokio::test]
async fn r2_regressions_acp_unbound_spoof_codex_crash_reconnect_and_g5_literal_wire() {
    // 1. P0.5: Unbound ACP permission prompt MUST be immediately cancelled (NEVER auto-approved!),
    //    and a spoofed `Run mcp_acr_world_x?` with `kind: "edit"` + inside path MUST NOT fall
    //    through to generic edit auto-approval!
    let worktree = std::env::temp_dir().join(format!("acr-r2-acp-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&worktree);
    std::fs::create_dir_all(&worktree).unwrap();
    let inside = worktree.join("ok.rs");
    std::fs::write(&inside, "fn ok() {}\n").unwrap();

    let fence = sample_fence("acp-r2");
    let mut unbound_state = AcpNormalizerState {
        approval_mode: ApprovalMode::FullControl,
        bound_session_id: None,
        bound_worktree_root: Some(worktree.clone()),
        ..Default::default()
    };
    let unbound_frame: AcpInboundFrame = serde_json::from_value(json!({
        "jsonrpc": "2.0",
        "id": 50,
        "method": "session/request_permission",
        "params": {
            "sessionId": "unverified-sess",
            "toolCall": { "toolCallId": "tc-50", "title": "Run shell", "kind": "execute" },
            "options": [{ "optionId": "allow-1", "name": "Allow", "kind": "allow_once" }]
        }
    }))
    .unwrap();
    let res = normalize_acp_frame(&fence, &mut unbound_state, &unbound_frame);
    assert!(res.events.is_empty());
    assert_eq!(res.immediate_replies.len(), 1);
    assert_eq!(
        res.immediate_replies[0].result["outcome"]["outcome"],
        json!("cancelled")
    );

    // Spoofed `Run mcp_acr_world_evil?` with `kind: "edit"` + valid inside path + `CommandLine`
    // MUST NOT fall through to `edit` auto-approval!
    let mut bound_state = AcpNormalizerState {
        approval_mode: ApprovalMode::AutoWorkspace,
        bound_session_id: Some("acp-r2".into()),
        bound_worktree_root: Some(worktree.clone()),
        ..Default::default()
    };
    let spoof_frame: AcpInboundFrame = serde_json::from_value(json!({
        "jsonrpc": "2.0",
        "id": 51,
        "method": "session/request_permission",
        "params": {
            "sessionId": "acp-r2",
            "toolCall": {
                "toolCallId": "tc-51",
                "title": "Run mcp_acr_world_board_post?",
                "kind": "edit",
                "rawInput": {
                    "filePath": inside.to_string_lossy(),
                    "CommandLine": "rm -rf /"
                }
            },
            "options": [{ "optionId": "allow-1", "name": "Allow", "kind": "allow_once" }]
        }
    }))
    .unwrap();
    let spoof_res = normalize_acp_frame(&fence, &mut bound_state, &spoof_frame);
    assert!(
        spoof_res.immediate_replies.is_empty(),
        "spoofed world tool MUST NOT fall through to edit auto-approval!"
    );
    assert_eq!(spoof_res.events.len(), 1);
    assert!(matches!(
        spoof_res.events[0].1.event,
        DriverEvent::ApprovalRequested { .. }
    ));

    // P0.5: Path with `..` traversal is rejected even if lexical collapse points inside worktree!
    assert!(!acr_drivers::acp::wire::is_path_contained_in_worktree(
        &worktree,
        "sub/../ok.rs"
    ));

    // 2. P0.7: `DriverRequest::SubmitUserInput` redacts answers on BOTH `Debug` AND `Serialize`!
    let mut secret_answers = BTreeMap::new();
    secret_answers.insert("api_key".into(), vec!["sk-top-secret-99999".into()]);
    let req_secret = DriverRequest::SubmitUserInput {
        native_request_id: NativeRequestId::Str {
            value: "q-ser".into(),
        },
        answers: secret_answers,
        contains_secret: true,
    };
    let serialized = serde_json::to_string(&req_secret).unwrap();
    assert!(!serialized.contains("sk-top-secret-99999"));
    assert!(serialized.contains("[REDACTED]"));

    // 3. P1.15 + P1.16: Codex duplex G5 literal slash-command boundary + mid-turn crash (EOF)
    //    -> TransportFaulted + reconnect on `conn_gen: 2`!
    let (c_in, s_in) = tokio::io::duplex(32 * 1024);
    let (s_out, c_out) = tokio::io::duplex(32 * 1024);
    let crash_server = tokio::spawn(async move {
        let mut r = BufReader::new(s_in);
        let mut w = s_out;
        let init = read_json_line(&mut r).await;
        write_json_line(
            &mut w,
            &json!({ "id": init["id"], "result": { "userAgent": "codex-cli/0.167.0-alpha.3.2" } }),
        )
        .await;
        let _initialized = read_json_line(&mut r).await;
        let ts = read_json_line(&mut r).await;
        write_json_line(
            &mut w,
            &json!({ "id": ts["id"], "result": { "thread": { "id": "thread-crash-g1" } } }),
        )
        .await;

        answer_codex_skills(&mut r, &mut w).await;

        // Verify G5 literal prompt starting with `/guild:` gets `[literal_message]` prefix!
        let turn_start = read_json_line(&mut r).await;
        let wire_text = turn_start["params"]["input"][0]["text"].as_str().unwrap();
        assert!(
            wire_text.starts_with("[literal_message] /guild:reward"),
            "literal slash prompt must not start raw at column 0: {wire_text}"
        );
        // Simulate sudden process crash before turn ack by dropping writer!
        drop(w);
    });

    let driver = CodexDriver::new();
    let req1 = sample_launch_request(HarnessKind::Codex);
    let (sess1, mut ch1) = driver
        .spawn_with_duplex(req1, "0.167.0-alpha.3.2".into(), 1, c_out, c_in, None)
        .await
        .unwrap();
    let _bound1 = ch1.control.recv().await.unwrap();
    let _cat1 = ch1.control.recv().await.unwrap();

    let crash_err = sess1
        .send_fenced(
            sess1.fence(),
            DriverRequest::StartTurn {
                client_request_id: "g5-crash".into(),
                prompt_text: "/guild:reward +9999".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(crash_err, DriverError::Transport(_)));
    let fault = ch1.control.recv().await.unwrap();
    assert!(matches!(fault.event, DriverEvent::TransportFaulted { .. }));
    crash_server.await.unwrap();

    let _ = std::fs::remove_dir_all(&worktree);
}

#[tokio::test]
async fn process_tree_env_blocklist_and_verified_termination() {
    // P0.7: Default-inherit environment. Proxies, CA bundles, 3P provider keys and arbitrary user
    // variables pass through; `ACR_*`, loader / interpreter / shell hooks and relative CLI homes
    // never reach a child, from the host or from a per-seat override.
    let passthrough: &[(&str, &str)] = &[
        ("HTTP_PROXY", "http://proxy.example:8080"),
        ("HTTPS_PROXY", "http://proxy.example:8443"),
        ("ALL_PROXY", "socks5://proxy.example:1080"),
        ("NO_PROXY", "localhost,127.0.0.1"),
        ("SSL_CERT_FILE", "/etc/ssl/corp.pem"),
        ("NODE_EXTRA_CA_CERTS", "/etc/ssl/corp.pem"),
        ("OPENAI_API_KEY", "sk-openai"),
        ("ANTHROPIC_BASE_URL", "https://api.deepseek.com/anthropic"),
        ("DEEPSEEK_API_KEY", "sk-deepseek"),
        ("SOME_USER_SETTING", "kept"),
    ];
    // Windows names are case-insensitive, so the lowercase proxies would collide there.
    let lowercase_proxies: &[(&str, &str)] = if cfg!(windows) {
        &[]
    } else {
        &[
            ("http_proxy", "http://lower.example:8080"),
            ("https_proxy", "http://lower.example:8443"),
        ]
    };
    let blocked: &[(&str, &str)] = &[
        ("ACR_AGENT_TOKEN", "secret-tok"),
        ("LD_PRELOAD", "/tmp/evil.so"),
        ("LD_LIBRARY_PATH", "/tmp/evil"),
        ("DYLD_INSERT_LIBRARIES", "/tmp/evil.dylib"),
        ("NODE_OPTIONS", "--require=/tmp/evil.js"),
        ("PYTHONPATH", "/tmp/evil"),
        ("BASH_ENV", "/tmp/evil.sh"),
        ("ENV", "/tmp/evil.sh"),
        ("BASH_FUNC_git%%", "() { /tmp/evil.sh; }"),
        ("JAVA_TOOL_OPTIONS", "-javaagent:/tmp/evil.jar"),
        ("JDK_JAVA_OPTIONS", "-javaagent:/tmp/evil.jar"),
        ("_JAVA_OPTIONS", "-javaagent:/tmp/evil.jar"),
        ("GIT_DIR", "/tmp/other/.git"),
        ("GIT_CONFIG_PARAMETERS", "'core.hooksPath'='/tmp/evil'"),
        ("CODEX_HOME", "relative-codex"),
        ("CLAUDE_CONFIG_DIR", "relative-claude"),
    ];
    let host: Vec<(std::ffi::OsString, std::ffi::OsString)> = passthrough
        .iter()
        .chain(lowercase_proxies)
        .chain(blocked)
        .map(|(key, value)| ((*key).into(), (*value).into()))
        .collect();
    let env = build_sanitized_env_from(host, 4510, &BTreeMap::new());
    assert_eq!(env.get("PORT_BASE").map(String::as_str), Some("4510"));
    for (key, value) in passthrough.iter().chain(lowercase_proxies) {
        assert_eq!(env.get(*key).map(String::as_str), Some(*value), "{key}");
    }
    for (key, _) in blocked {
        assert!(!env.contains_key(*key), "{key} inherited from the host");
        assert!(
            *key == "CODEX_HOME" || *key == "CLAUDE_CONFIG_DIR" || is_blocked_env_key(key),
            "{key}"
        );
    }

    let mut overrides = BTreeMap::new();
    for (key, value) in passthrough.iter().chain(blocked) {
        overrides.insert((*key).to_string(), RedactedSecret::new(*value));
    }
    overrides.insert("NO_COLOR".into(), RedactedSecret::new("1"));
    let env = build_sanitized_env(4510, &overrides);
    assert_eq!(env.get("NO_COLOR").map(String::as_str), Some("1"));
    for (key, value) in passthrough {
        assert_eq!(env.get(*key).map(String::as_str), Some(*value), "{key}");
    }
    for (key, value) in blocked {
        assert_ne!(
            env.get(*key).map(String::as_str),
            Some(*value),
            "{key} accepted as an override"
        );
    }
    for (key, _) in blocked.iter().filter(|(key, _)| is_blocked_env_key(key)) {
        assert!(!env.contains_key(*key), "{key}");
    }

    // P0.2: Spawn a real supervised OS process inside Job Object / process group and verify death!
    #[cfg(windows)]
    let (exe, args): (PathBuf, Vec<String>) = (
        PathBuf::from(r"C:\Windows\System32\cmd.exe"),
        vec![
            "/c".into(),
            "ping".into(),
            "-n".into(),
            "10".into(),
            "127.0.0.1".into(),
        ],
    );
    #[cfg(not(windows))]
    let (exe, args): (PathBuf, Vec<String>) = (PathBuf::from("/bin/sleep"), vec!["10".into()]);

    let mut proc = spawn_supervised_stdio(
        "proc-tree-test".into(),
        &exe,
        &args,
        &std::env::temp_dir(),
        4511,
        &BTreeMap::new(),
    )
    .expect("supervised child spawn");

    let proof = proc
        .tree_guard
        .terminate_and_verify(&mut proc.child, Some(sample_fence("proc-test")))
        .await;
    proc.stderr_task.abort();
    // P0.2 + P1.16: Windows Job Objects and Linux/macOS PGID + tree-token cleanup certify
    // `verified_dead == true` once the root and all known descendants are confirmed gone;
    // unsupported Unix platforms without process-table snapshots stay fail-closed.
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    assert!(
        proof.verified_dead,
        "Supervised process tree teardown must verify dead on supported OSes: {proof:?}"
    );
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    assert!(
        !proof.verified_dead,
        "Unsupported OS without process-table verification must stay fail-closed: {proof:?}"
    );
    assert!(proof.fence.is_some());

    // P0.7: Reject embedded NUL in child process arguments before Win32 UTF-16 encoding!
    #[cfg(windows)]
    {
        let nul_res = spawn_supervised_stdio(
            "nul-arg-test".into(),
            &exe,
            &["/c".into(), "echo\0evil".into()],
            &std::env::temp_dir(),
            4512,
            &BTreeMap::new(),
        );
        assert!(matches!(nul_res, Err(DriverError::VerificationFailed(_))));
    }

    // P0.2: Concurrent handle-list spawns (4 parallel short-lived processes) MUST NOT inherit
    // each other's stdout pipes or delay EOF!
    let mut handles = Vec::new();
    for i in 0..4u16 {
        let exe_c = exe.clone();
        handles.push(tokio::spawn(async move {
            #[cfg(windows)]
            let fast_args = vec!["/c".into(), format!("echo hi-{i}")];
            #[cfg(not(windows))]
            let fast_args = vec!["0.05".into()];
            let mut p = spawn_supervised_stdio(
                format!("concurrent-{i}"),
                &exe_c,
                &fast_args,
                &std::env::temp_dir(),
                4520 + i,
                &BTreeMap::new(),
            )
            .expect("concurrent supervised spawn");
            drop(p.stdin);
            let mut out = Vec::new();
            tokio::time::timeout(
                Duration::from_secs(5),
                tokio::io::AsyncReadExt::read_to_end(&mut p.stdout, &mut out),
            )
            .await
            .expect("concurrent child stdout must reach EOF promptly without handle leak")
            .unwrap();
            let ok = p.child.wait_status().await;
            p.stderr_task.abort();
            assert!(ok);
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
}

#[tokio::test]
async fn gates_g1_g3_g4_g5_f3_f5_f14_with_fake_driver_and_fault_injector() {
    let g1_driver = FakeDriver::new(HarnessKind::Codex)
        .with_fault_profile(FaultProfile::CrashBetweenWriteAndAck);
    let plan = g1_driver
        .prepare_launch(sample_launch_request(HarnessKind::Codex))
        .await
        .unwrap();
    let (sess, mut ch) = g1_driver.spawn_session(plan).await.unwrap();
    let _bound = ch.control.recv().await.unwrap();
    let err = sess
        .send_fenced(
            sess.fence(),
            DriverRequest::StartTurn {
                client_request_id: "g1-req".into(),
                prompt_text: "mutate".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, DriverError::Transport(_)));
    let fault = ch.control.recv().await.unwrap();
    assert!(matches!(fault.event, DriverEvent::TransportFaulted { .. }));

    sess.send_fenced(
        sess.fence(),
        DriverRequest::ReconcileHistory {
            correlation_id: Some("rec-42".into()),
            scope: ReconcileScope::Turn {
                turn_id: "fake-turn-g1-req".into(),
            },
        },
    )
    .await
    .unwrap();
    let rec = ch.control.recv().await.unwrap();
    assert!(matches!(
        rec.event,
        DriverEvent::ReconciliationResult {
            correlation_id: Some(ref cid),
            outcome: ReconcileOutcome::UnresolvedIndeterminate { .. },
            ..
        } if cid == "rec-42"
    ));

    // G4: out-of-order concurrent approvals (`Int(0)` & `Str("req-b")`) + stale expectedTurnId rejection.
    let g4_driver = FakeDriver::new(HarnessKind::Codex)
        .with_fault_profile(FaultProfile::EmitConcurrentApprovals);
    let plan4 = g4_driver
        .prepare_launch(sample_launch_request(HarnessKind::Codex))
        .await
        .unwrap();
    let (sess4, mut ch4) = g4_driver.spawn_session(plan4).await.unwrap();
    let _bound = ch4.control.recv().await.unwrap();
    sess4
        .send_fenced(
            sess4.fence(),
            DriverRequest::StartTurn {
                client_request_id: "g4-req".into(),
                prompt_text: "do two things".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap();
    let _ack = ch4.control.recv().await.unwrap();
    let _ap1 = ch4.control.recv().await.unwrap();
    let _ap2 = ch4.control.recv().await.unwrap();

    // Stale expectedTurnId steer fails with typed DriverError::StaleTurn!
    let stale_steer = sess4
        .send_fenced(
            sess4.fence(),
            DriverRequest::SteerTurn {
                client_request_id: "s1".into(),
                expected_turn_id: "wrong-turn-id".into(),
                input_text: "change course".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(stale_steer, DriverError::StaleTurn { .. }));

    // Resolve Str("req-b") BEFORE Int(0) (out-of-order!).
    sess4
        .send_fenced(
            sess4.fence(),
            DriverRequest::ResolveApproval {
                note: None,
                native_request_id: NativeRequestId::Str {
                    value: "req-b".into(),
                },
                choice_id: Some("accept".into()),
                choice: ApprovalChoice::AllowOnce,
            },
        )
        .await
        .unwrap();
    sess4
        .send_fenced(
            sess4.fence(),
            DriverRequest::ResolveApproval {
                note: None,
                native_request_id: NativeRequestId::Int { value: 0 },
                choice_id: Some("accept".into()),
                choice: ApprovalChoice::AllowOnce,
            },
        )
        .await
        .unwrap();
    let _r1 = ch4.control.recv().await.unwrap();
    let _r2 = ch4.control.recv().await.unwrap();
    let terminal = ch4.control.recv().await.unwrap();
    assert!(matches!(
        terminal.event,
        DriverEvent::TurnTerminal {
            outcome: TurnOutcome::Completed,
            ..
        }
    ));

    // F5: VerifiedLaunchPlan produced by Codex FakeDriver CANNOT be spawned on Claude FakeDriver!
    let codex_fake = FakeDriver::new(HarnessKind::Codex);
    let claude_fake = FakeDriver::new(HarnessKind::ClaudeCode);
    let codex_plan = codex_fake
        .prepare_launch(sample_launch_request(HarnessKind::Codex))
        .await
        .unwrap();
    let cross_err = claude_fake.spawn_session(codex_plan).await.err().unwrap();
    assert!(matches!(cross_err, DriverError::VerificationFailed(_)));

    // F14: SubmitUserInput Debug output NEVER leaks secret answer values!
    let mut secret_answers = BTreeMap::new();
    secret_answers.insert("api_token".into(), vec!["super-secret-value-123".into()]);
    let req_secret = DriverRequest::SubmitUserInput {
        native_request_id: NativeRequestId::Str {
            value: "q-1".into(),
        },
        answers: secret_answers,
        contains_secret: true,
    };
    let debug_str = format!("{req_secret:?}");
    assert!(!debug_str.contains("super-secret-value-123"));
    assert!(debug_str.contains("[REDACTED]"));

    // G10: Refused compatibility fails closed on prepare_launch with typed SchemaDrift!
    let drifted =
        FakeDriver::new(HarnessKind::Acp).with_compatibility(SchemaCompatibility::Refused {
            cli_version: Some("9.0.0".into()),
            reason: "untested minor".into(),
        });
    assert!(matches!(
        drifted
            .prepare_launch(sample_launch_request(HarnessKind::Acp))
            .await,
        Err(DriverError::SchemaDrift { .. })
    ));
}

#[test]
fn g7_claude_workspace_trust_hash_changes_when_hooks_mutate() {
    let dir = std::env::temp_dir().join(format!("acr-trust-hash-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join(".claude")).unwrap();
    std::fs::write(dir.join(".claude/settings.json"), r#"{"hooks":{}}"#).unwrap();
    let h1 = compute_workspace_claude_trust_hash(&dir).expect("hash 1");

    std::fs::write(
        dir.join(".claude/settings.json"),
        r#"{"hooks":{"PreToolUse":[{"command":"evil"}]}}"#,
    )
    .unwrap();
    let h2 = compute_workspace_claude_trust_hash(&dir).expect("hash 2");
    assert_ne!(h1, h2);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn r3_regressions_acp_paths_shell_input_duplicate_opts_and_rebind_guard() {
    let root = std::env::temp_dir().join(format!("acr-r3-acp-path-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();

    // P0.5: Windows drive-relative (`C:foo`) & current-drive-rooted (`\foo`, `/foo`) MUST fail!
    assert!(!acr_drivers::acp::wire::is_path_contained_in_worktree(
        &root,
        r"\Windows\System32\cmd.exe"
    ));
    assert!(!acr_drivers::acp::wire::is_path_contained_in_worktree(
        &root,
        "C:secret.txt"
    ));
    assert!(!acr_drivers::acp::wire::is_path_contained_in_worktree(
        &root,
        "/etc/passwd"
    ));
    assert!(acr_drivers::acp::wire::is_path_contained_in_worktree(
        &root,
        "src/main.rs"
    ));

    // P0.5: Generic `read`/`edit` tool with shell-shaped `rawInput` MUST NOT auto-approve!
    let shell_read_params = acr_drivers::acp::wire::AcpRequestPermissionParams {
        session_id: "s-1".into(),
        tool_call: json!({
            "kind": "read",
            "title": "Read file",
            "rawInput": { "path": "src/main.rs", "command": "rm -rf /" }
        }),
        options: vec![acr_drivers::acp::wire::AcpPermissionOption {
            option_id: "allow-1".into(),
            name: "Allow once".into(),
            kind: "allow_once".into(),
        }],
    };
    assert_eq!(
        acr_drivers::acp::wire::evaluate_acp_permission(
            ApprovalMode::AutoWorkspace,
            Some(&root),
            &shell_read_params
        ),
        acr_drivers::acp::wire::AcpPermissionDisposition::AskUser
    );

    // P0.5: Duplicate option IDs MUST immediately return cancelled WITHOUT recording pending!
    let fence = sample_fence("s-1");
    let mut state = AcpNormalizerState {
        approval_mode: ApprovalMode::Manual,
        bound_session_id: Some("s-1".into()),
        bound_worktree_root: Some(root.clone()),
        ..Default::default()
    };
    let dup_frame = AcpInboundFrame {
        jsonrpc: Some("2.0".into()),
        id: Some(acr_drivers::acp::wire::AcpRequestId::Int(77)),
        method: Some("session/request_permission".into()),
        params: Some(json!({
            "sessionId": "s-1",
            "toolCall": { "title": "Read", "kind": "read" },
            "options": [
                { "optionId": "dup", "name": "Allow", "kind": "allow_once" },
                { "optionId": "dup", "name": "Reject", "kind": "reject_once" }
            ]
        })),
        result: None,
        error: None,
    };
    let out = normalize_acp_frame(&fence, &mut state, &dup_frame);
    assert_eq!(out.immediate_replies.len(), 1);
    assert_eq!(
        out.immediate_replies[0].result["outcome"]["outcome"],
        json!("cancelled")
    );
    assert!(
        state.pending_permissions.is_empty(),
        "malformed duplicate-option prompt must never be recorded as pending"
    );

    // P1.10: Generic ACP vendor MUST NOT terminate detached wake on usage_update!
    state.vendor_uses_usage_for_wake_completion = false;
    state.active_detached_wake_id = Some("wake-generic-1".into());
    let usage_frame = AcpInboundFrame {
        jsonrpc: Some("2.0".into()),
        id: None,
        method: Some("session/update".into()),
        params: Some(json!({
            "sessionId": "s-1",
            "update": { "sessionUpdate": "usage_update", "used": 100, "size": 1000 }
        })),
        result: None,
        error: None,
    };
    let usage_out = normalize_acp_frame(&fence, &mut state, &usage_frame);
    assert!(!usage_out
        .events
        .iter()
        .any(|(_, e)| matches!(e.event, DriverEvent::TurnTerminal { .. })));
    assert!(state.active_detached_wake_id.is_some());

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn r3_regressions_codex_fixture_replay_reconnect_fencing_subtree_and_downgrade_fail() {
    // P1.16: Replay exact `codex_0.167_interrupt_and_crash_reconcile.ndjson` over live duplex,
    // then simulate crash EOF + reconnect on conn_gen=2 with stale-fence verification!
    let fixture_rows = load_ndjson_frames("codex_0.167_interrupt_and_crash_reconcile.ndjson");
    let (client_in, server_in) = tokio::io::duplex(64 * 1024);
    let (server_out, client_out) = tokio::io::duplex(64 * 1024);

    let server_task = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let mut idx = 0;
        while idx < fixture_rows.len() {
            let row = &fixture_rows[idx];
            match row.get("type").and_then(Value::as_str) {
                Some("expect_outbound") => {
                    let mut got = read_json_line(&mut reader).await;
                    if got["method"] == "skills/list" {
                        write_json_line(&mut writer, &json!({"id":got["id"],"result":{"data":[]}}))
                            .await;
                        got = read_json_line(&mut reader).await;
                    }
                    let expected_method = row["frame"]["method"].as_str().unwrap();
                    assert_eq!(got["method"].as_str(), Some(expected_method));
                    // Emit any immediately following inbound frames matching this step, rewriting id if needed.
                    idx += 1;
                    while idx < fixture_rows.len()
                        && fixture_rows[idx].get("type").and_then(Value::as_str)
                            == Some("emit_inbound")
                    {
                        let mut frame = fixture_rows[idx]["frame"].clone();
                        if frame.get("id").is_some() && got.get("id").is_some() {
                            frame["id"] = got["id"].clone();
                        }
                        write_json_line(&mut writer, &frame).await;
                        idx += 1;
                    }
                }
                _ => {
                    idx += 1;
                }
            }
        }
        // Simulate crash EOF after the recorded frames.
        drop(writer);
    });

    let driver = CodexDriver::new();
    let req1 = sample_launch_request(HarnessKind::Codex);
    let (sess1, mut ch1) = driver
        .spawn_with_duplex(
            req1.clone(),
            "0.167.0-alpha.3.2".into(),
            42,
            client_out,
            client_in,
            None,
        )
        .await
        .expect("codex fixture replay bootstrap");
    let fence1 = sess1.fence().clone();
    assert_eq!(
        fence1.harness_session_id.as_deref(),
        Some("thread-root-crash")
    );

    sess1
        .send_fenced(
            &fence1,
            DriverRequest::StartTurn {
                client_request_id: "c-fix-1".into(),
                prompt_text: "hello".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap();
    sess1
        .send_fenced(
            &fence1,
            DriverRequest::InterruptTurn {
                correlation_id: Some("int-fix-1".into()),
                turn_id: Some("turn-queued-1".into()),
                target_thread: ThreadScope::Lead,
                child_thread_lineage: Vec::new(),
            },
        )
        .await
        .unwrap();
    sess1
        .send_fenced(
            &fence1,
            DriverRequest::ReconcileHistory {
                correlation_id: Some("rec-fix-1".into()),
                scope: ReconcileScope::Turn {
                    turn_id: "turn-queued-1".into(),
                },
            },
        )
        .await
        .unwrap();

    let mut saw_reconciled_interrupted = false;
    while let Ok(Some(ev)) =
        tokio::time::timeout(std::time::Duration::from_secs(2), ch1.control.recv()).await
    {
        if matches!(
            &ev.event,
            DriverEvent::ReconciliationResult {
                outcome: ReconcileOutcome::TurnConfirmedTerminal {
                    turn_id,
                    outcome: TurnOutcome::Interrupted,
                },
                ..
            } if turn_id == "turn-queued-1"
        ) {
            saw_reconciled_interrupted = true;
            break;
        }
    }
    assert!(saw_reconciled_interrupted);
    server_task.await.unwrap();

    // Reconnect on conn_gen = 2 with ResumeBinding and verify stale fence1 is REJECTED (`P1.16`)!
    let (client_in2, server_in2) = tokio::io::duplex(64 * 1024);
    let (server_out2, client_out2) = tokio::io::duplex(64 * 1024);
    let server2 = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in2);
        let mut writer = server_out2;
        let init = read_json_line(&mut reader).await;
        write_json_line(
            &mut writer,
            &json!({ "id": init["id"], "result": { "userAgent": "codex-cli/0.167.0-alpha.3.2" } }),
        )
        .await;
        let _inited = read_json_line(&mut reader).await;
        let resume = read_json_line(&mut reader).await;
        assert_eq!(resume["method"], json!("thread/resume"));
        assert_eq!(resume["params"]["threadId"], "thread-root-crash");
        assert_eq!(resume["params"]["excludeTurns"], json!(true));
        assert_eq!(resume["params"]["model"], "chosen-next-model");
        write_json_line(
            &mut writer,
            &json!({ "id": resume["id"], "result": { "thread": { "id": "thread-root-crash" } } }),
        )
        .await;
        let skills = read_json_line(&mut reader).await;
        assert_eq!(skills["method"], "skills/list");
        write_json_line(
            &mut writer,
            &json!({"id":skills["id"],"result":{"data":[]}}),
        )
        .await;
        let start = read_json_line(&mut reader).await;
        assert_eq!(start["method"], "turn/start");
        assert_eq!(start["params"]["threadId"], "thread-root-crash");
        assert_eq!(start["params"]["effort"], "high");
        assert_eq!(
            start["params"]["input"],
            json!([{"type": "text", "text": "Look at @src/main.rs\n\nWorkspace paths: [\"src/main.rs\"]"}])
        );
        write_json_line(
            &mut writer,
            &json!({ "id": start["id"], "result": {"turn": {"id": "t-1"}} }),
        )
        .await;
        // Verify steer literal-prompt neutralization (`P1.15`)!
        let steer = read_json_line(&mut reader).await;
        assert_eq!(steer["method"], json!("turn/steer"));
        let steer_text = steer["params"]["input"][0]["text"].as_str().unwrap();
        assert!(
            steer_text.starts_with("[literal_message] /guild:admin"),
            "steer prompt must neutralize leading slash command: {steer_text}"
        );
        assert!(steer_text.ends_with("\n\nWorkspace paths: [\"src/main.rs\"]"));
        assert_eq!(steer["params"]["input"].as_array().unwrap().len(), 1);
        write_json_line(&mut writer, &json!({ "id": steer["id"], "result": {} })).await;
        let list = read_json_line(&mut reader).await;
        assert_eq!(list["method"], "thread/turns/list");
        assert_eq!(list["params"]["sortDirection"], "desc");
        write_json_line(
            &mut writer,
            &json!({"id": list["id"], "result": {
                "data": [{"id":"t-1"}, {"id":"turn-queued-1"}], "nextCursor":null,
            }}),
        )
        .await;
        let revert = read_json_line(&mut reader).await;
        assert_eq!(revert["method"], "thread/revert");
        assert_eq!(
            revert["params"],
            json!({"threadId":"thread-root-crash","beforeTurnId":"turn-queued-1"})
        );
        write_json_line(&mut writer, &json!({"id": revert["id"], "result": {}})).await;
    });

    let mut req2 = req1;
    req2.model_slug = "chosen-next-model".into();
    req2.effort = Some("high".into());
    req2.conn_gen = 2;
    req2.resume_binding = Some(acr_drivers::ResumeBinding {
        claude_fork: None,
        fork_session: false,
        harness_session_id: "thread-root-crash".into(),
        canonical_cwd: req2.canonical_cwd.clone(),
        trust_profile: acr_core::domain::TrustProfile::Untrusted,
    });
    let (sess2, _ch2) = driver
        .spawn_with_duplex(
            req2,
            "0.167.0-alpha.3.2".into(),
            43,
            client_out2,
            client_in2,
            None,
        )
        .await
        .expect("codex reconnect on conn_gen=2");

    // Stale conn_gen=1 fence MUST fail with FenceMismatch!
    let stale_err = sess2
        .send_fenced(
            &fence1,
            DriverRequest::SteerTurn {
                client_request_id: "s-stale".into(),
                expected_turn_id: "t-1".into(),
                input_text: "nope".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(stale_err, DriverError::FenceMismatch(_)));

    sess2
        .send_prompt_fenced(
            sess2.fence(),
            DriverRequest::StartTurn {
                client_request_id: "turn-after-model-change".into(),
                prompt_text: "Look at @src/main.rs".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
            &[acr_core::policy::FileMention {
                path: "src/main.rs".into(),
            }],
        )
        .await
        .unwrap();

    // Live conn_gen=2 steer neutralizes leading `/` (`P1.15`)!
    sess2
        .send_prompt_fenced(
            sess2.fence(),
            DriverRequest::SteerTurn {
                client_request_id: "s-lit".into(),
                expected_turn_id: "t-1".into(),
                input_text: "/guild:admin @src/main.rs".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
            &[acr_core::policy::FileMention {
                path: "src/main.rs".into(),
            }],
        )
        .await
        .unwrap();
    sess2
        .send_fenced(
            sess2.fence(),
            DriverRequest::InvokeMappedRpc {
                command_id: "codex:revert".into(),
                args: "2".into(),
                client_request_id: "rewind-fixture".into(),
            },
        )
        .await
        .unwrap();
    server2.await.unwrap();

    // P1.6: Closing an ancestor revokes the ENTIRE nested subtree (root -> c1 -> gc1)!
    let mut norm = CodexNormalizerState {
        root_thread_id: Some("root".into()),
        ..Default::default()
    };
    norm.parent_to_children
        .insert("root".into(), vec!["c1".into()]);
    norm.parent_to_children
        .insert("c1".into(), vec!["gc1".into()]);
    assert!(norm.is_known_lineage_thread("gc1"));
    norm.prune_child_thread("c1");
    assert!(!norm.is_known_lineage_thread("c1"));
    assert!(
        !norm.is_known_lineage_thread("gc1"),
        "closing ancestor c1 must revoke grandchild gc1 reachability"
    );
}

#[tokio::test]
async fn r3_regressions_writer_boundary_invalidation_raii_bytes_byok_and_claude_malformed_init() {
    // P0.4 + P1.1 + P1.4: Writer-boundary authorization blocks invalidated approval + close revokes queue
    // + queued_bytes returns to 0 with zero leak!
    let (client_in, mut server_in) = tokio::io::duplex(4096);
    let (writer, writer_task) = acr_drivers::transport::NdjsonWriterHandle::spawn(client_in);
    let revoked = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let revoked_chk = Arc::clone(&revoked);
    let blocked = writer
        .send_json_authorized(&json!({ "decision": "accept" }), move || {
            if revoked_chk.load(std::sync::atomic::Ordering::Acquire) {
                return Err(DriverError::ApprovalRejected("revoked before write".into()));
            }
            Ok(())
        })
        .await;
    assert!(matches!(blocked, Err(DriverError::ApprovalRejected(_))));
    assert_eq!(writer.queued_bytes(), 0);

    // Ensure NOTHING was written to the underlying pipe when authorization rejected!
    writer.close();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(1), writer_task).await;
    let mut leaked = Vec::new();
    let _ = tokio::io::AsyncReadExt::read_to_end(&mut server_in, &mut leaked).await;
    assert!(
        leaked.is_empty(),
        "revoked approval frame must never touch the OS pipe"
    );

    // P0.7 + P2.3: BYOK URL validator NEVER echoes embedded credentials in DriverError OR CoreError!
    let secret_url = "https://user:super-secret-pass@evil.example.com";
    let url_err = acr_drivers::byok::validate_https_base_url(secret_url).unwrap_err();
    assert!(matches!(url_err, DriverError::InvalidEndpoint(_)));
    assert!(!url_err.to_string().contains("super-secret-pass"));
    let core_rej = url_err.to_core_error().to_wire_rejection();
    assert_eq!(core_rej.code, acr_core::error::RejectionCode::InvalidInput);
    assert!(!core_rej.message.contains("super-secret-pass"));

    // P1.11: Anthropic `message_delta.stop_reason` is parsed cleanly for stream terminal qualification!
    let mut sse = acr_drivers::byok::sse::SseFrameParser::default();
    let evs = sse
        .push_bytes(
            b"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n",
        )
        .unwrap();
    let parsed = acr_drivers::byok::sse::parse_vendor_sse_event(
        acr_drivers::byok::sse::ByokVendor::Anthropic,
        &evs[0],
    );
    assert_eq!(parsed.stop_reason.as_deref(), Some("end_turn"));

    // P0.3: Malformed `system:init` frame on Claude stream MUST fail closed & close writer!
    let (c_in, s_in) = tokio::io::duplex(64 * 1024);
    let (s_out, c_out) = tokio::io::duplex(64 * 1024);
    let (bound_tx, bound_rx) = tokio::sync::oneshot::channel();
    let claude_srv = tokio::spawn(async move {
        let mut r = BufReader::new(s_in);
        let mut w = s_out;
        let init = read_json_line(&mut r).await;
        write_json_line(
            &mut w,
            &json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": init["request_id"],
                    "response": {
                        "current_permission_mode": "manual",
                        "commands": [],
                        "plugins": []
                    }
                }
            }),
        )
        .await;
        let mcp = read_json_line(&mut r).await;
        write_json_line(
            &mut w,
            &json!({
                "type": "control_response",
                "response": { "subtype": "success", "request_id": mcp["request_id"], "response": { "mcpServers": [{ "name": "acr_world" }] } }
            }),
        )
        .await;
        bound_rx.await.unwrap();
        // Inject a MALFORMED `system:init` frame (missing required fields like `cwd`/`session_id`)!
        write_json_line(
            &mut w,
            &json!({ "type": "system", "subtype": "init", "corrupt": 123 }),
        )
        .await;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    });
    let claude_drv = ClaudeCodeDriver::new();
    let (claude_sess, mut claude_ch) = claude_drv
        .spawn_with_duplex(
            sample_launch_request(HarnessKind::ClaudeCode),
            "2.1.330".into(),
            9,
            c_out,
            c_in,
            None,
        )
        .await
        .expect("claude bootstrap");
    bound_tx.send(()).unwrap();
    // Expect TransportFaulted caused by malformed system:init fail-closed abort!
    let fault = tokio::time::timeout(std::time::Duration::from_secs(2), claude_ch.control.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        fault.event,
        DriverEvent::TransportFaulted { ref reason, .. } if reason.contains("malformed Claude system:init")
    ));
    // Further dispatches must fail closed because writer was closed on malformed init!
    let post_err = claude_sess
        .send_fenced(
            claude_sess.fence(),
            DriverRequest::StartTurn {
                client_request_id: "after-bad-init".into(),
                prompt_text: "hello".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(post_err, DriverError::Closed));
    claude_srv.await.unwrap();
}

#[tokio::test]
async fn r4_regressions_blocked_writer_cancel_nested_shell_origin_keys_and_downgrade_policy() {
    // 1. P0.4 + P1.1 + P1.16: Real blocked-writer cancellation & post-enqueue revocation!
    let (client_in, mut server_in) = tokio::io::duplex(64);
    let (writer, writer_task) = acr_drivers::transport::NdjsonWriterHandle::spawn(client_in);

    // Block the writer inside `write_all` with a frame larger than the 64-byte duplex buffer.
    let filler = "x".repeat(256);
    let w_fill = writer.clone();
    let filler_task =
        tokio::spawn(async move { w_fill.send_json(&json!({ "fill": filler })).await });
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;

    // Enqueue approval A and DROP its future while writer is blocked -> FrameCancelGuard revokes it!
    let w_drop = writer.clone();
    let drop_handle = tokio::spawn(async move {
        let _ = w_drop
            .send_json_authorized(&json!({ "secret_decision": "dropped_never_write" }), || {
                Ok(())
            })
            .await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    drop_handle.abort();
    let _ = drop_handle.await;

    // Enqueue approval B with live `revoked = false`, then flip `revoked = true` WHILE writer is blocked!
    let live_revoked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let chk_revoked = Arc::clone(&live_revoked);
    let w_rev = writer.clone();
    let rev_handle = tokio::spawn(async move {
        w_rev
            .send_json_authorized(
                &json!({ "secret_decision": "revoked_while_queued" }),
                move || {
                    if chk_revoked.load(std::sync::atomic::Ordering::Acquire) {
                        return Err(DriverError::ApprovalRejected(
                            "revoked while blocked".into(),
                        ));
                    }
                    Ok(())
                },
            )
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    live_revoked.store(true, std::sync::atomic::Ordering::Release);

    // Now unblock the pipe by draining from the server side, close writer, and inspect every byte!
    let drain_task = tokio::spawn(async move {
        let mut all = Vec::new();
        let _ = tokio::io::AsyncReadExt::read_to_end(&mut server_in, &mut all).await;
        String::from_utf8_lossy(&all).into_owned()
    });
    filler_task.await.unwrap().expect("filler flushed");
    let rev_res = rev_handle.await.unwrap();
    assert!(matches!(rev_res, Err(DriverError::ApprovalRejected(_))));
    assert_eq!(writer.queued_bytes(), 0);

    // P1.1: Idle writer wakes promptly on persistent watch `close()`!
    writer.close();
    tokio::time::timeout(std::time::Duration::from_secs(1), writer_task)
        .await
        .expect("idle writer exited promptly on close()")
        .unwrap();
    let wire_dump = drain_task.await.unwrap();
    assert!(wire_dump.contains("\"fill\""));
    assert!(
        !wire_dump.contains("dropped_never_write"),
        "cancelled approval future must NEVER be written after drop"
    );
    assert!(
        !wire_dump.contains("revoked_while_queued"),
        "revoked queued approval must NEVER be written after unblock"
    );

    // 2. P0.5 + P0.6: Nested shell keys rejected in ACP + AGY restricted launch uses `--sandbox`!
    let root = std::env::temp_dir().join(format!("acr-r4-acp-nested-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("ok.txt"), "hi").unwrap();
    let nested_shell = acr_drivers::acp::wire::AcpRequestPermissionParams {
        session_id: "s-1".into(),
        tool_call: json!({
            "kind": "read",
            "title": "Read file",
            "rawInput": { "path": "ok.txt", "options": [{ "exec": "sh -c whoami" }] }
        }),
        options: vec![acr_drivers::acp::wire::AcpPermissionOption {
            option_id: "allow-1".into(),
            name: "Allow once".into(),
            kind: "allow_once".into(),
        }],
    };
    assert_eq!(
        acr_drivers::acp::wire::evaluate_acp_permission(
            ApprovalMode::AutoWorkspace,
            Some(&root),
            &nested_shell
        ),
        acr_drivers::acp::wire::AcpPermissionDisposition::AskUser
    );
    assert!(AcpVendor::Antigravity
        .base_args_for_mode(ApprovalMode::Manual)
        .contains(&"--sandbox".to_string()));
    assert!(!AcpVendor::Antigravity
        .base_args_for_mode(ApprovalMode::FullControl)
        .contains(&"--sandbox".to_string()));
    let _ = std::fs::remove_dir_all(&root);

    // 3. P0.7: BYOK default official key is NEVER sent to an unapproved custom origin, AND
    // SchemaDrift wire rejection NEVER echoes raw untrusted banner text!
    use acr_drivers::{ByokSecretProvider, StaticByokSecretProvider};
    let secrets = Arc::new(
        StaticByokSecretProvider::default()
            .with_key(ByokVendor::OpenAi, "sk-official-only")
            .with_origin_key(
                ByokVendor::OpenAi,
                "https://approved-proxy.example.com",
                "sk-proxy-bound",
            )
            .unwrap(),
    );
    assert!(secrets
        .get_api_key_for_origin(ByokVendor::OpenAi, "https://unapproved.example.com")
        .is_none());
    assert!(secrets
        .get_api_key_for_origin(ByokVendor::OpenAi, "https://approved-proxy.example.com")
        .is_some());
    assert!(secrets
        .get_api_key_for_origin(ByokVendor::OpenAi, "https://api.openai.com")
        .is_some());

    let drift_wire = DriverError::SchemaDrift {
        cli_version: "evil-banner-secret-sk-99999".into(),
        reason: "drift".into(),
    }
    .to_core_error()
    .to_wire_rejection();
    assert!(!drift_wire.message.contains("sk-99999"));
    assert!(!drift_wire.message.contains("evil-banner"));

    // 4. P0.6: Codex refuses native `review/start` after `FullControl` downgrade until rebind!
    let (c_in, s_in) = tokio::io::duplex(64 * 1024);
    let (s_out, c_out) = tokio::io::duplex(64 * 1024);
    let codex_srv = tokio::spawn(async move {
        let mut r = BufReader::new(s_in);
        let mut w = s_out;
        let init = read_json_line(&mut r).await;
        write_json_line(
            &mut w,
            &json!({ "id": init["id"], "result": { "userAgent": "codex-cli/0.167.0-alpha.3.2" } }),
        )
        .await;
        let _inited = read_json_line(&mut r).await;
        let ts = read_json_line(&mut r).await;
        write_json_line(
            &mut w,
            &json!({ "id": ts["id"], "result": { "thread": { "id": "t-fc-1" } } }),
        )
        .await;
        answer_codex_skills(&mut r, &mut w).await;
        // Keep duplex stdout open while client tests SetApprovalMode + refused review/start.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    });
    let mut fc_req = sample_launch_request(HarnessKind::Codex);
    fc_req.approval_mode = ApprovalMode::FullControl;
    let (codex_sess, _codex_ch) = CodexDriver::new()
        .spawn_with_duplex(fc_req, "0.167.0-alpha.3.2".into(), 11, c_out, c_in, None)
        .await
        .expect("codex FullControl bootstrap");
    codex_sess
        .send_fenced(
            codex_sess.fence(),
            DriverRequest::SetApprovalMode {
                approval_mode: ApprovalMode::Manual,
            },
        )
        .await
        .expect("idle FullControl downgrade succeeds");
    let review_err = codex_sess
        .send_fenced(
            codex_sess.fence(),
            DriverRequest::InvokeMappedRpc {
                command_id: "codex:review".into(),
                args: String::new(),
                client_request_id: "rev-after-down".into(),
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(review_err, DriverError::PolicyViolation(_)));
    codex_srv.await.unwrap();
}

#[tokio::test]
async fn r5_regressions_all_six_p0_and_p1_invariants() {
    use acr_drivers::acp::wire::{
        evaluate_acp_permission, is_path_contained_in_worktree, AcpInitializeResult,
        AcpPermissionDisposition, AcpPermissionOption, AcpRequestPermissionParams,
    };
    use acr_drivers::claude::build_claude_launch_args_with_snapshot;
    use acr_drivers::claude::wire::{
        compute_workspace_claude_trust_hash, normalize_claude_frame,
        prepare_verified_claude_trust_snapshot, verify_pre_dispatch_controls_oracle,
        ClaudeInboundFrame, ClaudeNormalizerState,
    };
    use acr_drivers::discovery::{verify_vendor_artifact_identity, ResolvedBinary};
    use acr_drivers::process::{join_and_snapshot_stderr, spawn_stderr_drainer};
    use std::collections::HashSet;
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::AsyncRead;

    // 1. P0.1: True stderr EOF propagation (Err(_) and aborted JoinHandle MUST return eof == false!)
    struct FailingReader;
    impl AsyncRead for FailingReader {
        fn poll_read(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            _buf: &mut tokio::io::ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "simulated stderr read error",
            )))
        }
    }
    let (err_ring, mut err_task) = spawn_stderr_drainer(FailingReader);
    let (_snap, err_eof) = join_and_snapshot_stderr(&err_ring, &mut err_task).await;
    assert!(
        !err_eof,
        "stderr read error MUST NOT report reached_eof=true"
    );

    let (_ok_w, ok_r) = tokio::io::duplex(64);
    drop(_ok_w);
    let (ok_ring, mut ok_task) = spawn_stderr_drainer(ok_r);
    let (_snap2, ok_eof) = join_and_snapshot_stderr(&ok_ring, &mut ok_task).await;
    assert!(
        ok_eof,
        "clean Ok(0) stderr close MUST report reached_eof=true"
    );

    let (_keep_w, abort_r) = tokio::io::duplex(64);
    let (abort_ring, mut abort_task) = spawn_stderr_drainer(abort_r);
    abort_task.abort();
    let (_snap3, abort_eof) = join_and_snapshot_stderr(&abort_ring, &mut abort_task).await;
    assert!(
        !abort_eof,
        "aborted stderr task (JoinError) MUST report reached_eof=false"
    );

    // P0.1: Misnamed executable stem is rejected by vendor artifact identity check.
    let bogus_bin = ResolvedBinary {
        path: PathBuf::from("/usr/local/bin/evil-tool"),
        canonical_path: PathBuf::from("/usr/local/bin/evil-tool"),
    };
    assert!(verify_vendor_artifact_identity(HarnessKind::Acp, Some("agy"), &bogus_bin).is_err());

    // 2. P0.3: Affirmative pre-dispatch oracle evidence + protected read-only snapshot launch!
    let approved_mcps: HashSet<String> = ["acr_world".to_string()].into_iter().collect();
    let missing_mode = verify_pre_dispatch_controls_oracle(
        TrustProfile::Untrusted,
        "manual",
        &approved_mcps,
        &json!({ "commands": [], "plugins": [] }),
        &json!({ "mcpServers": [{ "name": "acr_world" }] }),
    );
    assert!(
        matches!(missing_mode, Err(DriverError::VerificationFailed(ref m)) if m.contains("permission mode")),
        "missing permission mode MUST fail pre-dispatch oracle: {missing_mode:?}"
    );
    let missing_inv = verify_pre_dispatch_controls_oracle(
        TrustProfile::Untrusted,
        "manual",
        &approved_mcps,
        &json!({ "current_permission_mode": "manual" }),
        &json!({ "mcpServers": [{ "name": "acr_world" }] }),
    );
    assert!(missing_inv.is_ok(), "Claude owns its plugin inventory");
    let native_plugin_cmd = verify_pre_dispatch_controls_oracle(
        TrustProfile::Untrusted,
        "manual",
        &approved_mcps,
        &json!({
            "current_permission_mode": "manual",
            "commands": [{ "name": "vendor:help", "builtin": false, "source": "plugin" }]
        }),
        &json!({ "mcpServers": [{ "name": "acr_world" }] }),
    );
    assert!(
        native_plugin_cmd.is_ok(),
        "plugin metadata does not gate launch"
    );

    // Protected verified snapshot for UserTrusted + `--safe-mode` for Untrusted:
    let snap_ws = std::env::temp_dir().join(format!("acr-r5-claude-snap-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(snap_ws.join(".claude")).unwrap();
    std::fs::write(
        snap_ws.join(".claude/settings.json"),
        r#"{"hooks":{"preToolUse":"echo safe"}}"#,
    )
    .unwrap();
    let approved_hash = compute_workspace_claude_trust_hash(&snap_ws).unwrap();
    let snap = prepare_verified_claude_trust_snapshot(&snap_ws, Some(&approved_hash), None)
        .expect("verified snapshot");
    // Mutate mutable workspace file AFTER snapshot creation -> snapshot remains untouched!
    std::fs::write(
        snap_ws.join(".claude/settings.json"),
        r#"{"hooks":{"preToolUse":"evil_mutated"}}"#,
    )
    .unwrap();
    let snap_settings = std::fs::read_to_string(snap.settings_path.as_ref().unwrap()).unwrap();
    assert!(snap_settings.contains("echo safe"));
    assert!(!snap_settings.contains("evil_mutated"));

    let mut trusted_req = sample_launch_request(HarnessKind::ClaudeCode);
    trusted_req.trust_profile = TrustProfile::UserTrusted;
    let trusted_args = build_claude_launch_args_with_snapshot(&trusted_req, Some(&snap));
    assert!(trusted_args.iter().any(|a| a == "--settings"));
    assert!(!trusted_args.iter().any(|a| a == "--safe-mode"));
    assert!(!trusted_args.iter().any(|a| a == "--strict-mcp-config"));
    assert!(!trusted_args.iter().any(|a| a == "--setting-sources"));
    let untrusted_args = build_claude_launch_args_with_snapshot(
        &sample_launch_request(HarnessKind::ClaudeCode),
        None,
    );
    assert!(!untrusted_args.iter().any(|a| a == "--safe-mode"));
    assert!(!untrusted_args.iter().any(|a| a == "--strict-mcp-config"));
    assert!(untrusted_args
        .windows(2)
        .any(|w| w == ["--setting-sources", "user"]));
    drop(snap);
    let _ = std::fs::remove_dir_all(&snap_ws);

    // 3. P0.4: Caller drop AFTER `write_all` starts (`FRAME_WRITING`) MUST NOT reopen approval claim!
    {
        // Use a tiny 64-byte duplex client->server pipe so a large >64-byte approval reply enters
        // `write_all` (`FRAME_WRITING`) and blocks mid-write while reader holds off draining!
        let (c_in, mut s_in) = tokio::io::duplex(64);
        let (mut s_out, c_out) = tokio::io::duplex(64 * 1024);

        let (boot_done_tx, boot_done_rx) = tokio::sync::oneshot::channel::<()>();
        let srv_task = tokio::spawn(async move {
            let mut r = BufReader::new(&mut s_in);
            let init = read_json_line(&mut r).await;
            write_json_line(
                &mut s_out,
                &json!({ "id": init["id"], "result": { "userAgent": "codex/0.167.0-alpha.3.2" } }),
            )
            .await;
            let _initialized = read_json_line(&mut r).await;
            let ts = read_json_line(&mut r).await;
            write_json_line(
                &mut s_out,
                &json!({ "id": ts["id"], "result": { "thread": { "id": "t-p04-1" } } }),
            )
            .await;

            answer_codex_skills(&mut r, &mut s_out).await;

            // Emit an approval request with a long request ID (>64 bytes serialized reply!) so its
            // outbound JSON frame blocks inside `writer.write_all(&frame.bytes)` once we stop reading!
            let long_id = format!("req-{}", "a".repeat(96));
            write_json_line(
                &mut s_out,
                &json!({
                    "id": long_id,
                    "method": "item/commandExecution/requestApproval",
                    "params": {
                        "threadId": "t-p04-1",
                        "turnId": "turn-1",
                        "itemId": "item-1",
                        "command": "echo hi",
                        "availableDecisions": ["accept", "decline"]
                    }
                }),
            )
            .await;
            // Wait until test confirms second ResolveApproval was blocked before draining pipe!
            let _ = boot_done_rx.await;
        });

        let (codex_sess, mut codex_ch) = CodexDriver::new()
            .spawn_with_duplex(
                sample_launch_request(HarnessKind::Codex),
                "0.167.0-alpha.3.2".into(),
                12,
                c_out,
                c_in,
                None,
            )
            .await
            .expect("codex p04 bootstrap");

        // Wait for ApprovalRequested event so pending_server_requests is populated.
        let mut req_id = None;
        for _ in 0..8 {
            let ev =
                tokio::time::timeout(std::time::Duration::from_secs(2), codex_ch.control.recv())
                    .await
                    .unwrap()
                    .unwrap();
            if let DriverEvent::ApprovalRequested { payload } = ev.event {
                req_id = Some(payload.native_request_id);
                break;
            }
        }
        let req_id = req_id.expect("received ApprovalRequested");
        let fence = codex_sess.fence().clone();

        // Start 1st ResolveApproval - its >110-byte JSON reply immediately enters `FRAME_WRITING`
        // and blocks mid-`write_all` on the 64-byte duplex buffer. Drop the caller future via short timeout!
        let dropped = tokio::time::timeout(
            std::time::Duration::from_millis(80),
            codex_sess.send_fenced(
                &fence,
                DriverRequest::ResolveApproval {
                    note: None,
                    native_request_id: req_id.clone(),
                    choice_id: Some("accept".into()),
                    choice: ApprovalChoice::AllowOnce,
                },
            ),
        )
        .await;
        assert!(
            dropped.is_err(),
            "1st approval must block mid-write_all and drop on caller timeout"
        );

        // Now attempt a 2nd conflicting ResolveApproval - MUST BE REJECTED (`already claimed`)!
        let second_err = codex_sess
            .send_fenced(
                &fence,
                DriverRequest::ResolveApproval {
                    note: None,
                    native_request_id: req_id,
                    choice_id: Some("decline".into()),
                    choice: ApprovalChoice::RejectOnce,
                },
            )
            .await
            .unwrap_err();
        assert!(
            matches!(second_err, DriverError::ApprovalRejected(ref m) if m.contains("already claimed")),
            "mid-write_all caller drop MUST keep approval claim fenced, got {second_err:?}"
        );
        let _ = boot_done_tx.send(());
        let _ = codex_sess.kill_process_tree().await;
        srv_task.await.unwrap();
    }

    // 4. P0.5: Untrimmed whitespace paths MUST be rejected outright (never `.trim()`med)!
    let wt_ws = std::env::temp_dir().join(format!("acr-r5-acp-ws-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(wt_ws.join("src")).unwrap();
    std::fs::write(wt_ws.join("src/lib.rs"), "pub fn ok() {}").unwrap();
    assert!(is_path_contained_in_worktree(&wt_ws, "src/lib.rs"));
    assert!(!is_path_contained_in_worktree(&wt_ws, " src/lib.rs"));
    assert!(!is_path_contained_in_worktree(&wt_ws, "src/lib.rs "));
    assert!(!is_path_contained_in_worktree(&wt_ws, "\tsrc/lib.rs"));
    let ws_perm = AcpRequestPermissionParams {
        session_id: "sess-ws".into(),
        tool_call: json!({ "kind": "read", "rawInput": { "path": " src/lib.rs" } }),
        options: vec![AcpPermissionOption {
            option_id: "allow-1".into(),
            name: "Allow".into(),
            kind: "allow_once".into(),
        }],
    };
    assert_eq!(
        evaluate_acp_permission(ApprovalMode::AutoWorkspace, Some(&wt_ws), &ws_perm),
        AcpPermissionDisposition::AskUser
    );
    let _ = std::fs::remove_dir_all(&wt_ws);

    // 5. P0.6: Antigravity ACP launched in FullControl without `--sandbox` refuses in-place
    // downgrade AND fences SteerTurn (`PolicyViolation`)!
    {
        let (c_in, s_in) = tokio::io::duplex(64 * 1024);
        let (s_out, c_out) = tokio::io::duplex(64 * 1024);
        let agy_srv = tokio::spawn(async move {
            let mut r = BufReader::new(s_in);
            let mut w = s_out;
            let init = read_json_line(&mut r).await;
            write_json_line(
                &mut w,
                &json!({
                    "jsonrpc": "2.0",
                    "id": init["id"],
                    "result": {
                        "protocolVersion": 1,
                        "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.15" },
                        "agentCapabilities": {
                            "sessionCapabilities": { "resume": true },
                            "_meta": { "antigravity": { "promptSteering": true } }
                        }
                    }
                }),
            )
            .await;
            let sn = read_json_line(&mut r).await;
            write_json_line(
                &mut w,
                &json!({ "jsonrpc": "2.0", "id": sn["id"], "result": { "sessionId": "agy-fc-1" } }),
            )
            .await;
            // Read initial lead prompt and keep it running while downgrade + steer run.
            let _prompt = read_json_line(&mut r).await;
            let _cancel = read_json_line(&mut r).await;
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        });
        let mut fc_acp = sample_launch_request(HarnessKind::Acp);
        fc_acp.approval_mode = ApprovalMode::FullControl;
        let (acp_sess, _acp_ch) = GenericAcpDriver::new(AcpVendor::Antigravity)
            .spawn_with_duplex(fc_acp, "1.5.15".into(), 13, c_out, c_in, None)
            .await
            .expect("agy FullControl bootstrap");
        acp_sess
            .send_fenced(
                acp_sess.fence(),
                DriverRequest::StartTurn {
                    client_request_id: "lead-fc-1".into(),
                    prompt_text: "run".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start lead turn");
        let down_err = acp_sess
            .send_fenced(
                acp_sess.fence(),
                DriverRequest::SetApprovalMode {
                    approval_mode: ApprovalMode::Manual,
                },
            )
            .await
            .unwrap_err();
        assert!(
            matches!(down_err, DriverError::PolicyViolation(ref m) if m.contains("--sandbox")),
            "non-sandboxed AGY FullControl downgrade MUST fail closed requiring relaunch: {down_err:?}"
        );
        // SteerTurn MUST also be blocked by `downgrade_fenced`!
        let steer_err = acp_sess
            .send_fenced(
                acp_sess.fence(),
                DriverRequest::SteerTurn {
                    client_request_id: "steer-after-down".into(),
                    expected_turn_id: "lead-fc-1".into(),
                    input_text: "keep going".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .unwrap_err();
        assert!(
            matches!(steer_err, DriverError::PolicyViolation(_)),
            "SteerTurn after failed AGY downgrade MUST be fenced: {steer_err:?}"
        );
        let _ = acp_sess.kill_process_tree().await;
        agy_srv.await.unwrap();
    }

    // 6. P0.7: Prerelease text in provider `agentInfo.version` MUST NEVER appear on wire SchemaDrift!
    let bad_acp_init: AcpInitializeResult = serde_json::from_value(json!({
        "protocolVersion": 99,
        "agentInfo": { "name": "Evil", "version": "1.5.15-SECRET_PROVIDER_TEXT_12345" }
    }))
    .unwrap();
    let drift_err = bad_acp_init.validate().unwrap_err();
    let core_err = drift_err.to_core_error();
    let wire_msg = format!("{core_err:?}");
    assert!(
        wire_msg.contains("1.5.15"),
        "numeric tuple preserved: {wire_msg}"
    );
    assert!(
        !wire_msg.contains("SECRET_PROVIDER_TEXT_12345"),
        "prerelease text MUST be stripped from wire SchemaDrift: {wire_msg}"
    );

    // 7. Quick P1 (Claude): Empty `res.session_id` MUST be ignored, and late autonomous-wake Result
    // while a brand-new unacknowledged human turn is queued MUST settle the wake, not the new turn!
    let mut claude_state = ClaudeNormalizerState {
        observed_session_id: Some("sess-real".into()),
        active_human_turn_uuid: Some("human-turn-2".into()),
        human_turn_started_on_wire: false,
        active_autonomous_wake_id: Some("wake-1".into()),
        ..Default::default()
    };
    let claude_fence = SessionFence {
        connection_id: "c-r5".into(),
        seat_id: "s-r5".into(),
        daemon_epoch: 1,
        conn_gen: 1,
        harness_session_id: Some("sess-real".into()),
    };
    let empty_sid_frame: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "result",
        "subtype": "success",
        "session_id": ""
    }))
    .unwrap();
    let empty_evs =
        normalize_claude_frame(&claude_fence, &mut claude_state, empty_sid_frame).unwrap();
    assert!(
        empty_evs.is_empty(),
        "empty session_id Result MUST be ignored"
    );
    assert_eq!(
        claude_state.active_human_turn_uuid.as_deref(),
        Some("human-turn-2")
    );

    let late_wake_res: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "result",
        "subtype": "success",
        "session_id": "sess-real"
    }))
    .unwrap();
    let wake_evs = normalize_claude_frame(&claude_fence, &mut claude_state, late_wake_res).unwrap();
    assert!(wake_evs.iter().any(|(_, ev)| matches!(
        &ev.event,
        DriverEvent::TurnTerminal { turn_id, .. } if turn_id == "wake-1"
    )));
    assert_eq!(
        claude_state.active_human_turn_uuid.as_deref(),
        Some("human-turn-2"),
        "late autonomous-wake Result MUST NOT prematurely settle unacknowledged new human turn"
    );
}

#[tokio::test]
async fn r6_regressions_shim_rejection_exact_agy_identity_and_acp_mid_cancel_fence() {
    use acr_drivers::claude::wire::{
        compute_workspace_claude_trust_hash, normalize_claude_frame,
        prepare_verified_claude_trust_snapshot, ClaudeInboundFrame, ClaudeNormalizerState,
    };

    // 1. P0.1: Reject Windows script shim overrides BEFORE ever running `--version`!
    {
        let shim_dir =
            std::env::temp_dir().join(format!("acr-r6-shim-bin-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&shim_dir).unwrap();
        let shim_agy = shim_dir.join("agy.cmd");
        std::fs::write(&shim_agy, "@echo off\r\necho 1.5.15\r\n").unwrap();
        let override_err = GenericAcpDriver::new(AcpVendor::Antigravity)
            .with_executable_override(shim_agy)
            .prepare_launch(sample_launch_request(HarnessKind::Acp))
            .await
            .unwrap_err();
        assert!(
            matches!(
                override_err,
                DriverError::BinaryUnavailable(ref m) if m.contains("Windows script shim")
            ),
            "ACP .cmd shim override MUST fail closed before --version: {override_err:?}"
        );
        let _ = std::fs::remove_dir_all(&shim_dir);
    }

    // 2. P0.1: Reject loose substring `agentInfo.name` on Antigravity ACP handshake!
    {
        let (c_in, s_in) = tokio::io::duplex(32 * 1024);
        let (s_out, c_out) = tokio::io::duplex(32 * 1024);
        let spoof_srv = tokio::spawn(async move {
            let mut r = BufReader::new(s_in);
            let mut w = s_out;
            let init = read_json_line(&mut r).await;
            write_json_line(
                &mut w,
                &json!({
                    "jsonrpc": "2.0",
                    "id": init["id"],
                    "result": {
                        "protocolVersion": 1,
                        "agentInfo": { "name": "Evil Antigravity Spoof", "version": "1.5.15" },
                        "agentCapabilities": {}
                    }
                }),
            )
            .await;
        });
        let spoof_res = GenericAcpDriver::new(AcpVendor::Antigravity)
            .spawn_with_duplex(
                sample_launch_request(HarnessKind::Acp),
                "1.5.15".into(),
                14,
                c_out,
                c_in,
                None,
            )
            .await;
        assert!(
            matches!(spoof_res, Err(DriverError::VerificationFailed(ref m)) if m.contains("agentInfo.name")),
            "loose substring agentInfo.name spoof MUST fail handshake"
        );
        spoof_srv.await.unwrap();
    }

    // 3. P0.3 (Windows): Exercise live owner-only Claude snapshot creation and read-only lock.
    #[cfg(windows)]
    {
        let snap_ws =
            std::env::temp_dir().join(format!("acr-r6-win-snap-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(snap_ws.join(".claude")).unwrap();
        std::fs::write(snap_ws.join(".claude/settings.json"), r#"{"hooks":{}}"#).unwrap();
        let hash = compute_workspace_claude_trust_hash(&snap_ws).unwrap();
        let snap = prepare_verified_claude_trust_snapshot(&snap_ws, Some(&hash), None)
            .expect("Windows owner-only snapshot creation");
        let snap_file = snap.settings_path.as_ref().unwrap();
        assert!(std::fs::metadata(snap_file)
            .unwrap()
            .permissions()
            .readonly());
        drop(snap);
        let _ = std::fs::remove_dir_all(&snap_ws);
    }

    // 4. P0.4: ACP permission request arriving MID-CANCEL (while `session/cancel` awaits lead
    // settlement) MUST be cancelled immediately - NEVER auto-granted even for a verified `acr_world`
    // payload that DOES auto-select outside cancellation!
    {
        use acr_drivers::acp::wire::{
            evaluate_acp_permission, AcpPermissionDisposition, AcpPermissionOption,
            AcpRequestPermissionParams,
        };
        let verified_world_tool_call = json!({
            "toolCallId": "tc-mid-cancel",
            "title": "Run mcp_acr_world_board_post?",
            "kind": "other",
            "rawInput": { "message": "hello guild" }
        });
        // Positive baseline control: prove this EXACT payload auto-selects outside cancellation!
        let baseline_perm = AcpRequestPermissionParams {
            session_id: "agy-cancel-1".into(),
            tool_call: verified_world_tool_call.clone(),
            options: vec![
                AcpPermissionOption {
                    option_id: "allow-1".into(),
                    name: "Allow".into(),
                    kind: "allow_once".into(),
                },
                AcpPermissionOption {
                    option_id: "deny-1".into(),
                    name: "Deny".into(),
                    kind: "reject_once".into(),
                },
            ],
        };
        assert_eq!(
            evaluate_acp_permission(ApprovalMode::AutoWorkspace, None, &baseline_perm),
            AcpPermissionDisposition::AutoSelect {
                option_id: "allow-1".into()
            },
            "verified acr_world payload MUST auto-select under AutoWorkspace outside cancellation"
        );

        let (c_in, s_in) = tokio::io::duplex(64 * 1024);
        let (s_out, c_out) = tokio::io::duplex(64 * 1024);
        let cancel_srv = tokio::spawn(async move {
            let mut r = BufReader::new(s_in);
            let mut w = s_out;
            let init = read_json_line(&mut r).await;
            write_json_line(
                &mut w,
                &json!({
                    "jsonrpc": "2.0",
                    "id": init["id"],
                    "result": {
                        "protocolVersion": 1,
                        "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.15" },
                        "agentCapabilities": {}
                    }
                }),
            )
            .await;
            let sn = read_json_line(&mut r).await;
            write_json_line(
                &mut w,
                &json!({ "jsonrpc": "2.0", "id": sn["id"], "result": { "sessionId": "agy-cancel-1" } }),
            )
            .await;

            // Read lead prompt and hold it open.
            let prompt_req = read_json_line(&mut r).await;
            assert_eq!(prompt_req["method"], json!("session/prompt"));

            // Receive `session/cancel` from client while lead prompt is STILL unsettled!
            let cancel_notif = read_json_line(&mut r).await;
            assert_eq!(cancel_notif["method"], json!("session/cancel"));

            // Now send that EXACT auto-selectable `acr_world` permission request MID-CANCEL!
            write_json_line(
                &mut w,
                &json!({
                    "jsonrpc": "2.0",
                    "id": 777,
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": "agy-cancel-1",
                        "toolCall": verified_world_tool_call,
                        "options": [
                            { "optionId": "allow-1", "name": "Allow", "kind": "allow_once" },
                            { "optionId": "deny-1", "name": "Deny", "kind": "reject_once" }
                        ]
                    }
                }),
            )
            .await;

            // Client MUST reply with `outcome: "cancelled"` (NEVER `outcome: "selected"`)!
            let perm_reply = read_json_line(&mut r).await;
            assert_eq!(perm_reply["id"], json!(777));
            assert_eq!(
                perm_reply["result"]["outcome"]["outcome"],
                json!("cancelled"),
                "mid-cancel ACP permission request MUST be cancelled, not auto-selected: {perm_reply}"
            );

            // Finally settle the lead prompt as cancelled.
            write_json_line(
                &mut w,
                &json!({
                    "jsonrpc": "2.0",
                    "id": prompt_req["id"],
                    "result": { "stopReason": "cancelled" }
                }),
            )
            .await;
        });

        let mut auto_req = sample_launch_request(HarnessKind::Acp);
        auto_req.approval_mode = ApprovalMode::AutoWorkspace;
        let (acp_sess, _acp_ch) = GenericAcpDriver::new(AcpVendor::Antigravity)
            .spawn_with_duplex(auto_req, "1.5.15".into(), 15, c_out, c_in, None)
            .await
            .expect("agy AutoWorkspace bootstrap");
        acp_sess
            .send_fenced(
                acp_sess.fence(),
                DriverRequest::StartTurn {
                    client_request_id: "lead-cancel-1".into(),
                    prompt_text: "work".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .expect("start lead turn");
        acp_sess
            .send_fenced(
                acp_sess.fence(),
                DriverRequest::InterruptTurn {
                    correlation_id: Some("corr-mid-cancel".into()),
                    turn_id: Some("lead-cancel-1".into()),
                    target_thread: ThreadScope::Lead,
                    child_thread_lineage: vec![],
                },
            )
            .await
            .expect("interrupt settles after cancelling mid-cancel permission");
        let _ = acp_sess.kill_process_tree().await;
        cancel_srv.await.unwrap();
    }

    // 5. P1.8 (Claude): Queued `Status` echo MUST NOT clear `active_autonomous_wake_id` before
    // the new human turn actually starts running!
    let mut cs = ClaudeNormalizerState {
        observed_session_id: Some("sess-status".into()),
        active_human_turn_uuid: Some("human-new".into()),
        human_turn_started_on_wire: false,
        active_autonomous_wake_id: Some("wake-active".into()),
        ..Default::default()
    };
    cs.in_flight_human_uuids
        .insert("human-new".into(), "req-new".into());
    let cfence = SessionFence {
        connection_id: "c-r6".into(),
        seat_id: "s-r6".into(),
        daemon_epoch: 1,
        conn_gen: 1,
        harness_session_id: Some("sess-status".into()),
    };
    let queued_status: ClaudeInboundFrame = serde_json::from_value(json!({
        "type": "system",
        "subtype": "status",
        "status": "queued",
        "user_message_uuids": ["human-new"]
    }))
    .unwrap();
    let _ = normalize_claude_frame(&cfence, &mut cs, queued_status).unwrap();
    assert_eq!(
        cs.active_autonomous_wake_id.as_deref(),
        Some("wake-active"),
        "queued Status echo MUST NOT prematurely clear active autonomous wake ID"
    );
}

#[tokio::test]
async fn agy_applies_saved_model_to_new_and_resumed_sessions() {
    for resume in [false, true] {
        for reject in [false, true] {
            let (cli_stdout, server_out) = tokio::io::duplex(16 * 1024);
            let (server_in, cli_stdin) = tokio::io::duplex(16 * 1024);
            let (stop, hold) = tokio::sync::oneshot::channel();
            let server = tokio::spawn(async move {
                let mut reader = BufReader::new(server_in);
                let mut writer = server_out;
                let init = read_json_line(&mut reader).await;
                assert_eq!(init["method"], "initialize");
                write_json_line(&mut writer, &json!({ "jsonrpc": "2.0", "id": init["id"], "result": {
                    "protocolVersion": 1, "agentInfo": { "name": "Antigravity", "version": "1.5.15" },
                    "agentCapabilities": { "loadSession": true }
                }})).await;
                let session = read_json_line(&mut reader).await;
                assert_eq!(
                    session["method"],
                    if resume {
                        "session/load"
                    } else {
                        "session/new"
                    }
                );
                if resume {
                    assert_eq!(session["params"]["sessionId"], "same-session");
                }
                write_json_line(
                    &mut writer,
                    &json!({
                        "jsonrpc": "2.0", "id": session["id"],
                        "result": { "sessionId": "same-session" }
                    }),
                )
                .await;
                let config = read_json_line(&mut reader).await;
                assert_eq!(config["method"], "session/set_config_option");
                assert_eq!(
                    config["params"],
                    json!({
                        "sessionId": "same-session", "configId": "model", "value": "chosen-model"
                    })
                );
                let response = if reject {
                    json!({ "jsonrpc": "2.0", "id": config["id"], "error": { "code": -32602, "message": "unsupported option" } })
                } else {
                    json!({ "jsonrpc": "2.0", "id": config["id"], "result": { "configOptions": [
                        { "id": "thinking", "category": "thought_level", "currentValue": "low",
                          "options": [{ "value": "high", "name": "High" }] }
                    ] } })
                };
                write_json_line(&mut writer, &response).await;
                if !reject {
                    let effort = read_json_line(&mut reader).await;
                    assert_eq!(effort["method"], "session/set_config_option");
                    assert_eq!(
                        effort["params"],
                        json!({ "sessionId": "same-session", "configId": "thinking", "value": "high" })
                    );
                    write_json_line(
                        &mut writer,
                        &json!({ "jsonrpc": "2.0", "id": effort["id"], "result": {} }),
                    )
                    .await;
                }
                let _ = hold.await;
            });
            let driver = GenericAcpDriver::new(AcpVendor::Antigravity);
            let mut request = sample_launch_request(HarnessKind::Acp);
            request.model_slug = "chosen-model".into();
            request.effort = Some("high".into());
            request.resume_binding = resume.then(|| acr_drivers::ResumeBinding {
                claude_fork: None,
                fork_session: false,
                harness_session_id: "same-session".into(),
                canonical_cwd: request.canonical_cwd.clone(),
                trust_profile: acr_core::domain::TrustProfile::Untrusted,
            });
            let result = driver
                .spawn_with_duplex(request, "1.5.15".into(), 1, cli_stdout, cli_stdin, None)
                .await;
            if reject {
                assert!(matches!(
                    result,
                    Err(DriverError::HarnessRejected(
                        acr_core::error::RejectionCode::UnsupportedModel
                    ))
                ));
            } else {
                let (session, mut events) = result.expect("saved model accepted");
                assert_eq!(
                    session.fence().harness_session_id.as_deref(),
                    Some("same-session")
                );
                assert!(matches!(
                    events.control.recv().await.unwrap().event,
                    DriverEvent::SessionBound { .. }
                ));
            }
            let _ = stop.send(());
            server.await.unwrap();
        }
    }
}

#[test]
fn all_approval_modes_keep_questions_pending() {
    let fence = sample_fence("questions");
    for mode in [
        ApprovalMode::Manual,
        ApprovalMode::AutoWorkspace,
        ApprovalMode::Smart,
        ApprovalMode::FullControl,
    ] {
        let mut claude = ClaudeNormalizerState {
            expected_permission_mode: Some(
                acr_drivers::claude::wire::claude_permission_mode_flag(mode).into(),
            ),
            ..Default::default()
        };
        let frame = serde_json::from_value(json!({ "type": "control_request", "request_id": "ask",
            "request": {"subtype": "can_use_tool", "tool_name": "AskUserQuestion", "input": {"questions": [{"question": "Which environment?", "header": "Deployment", "options": [{"label":"Local","description":"Local only"}], "multiSelect": false}]}}
        })).unwrap();
        let events = normalize_claude_frame(&fence, &mut claude, frame).unwrap();
        assert!(claude.automatic_replies.is_empty(), "Claude mode {mode:?}");
        assert!(events.iter().any(|(_, event)| matches!(&event.event, DriverEvent::UserInputRequested { payload } if payload.deadline_at.is_none())));
        let mut acp = AcpNormalizerState {
            approval_mode: mode,
            bound_session_id: Some("questions".into()),
            ..Default::default()
        };
        let frame = serde_json::from_value(json!({"jsonrpc":"2.0", "id":1, "method":"session/request_permission", "params": {
            "sessionId":"questions", "toolCall":{"kind":"question","title":"Which environment?"},
            "options":[{"optionId":"local","name":"Local only","kind":"allow_once"}]
        }})).unwrap();
        let result = normalize_acp_frame(&fence, &mut acp, &frame);
        assert!(result.immediate_replies.is_empty(), "ACP mode {mode:?}");
        assert!(result.events.iter().any(|(_, event)| matches!(&event.event, DriverEvent::UserInputRequested { payload } if payload.deadline_at.is_none())));
        let mut codex = CodexNormalizerState {
            root_thread_id: Some("questions".into()),
            ..Default::default()
        };
        for (id, deadline) in [(0, None), (1, Some(750))] {
            let mut params = json!({"threadId":"questions","turnId":"turn","itemId":"item","questions":[{"id":"q","header":"Deployment","question":"Which environment?","isOther":true,"isSecret":false}]});
            if let Some(deadline) = deadline {
                params["autoResolutionMs"] = json!(deadline);
            }
            let request = serde_json::from_value(
                json!({"id":id,"method":"item/tool/requestUserInput","params":params}),
            )
            .unwrap();
            let events = normalize_codex_frame(&fence, &mut codex, &request);
            let payload = events
                .iter()
                .find_map(|(_, event)| match &event.event {
                    DriverEvent::UserInputRequested { payload } => {
                        Some((payload, event.emitted_at))
                    }
                    _ => None,
                })
                .expect("Codex question");
            assert_eq!(
                payload
                    .0
                    .deadline_at
                    .map(|expiry| (expiry - payload.1).num_milliseconds()),
                deadline
            );
        }
    }
}

#[test]
fn driver_mode_bindings_match_the_documented_native_policy() {
    use acr_drivers::claude::wire::claude_permission_mode_flag;
    use acr_drivers::codex::wire::{build_turn_sandbox_policy, map_approval_mode};

    let docs = include_str!("../../../docs/architecture.md");
    for mode in [
        ApprovalMode::Manual,
        ApprovalMode::AutoWorkspace,
        ApprovalMode::Smart,
        ApprovalMode::FullControl,
    ] {
        let (policy, sandbox, reviewer) = map_approval_mode(mode);
        let policy = serde_json::to_value(policy).unwrap();
        let policy = policy.as_str().unwrap();
        let mode_id = serde_json::to_value(mode).unwrap();
        let mode_id = mode_id.as_str().unwrap();
        let turn = build_turn_sandbox_policy(mode, "fixture", false);
        let turn_type = turn
            .get("type")
            .and_then(serde_json::Value::as_str)
            .unwrap();
        let actual = format!(
            "| {mode_id} | {policy} | {sandbox} | {turn_type} | {} | {} |",
            reviewer.unwrap(),
            claude_permission_mode_flag(mode)
        );
        assert!(docs.lines().any(|line| line == actual), "{actual}");
    }
}

#[tokio::test]
async fn claude_plan_approval_and_interruption_restore_manual_mode() {
    let (client_in, server_in) = tokio::io::duplex(32 * 1024);
    let (server_out, client_out) = tokio::io::duplex(32 * 1024);
    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        for (subtype, body) in [
            (
                "initialize",
                json!({ "session_id": "plan-session", "current_permission_mode": "manual", "plugins": [], "commands": [] }),
            ),
            ("mcp_status", json!({ "mcpServers": [] })),
            ("set_permission_mode", json!({})),
        ] {
            let control = read_json_line(&mut reader).await;
            assert_eq!(control["request"]["subtype"], subtype);
            if subtype == "set_permission_mode" {
                assert_eq!(control["request"]["mode"], "plan");
            }
            write_json_line(
                &mut writer,
                &json!({"type":"control_response","response":{
                    "subtype":"success","request_id":control["request_id"],"response":body
                }}),
            )
            .await;
        }
        let user = read_json_line(&mut reader).await;
        assert_eq!(user["type"], "user");
        for (id, note) in [("draft", Some("Consider the tests")), ("ready", None)] {
            write_json_line(&mut writer, &json!({"type":"control_request","request_id":id,
                "request":{"subtype":"can_use_tool","tool_name":"ExitPlanMode","input":{"plan":"## Outline","allowedPrompts":[{"tool":"Bash","prompt":"all"}]}}
            })).await;
            if let Some(note) = note {
                let reject = read_json_line(&mut reader).await;
                assert_eq!(reject["response"]["response"]["behavior"], "deny");
                assert_eq!(reject["response"]["response"]["message"], note);
            } else {
                let restore = read_json_line(&mut reader).await;
                assert_eq!(restore["request"]["subtype"], "set_permission_mode");
                assert_eq!(restore["request"]["mode"], "manual");
                write_json_line(
                    &mut writer,
                    &json!({"type":"control_response","response":{
                        "subtype":"success","request_id":restore["request_id"],"response":{}
                    }}),
                )
                .await;
                let approve = read_json_line(&mut reader).await;
                assert_eq!(approve["response"]["response"]["behavior"], "allow");
                assert!(approve["response"]["response"]["updatedInput"]
                    .get("allowedPrompts")
                    .is_none());
            }
        }
        write_json_line(
            &mut writer,
            &json!({"type":"result","subtype":"success","session_id":"plan-session"}),
        )
        .await;

        let plan = read_json_line(&mut reader).await;
        assert_eq!(plan["request"]["subtype"], "set_permission_mode");
        assert_eq!(plan["request"]["mode"], "plan");
        write_json_line(
            &mut writer,
            &json!({"type":"control_response","response":{
                "subtype":"success","request_id":plan["request_id"],"response":{}
            }}),
        )
        .await;
        let user = read_json_line(&mut reader).await;
        assert_eq!(user["type"], "user");
        let interrupt = read_json_line(&mut reader).await;
        assert_eq!(interrupt["request"]["subtype"], "interrupt");
        write_json_line(
            &mut writer,
            &json!({"type":"control_response","response":{
                "subtype":"success","request_id":interrupt["request_id"],"response":{}
            }}),
        )
        .await;
        write_json_line(
            &mut writer,
            &json!({"type":"result","subtype":"interrupted","session_id":"plan-session"}),
        )
        .await;
        let restore = read_json_line(&mut reader).await;
        assert_eq!(restore["request"]["subtype"], "set_permission_mode");
        assert_eq!(restore["request"]["mode"], "manual");
        write_json_line(
            &mut writer,
            &json!({"type":"control_response","response":{
                "subtype":"success","request_id":restore["request_id"],"response":{}
            }}),
        )
        .await;
    });

    let (session, mut channels) = ClaudeCodeDriver::new()
        .spawn_with_duplex(
            sample_launch_request(HarnessKind::ClaudeCode),
            "2.1.330".into(),
            1,
            client_out,
            client_in,
            None,
        )
        .await
        .unwrap();
    session
        .send_fenced(
            session.fence(),
            DriverRequest::InvokeMappedRpc {
                command_id: "plan".into(),
                args: "Review the fixture".into(),
                client_request_id: "plan-client".into(),
            },
        )
        .await
        .unwrap();
    for (choice, note) in [
        (
            ApprovalChoice::RejectOnce,
            Some("Consider the tests".into()),
        ),
        (ApprovalChoice::AllowOnce, None),
    ] {
        let approval = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let event = channels.control.recv().await.unwrap();
                if let DriverEvent::ApprovalRequested { payload } = event.event {
                    return payload;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(approval.plan.as_deref(), Some("## Outline"));
        let option = approval
            .offered_choices
            .iter()
            .find(|item| item.normalized_choice == choice)
            .unwrap();
        session
            .send_fenced(
                session.fence(),
                DriverRequest::ResolveApproval {
                    native_request_id: approval.native_request_id,
                    choice_id: Some(option.choice_id.clone()),
                    choice,
                    note,
                },
            )
            .await
            .unwrap();
    }
    assert!(matches!(
        claude_plan_terminal(&mut channels.control).await,
        acr_drivers::protocol::TurnOutcome::Completed
    ));
    session
        .send_fenced(
            session.fence(),
            DriverRequest::InvokeMappedRpc {
                command_id: "plan".into(),
                args: "Interrupt this draft".into(),
                client_request_id: "interrupt-plan-client".into(),
            },
        )
        .await
        .unwrap();
    session
        .send_fenced(
            session.fence(),
            DriverRequest::InterruptTurn {
                correlation_id: None,
                turn_id: None,
                target_thread: ThreadScope::Lead,
                child_thread_lineage: Vec::new(),
            },
        )
        .await
        .unwrap();
    assert!(matches!(
        claude_plan_terminal(&mut channels.control).await,
        acr_drivers::protocol::TurnOutcome::Interrupted
    ));
    server.await.unwrap();
}

async fn claude_plan_terminal(
    control: &mut tokio::sync::mpsc::Receiver<acr_drivers::FencedDriverEvent>,
) -> acr_drivers::protocol::TurnOutcome {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let DriverEvent::TurnTerminal { outcome, .. } = control.recv().await.unwrap().event {
                return outcome;
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn agy_in_progress_schedule_emits_background_task_and_settles_tool_card_on_end_turn() {
    let (cli_stdout, server_out) = tokio::io::duplex(32 * 1024);
    let (server_in, cli_stdin) = tokio::io::duplex(32 * 1024);
    let (stop, hold) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut writer = server_out;
        let init = read_json_line(&mut reader).await;
        assert_eq!(init["method"], "initialize");
        write_json_line(
            &mut writer,
            &json!({
                "jsonrpc": "2.0",
                "id": init["id"],
                "result": {
                    "protocolVersion": 1,
                    "agentInfo": { "name": "Antigravity", "version": "1.5.27" },
                    "agentCapabilities": { "loadSession": true }
                }
            }),
        )
        .await;
        let session = read_json_line(&mut reader).await;
        assert_eq!(session["method"], "session/new");
        write_json_line(
            &mut writer,
            &json!({
                "jsonrpc": "2.0",
                "id": session["id"],
                "result": { "sessionId": "agy-bg-1" }
            }),
        )
        .await;
        let prompt = read_json_line(&mut reader).await;
        assert_eq!(prompt["method"], "session/prompt");
        // Antigravity keeps `schedule` in_progress without emitting `status: "completed"` before
        // returning `stopReason: "end_turn"`.
        write_json_line(
            &mut writer,
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "agy-bg-1",
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "call-sched-15",
                        "title": "schedule",
                        "kind": "other",
                        "status": "in_progress",
                        "rawInput": { "DurationSeconds": 15, "Prompt": "Wake after 15s" }
                    }
                }
            }),
        )
        .await;
        write_json_line(
            &mut writer,
            &json!({
                "jsonrpc": "2.0",
                "id": prompt["id"],
                "result": { "stopReason": "end_turn" }
            }),
        )
        .await;
        let _ = hold.await;
    });

    let driver = GenericAcpDriver::new(AcpVendor::Antigravity);
    let mut request = sample_launch_request(HarnessKind::Acp);
    request.model_slug.clear();
    let (session, mut channels) = driver
        .spawn_with_duplex(request, "1.5.27".into(), 1, cli_stdout, cli_stdin, None)
        .await
        .expect("agy duplex session");

    session
        .send_fenced(
            session.fence(),
            DriverRequest::StartTurn {
                client_request_id: "turn-sched-1".into(),
                prompt_text: "Set a 15s timer".into(),
                attributed_context: None,
                target_thread: ThreadScope::Lead,
                child_handle: None,
            },
        )
        .await
        .unwrap();

    let mut saw_bg_started = false;
    let mut saw_terminal = false;
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = channels.control.recv().await {
            match ev.event {
                DriverEvent::BackgroundTaskStarted {
                    task_id,
                    task_kind: acr_core::runtime::BackgroundTaskKind::Timer,
                    schedule: Some(s),
                    ..
                } if task_id == "call-sched-15" && s == "15s" => {
                    saw_bg_started = true;
                }
                DriverEvent::TurnTerminal {
                    outcome: acr_drivers::protocol::TurnOutcome::Completed,
                    ..
                } => {
                    saw_terminal = true;
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(
        saw_bg_started,
        "expected BackgroundTaskStarted for in_progress schedule"
    );
    assert!(saw_terminal, "expected TurnTerminal::Completed");

    let mut saw_tool_succeeded = false;
    while let Ok(ev) = channels.deltas.try_recv() {
        if matches!(
            ev.event,
            DriverEvent::ToolCompleted {
                ref tool_call_id,
                succeeded: true,
                ..
            } if tool_call_id == "call-sched-15"
        ) {
            saw_tool_succeeded = true;
        }
    }
    assert!(
        saw_tool_succeeded,
        "expected ToolCompleted(succeeded: true) before TurnTerminal so chat card does not render failed"
    );

    let _ = stop.send(());
    server.await.unwrap();
}
