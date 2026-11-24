use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::error::RejectionCode;
use crate::ids::{CatalogRevision, ClientRequestId, OperationId, SeatId};

/// Origin namespace of a command entry in the Daemon Command Registry (§4.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandSource {
    Claude,
    Codex,
    Acp,
    Guild,
    Skill,
    Plugin,
}

/// Five-class command execution classification (§4.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandExecClass {
    Passthrough,
    MappedRpc,
    GuildReimplemented,
    PtyOnly,
    Blocked,
}

/// Availability status of a command in the current seat/context.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandAvailability {
    Available,
    CachedOffline,
    DesktopOnly,
    Unavailable,
}

/// Scheduling behavior when invoking a command.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CommandSchedulingPolicy {
    #[default]
    QueueOnTurnSlot,
    ImmediateControl,
    ExclusivePtyLease,
}

/// Single command entry returned by `commands/list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandEntry {
    pub command_id: String,
    pub display_name: String,
    pub native_spelling: String,
    pub description: Option<String>,
    pub source: CommandSource,
    pub exec_class: CommandExecClass,
    pub availability: CommandAvailability,
    pub arg_hint: Option<String>,
    /// True if command contains `!` shell pre-execution or `allowed-tools` (§4.4).
    pub has_shell_pre_exec: bool,
    pub unverified: bool,
    pub scheduling_policy: CommandSchedulingPolicy,
}

/// Scoped command catalog returned by `commands/list(targetSeatId)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandCatalog {
    pub seat_id: SeatId,
    pub catalog_revision: CatalogRevision,
    pub stale: bool,
    pub cached: bool,
    pub entries: Vec<CommandEntry>,
    pub updated_at: DateTime<Utc>,
}

/// Single argument completion candidate returned by `commands/complete`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionCandidate {
    pub value: String,
    pub label: String,
    pub detail: Option<String>,
    pub replace_start: usize,
    pub replace_end: usize,
}

/// Request payload for `commands/invoke`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandInvokeRequest {
    pub target_seat_id: SeatId,
    pub catalog_revision: CatalogRevision,
    pub command_id: String,
    pub args: String,
    pub client_request_id: ClientRequestId,
}

/// Exclusive PTY session handoff lease for `PtyOnly` commands (§4.3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalHandoffLease {
    pub lease_id: String,
    pub seat_id: SeatId,
    pub command_id: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub expires_at: DateTime<Utc>,
}

/// Outcome of `commands/invoke`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CommandInvokeResponse {
    Dispatched {
        operation_id: OperationId,
    },
    TerminalHandoff {
        lease: TerminalHandoffLease,
    },
    GuildResult {
        message: String,
    },
    Rejected {
        code: RejectionCode,
        reason: String,
    },
}
