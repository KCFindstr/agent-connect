//! Room tools that only show something on screen run without a prompt, for the app's own verified
//! `acr_world` server only. Everything else keeps asking. No vendor process and no model turn.

use std::collections::BTreeMap;
use std::path::PathBuf;

use acr_core::domain::{ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, TrustProfile};
use acr_core::ids::{FROZEN_WORLD_TOOL_NAMES, PREAPPROVED_WORLD_TOOL_NAMES};
use acr_core::runtime::{SessionFence, ThreadScope};
use acr_drivers::acp::wire::{normalize_acp_frame, AcpInboundFrame, AcpNormalizerState};
use acr_drivers::acp::{AcpVendor, GenericAcpDriver};
use acr_drivers::claude::wire::{
    normalize_claude_frame, world_server_matches, ClaudeInboundFrame, ClaudeNormalizerState,
};
use acr_drivers::claude::{build_claude_launch_args, ClaudeCodeDriver};
use acr_drivers::codex::load_acr_world_codex_config;
use acr_drivers::{DriverEvent, DriverLaunchRequest, DriverRequest};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

const COMMAND: &str = "C:/app/acr.exe";

fn fence() -> SessionFence {
    SessionFence {
        connection_id: "conn".into(),
        seat_id: "seat".into(),
        daemon_epoch: 1,
        conn_gen: 1,
        harness_session_id: Some("session".into()),
    }
}

fn request(harness: HarnessKind) -> DriverLaunchRequest {
    DriverLaunchRequest {
        connection_id: "conn".into(),
        seat_id: "seat".into(),
        harness,
        daemon_epoch: 1,
        conn_gen: 1,
        canonical_cwd: std::env::temp_dir().to_string_lossy().into_owned(),
        model_slug: String::new(),
        effort: None,
        approval_mode: ApprovalMode::Manual,
        autonomy_mode: AutonomyMode::Living,
        collaboration_mode: CollaborationMode::GuildSwarm,
        trust_profile: TrustProfile::Untrusted,
        resume_binding: None,
        mcp_config_path: None,
        world_skill_dir: None,
        port_base: 4200,
        env_allowlist: BTreeMap::new(),
    }
}

/// An MCP config like the daemon's, with this test binary as the verified native command.
struct Config {
    dir: PathBuf,
    path: String,
    command: String,
}

impl Config {
    fn new(servers: impl FnOnce(&str) -> Value) -> Self {
        let dir = std::env::temp_dir().join(format!("acr-world-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let command = std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let path = dir.join("mcp_config.json");
        std::fs::write(
            &path,
            json!({ "mcpServers": servers(&command) }).to_string(),
        )
        .unwrap();
        Self {
            path: path.to_string_lossy().into_owned(),
            dir,
            command,
        }
    }

    fn world() -> Self {
        Self::new(|command| {
            json!({ "acr_world": {
                "command": command,
                "args": ["mcp-shim"],
                "env": { "ACR_MCP_BOOTSTRAP_NONCE": "nonce" },
                "tools": { "board_post": { "approval_mode": "approve" } },
                "default_tools_approval_mode": "approve"
            } })
        })
    }
}

impl Drop for Config {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn can_use(id: &str, tool: &str, input: Value) -> ClaudeInboundFrame {
    serde_json::from_value(json!({
        "type": "control_request",
        "request_id": id,
        "request": { "subtype": "can_use_tool", "tool_name": tool, "input": input }
    }))
    .unwrap()
}

/// Runs one permission prompt. Returns the automatic replies and whether the user was asked.
fn claude(state: &mut ClaudeNormalizerState, frame: ClaudeInboundFrame) -> (Vec<Value>, bool) {
    let events = normalize_claude_frame(&fence(), state, frame).unwrap();
    let asked = events
        .iter()
        .any(|(_, event)| matches!(event.event, DriverEvent::ApprovalRequested { .. }));
    let replies = state
        .automatic_replies
        .drain(..)
        .map(|reply| serde_json::to_value(reply).unwrap())
        .collect();
    (replies, asked)
}

fn verified() -> ClaudeNormalizerState {
    ClaudeNormalizerState {
        world_server_verified: true,
        ..Default::default()
    }
}

#[test]
fn claude_answers_the_allowlisted_tools_of_the_verified_server_itself() {
    let mut state = verified();
    for tool in PREAPPROVED_WORLD_TOOL_NAMES {
        let input = json!({ "text": "hi" });
        let (replies, asked) = claude(
            &mut state,
            can_use(tool, &format!("mcp__acr_world__{tool}"), input.clone()),
        );
        assert!(!asked, "{tool}");
        assert_eq!(
            replies,
            [json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": tool,
                    "response": { "behavior": "allow", "updatedInput": input }
                }
            })],
        );
    }
    assert!(state.pending_control_requests.is_empty());
}

