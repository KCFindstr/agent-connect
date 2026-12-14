//! Uniform stdio MCP server shim (`acr mcp serve`, §6.1–§6.3, P0-5, P1-16, F17).
//!
//! Enforces:
//! - Hard bounded line framing (`MAX_MCP_FRAME_BYTES = 16 MiB`).
//! - Strict JSON-RPC 2.0 envelope validation (`jsonrpc: "2.0"`, scalar string/int `id`, object `params`).
//! - Strict 3-state MCP lifecycle (`Uninitialized -> AwaitingInitialized -> Ready`), requiring
//!   `notifications/initialized` before serving `tools/list` / `tools/call` (F17).
//! - Connects over OS-hardened Named Pipe / UDS to `acr-daemon` consuming the one-time bootstrap
//!   nonce from `ACR_MCP_BOOTSTRAP_NONCE` (passed ONLY in `0600` MCP server config, never in shell env).
//! - Frozen `tools/list` manifest matching `acr_daemon::mcp_tools::frozen_world_tool_manifest()`.

use acr_daemon::ipc::{AuthenticatedPeer, SeatMcpMessage, MAX_IPC_FRAME_BYTES};
use acr_daemon::ipc_transport::{connect_seat_mcp_client_verified, LocalIpcClientStream};
use acr_daemon::mcp_tools::frozen_world_tool_manifest;
use acr_daemon::DaemonConfig;
use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio::io::{self, AsyncBufReadExt, AsyncWriteExt, BufReader};
use uuid::Uuid;

pub const MAX_MCP_FRAME_BYTES: usize = MAX_IPC_FRAME_BYTES;

#[derive(Debug, Serialize)]
struct JsonRpcSuccess {
    jsonrpc: &'static str,
    id: Value,
    result: Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcErrorObj {
    code: i32,
    message: String,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    jsonrpc: &'static str,
    id: Value,
    error: JsonRpcErrorObj,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LifecycleState {
    Uninitialized,
    AwaitingInitialized,
    Ready,
}

pub async fn run_stdio_mcp_shim(
    expected_seat_id: Option<String>,
) -> Result<(), Box<dyn std::error::Error>> {
    let config = DaemonConfig::default();
    let mut ipc_client: Option<LocalIpcClientStream> = None;

    // Consume one-time bootstrap nonce strictly from MCP server env block if provided (G8).
    // Fail closed if `run/daemon.pid` is missing/invalid - NEVER send bootstrap nonce to an
    // unverified server PID (P0-08).
    let expected_pid = std::fs::read_to_string(config.data_dir.join("run").join("daemon.pid"))
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|&p| p > 0);
    let nonce_opt = std::env::var("ACR_MCP_BOOTSTRAP_NONCE").ok();
    std::env::remove_var("ACR_MCP_BOOTSTRAP_NONCE");
    if let (Some(nonce), Some(daemon_pid)) = (nonce_opt, expected_pid) {
        if let Ok((client, peer)) =
            connect_seat_mcp_client_verified(&config.ipc_endpoint, &nonce, daemon_pid).await
        {
            if let AuthenticatedPeer::SeatMcp { session } = peer {
                let seat_ok = expected_seat_id
                    .as_deref()
                    .map(|exp| exp == session.seat_id)
                    .unwrap_or(true);
                if seat_ok {
                    ipc_client = Some(client);
                }
            }
        }
    }

    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut reader = BufReader::new(stdin);
    let mut state = LifecycleState::Uninitialized;
    let mut frozen_manifest = frozen_world_tool_manifest();
    if ipc_client.is_none() || std::env::var("ACR_MCP_FALLBACK_QUESTIONS").as_deref() != Ok("1") {
        frozen_manifest
            .retain(|tool| tool.get("name").and_then(Value::as_str) != Some("world_ask_user"));
    }
    let mut buf = Vec::with_capacity(4096);

    loop {
        buf.clear();
        let bytes_read = read_bounded_line(&mut reader, &mut buf, MAX_MCP_FRAME_BYTES).await?;
        if bytes_read == 0 {
            break;
        }
        if bytes_read > MAX_MCP_FRAME_BYTES {
            write_error(
                &mut stdout,
                Value::Null,
                -32600,
                format!("frame exceeded {MAX_MCP_FRAME_BYTES} byte limit; closing stream"),
            )
            .await?;
            // Terminate immediately on oversized frame rather than draining indefinitely (P1-16).
            break;
        }

        let line = match std::str::from_utf8(&buf) {
            Ok(s) => s.trim(),
            Err(_) => {
                write_error(
                    &mut stdout,
                    Value::Null,
                    -32700,
                    "invalid UTF-8 frame".into(),
                )
                .await?;
                continue;
            }
        };
        if line.is_empty() {
            continue;
        }

        // Distinguish JSON syntax errors (-32700) from invalid JSON-RPC envelopes (-32600) (P1-16).
        let raw_val: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(err) => {
                write_error(
                    &mut stdout,
                    Value::Null,
                    -32700,
                    format!("JSON parse error: {err}"),
                )
                .await?;
                continue;
            }
        };
        let Some(obj) = raw_val.as_object() else {
            write_error(
                &mut stdout,
                Value::Null,
                -32600,
                "JSON-RPC request must be a JSON object".into(),
            )
            .await?;
            continue;
        };

        // Distinguish omitted `id` (notification) from explicit `id: null` (invalid request, P1-16).
        let has_id_key = obj.contains_key("id");
        let parsed_id = obj.get("id").cloned();
        let valid_reply_id = match &parsed_id {
            Some(Value::String(s)) => Value::String(s.clone()),
            Some(Value::Number(n)) => Value::Number(n.clone()),
            _ => Value::Null,
        };

        if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            write_error(
                &mut stdout,
                valid_reply_id,
                -32600,
                "jsonrpc field must be \"2.0\"".into(),
            )
            .await?;
            continue;
        }
        let Some(method) = obj.get("method").and_then(Value::as_str) else {
            write_error(
                &mut stdout,
                valid_reply_id,
                -32600,
                "missing string method".into(),
            )
            .await?;
            continue;
        };

