use agc_core::ids::{ConnGen, DaemonEpoch, PolicyRevision, SeatId};
use serde::{Deserialize, Serialize};

use crate::config::IpcEndpoint;

/// First-connect handshake from `agc mcp serve` consuming a one-time bootstrap nonce (§6.1).
/// Never serialized into agent shell environments, argv, or logs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalIpcHandshake {
    pub bootstrap_nonce: String,
    pub client_pid: u32,
}

/// Connection-bound authenticated IPC session granted after peer PID & nonce verification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalIpcSession {
    pub seat_id: SeatId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub policy_revision: PolicyRevision,
    pub peer_pid: u32,
}

/// Envelope exchanged over Windows Named Pipe / Unix Domain Socket between
/// `agc mcp serve` (or `agc` CLI) and the Rust Core Daemon.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LocalIpcMessage {
    Handshake(LocalIpcHandshake),
    HandshakeAck(LocalIpcSession),
    ToolCall {
        request_id: String,
        tool_name: String,
        arguments: serde_json::Value,
    },
    ToolResult {
        request_id: String,
        denied: bool,
        reason: Option<String>,
        retry_hint: Option<String>,
        text_content: String,
        structured_content: Option<serde_json::Value>,
    },
    CliQuery {
        request_id: String,
        command: String,
        args: serde_json::Value,
    },
    CliResponse {
        request_id: String,
        ok: bool,
        payload: serde_json::Value,
    },
}

/// Local IPC listener handle owning the private Named Pipe or UDS endpoint.
pub struct LocalIpcServer {
    endpoint: IpcEndpoint,
}

impl LocalIpcServer {
    pub fn new(endpoint: IpcEndpoint) -> Self {
        Self { endpoint }
    }

    pub fn endpoint(&self) -> &IpcEndpoint {
        &self.endpoint
    }
}