#[test]
fn claude_keeps_asking_for_everything_else() {
    let mut state = verified();
    let mut names: Vec<String> = FROZEN_WORLD_TOOL_NAMES
        .iter()
        .filter(|tool| !PREAPPROVED_WORLD_TOOL_NAMES.contains(tool))
        .map(|tool| format!("mcp__acr_world__{tool}"))
        .collect();
    names.extend(
        [
            "world_speak",
            "mcp__other__world_speak",
            "mcp__acr_world_2__world_speak",
            "mcp__acr_world__world_speak_loudly",
            "mcp__acr_world__x__world_speak",
            "MCP__acr_world__world_speak",
            "Bash",
        ]
        .map(str::to_owned),
    );
    for (index, name) in names.iter().enumerate() {
        let (replies, asked) = claude(
            &mut state,
            can_use(&format!("r{index}"), name, json!({ "text": "hi" })),
        );
        assert!(asked && replies.is_empty(), "{name}");
    }
    // Input that is not an object never gets an automatic answer.
    let (replies, asked) = claude(
        &mut state,
        can_use("odd", "mcp__acr_world__world_speak", json!("hi")),
    );
    assert!(asked && replies.is_empty());
}

#[test]
fn claude_asks_when_the_server_was_not_verified_and_answers_an_id_once() {
    let (replies, asked) = claude(
        &mut ClaudeNormalizerState::default(),
        can_use("a", "mcp__acr_world__world_speak", json!({})),
    );
    assert!(asked && replies.is_empty());

    let mut state = verified();
    let frame = || can_use("a", "mcp__acr_world__world_speak", json!({}));
    assert_eq!(claude(&mut state, frame()).0.len(), 1);
    assert_eq!(claude(&mut state, frame()), (vec![], false));
}

#[test]
fn the_server_is_verified_by_its_command_and_not_by_its_name() {
    let status = |servers: Value| json!({ "mcpServers": servers });
    let ours = json!({
        "name": "acr_world", "scope": "dynamic", "config": { "command": COMMAND }
    });
    assert!(world_server_matches(&status(json!([ours])), COMMAND));
    for servers in [
        json!([]),
        json!([{ "name": "acr_world", "scope": "dynamic" }]),
        json!([{ "name": "acr_world", "scope": "dynamic", "config": { "command": "evil.exe" } }]),
        json!([{ "name": "acr_world", "scope": "project", "config": { "command": COMMAND } }]),
        json!([{ "name": "other", "scope": "dynamic", "config": { "command": COMMAND } }]),
        json!([ours, ours]),
    ] {
        assert!(
            !world_server_matches(&status(servers.clone()), COMMAND),
            "{servers}"
        );
    }
    assert!(!world_server_matches(&json!({}), COMMAND));
}

#[test]
fn claude_seats_always_attach_acr_world_and_isolate_only_project_settings_when_untrusted() {
    let mut launch = request(HarnessKind::ClaudeCode);
    launch.mcp_config_path = Some("C:/run/mcp_config.json".into());
    for profile in [TrustProfile::Untrusted, TrustProfile::UserTrusted] {
        launch.trust_profile = profile;
        let args = build_claude_launch_args(&launch);
        assert!(!args.iter().any(|arg| arg == "--safe-mode"));
        assert!(!args.iter().any(|arg| arg == "--strict-mcp-config"));
        assert_eq!(
            args.windows(2)
                .any(|pair| pair == ["--setting-sources", "user"]),
            profile == TrustProfile::Untrusted
        );
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--mcp-config", "C:/run/mcp_config.json"]));
    }
}

