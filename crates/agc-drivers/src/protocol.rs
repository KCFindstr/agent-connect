use std::collections::BTreeMap;

use agc_core::commands::CommandEntry;
use agc_core::domain::{
    ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, SubagentInteractionTier,
    TrustProfile,
};
use agc_core::ids::{ConnGen, DaemonEpoch, PolicyRevision, SeatId};
use agc_core::ledgers::{AccountQuotaRecord, SessionContextMetrics, UsageSample};
use agc_core::runtime::{ApprovalChoice, ApprovalRiskClass, AuthState};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Driver-layer errors (distinct from core policy rejections).
#[derive(Debug, Error)]
pub enum DriverError {
    #[error("harness binary unavailable or refused: {0}")]
    BinaryUnavailable(String),

    #[error("schema drift or init verification oracle failed: {0}")]
    VerificationFailed(String),

    #[error("transport I/O error: {0}")]
    Transport(String),

    #[error("protocol framing error: {0}")]
    Protocol(String),

    #[error("unsupported driver request: {0}")]
    Unsupported(String),

    #[error("session already closed")]
    Closed,
}

pub type DriverResult<T> = Result<T, DriverError>;

/// Sanitized launch configuration passed by the daemon when starting a seat session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverLaunchConfig {
    pub seat_id: SeatId,
    pub harness: HarnessKind,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub canonical_cwd: String,
    pub model_slug: String,
    pub approval_mode: ApprovalMode,
    pub autonomy_mode: AutonomyMode,
    pub collaboration_mode: CollaborationMode,
    pub trust_profile: TrustProfile,
    pub resume_session_id: Option<String>,
    /// Path to daemon-composed `0600`/owner-ACL MCP config (containing one-time nonce).
    pub mcp_config_path: Option<String>,
    /// Out-of-repo World skill / plugin directory (§4.4).
    pub world_skill_dir: Option<String>,
    /// Per-seat allocated PORT_BASE to avoid dev-server collisions (§5.2).
    pub port_base: u16,
    /// Strict allowlisted environment overrides (never daemon secrets or AGC_AGENT_TOKEN).
    pub env_allowlist: BTreeMap<String, String>,
}

/// Normalized requests sent from the daemon into a live `DriverSession`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DriverRequest {
    StartTurn {
        client_request_id: String,
        prompt_text: String,
        attributed_context: Option<String>,
        target_child_thread_id: Option<String>,
    },
    SteerTurn {
        expected_turn_id: String,
        input_text: String,
        target_child_thread_id: Option<String>,
    },
    InterruptTurn {
        turn_id: Option<String>,
        target_child_thread_id: Option<String>,
    },
    InvokeMappedRpc {
        command_id: String,
        args: String,
        client_request_id: String,
    },
    ResolveApproval {
        conn_gen: ConnGen,
        native_request_id: String,
        choice: ApprovalChoice,
    },
    SubmitUserInput {
        conn_gen: ConnGen,
        native_request_id: String,
        answers: BTreeMap<String, String>,
    },
    SetApprovalMode {
        approval_mode: ApprovalMode,
    },
    ReconcileHistory,
    Shutdown,
}

/// Incoming tool/command approval prompt normalized across all harnesses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequestPayload {
    pub native_request_id: String,
    pub child_id: Option<String>,
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub item_id: Option<String>,
    pub title: String,
    pub canonical_payload: String,
    pub cwd: Option<String>,
    pub risk_class: ApprovalRiskClass,
    pub allowed_choices: Vec<ApprovalChoice>,
    pub expires_at: Option<DateTime<Utc>>,
}

/// Option inside a normalized `requestUserInput` / `AskUserQuestion` prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserInputOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}

/// Interactive option prompt emitted by a Lead or Subagent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserInputRequestPayload {
    pub native_request_id: String,
    pub child_id: Option<String>,
    pub question: String,
    pub options: Vec<UserInputOption>,
    pub allow_freeform: bool,
}

/// Lifecycle updates for native subagents & teammates (§3.1, §7.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SubagentEvent {
    Spawned {
        child_id: String,
        nickname: String,
        role_label: String,
        native_thread_id: Option<String>,
        interaction_tier: SubagentInteractionTier,
        depth: u8,
    },
    Updated {
        child_id: String,
        status_label: String,
        active_tool: Option<String>,
    },
    Completed {
        child_id: String,
        summary: Option<String>,
    },
}

/// Normalized events emitted by any `DriverSession` back to the Rust daemon.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DriverEvent {
    SessionBound {
        harness_session_id: String,
        cli_version: String,
        canonical_cwd: String,
        policy_revision: PolicyRevision,
    },
    CommandCatalogDiscovered {
        entries: Vec<CommandEntry>,
    },
    TurnAccepted {
        client_request_id: Option<String>,
        turn_id: String,
    },
    AssistantDelta {
        turn_id: String,
        child_id: Option<String>,
        text_delta: String,
    },
    ToolStarted {
        turn_id: String,
        child_id: Option<String>,
        tool_call_id: String,
        tool_name: String,
        input: serde_json::Value,
    },
    ToolCompleted {
        turn_id: String,
        child_id: Option<String>,
        tool_call_id: String,
        succeeded: bool,
        output_summary: Option<String>,
    },
    DiffUpdated {
        turn_id: String,
        unified_diff: String,
    },
    ApprovalRequested {
        payload: ApprovalRequestPayload,
    },
    ApprovalResolvedExternally {
        native_request_id: String,
    },
    UserInputRequested {
        payload: UserInputRequestPayload,
    },
    Subagent {
        event: SubagentEvent,
    },
    UsageReported {
        sample: UsageSample,
    },
    ContextMetricsUpdated {
        metrics: SessionContextMetrics,
    },
    AccountQuotaUpdated {
        quota: AccountQuotaRecord,
    },
    AuthStateChanged {
        auth_state: AuthState,
    },
    TurnCompleted {
        turn_id: String,
        succeeded: bool,
        interrupted: bool,
        error_message: Option<String>,
    },
    TransportFaulted {
        reason: String,
        recoverable: bool,
    },
}
