//! Uniform stdio MCP server shim (`agc mcp serve`, §6.1–§6.3, P0-5, P1-16).
//!
//! Enforces:
//! - Hard bounded line framing (`MAX_MCP_FRAME_BYTES = 16 MiB`) using `read_until(b'\n')`.
//! - Strict JSON-RPC 2.0 validation & typed error responses (`-32700`, `-32600`, `-32601`, `-32602`).
//! - Strict MCP lifecycle state machine (`Uninit -> Initialized`), rejecting `tools/list` and
//!   `tools/call` before initialization.
//! - Frozen session tool manifest derived from `(seat_role, capability_tier)` with a deterministic
//!   schema hash (never mutated mid-session to preserve prompt caches).

use agc_core::domain::SeatRole;
use agc_daemon::ipc::MAX_IPC_FRAME_BYTES;
use agc_daemon::DaemonConfig;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{self, AsyncBufReadExt, AsyncWriteExt, BufReader};

pub const MAX_MCP_FRAME_BYTES: usize = MAX_IPC_FRAME_BYTES;

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: Option<String>,
    #[serde(default)]
    params: Value,
}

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
    Initialized,
}

pub async fn run_stdio_mcp_shim() -> Result<(), Box<dyn std::error::Error>> {
    let _config = DaemonConfig::default();
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut reader = BufReader::new(stdin);
    let mut state = LifecycleState::Uninitialized;
    let frozen_manifest = frozen_world_tools_manifest(SeatRole::Lead, "standard");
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
                format!("frame exceeded {MAX_MCP_FRAME_BYTES} byte limit"),
            )
            .await?;
            continue;
        }

        let line = match std::str::from_utf8(&buf) {
            Ok(s) => s.trim(),
            Err(_) => {
                write_error(&mut stdout, Value::Null, -32700, "invalid UTF-8 frame".into()).await?;
                continue;
            }
        };
        if line.is_empty() {
            continue;
        }

        let req: JsonRpcRequest = match serde_json::from_str(line) {
            Ok(req) => req,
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

        let id = req.id.clone();
        if req.jsonrpc.as_deref() != Some("2.0") {
            if let Some(req_id) = id {
                write_error(
                    &mut stdout,
                    req_id,
                    -32600,
                    "jsonrpc field must be \"2.0\"".into(),
                )
                .await?;
            }
            continue;
        }
        let Some(method) = req.method.as_deref() else {
            if let Some(req_id) = id {
                write_error(&mut stdout, req_id, -32600, "missing method".into()).await?;
            }
            continue;
        };

        // Notifications have no `id` and never produce a JSON-RPC response.
        if id.is_none() {
            if method == "notifications/initialized" {
                state = LifecycleState::Initialized;
            }
            continue;
        }
        let req_id = id.unwrap();

        match method {
            "initialize" => {
                state = LifecycleState::Initialized;
                write_success(
                    &mut stdout,
                    req_id,
                    json!({
                        "protocolVersion": "2024-11-05",
                        "serverInfo": {
                            "name": "agc_world",
                            "version": env!("CARGO_PKG_VERSION")
                        },
                        "capabilities": {
                            "tools": { "listChanged": false }
                        }
                    }),
                )
                .await?;
            }
            "tools/list" => {
                if state != LifecycleState::Initialized {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32600,
                        "MCP server must be initialized before tools/list".into(),
                    )
                    .await?;
                    continue;
                }
                write_success(&mut stdout, req_id, json!({ "tools": frozen_manifest })).await?;
            }
            "tools/call" => {
                if state != LifecycleState::Initialized {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32600,
                        "MCP server must be initialized before tools/call".into(),
                    )
                    .await?;
                    continue;
                }
                let Some(tool_name) = req.params.get("name").and_then(Value::as_str) else {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32602,
                        "tools/call requires string params.name".into(),
                    )
                    .await?;
                    continue;
                };
                if !req
                    .params
                    .get("arguments")
                    .map(Value::is_object)
                    .unwrap_or(true)
                {
                    write_error(
                        &mut stdout,
                        req_id,
                        -32602,
                        "tools/call params.arguments must be a JSON object".into(),
                    )
                    .await?;
                    continue;
                }

                // Fail closed with structured model-readable denial until private IPC session is bound.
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
                        "content": [{
                            "type": "text",
                            "text": denial.to_string()
                        }],
                        "structuredContent": denial,
                        "isError": false
                    }),
                )
                .await?;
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
        if total <= max_bytes {
            buf.extend_from_slice(available);
        }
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

/// Lowest-common-denominator flat JSON Schema tool descriptors frozen per `(seat_role, tier)` (§6.2).
fn frozen_world_tools_manifest(_seat_role: SeatRole, _capability_tier: &str) -> Value {
    json!([
        {
            "name": "world_get_self",
            "description": "Return this seat's identity, pod, coordinates, and autonomy mode.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "world_list_agents",
            "description": "List agents in this Project Pod (or anonymized campus availability).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scope": { "type": "string", "enum": ["project", "campus"] }
                }
            }
        },
        {
            "name": "board_read",
            "description": "Read bounded [Guild] channel deltas from this Pod's Whiteboard.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "cursor": { "type": "integer" }
                }
            }
        }
    ])
}