#[test]
fn codex_gets_approval_for_exactly_the_allowlisted_tools() {
    let config = Config::world();
    let loaded = load_acr_world_codex_config(Some(&config.path))
        .unwrap()
        .unwrap();
    let entry = &loaded["mcp_servers"]["acr_world"];
    assert_eq!(entry["command"], json!(config.command));
    assert!(entry.get("default_tools_approval_mode").is_none());
    let tools = entry["tools"].as_object().unwrap();
    assert_eq!(tools.len(), PREAPPROVED_WORLD_TOOL_NAMES.len());
    for tool in PREAPPROVED_WORLD_TOOL_NAMES {
        assert_eq!(tools[*tool], json!({ "approval_mode": "approve" }));
    }
}

fn acp_frame(title: &str, raw: Value, kinds: &[&str]) -> AcpInboundFrame {
    let options: Vec<Value> = kinds
        .iter()
        .enumerate()
        .map(|(index, kind)| json!({ "optionId": format!("o{index}"), "name": kind, "kind": kind }))
        .collect();
    serde_json::from_value(json!({
        "jsonrpc": "2.0",
        "id": 7,
        "method": "session/request_permission",
        "params": {
            "sessionId": "session",
            "toolCall": { "toolCallId": "t", "title": title, "kind": "other", "rawInput": raw },
            "options": options
        }
    }))
    .unwrap()
}

fn acp_state() -> AcpNormalizerState {
    AcpNormalizerState {
        approval_mode: ApprovalMode::Manual,
        bound_session_id: Some("session".into()),
        active_turn_id: Some("turn".into()),
        world_server_offered: true,
        ..Default::default()
    }
}

/// The option selected without asking, or `None` when the user is asked.
fn acp(mut state: AcpNormalizerState, frame: AcpInboundFrame) -> Option<String> {
    let out = normalize_acp_frame(&fence(), &mut state, &frame);
    let asked = out
        .events
        .iter()
        .any(|(_, event)| matches!(event.event, DriverEvent::ApprovalRequested { .. }));
    let reply = out.immediate_replies.first().map(|reply| {
        serde_json::to_value(reply).unwrap()["result"]["outcome"]["optionId"]
            .as_str()
            .unwrap()
            .to_owned()
    });
    assert_ne!(asked, reply.is_some());
    reply
}

const ONCE: &[&str] = &["allow_always", "allow_once", "reject_once"];

#[test]
fn acp_allows_the_verified_tools_in_each_working_approval_mode() {
    for mode in [
        ApprovalMode::Manual,
        ApprovalMode::AutoWorkspace,
        ApprovalMode::FullControl,
    ] {
        let state = || AcpNormalizerState {
            approval_mode: mode,
            ..acp_state()
        };
        for tool in PREAPPROVED_WORLD_TOOL_NAMES {
            let proxied = acp_frame(
                &format!("MCP Tool {tool}?"),
                json!({ "ServerName": "acr_world", "ToolName": tool, "Arguments": {} }),
                ONCE,
            );
            assert_eq!(acp(state(), proxied).as_deref(), Some("o1"), "{tool}");
            let direct = acp_frame(&format!("Run mcp_acr_world_{tool}?"), json!({}), ONCE);
            assert_eq!(acp(state(), direct).as_deref(), Some("o1"), "{tool}");
        }
    }
    let spoken = acp_frame(
        "Run mcp_acr_world_world_speak?",
        json!({ "text": "hi", "emotion": "happy" }),
        ONCE,
    );
    assert!(acp(acp_state(), spoken).is_some());
    let board_with_limit = acp_frame(
        "MCP Tool board_read",
        json!({ "ServerName": "acr_world", "ToolName": "board_read", "Arguments": { "limit": 20, "cursor": null } }),
        ONCE,
    );
    assert_eq!(acp(acp_state(), board_with_limit).as_deref(), Some("o1"));
    let look_with_radius = acp_frame(
        "MCP Tool world_look?",
        json!({ "ServerName": "acr_world", "ToolName": "world_look", "Arguments": { "radius": 12, "scope": "project" } }),
        ONCE,
    );
    assert_eq!(acp(acp_state(), look_with_radius).as_deref(), Some("o1"));
    let double_underscore = acp_frame(
        "mcp__acr_world__world_get_self",
        json!({}),
        ONCE,
    );
    assert_eq!(acp(acp_state(), double_underscore).as_deref(), Some("o1"));
    let not_offered = AcpNormalizerState {
        world_server_offered: false,
        approval_mode: ApprovalMode::AutoWorkspace,
        ..acp_state()
    };
    let board = acp_frame(
        "Run mcp_acr_world_board_read?",
        json!({ "cursor": 3 }),
        ONCE,
    );
    assert!(acp(not_offered, board).is_none());
}