        if !has_id_key {
            if method == "notifications/initialized" && state == LifecycleState::AwaitingInitialized
            {
                let params_valid = match obj.get("params") {
                    None => true,
                    Some(Value::Object(m)) => m.is_empty(),
                    Some(_) => false,
                };
                if params_valid {
                    state = LifecycleState::Ready;
                }
            }
            continue;
        }

        let req_id = match parsed_id {
            Some(v @ (Value::String(_) | Value::Number(_))) => v,
            _ => {
                write_error(
                    &mut stdout,
                    Value::Null,
                    -32600,
                    "JSON-RPC id must be a string or number (explicit null is invalid)".into(),
                )
                .await?;
                continue;
            }
        };
        let params = obj.get("params");

        match method {
            "initialize" => {
                if state != LifecycleState::Uninitialized {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32600,
                        "MCP initialize already completed for this connection".into(),
                    )
                    .await?;
                    continue;
                }
                let Some(init_params) = params.and_then(Value::as_object) else {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32602,
                        "initialize requires JSON object params".into(),
                    )
                    .await?;
                    continue;
                };
                let valid_proto = init_params
                    .get("protocolVersion")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                let valid_caps = init_params
                    .get("capabilities")
                    .and_then(Value::as_object)
                    .is_some();
                let valid_client = init_params
                    .get("clientInfo")
                    .and_then(Value::as_object)
                    .is_some_and(|ci| {
                        ci.get("name")
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.trim().is_empty())
                            && ci
                                .get("version")
                                .and_then(Value::as_str)
                                .is_some_and(|s| !s.trim().is_empty())
                    });
                if !valid_proto || !valid_caps || !valid_client {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32602,
                        "initialize requires string params.protocolVersion, object params.capabilities, and non-empty params.clientInfo.{name,version}".into(),
                    )
                    .await?;
                    continue;
                }
                state = LifecycleState::AwaitingInitialized;
                write_success(
                    &mut stdout,
                    req_id,
                    json!({
                        "protocolVersion": "2024-11-05",
                        "serverInfo": {
                            "name": "acr_world",
                            "version": env!("CARGO_PKG_VERSION")
                        },
                        "capabilities": {
                            "tools": { "listChanged": false }
                        },
                        "instructions": "Agent Connect! Re: Code Guildhouse MCP server. Use world_* tools to inspect the shared room, list active agents, read recent room events, move between workstations, show brief speech bubbles or emotes, and message other agents (world_message_agent). Use board_* tools to read/post on the shared project Whiteboard and update quests. Rich output supports interactive links (acr://agent, acr://file, acr://artifact), inline ```html-artifact widgets, and git-clean generated artifacts via board_pin_artifact."
                    }),
                )
                .await?;
            }
            "tools/list" => {
                if state != LifecycleState::Ready {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32600,
                        "MCP client must complete initialize + notifications/initialized before tools/list".into(),
                    )
                    .await?;
                    continue;
                }
                write_success(&mut stdout, req_id, json!({ "tools": frozen_manifest })).await?;
            }
            "tools/call" => {
                if state != LifecycleState::Ready {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32600,
                        "MCP client must complete initialize + notifications/initialized before tools/call".into(),
                    )
                    .await?;
                    continue;
                }
                let Some(params_obj) = params.and_then(Value::as_object) else {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32602,
                        "tools/call requires JSON object params".into(),
                    )
                    .await?;
                    continue;
                };
                let Some(tool_name) = params_obj.get("name").and_then(Value::as_str) else {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32602,
                        "tools/call requires string params.name".into(),
                    )
                    .await?;
                    continue;
                };
                let arguments: Map<String, Value> = match params_obj.get("arguments") {
                    Some(Value::Object(m)) => m.clone(),
                    None => Map::new(),
                    Some(_) => {
                        write_error(
                            &mut stdout,
                            req_id,
                            -32602,
                            "tools/call params.arguments must be a JSON object".into(),
                        )
                        .await?;
                        continue;
                    }
                };

                if let Some(client) = ipc_client.as_mut() {
                    let expected_req_id = Uuid::new_v4().to_string();
                    let call_msg = SeatMcpMessage::ToolCall {
                        request_id: expected_req_id.clone(),
                        tool_name: tool_name.to_string(),
                        arguments,
                    };
                    if client
                        .write_json_timeout(&call_msg, std::time::Duration::from_secs(30))
                        .await
                        .is_ok()
                    {
                        if let Ok(reply_line) = client
                            .read_line_timeout(std::time::Duration::from_secs(30))
                            .await
                        {
                            if let Ok(SeatMcpMessage::ToolResult {
                                request_id,
                                denied,
                                text_content,
                                structured_content,
                                ..
                            }) = serde_json::from_str::<SeatMcpMessage>(&reply_line)
                            {
                                if request_id == expected_req_id {
                                    write_success(
                                        &mut stdout,
                                        req_id,
                                        json!({
                                            "content": [{ "type": "text", "text": text_content }],
                                            "structuredContent": structured_content,
                                            "isError": denied
                                        }),
                                    )
                                    .await?;
                                    continue;
                                }
                            }
                        }
                    }
                    ipc_client = None;
                }

                // Fail closed with structured model-readable denial when daemon IPC is unbound.
                let denial = json!({
                    "denied": true,
                    "tool": tool_name,
                    "reason": "daemon_ipc_not_bound",
                    "retry_hint": "ensure_agent_connect_daemon_running"
                });
                write_success(
                    &mut stdout,
                    req_id,
                    json!({
                        "content": [{ "type": "text", "text": denial.to_string() }],
                        "structuredContent": denial,
                        "isError": true
                    }),
                )
                .await?;
            }
            "ping" => {
                write_success(&mut stdout, req_id, json!({})).await?;
            }
            unknown => {
                write_error(
                    &mut stdout,
                    req_id,
                    -32601,
                    format!("method not found: {unknown}"),
                )
                .await?;
            }
        }
    }

    Ok(())
}

