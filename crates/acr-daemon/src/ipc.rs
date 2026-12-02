//! Private Local IPC framing, one-time bootstrap nonce store & strict principal separation (P0-5, G8).
//!
//! Security invariants:
//! - OS kernel supplies peer PID (`GetNamedPipeClientProcessId` on Windows; `peer_cred` on Unix).
//! - One-time bootstrap nonces are consumed atomically ONCE and never logged (`RedactedSecret`).
//! - Distinct authenticated peer states (`SeatMcp` vs `LocalUser`) with separate wire enums.

use std::collections::HashMap;
use std::sync::Mutex;

use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{ConnGen, ConnectionId, DaemonEpoch, PolicyRevision, RedactedSecret, SeatId};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::config::IpcEndpoint;
use crate::mcp_tools::frozen_tool_schema_hash;

/// Current framed Local IPC wire version.
pub const IPC_PROTOCOL_VERSION: u16 = 1;

pub const LAYOUT_EXPORT_QUERY: &str = "layout.export";
pub const LAYOUT_IMPORT_QUERY: &str = "layout.import";

/// Hard frame ceiling protecting daemon memory against oversized local IPC frames (P1-16).
pub const MAX_IPC_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Role-specific handshake sent on first frame after connecting to Named Pipe / UDS (P0-5).
/// Peer PID is ALWAYS extracted from the OS kernel handle, never from this payload.
#[derive(Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum LocalIpcHandshakeWire {
    SeatMcp {
        protocol_version: u16,
        bootstrap_nonce: String,
    },
    LocalUser {
        protocol_version: u16,
        user_auth_token: String,
    },
}

/// Redacted wrapper for in-memory handshake representation (never prints secret in `Debug`, P1-13).
#[derive(Clone)]
pub enum LocalIpcHandshake {
    SeatMcp {
        protocol_version: u16,
        bootstrap_nonce: RedactedSecret,
    },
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

/// Authenticated Local OS User CLI session (`acr world|board|stats`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUserSession {
    pub daemon_epoch: DaemonEpoch,
    pub verified_peer_pid: u32,
}

/// Strict post-handshake peer state distinguishing MCP seats from local user CLI (P0-5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AuthenticatedPeer {
    SeatMcp { session: SeatMcpSession },
    LocalUser { session: LocalUserSession },
}

/// Wire messages permitted ONLY on an authenticated `SeatMcp` connection (P0-5).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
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
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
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

#[derive(Debug, Clone)]
struct PendingSeatNonce {
    seat_id: SeatId,
    connection_id: ConnectionId,
    conn_gen: ConnGen,
    policy_revision: PolicyRevision,
    allowed_peer_pid: Option<u32>,
    expires_at: DateTime<Utc>,
}

/// Atomic one-time bootstrap nonce & local-user token store (G8).
pub struct LocalIpcAuthStore {
    daemon_epoch: DaemonEpoch,
    local_user_token: RedactedSecret,
    seat_nonces: Mutex<HashMap<String, PendingSeatNonce>>,
}

impl LocalIpcAuthStore {
    pub fn new(daemon_epoch: DaemonEpoch) -> Self {
        let token = format!("acr-usr-{}", Uuid::new_v4().simple());
        Self {
            daemon_epoch,
            local_user_token: RedactedSecret::new(token),
            seat_nonces: Mutex::new(HashMap::new()),
        }
    }

    pub fn local_user_token(&self) -> &RedactedSecret {
        &self.local_user_token
    }

    /// Mints a single-use bootstrap nonce strictly bound to one seat session (G8).
    pub fn mint_seat_nonce(
        &self,
        seat_id: SeatId,
        connection_id: ConnectionId,
        conn_gen: ConnGen,
        policy_revision: PolicyRevision,
        allowed_peer_pid: Option<u32>,
        ttl_seconds: i64,
    ) -> CoreResult<RedactedSecret> {
        let nonce = format!(
            "acr-nonce-{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        let mut guard = self
            .seat_nonces
            .lock()
            .map_err(|_| CoreError::Storage("nonce store lock poisoned".into()))?;
        guard.insert(
            nonce.clone(),
            PendingSeatNonce {
                seat_id,
                connection_id,
                conn_gen,
                policy_revision,
                allowed_peer_pid,
                expires_at: Utc::now() + Duration::seconds(ttl_seconds.clamp(10, 600)),
            },
        );
        Ok(RedactedSecret::new(nonce))
    }

    /// Authenticates a local IPC handshake using OS-verified `peer_pid` (consuming seat nonces ONCE).
    pub fn authenticate_handshake(
        &self,
        handshake: LocalIpcHandshake,
        verified_peer_pid: u32,
    ) -> CoreResult<AuthenticatedPeer> {
        if verified_peer_pid == 0 {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "OS kernel peer PID verification failed",
            ));
        }

