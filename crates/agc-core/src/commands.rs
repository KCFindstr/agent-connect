use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::domain::HarnessKind;
use crate::error::RejectionCode;
use crate::ids::{CatalogRevision, ClientRequestId, ConnGen, OperationId, PolicyRevision, SeatId};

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

/// Typed argument contract for a command entry (P1-5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum CommandArgSchema {
    None,
    Freeform { hint: String },
    Structured { json_schema: Map<String, Value> },
}

/// Typed arguments submitted to `commands/invoke` (P1-5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum CommandArgs {
    Raw { text: String },
    Structured { values: Map<String, Value> },
}

/// Session and policy scope that owns a `CommandCatalog` revision (P1-5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandCatalogScope {
    pub harness: HarnessKind,
    pub cli_version: String,
    pub session_gen: ConnGen,
    pub canonical_cwd: String,
    pub policy_revision: PolicyRevision,
    pub settings_hash: String,
}

/// Single command entry returned by `commands/list`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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
    pub arg_schema: CommandArgSchema,
    /// True if command contains `!` shell pre-execution or `allowed-tools` (§4.4).
    pub has_shell_pre_exec: bool,
    pub unverified: bool,
    pub scheduling_policy: CommandSchedulingPolicy,
}

/// Scoped command catalog returned by `commands/list(targetSeatId)`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandCatalog {
    pub seat_id: SeatId,
    pub catalog_revision: CatalogRevision,
    pub scope: Option<CommandCatalogScope>,
    pub stale: bool,
    pub cached: bool,
    pub entries: Vec<CommandEntry>,
    pub updated_at: DateTime<Utc>,
}

/// Single argument completion candidate using explicit UTF-16 code unit offsets (P1-5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionCandidate {
    pub value: String,
    pub label: String,
    pub detail: Option<String>,
    /// Inclusive start offset in UTF-16 code units (matches JS/TS string indexing & CJK/emoji).
    pub replace_start: u32,
    /// Exclusive end offset in UTF-16 code units.
    pub replace_end: u32,
}

/// Request payload for `commands/invoke`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandInvokeRequest {
    pub target_seat_id: SeatId,
    pub catalog_revision: CatalogRevision,
    pub command_id: String,
    pub args: String,
    pub structured_args: Option<CommandArgs>,
    pub client_request_id: ClientRequestId,
}

/// Attributed untrusted context block that can NEVER be parsed as a `/` command (P1-5, G5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttributedContextBlock {
    pub source_kind: String,
    pub source_label: String,
    pub content: String,
}

/// Explicit distinction between literal human text vs executable command invocations (P1-5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum PromptInputEnvelope {
    LiteralPrompt {
        text: String,
        attributed_context: Vec<AttributedContextBlock>,
    },
    RegistryCommand {
        request: CommandInvokeRequest,
    },
}

/// Exclusive PTY session handoff lifecycle state owned by the daemon (P1-6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PtyHandoffState {
    AwaitingTerminalBoundary,
    ReadyToAttach,
    ActivePty,
    Reconciling,
    Completed,
    Aborted,
}

/// Opaque desktop-only PTY handoff lease (never exposes raw `argv` / host `cwd` spawn recipe, P1-6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalHandoffLease {
    pub lease_id: String,
    pub seat_id: SeatId,
    pub command_id: String,
    pub state: PtyHandoffState,
    pub same_session_supported: bool,
    pub expires_at: DateTime<Utc>,
}

/// Outcome of `commands/invoke` (P0-7: `rename_all_fields = "camelCase"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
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