async fn read_bounded_line<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<usize> {
    let mut total = 0usize;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(total);
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let chunk_len = pos + 1;
            total += chunk_len;
            if total <= max_bytes {
                buf.extend_from_slice(&available[..chunk_len]);
            }
            reader.consume(chunk_len);
            return Ok(total);
        }
        let len = available.len();
        total += len;
        if total > max_bytes {
            // Stop immediately rather than waiting indefinitely for newline/EOF on oversized input (P1-16).
            reader.consume(len);
            return Ok(total);
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

async fn write_success(
    stdout: &mut io::Stdout,
    id: Value,
    result: Value,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut encoded = serde_json::to_string(&JsonRpcSuccess {
        jsonrpc: "2.0",
        id,
        result,
    })?;
    encoded.push('\n');
    stdout.write_all(encoded.as_bytes()).await?;
    stdout.flush().await?;
    Ok(())
}

async fn write_error(
    stdout: &mut io::Stdout,
    id: Value,
    code: i32,
    message: String,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut encoded = serde_json::to_string(&JsonRpcError {
        jsonrpc: "2.0",
        id,
        error: JsonRpcErrorObj { code, message },
    })?;
    encoded.push('\n');
    stdout.write_all(encoded.as_bytes()).await?;
    stdout.flush().await?;
    Ok(())
}
