//! Private Local IPC framing & strict principal separation (P0-5, P1-13).
//!
//! Security invariants:
//! - OS kernel supplies peer PID (`GetNamedPipeClientProcessId` on Windows + Job Object check;
//!   `SO_PEERCRED` / `LOCAL_PEERPID` on Unix) — caller NEVER supplies `client_pid`!
//! - Distinct authenticated peer states (`SeatMcp` vs `LocalUser`) with separate wire enums
//!   so an agent MCP session can NEVER dispatch local user CLI commands and vice versa.

use agc_core::ids::{ConnGen, ConnectionId, DaemonEpoch, PolicyRevision, RedactedSecret, SeatId};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::config::IpcEndpoint;

/// Current framed Local IPC wire version.
pub const IPC_PROTOCOL_VERSION: u16 = 1;

/// Hard frame ceiling protecting daemon memory against oversized local IPC frames (P1-16).
pub const MAX_IPC_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Role-specific handshake sent on first frame after connecting to Named Pipe / UDS (P0-5).
/// Note: Peer PID is ALWAYS extracted from the OS kernel handle, never from this payload.
#[derive(Clone)]
pub enum LocalIpcHandshake {
    /// Seat MCP shim consuming a one-time daemon-minted bootstrap nonce (`0600` MCP env block).
    SeatMcp {
        protocol_version: u16,
        bootstrap_nonce: RedactedSecret,
    },
    /// User/hooks `agc` CLI authenticating as the local OS user.
    LocalUser {
        protocol_version: u16,
        user_auth_token: RedactedSecret,
    },
}

impl std::fmt::Debug for LocalIpcHandshake {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SeatMcp {
                protocol_version, ..
            } => f
                .debug_struct("LocalIpcHandshake::SeatMcp")
                .field("protocol_version", protocol_version)
                .field("bootstrap_nonce", &"[REDACTED]")
                .finish(),
            Self::LocalUser {
                protocol_version, ..
            } => f
                .debug_struct("LocalIpcHandshake::LocalUser")
                .field("protocol_version", protocol_version)
                .field("user_auth_token", &"[REDACTED]")
                .finish(),
        }
    }
}

/// Authenticated Seat MCP session bound to `(seat_id, connection_id, daemon_epoch, conn_gen)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatMcpSession {
    pub seat_id: SeatId,
    pub connection_id: ConnectionId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub policy_revision: PolicyRevision,
    /// Verified by OS kernel (`GetNamedPipeClientProcessId` / `SO_PEERCRED`), never client-supplied.
    pub verified_peer_pid: u32,
    pub tool_manifest_schema_hash: String,
}

/// Authenticated Local OS User CLI session (`agc world|board|stats`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUserSession {
    pub daemon_epoch: DaemonEpoch,
    pub verified_peer_pid: u32,
}

/// Strict post-handshake peer state distinguishing MCP seats from local user CLI (P0-5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum AuthenticatedPeer {
    SeatMcp { session: SeatMcpSession },
    LocalUser { session: LocalUserSession },
}

/// Wire messages permitted ONLY on an authenticated `SeatMcp` connection (P0-5).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum SeatMcpMessage {
    ToolCall {
        request_id: String,
        tool_name: String,
        arguments: Map<String, Value>,
    },
    ToolResult {
        request_id: String,
        denied: bool,
        reason: Option<String>,
        retry_hint: Option<String>,
        text_content: String,
        structured_content: Option<Map<String, Value>>,
    },
}

/// Wire messages permitted ONLY on an authenticated `LocalUser` connection (P0-5).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum LocalUserMessage {
    CliQuery {
        request_id: String,
        command: String,
        args: Map<String, Value>,
    },
    CliResponse {
        request_id: String,
        ok: bool,
        payload: Value,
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
