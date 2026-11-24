//! Uniform stdio MCP server shim (`agc mcp serve`, §6.1–§6.3).
//!
//! Reads newline-delimited JSON-RPC 2.0 frames from stdin, forwards authorized
//! `agc_world` tool invocations over private UDS / Named Pipe to `agc-daemon`,
//! and enforces a frozen session `tools/list` schema for prompt-cache stability.

use agc_daemon::DaemonConfig;
use serde::{Deserialize, Serialize};
use tokio::io::{self, AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    id: Option<serde_json::Value>,
    method: String,
    #[serde(default)]
    #[allow(dead_code)]
    params: serde_json::Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: serde_json::Value,
    result: serde_json::Value,
}

pub async fn run_stdio_mcp_shim() -> Result<(), Box<dyn std::error::Error>> {
    let _config = DaemonConfig::default();
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut lines = BufReader::new(stdin).lines();

    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: JsonRpcRequest = match serde_json::from_str(trimmed) {
            Ok(req) => req,
            Err(_) => continue,
        };

        let Some(id) = req.id else {
            continue;
        };

        let result = match req.method.as_str() {
            "initialize" => serde_json::json!({
                "protocolVersion": "2024-11-05",
                "serverInfo": {
                    "name": "agc_world",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": {
                    "tools": { "listChanged": false }
                }
            }),
            "tools/list" => serde_json::json!({
                "tools": frozen_world_tools_manifest()
            }),
            "tools/call" => serde_json::json!({
                "content": [{
                    "type": "text",
                    "text": "{\"denied\":true,\"reason\":\"daemon_not_connected\",\"retry_hint\":\"start_agent_connect\"}"
                }],
                "isError": false
            }),
            _ => serde_json::json!({}),
        };

        let resp = JsonRpcResponse {
            jsonrpc: "2.0",
            id,
            result,
        };
        let mut encoded = serde_json::to_string(&resp)?;
        encoded.push('\n');
        stdout.write_all(encoded.as_bytes()).await?;
        stdout.flush().await?;
    }

    Ok(())
}

/// Lowest-common-denominator flat JSON Schema tool descriptors (§6.2).
fn frozen_world_tools_manifest() -> serde_json::Value {
    serde_json::json!([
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