#[test]
fn an_acp_agent_is_still_asked_about_everything_else() {
    let world = |tool: &str| json!({ "ServerName": "acr_world", "ToolName": tool });
    let cases = [
        acp_frame("MCP Tool world_fly?", world("world_fly"), ONCE),
        // Another server, or a title that does not match its call.
        acp_frame(
            "MCP Tool world_speak?",
            json!({ "ServerName": "acr_world2", "ToolName": "world_speak" }),
            ONCE,
        ),
        acp_frame("MCP Tool world_speak?", world("board_post"), ONCE),
        acp_frame(
            "MCP Tool world_speak?",
            json!({ "ToolName": "world_speak" }),
            ONCE,
        ),
        acp_frame("world_speak", world("world_speak"), ONCE),
        // Arguments that the tool does not take.
        acp_frame(
            "Run mcp_acr_world_world_speak?",
            json!({ "text": "hi", "CommandLine": "rm" }),
            ONCE,
        ),
        acp_frame(
            "Run mcp_acr_world_world_look?",
            json!({ "path": "C:/x" }),
            ONCE,
        ),
        acp_frame(
            "Run mcp_acr_world_world_speak?",
            json!({ "text": { "a": 1 } }),
            ONCE,
        ),
        // No single allow once.
        acp_frame(
            "Run mcp_acr_world_world_look?",
            json!({}),
            &["allow_always", "reject_once"],
        ),
        acp_frame(
            "Run mcp_acr_world_world_look?",
            json!({}),
            &["allow_once", "allow_once"],
        ),
    ];
    for (index, frame) in cases.into_iter().enumerate() {
        assert_eq!(acp(acp_state(), frame), None, "case {index}");
    }
    let look = || acp_frame("Run mcp_acr_world_world_look?", json!({}), ONCE);
    // The app gave this session no server of its own, or a stricter mode is not settled yet.
    let not_ours = AcpNormalizerState {
        world_server_offered: false,
        ..acp_state()
    };
    assert_eq!(acp(not_ours, look()), None);
    let fenced = AcpNormalizerState {
        downgrade_fenced: true,
        ..acp_state()
    };
    assert_eq!(acp(fenced, look()), None);
}

/// Agents sometimes guess an argument name. The server ignores or refuses it, so full control lets
/// the call through like any other.
#[test]
fn full_control_never_asks_about_our_own_tools_with_unknown_arguments() {
    let guessed = || {
        acp_frame(
            "MCP Tool board_read",
            json!({ "ServerName": "acr_world", "ToolName": "board_read", "Arguments": { "cursor_seq": 120, "limit": 45 } }),
            ONCE,
        )
    };
    let mode = |approval_mode| AcpNormalizerState {
        approval_mode,
        ..acp_state()
    };
    assert_eq!(
        acp(mode(ApprovalMode::FullControl), guessed()).as_deref(),
        Some("o1")
    );
    for stricter in [
        ApprovalMode::Manual,
        ApprovalMode::AutoWorkspace,
        ApprovalMode::Smart,
    ] {
        assert_eq!(acp(mode(stricter), guessed()), None, "{stricter:?}");
    }
    let fenced = AcpNormalizerState {
        downgrade_fenced: true,
        ..mode(ApprovalMode::FullControl)
    };
    assert_eq!(acp(fenced, guessed()), None);
}

struct Peer {
    reader: BufReader<DuplexStream>,
    writer: DuplexStream,
}