        match handshake {
            LocalIpcHandshake::SeatMcp {
                protocol_version,
                bootstrap_nonce,
            } => {
                if protocol_version != IPC_PROTOCOL_VERSION {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("unsupported local IPC version {protocol_version}"),
                    ));
                }
                let mut guard = self
                    .seat_nonces
                    .lock()
                    .map_err(|_| CoreError::Storage("nonce store lock poisoned".into()))?;
                let now = Utc::now();
                let nonce_key = bootstrap_nonce.expose_secret();

                // Verify existence, expiry, and OS peer PID BEFORE consuming the one-time nonce
                // so a wrong-PID process cannot burn a legitimate seat's bootstrap nonce (P0-08).
                let Some(peeked) = guard.get(nonce_key) else {
                    return Err(CoreError::rejected(
                        RejectionCode::Unauthorized,
                        "invalid or already consumed MCP bootstrap nonce",
                    ));
                };
                if peeked.expires_at < now {
                    guard.remove(nonce_key);
                    return Err(CoreError::rejected(
                        RejectionCode::Unauthorized,
                        "MCP bootstrap nonce expired",
                    ));
                }
                if let Some(expected_pid) = peeked.allowed_peer_pid {
                    if !is_pid_in_process_tree(verified_peer_pid, expected_pid) {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            format!(
                                "OS peer PID {verified_peer_pid} does not match seat process tree rooted at {expected_pid}"
                            ),
                        ));
                    }
                }
                // All checks passed - atomically consume the nonce ONCE.
                let pending = guard.remove(nonce_key).ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::Unauthorized,
                        "invalid or already consumed MCP bootstrap nonce",
                    )
                })?;
                Ok(AuthenticatedPeer::SeatMcp {
                    session: SeatMcpSession {
                        seat_id: pending.seat_id,
                        connection_id: pending.connection_id,
                        daemon_epoch: self.daemon_epoch,
                        conn_gen: pending.conn_gen,
                        policy_revision: pending.policy_revision,
                        verified_peer_pid,
                        tool_manifest_schema_hash: frozen_tool_schema_hash(),
                    },
                })
            }
            LocalIpcHandshake::LocalUser {
                protocol_version,
                user_auth_token,
            } => {
                if protocol_version != IPC_PROTOCOL_VERSION {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("unsupported local IPC version {protocol_version}"),
                    ));
                }
                let expected = self.local_user_token.expose_secret().as_bytes();
                let supplied = user_auth_token.expose_secret().as_bytes();
                if expected.len() != supplied.len() || expected.ct_eq(supplied).unwrap_u8() != 1 {
                    return Err(CoreError::rejected(
                        RejectionCode::Unauthorized,
                        "invalid local user IPC authentication token",
                    ));
                }
                Ok(AuthenticatedPeer::LocalUser {
                    session: LocalUserSession {
                        daemon_epoch: self.daemon_epoch,
                        verified_peer_pid,
                    },
                })
            }
        }
    }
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

/// Verifies whether `peer_pid` equals `root_pid` or is a live descendant of `root_pid` in the
/// OS process tree (bounded walk, fail-closed on lookup failure, P0-08).
pub fn is_pid_in_process_tree(peer_pid: u32, root_pid: u32) -> bool {
    if peer_pid == 0 || root_pid == 0 {
        return false;
    }
    if peer_pid == root_pid {
        return true;
    }
    #[cfg(windows)]
    {
        use std::collections::HashMap;
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };

        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return false;
        }
        let mut parents: HashMap<u32, u32> = HashMap::new();
        let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if unsafe { Process32FirstW(snap, &mut entry) } != 0 {
            loop {
                parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
                if unsafe { Process32NextW(snap, &mut entry) } == 0 {
                    break;
                }
            }
        }
        unsafe {
            CloseHandle(snap);
        }
        let mut cursor = peer_pid;
        for _ in 0..16 {
            match parents.get(&cursor).copied() {
                Some(parent) if parent == root_pid => return true,
                Some(parent) if parent != 0 && parent != cursor => cursor = parent,
                _ => break,
            }
        }
        false
    }
    #[cfg(unix)]
    {
        let mut cursor = peer_pid;
        for _ in 0..16 {
            let Some(ppid) = unix_parent_pid(cursor) else {
                break;
            };
            if ppid == root_pid {
                return true;
            }
            if ppid == 0 || ppid == cursor {
                break;
            }
            cursor = ppid;
        }
        false
    }
}

#[cfg(unix)]
fn unix_parent_pid(pid: u32) -> Option<u32> {
    // Prefer `/proc/<pid>/stat` on Linux/procfs targets, falling back to `ps -o ppid= -p <pid>`
    // on macOS/BSD where `/proc` is absent (P0-08).
    if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        let after_comm = stat.rsplit_once(')').map(|(_, rest)| rest.trim())?;
        let mut parts = after_comm.split_whitespace();
        let _state = parts.next();
        return parts.next().and_then(|s| s.parse::<u32>().ok());
    }
    let output = std::process::Command::new("/bin/ps")
        .args(["-o", "ppid=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u32>()
        .ok()
}