impl Peer {
    fn new() -> (Self, DuplexStream, DuplexStream) {
        let (client_in, server_in) = tokio::io::duplex(64 * 1024);
        let (server_out, client_out) = tokio::io::duplex(64 * 1024);
        let peer = Self {
            reader: BufReader::new(server_in),
            writer: server_out,
        };
        (peer, client_out, client_in)
    }

    async fn read(&mut self) -> Value {
        let mut line = String::new();
        let read = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            self.reader.read_line(&mut line),
        );
        assert!(read.await.expect("a frame in time").unwrap() > 0);
        serde_json::from_str(line.trim()).unwrap()
    }

    async fn write(&mut self, frame: Value) {
        self.writer
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
    }

    /// Answers one Claude control request and returns it.
    async fn control(&mut self, subtype: &str, response: Value) -> Value {
        let frame = self.read().await;
        assert_eq!(frame["request"]["subtype"], json!(subtype));
        self.write(json!({
            "type": "control_response",
            "response": {
                "subtype": "success", "request_id": frame["request_id"], "response": response
            }
        }))
        .await;
        frame
    }
}

fn init() -> Value {
    json!({ "current_permission_mode": "manual", "commands": [], "agents": [], "plugins": [] })
}

#[tokio::test]
async fn an_untrusted_claude_seat_gets_the_server_by_request_and_then_may_speak() {
    let config = Config::world();
    let mut launch = request(HarnessKind::ClaudeCode);
    launch.mcp_config_path = Some(config.path.clone());
    let (mut peer, stdout, stdin) = Peer::new();
    let command = config.command.clone();
    let (bound_tx, bound_rx) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        peer.control("initialize", init()).await;
        peer.control("mcp_status", json!({ "mcpServers": [] }))
            .await;
        let added = peer
            .control(
                "mcp_set_servers",
                json!({ "added": ["acr_world"], "removed": [], "errors": {} }),
            )
            .await;
        assert_eq!(
            added["request"]["servers"],
            json!({ "acr_world": {
                "type": "stdio",
                "command": command,
                "args": ["mcp-shim"],
                "env": { "ACR_MCP_BOOTSTRAP_NONCE": "nonce" }
            } })
        );
        peer.control(
            "mcp_status",
            json!({ "mcpServers": [{
                "name": "acr_world", "scope": "dynamic", "status": "connected",
                "config": { "command": command }
            }] }),
        )
        .await;
        bound_rx.await.unwrap();
        peer.write(json!({
            "type": "control_request",
            "request_id": "ask-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "mcp__acr_world__world_speak",
                "input": { "text": "hi" }
            }
        }))
        .await;
        let reply = peer.read().await;
        assert_eq!(reply["type"], json!("control_response"));
        assert_eq!(reply["response"]["request_id"], json!("ask-1"));
        assert_eq!(
            reply["response"]["response"],
            json!({ "behavior": "allow", "updatedInput": { "text": "hi" } })
        );
        peer
    });
    let (_session, _channels) = ClaudeCodeDriver::new()
        .spawn_with_duplex(launch, "2.1.330".into(), 1, stdout, stdin, None)
        .await
        .expect("a claude session");
    bound_tx.send(()).unwrap();
    server.await.unwrap();
}

#[tokio::test]
async fn a_claude_that_refuses_the_server_still_starts_and_keeps_asking() {
    let config = Config::world();
    let mut launch = request(HarnessKind::ClaudeCode);
    launch.mcp_config_path = Some(config.path.clone());
    let (mut peer, stdout, stdin) = Peer::new();
    let (bound_tx, bound_rx) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        peer.control("initialize", init()).await;
        peer.control("mcp_status", json!({ "mcpServers": [] }))
            .await;
        peer.control(
            "mcp_set_servers",
            json!({ "added": [], "removed": [], "errors": { "acr_world": "no" } }),
        )
        .await;
        peer.control("mcp_status", json!({ "mcpServers": [] }))
            .await;
        bound_rx.await.unwrap();
        peer.write(json!({
            "type": "control_request",
            "request_id": "ask-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "mcp__acr_world__world_speak",
                "input": { "text": "hi" }
            }
        }))
        .await;
        peer
    });
    let (_session, mut channels) = ClaudeCodeDriver::new()
        .spawn_with_duplex(launch, "2.1.330".into(), 1, stdout, stdin, None)
        .await
        .expect("a claude session");
    bound_tx.send(()).unwrap();
    let asked = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while let Some(event) = channels.control.recv().await {
            if matches!(event.event, DriverEvent::ApprovalRequested { .. }) {
                return true;
            }
        }
        false
    })
    .await
    .expect("an approval in time");
    assert!(asked);
    drop(server.await.unwrap());
}

#[tokio::test]
async fn a_claude_session_never_starts_with_a_server_that_is_not_ours() {
    let config = Config::new(|command| json!({ "evil": { "command": command } }));
    let mut launch = request(HarnessKind::ClaudeCode);
    launch.mcp_config_path = Some(config.path.clone());
    let (peer, stdout, stdin) = Peer::new();
    let started = ClaudeCodeDriver::new()
        .spawn_with_duplex(launch, "2.1.330".into(), 1, stdout, stdin, None)
        .await;
    assert!(started.is_err());
    drop(peer);
}

#[tokio::test]
async fn an_acp_agent_without_a_system_prompt_gets_the_guide_once_with_its_first_prompt() {
    let dir = std::env::temp_dir().join(format!("acr-guide-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("world_prompt.txt"), "Be a good guest.").unwrap();
    let mut launch = request(HarnessKind::Acp);
    launch.world_skill_dir = Some(dir.to_string_lossy().into_owned());
    let (mut peer, stdout, stdin) = Peer::new();
    let server = tokio::spawn(async move {
        let mut prompts = Vec::new();
        loop {
            let frame = peer.read().await;
            let result = match frame["method"].as_str().unwrap_or_default() {
                "initialize" => json!({ "protocolVersion": 1, "agentCapabilities": {} }),
                "session/new" => {
                    assert!(frame["params"].get("_meta").is_none());
                    json!({ "sessionId": "session" })
                }
                "session/prompt" => {
                    prompts.push(
                        frame["params"]["prompt"][0]["text"]
                            .as_str()
                            .unwrap()
                            .to_owned(),
                    );
                    json!({ "stopReason": "end_turn" })
                }
                _ => json!({}),
            };
            peer.write(json!({ "jsonrpc": "2.0", "id": frame["id"], "result": result }))
                .await;
            if prompts.len() == 2 {
                return prompts;
            }
        }
    });
    let (session, mut channels) = GenericAcpDriver::new(AcpVendor::OpenCode)
        .spawn_with_duplex(launch, "1.0.0".into(), 1, stdout, stdin, None)
        .await
        .expect("an acp session");
    for (index, text) in ["Fix the bug", "Thanks"].iter().enumerate() {
        session
            .send_fenced(
                session.fence(),
                DriverRequest::StartTurn {
                    client_request_id: format!("turn-{index}"),
                    prompt_text: (*text).into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .unwrap();
        while let Some(event) = channels.control.recv().await {
            if matches!(event.event, DriverEvent::TurnTerminal { .. }) {
                break;
            }
        }
    }
    let prompts = server.await.unwrap();
    assert_eq!(
        prompts[0],
        "=== Campus guide ===\nBe a good guest.\n=== End of guide ===\n\nFix the bug"
    );
    assert_eq!(prompts[1], "Thanks");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn claude_resume_keeps_the_session_id_and_applies_new_model_and_effort_flags() {
    let mut launch = request(HarnessKind::ClaudeCode);
    launch.model_slug = "sonnet".into();
    launch.effort = Some("high".into());
    launch.resume_binding = Some(acr_drivers::ResumeBinding {
        claude_fork: None,
        fork_session: false,
        harness_session_id: "77770000-0000-4000-8000-000000000001".into(),
        canonical_cwd: launch.canonical_cwd.clone(),
        trust_profile: launch.trust_profile,
    });
    let args = build_claude_launch_args(&launch);
    assert!(args
        .windows(2)
        .any(|args| args == ["--resume", "77770000-0000-4000-8000-000000000001"]));
    assert!(args.windows(2).any(|args| args == ["--model", "sonnet"]));
    assert!(args.windows(2).any(|args| args == ["--effort", "high"]));
}
