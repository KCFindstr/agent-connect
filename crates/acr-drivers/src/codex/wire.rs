//! Exact Codex `app-server` (`0.167.0-alpha.3.2`) stdio JSONL wire structs and hardened
//! normalization engine (`P0.4`, `P0.6`, `P0.7`, `P1.4`–`P1.6`, `P1.14`).

use std::collections::{BTreeMap, HashMap, HashSet};

use acr_core::domain::{
    ApprovalMode, ChildAddressHandle, HarnessKind, SubagentAction, SubagentInteractionTier,
};
use acr_core::ids::NativeRequestId;
use acr_core::ledgers::{
    AccountQuotaRecord, QuotaConfidence, SessionContextMetrics, UsageAccountingMode,
    UsageCostSource, UsageSample,
};
use acr_core::redaction::{redact_json_map, redact_sensitive_text};
use acr_core::runtime::{
    ApprovalChoice, ApprovalRiskClass, AuthState, InteractiveQuestion, InteractiveQuestionOption,
    OfferedApprovalChoice, SessionFence, ThreadScope,
};
use chrono::{DateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::protocol::{
    append_bounded_text, ApprovalRequestPayload, DriverError, DriverEvent, DriverResult,
    EventOrigin, FencedDriverEvent, SubagentEvent, TurnActivity, TurnOutcome,
    UserInputRequestPayload, MAX_ASSISTANT_TEXT_BYTES,
};

const MAX_ITEM_SUMMARIES: usize = 512;

/// Codex `app-server` omits `"jsonrpc"` on the wire and uses integer or string IDs.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodexRequestId {
    Int(i64),
    Str(String),
}

impl From<&CodexRequestId> for NativeRequestId {
    fn from(id: &CodexRequestId) -> Self {
        match id {
            CodexRequestId::Int(v) => NativeRequestId::Int { value: *v },
            CodexRequestId::Str(s) => NativeRequestId::Str { value: s.clone() },
        }
    }
}

impl From<&NativeRequestId> for CodexRequestId {
    fn from(id: &NativeRequestId) -> Self {
        match id {
            NativeRequestId::Int { value } => CodexRequestId::Int(*value),
            NativeRequestId::Str { value } => CodexRequestId::Str(value.clone()),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct CodexOutboundRequest<P: Serialize> {
    pub id: CodexRequestId,
    pub method: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<P>,
}

#[derive(Debug, Serialize)]
pub struct CodexOutboundNotification<P: Serialize> {
    pub method: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<P>,
}

#[derive(Debug, Serialize)]
pub struct CodexOutboundResponse<R: Serialize> {
    pub id: CodexRequestId,
    pub result: R,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexInboundFrame {
    pub id: Option<CodexRequestId>,
    pub method: Option<String>,
    pub params: Option<Value>,
    pub result: Option<Value>,
    pub error: Option<CodexRpcError>,
    pub emitted_at_ms: Option<i64>,
    /// An MCP elicitation form's field names in the order the raw line lists them, which the
    /// parsed `params` lose. Filled by the reader from the raw line; empty otherwise.
    #[serde(skip)]
    pub schema_property_order: Vec<String>,
}

/// Parses one line from the app-server, keeping an elicitation form's field order from the raw
/// text.
pub fn parse_codex_inbound_line(line: &str) -> serde_json::Result<CodexInboundFrame> {
    let mut frame = serde_json::from_str::<CodexInboundFrame>(line)?;
    if frame.method.as_deref() == Some("mcpServer/elicitation/request") {
        frame.schema_property_order = crate::elicitation::schema_property_order(line);
    }
    Ok(frame)
}

#[derive(Debug, Clone, Deserialize)]
pub struct CodexRpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    pub client_info: ClientInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<InitializeCapabilities>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub version: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeCapabilities {
    pub experimental_api: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResult {
    pub user_agent: String,
    pub codex_home: Option<String>,
    pub platform_family: Option<String>,
    pub platform_os: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AskForApproval {
    Simple(String),
    Granular { granular: GranularApproval },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GranularApproval {
    pub sandbox_approval: bool,
    pub rules: bool,
    pub mcp_elicitations: bool,
    #[serde(default)]
    pub skill_approval: bool,
    #[serde(default)]
    pub request_permissions: bool,
}

/// Maps Guild `ApprovalMode` to Codex `(approvalPolicy, thread sandbox, approvalsReviewer)`.
pub fn map_approval_mode(
    mode: ApprovalMode,
) -> (AskForApproval, &'static str, Option<&'static str>) {
    match mode {
        ApprovalMode::Manual => (
            AskForApproval::Simple("untrusted".to_string()),
            "workspace-write",
            Some("user"),
        ),
        ApprovalMode::AutoWorkspace => (
            AskForApproval::Simple("on-request".to_string()),
            "workspace-write",
            Some("user"),
        ),
        ApprovalMode::Smart => (
            AskForApproval::Simple("on-request".to_string()),
            "workspace-write",
            Some("auto_review"),
        ),
        ApprovalMode::FullControl => (
            AskForApproval::Simple("never".to_string()),
            "danger-full-access",
            Some("user"),
        ),
    }
}

/// Builds an explicit per-turn `sandboxPolicy` bound strictly to `canonical_cwd` so downgrading
/// from `FullControl` immediately confines subsequent turns (`P0.6`).
///
/// Writes stay pinned to `canonical_cwd` in every sandboxed mode. Network follows the user's own
/// Codex setting (`[sandbox_workspace_write] network_access`, see [`configured_network_access`]) in
/// `AutoWorkspace` and `Smart`, because a `sandboxPolicy` replaces that setting for the turn: a
/// hardcoded `false` cut browser, localhost and web access off in Auto even where the user had
/// turned it on. `Manual` keeps network off. Codex's `workspaceWrite` policy has no read
/// restriction, so skills and plugin files under `CODEX_HOME` stay readable.
pub fn build_turn_sandbox_policy(
    mode: ApprovalMode,
    canonical_cwd: &str,
    configured_network_access: bool,
) -> Value {
    match mode {
        ApprovalMode::FullControl => json!({ "type": "dangerFullAccess" }),
        ApprovalMode::Manual | ApprovalMode::AutoWorkspace | ApprovalMode::Smart => json!({
            "type": "workspaceWrite",
            "writableRoots": [canonical_cwd],
            "networkAccess": configured_network_access && mode != ApprovalMode::Manual,
        }),
    }
}

/// The user's workspace-write network setting as Codex resolved it. The `thread/start`, `resume`
/// or `fork` response carries the thread's `sandbox` policy, already merged with managed
/// requirements, so it wins when it is `workspaceWrite`; otherwise the effective `config/read`
/// value applies. Anything missing or malformed reads as off.
pub fn configured_network_access(thread_response: &Value, config_read: Option<&Value>) -> bool {
    let sandbox = thread_response.get("sandbox");
    if sandbox.and_then(|policy| policy.get("type")).and_then(Value::as_str)
        == Some("workspaceWrite")
    {
        return sandbox
            .and_then(|policy| policy.get("networkAccess"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
    }
    config_read
        .and_then(|config| config.pointer("/config/sandbox_workspace_write/network_access"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadStartParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<AskForApproval>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approvals_reviewer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub developer_instructions: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<HashMap<String, Value>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadResumeParams {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<AskForApproval>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approvals_reviewer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub developer_instructions: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<HashMap<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exclude_turns: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadReadParams {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_turns: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadIdOnlyParams {
    pub thread_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRevertParams {
    pub thread_id: String,
    pub before_turn_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillsExtraRootsSetParams {
    pub extra_roots: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CodexUserInput {
    Text {
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        text_elements: Vec<Value>,
    },
    LocalImage {
        path: String,
    },
    Skill {
        name: String,
        path: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartParams {
    pub thread_id: String,
    pub input: Vec<CodexUserInput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_user_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Reasoning summaries. Every Codex model defaults to `none`, which leaves reasoning items empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<AskForApproval>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approvals_reviewer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox_policy: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collaboration_mode: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSteerParams {
    pub thread_id: String,
    pub expected_turn_id: String,
    pub input: Vec<CodexUserInput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_user_message_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnInterruptParams {
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewStartParams {
    pub thread_id: String,
    pub target: ReviewTarget,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ReviewTarget {
    UncommittedChanges,
    BaseBranch { branch: String },
    Commit { sha: String },
    Custom { instructions: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexApprovalKind {
    CommandExecution,
    FileChange,
    Permissions,
    UserInput,
    McpElicitation,
}

/// Live typed pending approval/question record bound to owner thread, turn, offered choices,
/// full question schemas, expiry deadline, and lock-free revocation flag (`P0.4`).
#[derive(Debug, Clone)]
pub struct PendingCodexRequest {
    pub kind: CodexApprovalKind,
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub offered_choices: Vec<OfferedApprovalChoice>,
    pub questions: Vec<InteractiveQuestion>,
    pub deadline_at: Option<DateTime<Utc>>,
    pub requested_permissions: Value,
    /// Fields of an MCP elicitation form, answered through `SubmitUserInput`. Empty otherwise.
    pub elicitation_fields: Vec<crate::elicitation::ElicitationField>,
    pub revoked: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub claimed: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandExecutionApprovalParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub started_at_ms: Option<i64>,
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub reason: Option<String>,
    #[serde(default)]
    pub command_actions: Vec<Value>,
    pub network_approval_context: Option<Value>,
    /// Decisions Codex lets the client present, in order. Absent on older servers. Kept raw so an
    /// unknown decision shape never drops the whole approval.
    #[serde(default)]
    pub available_decisions: Option<Value>,
    #[serde(default)]
    pub proposed_execpolicy_amendment: Option<Value>,
    #[serde(default)]
    pub proposed_network_policy_amendments: Option<Value>,
}

/// One entry of a Codex `availableDecisions` list (`CommandExecutionApprovalDecision`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexCommandDecision {
    Accept,
    AcceptForSession,
    /// Saves a prefix rule in the user's Codex exec policy, so it outlives the session.
    AcceptWithExecpolicyAmendment(Vec<String>),
    /// Saves a host rule in the user's Codex network policy, so it outlives the session.
    ApplyNetworkPolicyAmendment { host: String, action: String },
    Decline,
    Cancel,
    Unknown,
}

impl CodexCommandDecision {
    pub fn parse(value: &Value) -> Self {
        if let Some(name) = value.as_str() {
            return match name {
                "accept" => Self::Accept,
                "acceptForSession" => Self::AcceptForSession,
                "decline" => Self::Decline,
                "cancel" => Self::Cancel,
                _ => Self::Unknown,
            };
        }
        if let Some(rule) = value
            .pointer("/acceptWithExecpolicyAmendment/execpolicy_amendment")
            .and_then(Value::as_array)
        {
            let parts: Option<Vec<String>> =
                rule.iter().map(|part| part.as_str().map(String::from)).collect();
            return parts
                .filter(|parts| !parts.is_empty())
                .map_or(Self::Unknown, Self::AcceptWithExecpolicyAmendment);
        }
        if let Some(rule) = value.pointer("/applyNetworkPolicyAmendment/network_policy_amendment") {
            let host = rule.get("host").and_then(Value::as_str);
            let action = rule.get("action").and_then(Value::as_str);
            if let (Some(host), Some(action @ ("allow" | "deny"))) = (host, action) {
                return Self::ApplyNetworkPolicyAmendment {
                    host: host.to_owned(),
                    action: action.to_owned(),
                };
            }
        }
        Self::Unknown
    }
}

/// The choices a command approval offers, following Codex's `availableDecisions` when it sends
/// them. Each offered `choice_id` is the exact Codex decision string sent back.
///
/// Persistent amendments (`acceptWithExecpolicyAmendment`, `applyNetworkPolicyAmendment`, and the
/// `proposed*Amendment` fields behind them) write standing rules into the user's Codex policy
/// files, so they are not offered: grants here last at most for the session.
pub fn codex_command_choices(params: &CommandExecutionApprovalParams) -> Vec<OfferedApprovalChoice> {
    let Some(listed) = params
        .available_decisions
        .as_ref()
        .and_then(Value::as_array)
        .filter(|listed| !listed.is_empty())
    else {
        return standard_codex_choices();
    };
    let standard = standard_codex_choices();
    let mut choices: Vec<OfferedApprovalChoice> = Vec::new();
    for decision in listed.iter().map(CodexCommandDecision::parse) {
        let id = match decision {
            CodexCommandDecision::Accept => "accept",
            CodexCommandDecision::AcceptForSession => "acceptForSession",
            CodexCommandDecision::Decline => "decline",
            CodexCommandDecision::Cancel => "cancel",
            CodexCommandDecision::AcceptWithExecpolicyAmendment(_)
            | CodexCommandDecision::ApplyNetworkPolicyAmendment { .. }
            | CodexCommandDecision::Unknown => continue,
        };
        if choices.iter().any(|choice| choice.choice_id == id) {
            continue;
        }
        if let Some(choice) = standard.iter().find(|choice| choice.choice_id == id) {
            choices.push(choice.clone());
        }
    }
    if choices.is_empty() {
        // Only persistent or unknown decisions were listed; declining stays answerable.
        choices = standard
            .into_iter()
            .filter(|choice| matches!(choice.choice_id.as_str(), "decline" | "cancel"))
            .collect();
    }
    choices
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeApprovalParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub started_at_ms: Option<i64>,
    pub reason: Option<String>,
    pub grant_root: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionsApprovalParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub cwd: Option<String>,
    pub started_at_ms: Option<i64>,
    pub reason: Option<String>,
    pub permissions: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRequestUserInputParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    #[serde(default)]
    pub is_blocking: bool,
    pub auto_resolution_ms: Option<u64>,
    #[serde(default)]
    pub questions: Vec<CodexUserQuestion>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexUserQuestion {
    pub id: String,
    #[serde(default)]
    pub header: String,
    pub question: String,
    #[serde(default)]
    pub is_other: bool,
    #[serde(default)]
    pub is_secret: bool,
    pub options: Option<Vec<CodexQuestionOption>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CodexQuestionOption {
    pub label: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Serialize)]
pub struct ToolRequestUserInputResponse {
    pub answers: BTreeMap<String, ToolRequestUserInputAnswer>,
}

#[derive(Debug, Serialize)]
pub struct ToolRequestUserInputAnswer {
    pub answers: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabAgentToolCallItem {
    pub id: String,
    pub tool: String,
    pub status: String,
    pub sender_thread_id: String,
    #[serde(default)]
    pub receiver_thread_ids: Vec<String>,
    pub prompt: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub agents_states: HashMap<String, CollabAgentState>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CollabAgentState {
    pub status: String,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRateLimitsEnvelope {
    pub ordinary_usage_allowed: Option<bool>,
    pub rate_limits: Option<CodexRateLimitSnapshot>,
    #[serde(default)]
    pub rate_limits_by_limit_id: HashMap<String, CodexRateLimitSnapshot>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRateLimitSnapshot {
    pub limit_id: Option<String>,
    pub plan_type: Option<String>,
    pub rate_limit_reached_type: Option<String>,
    pub normal_model_slug: Option<String>,
    pub credits: Option<Value>,
    pub is_using_credits: Option<bool>,
    pub primary: Option<CodexRateLimitWindow>,
    pub secondary: Option<CodexRateLimitWindow>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRateLimitWindow {
    pub used_percent: f64,
    pub window_duration_mins: Option<u32>,
    pub resets_at: Option<i64>,
}

impl CodexRateLimitSnapshot {
    pub(crate) fn quota_gate(
        &self,
        ordinary_usage_allowed: Option<bool>,
        keyed_model: Option<&str>,
    ) -> acr_core::harness_health::QuotaGate {
        let using_overage = self.is_using_credits == Some(true)
            || self.credits.as_ref().is_some_and(|credits| {
                credits.get("hasCredits").and_then(Value::as_bool) == Some(true)
                    || credits.get("unlimited").and_then(Value::as_bool) == Some(true)
            });
        let limited = match self.rate_limit_reached_type.as_deref() {
            Some(
                "rate_limit_reached"
                | "workspace_owner_credits_depleted"
                | "workspace_member_credits_depleted"
                | "workspace_owner_usage_limit_reached"
                | "workspace_member_usage_limit_reached",
            ) => Some(true),
            _ => ordinary_usage_allowed.map(|allowed| !allowed),
        };
        acr_core::harness_health::QuotaGate {
            limited,
            using_overage,
            model: self
                .normal_model_slug
                .clone()
                .or_else(|| keyed_model.map(str::to_owned)),
        }
    }
}

fn vendor_deadline(params: &Value, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    vendor_deadline_ms(params.get("autoResolutionMs").and_then(Value::as_u64), now)
}

fn vendor_deadline_ms(ms: Option<u64>, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let duration = chrono::Duration::try_milliseconds(i64::try_from(ms?).ok()?)?;
    now.checked_add_signed(duration)
}

const MAX_PENDING_CODEX_REQUESTS: usize = 256;
const MAX_SEEN_REQUEST_IDS: usize = 1024;
const MAX_SETTLED_TURNS: usize = 1024;
const MAX_IDLE_COLLAB_CHILDREN: usize = 16;

/// Stateful per-session normalizer tracking authoritative lineage (`P1.6`), live pending approvals
/// (`P0.4`), monotonic usage sequences (`P1.14`), and bounded collections (`P1.4`).
#[derive(Debug, Default)]
pub struct CodexNormalizerState {
    pub root_thread_id: Option<String>,
    pub account_id: Option<String>,
    pub model_slug: String,
    pub reported_thread_models: HashMap<String, String>,
    pub reported_turn_models: HashMap<(String, String), String>,
    pub item_summaries: HashMap<String, String>,
    /// Authoritative parent -> children edges discovered strictly from verified `thread/started` (`P1.6`).
    pub parent_to_children: HashMap<String, Vec<String>>,
    /// Subagent thread IDs for which `SubagentEvent::Spawned` was already emitted (deduplicates
    /// `item/started` + `item/completed` `subAgentActivity` and `thread/started`).
    pub spawned_subagent_threads: HashSet<String>,
    /// Subagent thread IDs for which terminal `subAgentActivity` completion was already emitted.
    pub completed_subagent_threads: HashSet<String>,
    /// FIFO order of idle reusable Codex collab child threads so unclosed idle children are
    /// bounded (evicting oldest idle threads once `MAX_IDLE_COLLAB_CHILDREN` is exceeded).
    pub idle_collab_threads: std::collections::VecDeque<String>,
    /// `(thread_id, turn_id)` pairs that already emitted live `agentMessage` deltas or completed items.
    pub streamed_agent_message_turns: HashSet<(String, String)>,
    /// Child thread IDs that already emitted assistant text directly on their own child thread,
    /// retained across child `turn/completed` so a later parent `collabAgentToolCall` completion
    /// never duplicates the child's reply.
    pub streamed_child_threads: HashSet<String>,
    /// Active turn ID per thread (root and descendants).
    pub active_turn_by_thread: HashMap<String, String>,
    /// Queued native turn IDs (`startedAt: null`) per thread awaiting `turn/started` (`P1.5`, `R13 P1 #4`).
    pub queued_turns_by_thread: HashMap<String, HashSet<String>>,
    /// In-flight provisional client request IDs per thread while `turn/start` RPC is pending (`R13 P1 #4`).
    pub provisional_requests_by_thread: HashMap<String, HashSet<String>>,
    /// Bounded settled `(thread_id, turn_id)` set preventing duplicate terminal settlement (`P1.4`, `P1.5`).
    pub settled_turns: HashSet<(String, String)>,
    pub settled_turn_outcomes: HashMap<(String, String), TurnOutcome>,
    pub settled_turns_order: std::collections::VecDeque<(String, String)>,
    /// Latest non-retriable `error` notification message per `(thread_id, turn_id)` so a subsequent
    /// `turn/completed` with `status: "failed"` preserves the CLI's error text even if `turn.error`
    /// is omitted.
    pub last_turn_errors: HashMap<(String, String), String>,
    pub pending_server_requests: HashMap<NativeRequestId, PendingCodexRequest>,
    /// Bounded history of seen request IDs preventing late duplicate replay (`P0.4`, `P1.4`).
    pub seen_request_ids: std::collections::VecDeque<NativeRequestId>,
    /// Per-bucket exhaustion state enabling multi-bucket recovery to `AuthState::Ok` (`P1.14`).
    pub bucket_exhausted: HashMap<String, bool>,
    pub active_bg_tasks: HashSet<String>,
    pub usage_frame_seq: u64,
    /// Server requests this driver doesn't handle, to be answered with "method not found" so
    /// Codex doesn't wait on them. Bounded; the session drains it after each frame.
    pub unhandled_server_requests: Vec<NativeRequestId>,
}

impl CodexNormalizerState {
    pub(crate) fn turn_model(&self, thread_id: &str, turn_id: &str) -> Option<String> {
        self.reported_turn_models
            .get(&(thread_id.to_owned(), turn_id.to_owned()))
            .or_else(|| self.reported_thread_models.get(thread_id))
            .cloned()
    }

    pub(crate) fn remember_turn_model(
        &mut self,
        thread_id: &str,
        turn_id: &str,
        reported: Option<String>,
    ) -> Option<String> {
        if !self.is_known_lineage_thread(thread_id) {
            return None;
        }
        let key = (thread_id.to_owned(), turn_id.to_owned());
        let model = reported.or_else(|| self.turn_model(thread_id, turn_id))?;
        if self.reported_turn_models.len() < MAX_SETTLED_TURNS
            || self.reported_turn_models.contains_key(&key)
        {
            self.reported_turn_models.insert(key, model.clone());
        }
        Some(model)
    }

    /// Returns true iff `thread_id` is the root OR reachable via verified BFS edges from root (`P1.6`).
    pub fn is_known_lineage_thread(&self, thread_id: &str) -> bool {
        let Some(root) = self.root_thread_id.as_deref() else {
            return false;
        };
        if root == thread_id {
            return true;
        }
        self.collect_descendants(root)
            .iter()
            .any(|desc| desc == thread_id)
    }

    /// Walks all verified descendants of `parent_thread_id` in BFS order (`P1.6`).
    pub fn collect_descendants(&self, parent_thread_id: &str) -> Vec<String> {
        let mut visited = HashSet::new();
        let mut queue = std::collections::VecDeque::new();
        let mut out = Vec::new();
        queue.push_back(parent_thread_id.to_string());
        while let Some(curr) = queue.pop_front() {
            if let Some(children) = self.parent_to_children.get(&curr) {
                for child in children {
                    if visited.insert(child.clone()) {
                        out.push(child.clone());
                        queue.push_back(child.clone());
                    }
                }
            }
        }
        out
    }

    /// Revokes a closed child thread AND its entire descendant subtree from active lineage (`P1.6`),
    /// flipping lock-free revocation flags on every invalidated pending approval (`P0.4`), and
    /// returns the pruned descendant thread IDs (deepest-first, excluding `child_id` itself).
    pub fn prune_child_thread(&mut self, child_id: &str) -> Vec<String> {
        let mut descendants = self.collect_descendants(child_id);
        descendants.reverse();
        let mut to_revoke = descendants.clone();
        to_revoke.push(child_id.to_string());
        let revoke_set: HashSet<String> = to_revoke.into_iter().collect();

        for kids in self.parent_to_children.values_mut() {
            kids.retain(|k| !revoke_set.contains(k));
        }
        for tid in &revoke_set {
            self.parent_to_children.remove(tid);
            self.spawned_subagent_threads.remove(tid);
            self.active_turn_by_thread.remove(tid);
            self.queued_turns_by_thread.remove(tid);
            self.provisional_requests_by_thread.remove(tid);
            self.reported_thread_models.remove(tid);
        }
        self.idle_collab_threads
            .retain(|tid| !revoke_set.contains(tid));
        self.reported_turn_models
            .retain(|(thread_id, _), _| !revoke_set.contains(thread_id));
        self.pending_server_requests.retain(|_, req| {
            if revoke_set.contains(&req.thread_id) {
                req.revoked
                    .store(true, std::sync::atomic::Ordering::Release);
                false
            } else {
                true
            }
        });
        descendants
    }

    pub(crate) fn mark_collab_child_running(&mut self, child_id: &str) {
        self.idle_collab_threads.retain(|id| id != child_id);
    }

    pub(crate) fn mark_collab_child_idle(&mut self, child_id: &str) -> Vec<String> {
        self.idle_collab_threads.retain(|id| id != child_id);
        self.idle_collab_threads.push_back(child_id.to_owned());
        let mut evicted = Vec::new();
        while self.idle_collab_threads.len() > MAX_IDLE_COLLAB_CHILDREN {
            if let Some(oldest) = self.idle_collab_threads.pop_front() {
                if oldest != child_id {
                    evicted.push(oldest);
                }
            }
        }
        evicted
    }

    /// Atomically revokes all pending requests across all threads (e.g. on kill/shutdown, `P0.4`).
    pub fn revoke_all_pending_requests(&mut self) {
        for (_, req) in self.pending_server_requests.drain() {
            req.revoked
                .store(true, std::sync::atomic::Ordering::Release);
        }
    }

    /// Registers a pending server request enforcing duplicate-ID rejection and bounded cap (`P0.4`, `P1.4`).
    pub fn try_register_pending_request(
        &mut self,
        native_id: NativeRequestId,
        req: PendingCodexRequest,
    ) -> bool {
        if self.pending_server_requests.contains_key(&native_id)
            || self.seen_request_ids.iter().any(|id| id == &native_id)
        {
            return false;
        }
        if self.pending_server_requests.len() >= MAX_PENDING_CODEX_REQUESTS {
            return false;
        }
        self.seen_request_ids.push_back(native_id.clone());
        while self.seen_request_ids.len() > MAX_SEEN_REQUEST_IDS {
            self.seen_request_ids.pop_front();
        }
        self.pending_server_requests.insert(native_id, req);
        true
    }

    pub fn record_settled_turn(
        &mut self,
        thread_key: String,
        turn_id: String,
        outcome: TurnOutcome,
    ) -> bool {
        let key = (thread_key, turn_id);
        if !self.settled_turns.insert(key.clone()) {
            return false;
        }
        self.settled_turn_outcomes.insert(key.clone(), outcome);
        self.settled_turns_order.push_back(key);
        while self.settled_turns_order.len() > MAX_SETTLED_TURNS {
            if let Some(oldest) = self.settled_turns_order.pop_front() {
                self.settled_turns.remove(&oldest);
                self.settled_turn_outcomes.remove(&oldest);
                self.reported_turn_models.remove(&oldest);
            }
        }
        true
    }

    fn insert_item_summary(&mut self, item_id: String, summary: String) {
        if self.item_summaries.len() >= MAX_ITEM_SUMMARIES
            && !self.item_summaries.contains_key(&item_id)
        {
            if let Some(oldest) = self.item_summaries.keys().next().cloned() {
                self.item_summaries.remove(&oldest);
            }
        }
        self.item_summaries.insert(item_id, summary);
    }

    pub fn invalidate_approvals_for_turn(&mut self, thread_id: &str, turn_id: &str) {
        self.pending_server_requests.retain(|_, req| {
            if req.thread_id == thread_id && req.turn_id.as_deref() == Some(turn_id) {
                req.revoked
                    .store(true, std::sync::atomic::Ordering::Release);
                false
            } else {
                true
            }
        });
    }
}

/// Validates expiry, exact offered `choice_id` + `ApprovalChoice` agreement, and builds the
/// exact Codex approval response for a live claimed pending request (`P0.4`, `P2.3`).
pub fn build_validated_codex_approval_response(
    pending: &PendingCodexRequest,
    choice_id: Option<&str>,
    choice: ApprovalChoice,
) -> DriverResult<Value> {
    if pending.kind == CodexApprovalKind::UserInput {
        return Err(DriverError::InvalidApprovalChoice(
            "cannot resolve a UserInput request via ResolveApproval".into(),
        ));
    }
    if !pending.elicitation_fields.is_empty()
        && matches!(
            choice,
            ApprovalChoice::AllowOnce | ApprovalChoice::AllowAlways
        )
    {
        return Err(DriverError::InvalidApprovalChoice(
            "an MCP elicitation form is accepted by submitting its answers".into(),
        ));
    }
    if let Some(deadline) = pending.deadline_at {
        if Utc::now() > deadline {
            return Err(DriverError::ApprovalRejected(
                "Codex approval request has expired".into(),
            ));
        }
    }
    let matched_choice = if let Some(cid) = choice_id {
        let found = pending
            .offered_choices
            .iter()
            .find(|o| o.choice_id == cid)
            .ok_or_else(|| {
                DriverError::InvalidApprovalChoice(format!(
                    "choice_id `{cid}` was not offered for this Codex approval request"
                ))
            })?;
        // P0.4: Reject contradictory `(choice_id, choice)` pairs (e.g. allow ID + RejectOnce).
        if found.normalized_choice != choice {
            return Err(DriverError::InvalidApprovalChoice(format!(
                "choice_id `{cid}` maps to {:?}, contradicting requested {:?}",
                found.normalized_choice, choice
            )));
        }
        found
    } else {
        pending
            .offered_choices
            .iter()
            .find(|o| o.normalized_choice == choice)
            .ok_or_else(|| {
                DriverError::InvalidApprovalChoice(format!(
                    "requested choice {:?} was not offered by this Codex approval",
                    choice
                ))
            })?
    };

    let val = match pending.kind {
        CodexApprovalKind::Permissions => {
            let granted = match matched_choice.normalized_choice {
                ApprovalChoice::AllowOnce | ApprovalChoice::AllowAlways => {
                    pending.requested_permissions.clone()
                }
                _ => json!({}),
            };
            let scope = match matched_choice.normalized_choice {
                ApprovalChoice::AllowAlways => "session",
                _ => "turn",
            };
            json!({ "permissions": granted, "scope": scope })
        }
        CodexApprovalKind::McpElicitation => match matched_choice.normalized_choice {
            ApprovalChoice::AllowOnce => json!({ "action": "accept" }),
            // Offered only when Codex's MCP tool approval listed `session` in `_meta.persist`;
            // Codex then skips the prompt for this tool for the rest of the session.
            ApprovalChoice::AllowAlways => json!({
                "action": "accept",
                "_meta": { MCP_APPROVAL_PERSIST_KEY: MCP_APPROVAL_PERSIST_SESSION },
            }),
            ApprovalChoice::Cancel => json!({ "action": "cancel" }),
            ApprovalChoice::RejectOnce | ApprovalChoice::RejectAlways => {
                json!({ "action": "decline" })
            }
        },
        CodexApprovalKind::CommandExecution | CodexApprovalKind::FileChange => {
            json!({ "decision": matched_choice.choice_id })
        }
        CodexApprovalKind::UserInput => unreachable!(),
    };
    Ok(val)
}

/// Validates expiry, question IDs, cardinality, and offered option membership on a live
/// `ToolRequestUserInput` request (`P0.4`, `P2.3`).
pub fn build_validated_codex_user_input_response(
    pending: &PendingCodexRequest,
    answers: BTreeMap<String, Vec<String>>,
) -> DriverResult<Value> {
    if pending.kind == CodexApprovalKind::McpElicitation && !pending.elicitation_fields.is_empty() {
        if let Some(deadline) = pending.deadline_at {
            if Utc::now() > deadline {
                return Err(DriverError::ApprovalRejected(
                    "Codex elicitation request has expired".into(),
                ));
            }
        }
        let content = crate::elicitation::elicitation_content(&pending.elicitation_fields, &answers)?;
        return Ok(json!({ "action": "accept", "content": content }));
    }
    if pending.kind != CodexApprovalKind::UserInput {
        return Err(DriverError::InvalidApprovalChoice(
            "cannot resolve a tool approval via SubmitUserInput".into(),
        ));
    }
    if let Some(deadline) = pending.deadline_at {
        if Utc::now() > deadline {
            return Err(DriverError::ApprovalRejected(
                "Codex user-input request has expired".into(),
            ));
        }
    }
    for (qid, vals) in &answers {
        let q = pending
            .questions
            .iter()
            .find(|q| &q.question_id == qid)
            .ok_or_else(|| {
                DriverError::InvalidApprovalChoice(format!(
                    "answer references unknown Codex question_id `{qid}`"
                ))
            })?;
        if !q.multi_select && vals.len() > 1 {
            return Err(DriverError::InvalidApprovalChoice(format!(
                "single-select Codex question `{qid}` received {} answers",
                vals.len()
            )));
        }
        if !q.allow_freeform && !q.options.is_empty() {
            for ans in vals {
                let valid = q.options.iter().any(|o| &o.id == ans || &o.label == ans);
                if !valid {
                    return Err(DriverError::InvalidApprovalChoice(format!(
                        "answer for closed-option Codex question `{qid}` was not among offered options"
                    )));
                }
            }
        }
    }
    let mapped = answers
        .into_iter()
        .map(|(k, v)| (k, ToolRequestUserInputAnswer { answers: v }))
        .collect();
    serde_json::to_value(ToolRequestUserInputResponse { answers: mapped })
        .map_err(|err| DriverError::InvalidApprovalChoice(err.to_string()))
}

/// Normalizes a Codex `ServerRequest` or `ServerNotification` into `(is_control, FencedDriverEvent)`.
pub fn normalize_codex_frame(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    frame: &CodexInboundFrame,
) -> Vec<(bool, FencedDriverEvent)> {
    let Some(method) = frame.method.as_deref() else {
        return Vec::new();
    };
    let params = frame.params.as_ref().unwrap_or(&Value::Null);
    let emitted_at = frame
        .emitted_at_ms
        .and_then(|ms| Utc.timestamp_millis_opt(ms).single())
        .unwrap_or_else(Utc::now);

    if let Some(req_id) = &frame.id {
        let native_id = NativeRequestId::from(req_id);
        return normalize_server_request(
            fence,
            state,
            method,
            native_id,
            params,
            &frame.schema_property_order,
            emitted_at,
        );
    }
    normalize_notification(fence, state, method, params, emitted_at)
}

fn scope_for_thread(state: &CodexNormalizerState, thread_id: Option<&str>) -> ThreadScope {
    match (state.root_thread_id.as_deref(), thread_id) {
        (Some(root), Some(tid)) if tid != root => ThreadScope::Child {
            child_id: tid.to_string(),
            native_thread_id: Some(tid.to_string()),
        },
        _ => ThreadScope::Lead,
    }
}

fn standard_codex_choices() -> Vec<OfferedApprovalChoice> {
    vec![
        OfferedApprovalChoice {
            choice_id: "accept".to_string(),
            normalized_choice: ApprovalChoice::AllowOnce,
            label: "Allow once".to_string(),
        },
        OfferedApprovalChoice {
            choice_id: "acceptForSession".to_string(),
            normalized_choice: ApprovalChoice::AllowAlways,
            label: "Allow for session".to_string(),
        },
        OfferedApprovalChoice {
            choice_id: "decline".to_string(),
            normalized_choice: ApprovalChoice::RejectOnce,
            label: "Decline".to_string(),
        },
        OfferedApprovalChoice {
            choice_id: "cancel".to_string(),
            normalized_choice: ApprovalChoice::Cancel,
            label: "Cancel turn".to_string(),
        },
    ]
}

/// `_meta` keys Codex sets on the elicitation it sends to approve an MCP tool call (including the
/// bundled `node_repl` browser and computer use tools), and reads back from the response.
const MCP_APPROVAL_KIND_KEY: &str = "codex_approval_kind";
const MCP_APPROVAL_KIND_TOOL_CALL: &str = "mcp_tool_call";
const MCP_APPROVAL_PERSIST_KEY: &str = "persist";
const MCP_APPROVAL_PERSIST_SESSION: &str = "session";

/// What an MCP elicitation's `_meta` says about a Codex tool approval.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CodexMcpToolApproval {
    /// `codex_approval_kind` is `mcp_tool_call`.
    pub is_tool_call: bool,
    /// `persist` lists `session`, so the reply may ask Codex to remember the approval.
    pub session_persist: bool,
    pub tool: Option<String>,
    pub connector: Option<String>,
    /// The tool's arguments, already redacted.
    pub params: Option<Value>,
}

impl CodexMcpToolApproval {
    pub fn from_meta(meta: Option<&Value>) -> Self {
        let Some(meta) = meta.filter(|meta| meta.is_object()) else {
            return Self::default();
        };
        let is_tool_call = meta.get(MCP_APPROVAL_KIND_KEY).and_then(Value::as_str)
            == Some(MCP_APPROVAL_KIND_TOOL_CALL);
        // `persist` is one option (`"session"`) or a list of them (`["session", "always"]`).
        // `always` saves the approval to the user's config, a standing grant this app never sends.
        let session_persist = is_tool_call
            && match meta.get(MCP_APPROVAL_PERSIST_KEY) {
                Some(Value::String(option)) => option == MCP_APPROVAL_PERSIST_SESSION,
                Some(Value::Array(options)) => options
                    .iter()
                    .any(|option| option.as_str() == Some(MCP_APPROVAL_PERSIST_SESSION)),
                _ => false,
            };
        let text = |key: &str| {
            meta.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| crate::edit_report::bounded(&redact_sensitive_text(value), 160))
        };
        Self {
            is_tool_call,
            session_persist,
            tool: text("tool_title").or_else(|| text("tool_name")),
            connector: text("connector_name"),
            params: is_tool_call
                .then(|| meta.get("tool_params"))
                .flatten()
                .filter(|params| !params.is_null())
                .map(redact_tool_value),
        }
    }
}

/// Choices for an MCP elicitation answered with accept / decline / cancel. "Allow for this
/// session" appears only when Codex offered to remember the approval for the session.
fn codex_elicitation_choices(session_persist: bool) -> Vec<OfferedApprovalChoice> {
    let mut choices = standard_codex_choices();
    if !session_persist {
        choices.retain(|choice| choice.normalized_choice != ApprovalChoice::AllowAlways);
    }
    choices
}

fn normalize_server_request(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    method: &str,
    native_id: NativeRequestId,
    params: &Value,
    property_order: &[String],
    emitted_at: DateTime<Utc>,
) -> Vec<(bool, FencedDriverEvent)> {
    // Reject duplicate native request IDs so an active approval can NEVER be overwritten (`P0.4`).
    if state.pending_server_requests.contains_key(&native_id) {
        tracing::warn!(request_id = ?native_id, "ignoring duplicate Codex server request ID");
        return Vec::new();
    }

    match method {
        "item/commandExecution/requestApproval" => {
            let Ok(parsed) =
                serde_json::from_value::<CommandExecutionApprovalParams>(params.clone())
            else {
                return Vec::new();
            };
            let thread_scope = scope_for_thread(state, Some(&parsed.thread_id));
            let child_id = match &thread_scope {
                ThreadScope::Child { child_id, .. } => Some(child_id.clone()),
                ThreadScope::Lead => None,
            };
            let command_text = parsed
                .command
                .clone()
                .or_else(|| state.item_summaries.get(&parsed.item_id).cloned())
                .unwrap_or_else(|| "(command)".to_string());
            let risk_class = if parsed.network_approval_context.is_some()
                || command_text.contains("rm -rf")
                || command_text.contains("git push")
            {
                ApprovalRiskClass::High
            } else {
                ApprovalRiskClass::Medium
            };
            let choices = codex_command_choices(&parsed);
            let default_deadline = vendor_deadline(params, emitted_at);
            if !state.try_register_pending_request(
                native_id.clone(),
                PendingCodexRequest {
                    kind: CodexApprovalKind::CommandExecution,
                    thread_id: parsed.thread_id.clone(),
                    turn_id: Some(parsed.turn_id.clone()),
                    offered_choices: choices.clone(),
                    questions: Vec::new(),
                    deadline_at: default_deadline,
                    requested_permissions: Value::Null,
                    elicitation_fields: Vec::new(),
                    revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    claimed: false,
                },
            ) {
                return Vec::new();
            }
            vec![(
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::ApprovalRequested {
                        payload: ApprovalRequestPayload {
                            plan: None,
                            native_request_id: native_id,
                            child_id,
                            thread_id: Some(parsed.thread_id),
                            turn_id: Some(parsed.turn_id),
                            item_id: Some(parsed.item_id),
                            title: parsed
                                .reason
                                .map(|r| redact_sensitive_text(&r))
                                .unwrap_or_else(|| "Approve command execution".to_string()),
                            canonical_payload: redact_sensitive_text(&command_text),
                            cwd: parsed.cwd,
                            risk_class,
                            offered_choices: choices,
                            expires_at: default_deadline,
                        },
                    },
                },
            )]
        }
        "item/fileChange/requestApproval" => {
            let Ok(parsed) = serde_json::from_value::<FileChangeApprovalParams>(params.clone())
            else {
                return Vec::new();
            };
            let thread_scope = scope_for_thread(state, Some(&parsed.thread_id));
            let child_id = match &thread_scope {
                ThreadScope::Child { child_id, .. } => Some(child_id.clone()),
                ThreadScope::Lead => None,
            };
            let canonical_payload = redact_sensitive_text(
                &state
                    .item_summaries
                    .get(&parsed.item_id)
                    .cloned()
                    .or_else(|| parsed.grant_root.clone())
                    .unwrap_or_else(|| format!("fileChange item {}", parsed.item_id)),
            );
            let choices = standard_codex_choices();
            let default_deadline = vendor_deadline(params, emitted_at);
            if !state.try_register_pending_request(
                native_id.clone(),
                PendingCodexRequest {
                    kind: CodexApprovalKind::FileChange,
                    thread_id: parsed.thread_id.clone(),
                    turn_id: Some(parsed.turn_id.clone()),
                    offered_choices: choices.clone(),
                    questions: Vec::new(),
                    deadline_at: default_deadline,
                    requested_permissions: Value::Null,
                    elicitation_fields: Vec::new(),
                    revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    claimed: false,
                },
            ) {
                return Vec::new();
            }
            vec![(
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::ApprovalRequested {
                        payload: ApprovalRequestPayload {
                            plan: None,
                            native_request_id: native_id,
                            child_id,
                            thread_id: Some(parsed.thread_id),
                            turn_id: Some(parsed.turn_id),
                            item_id: Some(parsed.item_id),
                            title: parsed
                                .reason
                                .map(|r| redact_sensitive_text(&r))
                                .unwrap_or_else(|| "Approve file changes".to_string()),
                            canonical_payload,
                            cwd: parsed.grant_root,
                            risk_class: ApprovalRiskClass::Low,
                            offered_choices: choices,
                            expires_at: default_deadline,
                        },
                    },
                },
            )]
        }
        "item/permissions/requestApproval" => {
            let Ok(parsed) = serde_json::from_value::<PermissionsApprovalParams>(params.clone())
            else {
                return Vec::new();
            };
            let thread_scope = scope_for_thread(state, Some(&parsed.thread_id));
            let child_id = match &thread_scope {
                ThreadScope::Child { child_id, .. } => Some(child_id.clone()),
                ThreadScope::Lead => None,
            };
            let redacted_perms = redact_tool_value(&parsed.permissions);
            let canonical_payload = serde_json::to_string_pretty(&redacted_perms)
                .unwrap_or_else(|_| redacted_perms.to_string());
            let choices = standard_codex_choices();
            let default_deadline = vendor_deadline(params, emitted_at);
            if !state.try_register_pending_request(
                native_id.clone(),
                PendingCodexRequest {
                    kind: CodexApprovalKind::Permissions,
                    thread_id: parsed.thread_id.clone(),
                    turn_id: Some(parsed.turn_id.clone()),
                    offered_choices: choices.clone(),
                    questions: Vec::new(),
                    deadline_at: default_deadline,
                    requested_permissions: parsed.permissions,
                    elicitation_fields: Vec::new(),
                    revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    claimed: false,
                },
            ) {
                return Vec::new();
            }
            vec![(
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::ApprovalRequested {
                        payload: ApprovalRequestPayload {
                            plan: None,
                            native_request_id: native_id,
                            child_id,
                            thread_id: Some(parsed.thread_id),
                            turn_id: Some(parsed.turn_id),
                            item_id: Some(parsed.item_id),
                            title: parsed
                                .reason
                                .map(|r| redact_sensitive_text(&r))
                                .unwrap_or_else(|| "Approve additional permissions".to_string()),
                            canonical_payload,
                            cwd: parsed.cwd,
                            risk_class: ApprovalRiskClass::High,
                            offered_choices: choices,
                            expires_at: default_deadline,
                        },
                    },
                },
            )]
        }
        "item/tool/requestUserInput" => {
            let Ok(parsed) = serde_json::from_value::<ToolRequestUserInputParams>(params.clone())
            else {
                return Vec::new();
            };
            let thread_scope = scope_for_thread(state, Some(&parsed.thread_id));
            let child_id = match &thread_scope {
                ThreadScope::Child { child_id, .. } => Some(child_id.clone()),
                ThreadScope::Lead => None,
            };
            let questions: Vec<InteractiveQuestion> = parsed
                .questions
                .into_iter()
                .map(|q| InteractiveQuestion {
                    question_id: q.id,
                    prompt: if q.header.is_empty() {
                        q.question
                    } else {
                        format!("{}: {}", q.header, q.question)
                    },
                    options: q
                        .options
                        .unwrap_or_default()
                        .into_iter()
                        .map(|o| InteractiveQuestionOption {
                            id: o.label.clone(),
                            label: o.label,
                            description: if o.description.is_empty() {
                                None
                            } else {
                                Some(o.description)
                            },
                        })
                        .collect(),
                    multi_select: false,
                    allow_freeform: q.is_other,
                    is_secret: q.is_secret,
                    optional: false,
                    default_answers: Vec::new(),
                    rules: None,
                })
                .collect();
            let deadline_at = vendor_deadline_ms(parsed.auto_resolution_ms, emitted_at);
            if !state.try_register_pending_request(
                native_id.clone(),
                PendingCodexRequest {
                    kind: CodexApprovalKind::UserInput,
                    thread_id: parsed.thread_id.clone(),
                    turn_id: Some(parsed.turn_id.clone()),
                    offered_choices: Vec::new(),
                    questions: questions.clone(),
                    deadline_at,
                    requested_permissions: Value::Null,
                    elicitation_fields: Vec::new(),
                    revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    claimed: false,
                },
            ) {
                return Vec::new();
            }
            vec![(
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::UserInputRequested {
                        payload: UserInputRequestPayload {
                            native_request_id: native_id,
                            child_id,
                            thread_id: Some(parsed.thread_id),
                            turn_id: Some(parsed.turn_id),
                            title: "Codex requests user input".to_string(),
                            questions,
                            deadline_at,
                        },
                    },
                },
            )]
        }
        "mcpServer/elicitation/request" => {
            let thread_id = params
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let turn_id = params
                .get("turnId")
                .and_then(Value::as_str)
                .map(String::from);
            // The form's fields sit on the params, or under `request` in some builds.
            let request = params.get("request").filter(|v| v.is_object()).unwrap_or(params);
            let field = |name: &str| request.get(name).or_else(|| params.get(name));
            let message = redact_sensitive_text(
                field("message")
                    .and_then(Value::as_str)
                    .unwrap_or("MCP server elicitation"),
            );
            let server = field("serverName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|server| !server.is_empty())
                .map(|server| crate::edit_report::bounded(&redact_sensitive_text(server), 160));
            let is_url = field("mode").and_then(Value::as_str) == Some("url");
            let (questions, fields) = match field("requestedSchema") {
                Some(schema) if !is_url => {
                    crate::elicitation::elicitation_form(schema, property_order)
                }
                _ => (Vec::new(), Vec::new()),
            };
            let tool_approval = CodexMcpToolApproval::from_meta(field("_meta"));
            let thread_scope =
                scope_for_thread(state, (!thread_id.is_empty()).then_some(thread_id.as_str()));
            let choices = codex_elicitation_choices(tool_approval.session_persist && !is_url);
            let default_deadline = vendor_deadline(params, emitted_at);
            let is_form = !fields.is_empty();
            if !state.try_register_pending_request(
                native_id.clone(),
                PendingCodexRequest {
                    kind: CodexApprovalKind::McpElicitation,
                    thread_id: thread_id.clone(),
                    turn_id: turn_id.clone(),
                    offered_choices: choices.clone(),
                    questions: questions.clone(),
                    deadline_at: default_deadline,
                    requested_permissions: Value::Null,
                    elicitation_fields: fields,
                    revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    claimed: false,
                },
            ) {
                return Vec::new();
            }
            let event = if is_form {
                // A form: the user answers its fields, and the reply carries them.
                DriverEvent::UserInputRequested {
                    payload: UserInputRequestPayload {
                        native_request_id: native_id,
                        child_id: None,
                        thread_id: (!thread_id.is_empty()).then_some(thread_id),
                        turn_id,
                        title: crate::edit_report::bounded(
                            &match &server {
                                Some(server) => format!("{server}: {message}"),
                                None => message,
                            },
                            512,
                        ),
                        questions,
                        deadline_at: default_deadline,
                    },
                }
            } else {
                let url = field("url").and_then(Value::as_str).filter(|_| is_url);
                let canonical_payload = match (url, &tool_approval.params) {
                    (Some(url), _) => format!("{message}\n\n{}", redact_sensitive_text(url)),
                    (None, Some(params)) => {
                        let params = serde_json::to_string_pretty(params)
                            .unwrap_or_else(|_| params.to_string());
                        format!("{message}\n\n{}", crate::edit_report::bounded(&params, 16 * 1024))
                    }
                    (None, None) => message,
                };
                // Name the server and tool, so a browser or computer use step reads as such.
                let source = tool_approval.connector.as_ref().or(server.as_ref());
                let title = match (&tool_approval.tool, source) {
                    (Some(tool), Some(source)) if tool_approval.is_tool_call => {
                        format!("Approve {source} tool `{tool}`")
                    }
                    (Some(tool), None) if tool_approval.is_tool_call => {
                        format!("Approve MCP tool `{tool}`")
                    }
                    (_, Some(source)) => format!("MCP Server Elicitation ({source})"),
                    (_, None) => "MCP Server Elicitation".to_string(),
                };
                DriverEvent::ApprovalRequested {
                    payload: ApprovalRequestPayload {
                        plan: None,
                        native_request_id: native_id,
                        child_id: None,
                        thread_id: (!thread_id.is_empty()).then_some(thread_id),
                        turn_id,
                        item_id: None,
                        title,
                        canonical_payload,
                        cwd: None,
                        risk_class: ApprovalRiskClass::Medium,
                        offered_choices: choices,
                        expires_at: default_deadline,
                    },
                }
            };
            vec![(
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event,
                },
            )]
        }
        _ => {
            if state.unhandled_server_requests.len() < 32 {
                state.unhandled_server_requests.push(native_id);
            }
            Vec::new()
        }
    }
}

/// The JSON-RPC error answering a server request this driver doesn't handle.
pub fn codex_method_not_found_reply(id: &NativeRequestId) -> Value {
    let id = match id {
        NativeRequestId::Int { value } => json!(value),
        NativeRequestId::Str { value } => json!(value),
    };
    json!({ "id": id, "error": { "code": -32601, "message": "Method not found" } })
}

fn codex_turn_model_event(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    thread_id: Option<&str>,
    turn_id: &str,
    params: &Value,
    emitted_at: DateTime<Utc>,
) -> Option<FencedDriverEvent> {
    let thread_id = thread_id?;
    let reported = crate::health::model_field(
        params
            .get("turn")
            .and_then(|turn| turn.get("model"))
            .or_else(|| params.get("model")),
        160,
    );
    let actual_model = state.remember_turn_model(thread_id, turn_id, reported)?;
    Some(FencedDriverEvent {
        fence: fence.clone(),
        thread_scope: scope_for_thread(state, Some(thread_id)),
        origin: EventOrigin::LiveTurn,
        emitted_at,
        event: DriverEvent::TurnModelReported {
            turn_id: turn_id.to_owned(),
            actual_model,
        },
    })
}

fn normalize_notification(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    method: &str,
    params: &Value,
    emitted_at: DateTime<Utc>,
) -> Vec<(bool, FencedDriverEvent)> {
    let mut out = Vec::new();
    match method {
        "thread/started" => {
            if let Some(thread) = params.get("thread") {
                let parent_tid = codex_thread_parent_id(thread);
                if let Some(tid) = thread.get("id").and_then(Value::as_str) {
                    if state.is_known_lineage_thread(tid)
                        || parent_tid.is_some_and(|id| state.is_known_lineage_thread(id))
                    {
                        if let Some(model) = crate::health::model_field(
                            thread.get("model").or_else(|| params.get("model")),
                            160,
                        ) {
                            state.reported_thread_models.insert(tid.to_owned(), model);
                        }
                    }
                }
                if let (Some(tid), Some(parent_tid)) =
                    (thread.get("id").and_then(Value::as_str), parent_tid)
                {
                    // Authoritative lineage check: only admit children whose parent is our root
                    // or an already-verified descendant (`P1.6`).
                    if state.is_known_lineage_thread(parent_tid) {
                        let entry = state
                            .parent_to_children
                            .entry(parent_tid.to_string())
                            .or_default();
                        if !entry.iter().any(|c| c == tid) {
                            entry.push(tid.to_string());
                        }
                        if state.spawned_subagent_threads.contains(tid) {
                            return out;
                        }
                        if state.spawned_subagent_threads.len() < MAX_SETTLED_TURNS {
                            state.spawned_subagent_threads.insert(tid.to_string());
                        }
                        state.completed_subagent_threads.remove(tid);
                        let parent_child_id = if state.root_thread_id.as_deref() == Some(parent_tid)
                        {
                            None
                        } else {
                            Some(parent_tid.to_string())
                        };
                        let nickname = thread
                            .get("agentNickname")
                            .and_then(Value::as_str)
                            .unwrap_or("Codex Collab")
                            .to_string();
                        let role = thread
                            .get("agentRole")
                            .and_then(Value::as_str)
                            .unwrap_or("subagent")
                            .to_string();
                        let depth = thread
                            .get("depth")
                            .and_then(Value::as_u64)
                            .unwrap_or(1)
                            .min(u8::MAX as u64) as u8;
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Child {
                                    child_id: tid.to_string(),
                                    native_thread_id: Some(tid.to_string()),
                                },
                                origin: EventOrigin::LiveTurn,
                                emitted_at,
                                event: DriverEvent::Subagent {
                                    event: SubagentEvent::Spawned {
                                        child_id: tid.to_string(),
                                        parent_child_id,
                                        nickname,
                                        role_label: role,
                                        native_thread_id: Some(tid.to_string()),
                                        address_handle: ChildAddressHandle::CodexThread {
                                            thread_id: tid.to_string(),
                                        },
                                        interaction_tier:
                                            SubagentInteractionTier::DirectNativeThread,
                                        supported_actions: vec![
                                            SubagentAction::ApproveOrAnswer,
                                            SubagentAction::Cancel,
                                            SubagentAction::DirectChat,
                                            SubagentAction::DirectSteer,
                                        ],
                                        depth,
                                    },
                                },
                            },
                        ));
                    }
                }
            }
        }
        "turn/plan/updated"
        | "update_plan"
        | "codex/event/update_plan"
        | "codex/event/plan_update" => {
            let payload = params.get("msg").unwrap_or(params);
            let thread = params["threadId"]
                .as_str()
                .or(state.root_thread_id.as_deref());
            if let (Some(thread), Some(plan)) = (thread, payload["plan"].as_array()) {
                let turn_id = params["turnId"]
                    .as_str()
                    .or_else(|| payload["turn_id"].as_str())
                    .or_else(|| state.active_turn_by_thread.get(thread).map(String::as_str));
                if let Some(turn_id) = turn_id.filter(|_| state.is_known_lineage_thread(thread)) {
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: scope_for_thread(state, Some(thread)),
                            origin: EventOrigin::LiveTurn,
                            emitted_at,
                            event: DriverEvent::TaskListUpdated {
                                turn_id: turn_id.to_owned(),
                                source_label: "Codex plan".into(),
                                items: crate::protocol::task_list(plan, "step"),
                            },
                        },
                    ));
                }
            }
        }
        "turn/started" => {
            let thread_id = params.get("threadId").and_then(Value::as_str);
            let turn_id = params
                .get("turn")
                .and_then(|t| t.get("id"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if turn_id.is_empty() {
                return out;
            }
            let thread_key = thread_id.unwrap_or_default().to_string();
            // P1.5: A late `turn/started` MUST NEVER reactivate an already-settled turn!
            if state.settled_turns.contains(&(thread_key, turn_id.clone())) {
                return out;
            }
            if let Some(tid) = thread_id {
                // R13 P1 #4: Clear ONLY the matching queued native `turn_id` so a delayed
                // `turn/started` for older turn A NEVER erases queued turn B!
                if let Some(qset) = state.queued_turns_by_thread.get_mut(tid) {
                    qset.remove(&turn_id);
                    if qset.is_empty() {
                        state.queued_turns_by_thread.remove(tid);
                    }
                }
                state
                    .active_turn_by_thread
                    .insert(tid.to_string(), turn_id.clone());
            }
            if let Some(event) =
                codex_turn_model_event(fence, state, thread_id, &turn_id, params, emitted_at)
            {
                out.push((true, event));
            }
            let started_scope = scope_for_thread(state, thread_id);
            if let ThreadScope::Child { ref child_id, .. } = started_scope {
                state.mark_collab_child_running(child_id);
                if state.spawned_subagent_threads.contains(child_id)
                    && !state.completed_subagent_threads.contains(child_id)
                {
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: started_scope.clone(),
                            origin: EventOrigin::LiveTurn,
                            emitted_at,
                            event: DriverEvent::Subagent {
                                event: SubagentEvent::Updated {
                                    child_id: child_id.clone(),
                                    status_label: "Running".to_string(),
                                    active_tool: None,
                                    lifecycle_state: Some(
                                        acr_core::domain::SubagentLifecycleState::Running,
                                    ),
                                },
                            },
                        },
                    ));
                }
            }
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: started_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::TurnStarted { turn_id },
                },
            ));
        }
        "turn/completed" => {
            let thread_id = params.get("threadId").and_then(Value::as_str);
            let turn = params.get("turn").unwrap_or(&Value::Null);
            let turn_id = turn
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if turn_id.is_empty() {
                return out;
            }
            let thread_key = thread_id.unwrap_or_default().to_string();
            // Never map unknown terminal statuses to Completed (`P1.5`)!
            let status = turn.get("status").and_then(Value::as_str).unwrap_or("");
            let cached_error = state
                .last_turn_errors
                .remove(&(thread_key.clone(), turn_id.clone()));
            let outcome = match status {
                "completed" => TurnOutcome::Completed,
                "interrupted" => TurnOutcome::Interrupted,
                "cancelled" => TurnOutcome::Cancelled,
                "failed" => {
                    let msg = codex_error_message(turn.get("error"), turn)
                        .or(cached_error)
                        .unwrap_or_else(|| "Codex turn failed".to_string());
                    TurnOutcome::Failed { error_message: msg }
                }
                other => TurnOutcome::Failed {
                    error_message: format!("unrecognized Codex terminal status `{other}`"),
                },
            };
            // Exactly-once bounded terminal settlement per `(thread_id, turn_id)` preserving
            // the actual native `TurnOutcome` (`P1.2`, `P1.4`, `P1.5`).
            if !state.record_settled_turn(thread_key.clone(), turn_id.clone(), outcome.clone()) {
                return out;
            }
            if let Some(tid) = thread_id {
                if state.active_turn_by_thread.get(tid).map(String::as_str) == Some(&turn_id) {
                    state.active_turn_by_thread.remove(tid);
                }
                if let Some(qset) = state.queued_turns_by_thread.get_mut(tid) {
                    qset.remove(&turn_id);
                    if qset.is_empty() {
                        state.queued_turns_by_thread.remove(tid);
                    }
                }
                state.invalidate_approvals_for_turn(tid, &turn_id);
            }
            if let Some(event) =
                codex_turn_model_event(fence, state, thread_id, &turn_id, params, emitted_at)
            {
                out.push((true, event));
            }
            let already_streamed = state
                .streamed_agent_message_turns
                .remove(&(thread_key.clone(), turn_id.clone()));
            let is_summary_view = turn.get("itemsView").and_then(Value::as_str) == Some("summary");
            let terminal_scope = scope_for_thread(state, thread_id);
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: terminal_scope.clone(),
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::TurnTerminal { turn_id, outcome },
                },
            ));
            // Some app-server versions include items on the terminal turn (`itemsView: "summary"`
            // omits earlier `phase: "commentary"` messages!). Never emit a turn-wide `item_id: None`
            // snapshot when `agentMessage` items were already streamed or when `itemsView == "summary"`.
            if let Some(items) = turn.get("items").and_then(Value::as_array) {
                let terminal = out.last().expect("terminal was just emitted").1.clone();
                let turn_id_str = turn["id"].as_str().unwrap_or_default();
                if !already_streamed && !is_summary_view {
                    let parts = items.iter().filter_map(reply_item_text);
                    let (text, truncated) = collect_assistant_text(parts);
                    if !text.is_empty() {
                        if let ThreadScope::Child { child_id, .. } = &terminal.thread_scope {
                            if state.streamed_child_threads.len() < MAX_SETTLED_TURNS {
                                state.streamed_child_threads.insert(child_id.clone());
                            }
                        }
                        let snapshot = FencedDriverEvent {
                            event: DriverEvent::AssistantSnapshot {
                                turn_id: turn_id_str.to_owned(),
                                item_id: None,
                                text,
                                truncated,
                            },
                            ..terminal
                        };
                        out.insert(out.len() - 1, (true, snapshot));
                    }
                } else {
                    let mut emitted_per_item = 0usize;
                    for item in items {
                        let Some(content) = reply_item_text(item).filter(|t| !t.is_empty()) else {
                            continue;
                        };
                        let Some(id) = item["id"].as_str().filter(|id| !id.is_empty()) else {
                            continue;
                        };
                        let (text, truncated) = collect_assistant_text(std::iter::once(content));
                        if !text.is_empty() {
                            if let ThreadScope::Child { child_id, .. } = &terminal.thread_scope {
                                if state.streamed_child_threads.len() < MAX_SETTLED_TURNS {
                                    state.streamed_child_threads.insert(child_id.clone());
                                }
                            }
                            let snapshot = FencedDriverEvent {
                                event: DriverEvent::AssistantSnapshot {
                                    turn_id: turn_id_str.to_owned(),
                                    item_id: Some(id.to_owned()),
                                    text,
                                    truncated,
                                },
                                ..terminal.clone()
                            };
                            out.insert(out.len() - 1, (true, snapshot));
                            emitted_per_item += 1;
                        }
                    }
                    if emitted_per_item == 0 && !already_streamed {
                        let parts = items.iter().filter_map(reply_item_text);
                        let (text, truncated) = collect_assistant_text(parts);
                        if !text.is_empty() {
                            let snapshot = FencedDriverEvent {
                                event: DriverEvent::AssistantSnapshot {
                                    turn_id: turn_id_str.to_owned(),
                                    item_id: None,
                                    text,
                                    truncated,
                                },
                                ..terminal
                            };
                            out.insert(out.len() - 1, (true, snapshot));
                        }
                    }
                }
            }
            if let ThreadScope::Child { ref child_id, .. } = terminal_scope {
                let child_id = child_id.clone();
                if state.spawned_subagent_threads.contains(&child_id)
                    && !state.completed_subagent_threads.contains(&child_id)
                {
                    let evicted = state.mark_collab_child_idle(&child_id);
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: terminal_scope,
                            origin: EventOrigin::LiveTurn,
                            emitted_at,
                            event: DriverEvent::Subagent {
                                event: SubagentEvent::Updated {
                                    child_id,
                                    status_label: "Idle".to_string(),
                                    active_tool: None,
                                    lifecycle_state: Some(
                                        acr_core::domain::SubagentLifecycleState::Idle,
                                    ),
                                },
                            },
                        },
                    ));
                    for evicted_id in evicted {
                        emit_pruned_subagent_completions(
                            fence,
                            state,
                            &evicted_id,
                            Some("Retired oldest idle subagent".to_owned()),
                            emitted_at,
                            &mut out,
                        );
                    }
                }
            }
        }
        "item/agentMessage/delta" => {
            let thread_id = params.get("threadId").and_then(Value::as_str);
            let turn_id = params
                .get("turnId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let delta = params
                .get("delta")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let thread_scope = scope_for_thread(state, thread_id);
            let child_id = match &thread_scope {
                ThreadScope::Child { child_id, .. } => Some(child_id.clone()),
                ThreadScope::Lead => None,
            };
            if !delta.is_empty() {
                if state.streamed_agent_message_turns.len() < MAX_SETTLED_TURNS {
                    state
                        .streamed_agent_message_turns
                        .insert((thread_id.unwrap_or_default().to_string(), turn_id.clone()));
                }
                if let Some(ref cid) = child_id {
                    if state.streamed_child_threads.len() < MAX_SETTLED_TURNS {
                        state.streamed_child_threads.insert(cid.clone());
                    }
                }
                out.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope,
                        origin: EventOrigin::LiveTurn,
                        emitted_at,
                        event: DriverEvent::AssistantDelta {
                            turn_id,
                            child_id,
                            item_id: params
                                .get("itemId")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                            text_delta: delta,
                        },
                    },
                ));
            }
        }
        "item/reasoning/summaryTextDelta"
        | "item/reasoning/textDelta"
        | "item/reasoning/summaryPartAdded" => {
            let thread_scope = scope_for_thread(state, params["threadId"].as_str());
            let child_id = match &thread_scope {
                ThreadScope::Child { child_id, .. } => Some(child_id.clone()),
                ThreadScope::Lead => None,
            };
            // A new summary part starts a new paragraph of the same reasoning item.
            let text = if method == "item/reasoning/summaryPartAdded" {
                if params["summaryIndex"].as_u64().unwrap_or_default() > 0 {
                    "\n\n"
                } else {
                    ""
                }
            } else {
                params["delta"].as_str().unwrap_or_default()
            };
            if !text.is_empty() {
                out.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope,
                        origin: EventOrigin::LiveTurn,
                        emitted_at,
                        event: DriverEvent::Thinking {
                            turn_id: params["turnId"].as_str().unwrap_or_default().to_owned(),
                            child_id,
                            item_id: params["itemId"].as_str().map(str::to_owned),
                            text: text.to_owned(),
                            snapshot: false,
                        },
                    },
                ));
            }
        }
        "thread/compacted" => {
            if let Some(turn_id) = params["turnId"].as_str() {
                out.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: scope_for_thread(state, params["threadId"].as_str()),
                        origin: EventOrigin::LiveTurn,
                        emitted_at,
                        event: DriverEvent::TurnActivity {
                            turn_id: turn_id.to_owned(),
                            activity: TurnActivity::Compacted,
                        },
                    },
                ));
            }
        }
        "item/started" => {
            normalize_item_started(fence, state, params, emitted_at, &mut out);
        }
        "item/autoApprovalReview/completed" => {
            if let (Some(thread), Some(turn), Some(id), Some(choice)) = (
                params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .filter(|thread| state.is_known_lineage_thread(thread)),
                crate::health::model_field(params.get("turnId"), 256),
                crate::health::model_field(params.get("reviewId"), 256),
                match params.pointer("/review/status").and_then(Value::as_str) {
                    Some("approved") => Some(ApprovalChoice::AllowOnce),
                    Some("denied") => Some(ApprovalChoice::RejectOnce),
                    _ => None,
                },
            ) {
                if params.get("decisionSource").and_then(Value::as_str) == Some("agent") {
                    let risk = match params.pointer("/review/riskLevel").and_then(Value::as_str) {
                        Some("low") => ApprovalRiskClass::Low,
                        Some("high" | "critical") => ApprovalRiskClass::High,
                        _ => ApprovalRiskClass::Medium,
                    };
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: scope_for_thread(state, Some(thread)),
                            origin: EventOrigin::LiveTurn,
                            emitted_at,
                            event: DriverEvent::CliReviewDecided {
                                review: acr_core::runtime::CliReviewDecision {
                                    review_id: id,
                                    turn_id: turn,
                                    title: "Codex approval review".into(),
                                    choice,
                                    risk,
                                },
                            },
                        },
                    ));
                }
            }
        }
        "item/completed" => {
            normalize_item_completed(fence, state, params, emitted_at, &mut out);
            let item = &params["item"];
            if let (Some(thread), Some(turn)) = (
                params["threadId"]
                    .as_str()
                    .filter(|id| state.is_known_lineage_thread(id)),
                params["turnId"].as_str(),
            ) {
                let event = |event| {
                    (
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: scope_for_thread(state, Some(thread)),
                            origin: EventOrigin::LiveTurn,
                            emitted_at,
                            event,
                        },
                    )
                };
                match item["type"].as_str() {
                    Some("plan") => {
                        if let Some(text) = item["text"].as_str() {
                            out.push(event(DriverEvent::PlanUpdated {
                                turn_id: turn.into(),
                                text: crate::edit_report::bounded(text, 64 * 1024),
                            }));
                        }
                    }
                    Some("fileChange") if item["status"] == "completed" => {
                        for change in item["changes"].as_array().into_iter().flatten().take(500) {
                            if let (Some(path), Some(diff)) =
                                (change["path"].as_str(), change["diff"].as_str())
                            {
                                let kind = match change["kind"]["type"].as_str() {
                                    Some("add") => Some(acr_core::review::FileChangeKind::Added),
                                    Some("delete") => {
                                        Some(acr_core::review::FileChangeKind::Deleted)
                                    }
                                    _ => None,
                                };
                                let move_path = change["kind"]["move_path"]
                                    .as_str()
                                    .or_else(|| change["kind"]["movePath"].as_str());
                                out.push(event(DriverEvent::FileEdited {
                                    turn_id: turn.into(),
                                    path: move_path.unwrap_or(path).into(),
                                    before: None,
                                    after: None,
                                    patch: Some(crate::edit_report::bounded(
                                        diff,
                                        acr_core::review::FILE_DIFF_LIMIT + 1,
                                    )),
                                    whole_file: false,
                                    change_kind: move_path
                                        .map(|_| acr_core::review::FileChangeKind::Renamed)
                                        .or(kind),
                                    old_path: move_path.map(|_| path.into()),
                                }));
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        "turn/diff/updated" => {
            let thread_id = params.get("threadId").and_then(Value::as_str);
            let turn_id = params
                .get("turnId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let diff = params
                .get("diff")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            out.push((
                false,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: scope_for_thread(state, thread_id),
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::DiffUpdated {
                        turn_id,
                        unified_diff: diff,
                    },
                },
            ));
        }
        "serverRequest/resolved" => {
            if let Some(raw_id) = params.get("requestId") {
                if let Ok(cid) = serde_json::from_value::<CodexRequestId>(raw_id.clone()) {
                    let native_id = NativeRequestId::from(&cid);
                    state.pending_server_requests.remove(&native_id);
                    let thread_id = params.get("threadId").and_then(Value::as_str);
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: scope_for_thread(state, thread_id),
                            origin: EventOrigin::LiveTurn,
                            emitted_at,
                            event: DriverEvent::ApprovalResolvedExternally {
                                native_request_id: native_id,
                            },
                        },
                    ));
                }
            }
        }
        "account/rateLimits/updated" => {
            if let Ok(envelope) = serde_json::from_value::<CodexRateLimitsEnvelope>(params.clone())
            {
                let account_id_owned = state.account_id.clone();
                let model = state
                    .root_thread_id
                    .as_deref()
                    .and_then(|id| state.reported_thread_models.get(id))
                    .cloned();
                for ev in quota_events_from_codex_stateful_for_model(
                    fence,
                    account_id_owned.as_deref(),
                    &envelope,
                    emitted_at,
                    &mut state.bucket_exhausted,
                    model.as_deref(),
                ) {
                    out.push((true, ev));
                }
            }
        }
        "thread/tokenUsage/updated" => {
            let thread_id = params.get("threadId").and_then(Value::as_str);
            let turn_id = params
                .get("turnId")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let usage = params.get("tokenUsage").unwrap_or(params);
            let actual_model =
                crate::health::model_field(usage.get("model").or_else(|| params.get("model")), 160)
                    .or_else(|| thread_id.and_then(|id| state.turn_model(id, &turn_id)));
            let is_cumulative = usage.get("total").is_some();
            let block = usage
                .get("total")
                .or_else(|| usage.get("last"))
                .unwrap_or(usage);
            let gross_input_tokens = block
                .get("inputTokens")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            let output_tokens = block
                .get("outputTokens")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            let cached = block
                .get("cachedInputTokens")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            // Codex counts cached tokens inside `inputTokens` (its own `non_cached_input()` is
            // `input - cached`); the ledger keeps fresh input and cache reads disjoint.
            let input_tokens = gross_input_tokens.saturating_sub(cached).max(0);
            let context_window = usage
                .get("modelContextWindow")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            let total_tokens = usage
                .get("total")
                .and_then(|t| t.get("totalTokens"))
                .and_then(Value::as_i64)
                .unwrap_or_else(|| gross_input_tokens.saturating_add(output_tokens))
                .max(0);
            // P2: Context fill reflects current turn context strictly from `last` when `last`
            // is present (never falling back to lifetime `total.totalTokens` on partial `last`).
            let context_tokens_used = match usage.get("last").and_then(Value::as_object) {
                Some(last_obj) => last_obj
                    .get("totalTokens")
                    .and_then(Value::as_i64)
                    .unwrap_or_else(|| {
                        let inp = last_obj
                            .get("inputTokens")
                            .and_then(Value::as_i64)
                            .unwrap_or(0)
                            .max(0);
                        let outp = last_obj
                            .get("outputTokens")
                            .and_then(Value::as_i64)
                            .unwrap_or(0)
                            .max(0);
                        // `inputTokens` already includes cached input.
                        inp.saturating_add(outp)
                    }),
                None => total_tokens,
            }
            .max(0);
            state.usage_frame_seq = state.usage_frame_seq.saturating_add(1);
            let seq = state.usage_frame_seq;
            let thread_scope = scope_for_thread(state, thread_id);
            let child_id = match &thread_scope {
                ThreadScope::Child { child_id, .. } => Some(child_id.clone()),
                ThreadScope::Lead => None,
            };
            let child_key = child_id.clone().unwrap_or_default();
            let durable_thread = thread_id
                .or(fence.harness_session_id.as_deref())
                .unwrap_or("lead");
            let (sample_id, source_frame_id) = if is_cumulative {
                (
                    format!(
                        "codex-usage-{durable_thread}-{turn_id}-g{}-seq-{seq}",
                        fence.conn_gen
                    ),
                    // Durable provider thread watermark key independent of `conn_gen` so resuming
                    // on a new connection uses the persisted watermark as baseline (R3 P1 #1).
                    // The `-net-cum` key counts input without cached input; the ledger seeds it
                    // from the older gross `-cum` key on first use.
                    format!(
                        "codex-thread-{durable_thread}{}",
                        acr_core::ledgers::CODEX_NET_WATERMARK_SUFFIX
                    ),
                )
            } else {
                (
                    format!("codex-usage-g{}-{turn_id}-seq-{seq}", fence.conn_gen),
                    format!("codex-tu-g{}-{turn_id}-seq-{seq}", fence.conn_gen),
                )
            };
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: thread_scope.clone(),
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::UsageReported {
                        sample: UsageSample {
                            id: sample_id,
                            seat_id: fence.seat_id.clone(),
                            harness: HarnessKind::Codex,
                            model_slug: state.model_slug.clone(),
                            actual_model,
                            harness_turn_id: turn_id,
                            child_id,
                            child_key,
                            source_frame_id,
                            accounting_mode: if is_cumulative {
                                UsageAccountingMode::CumulativeWatermark
                            } else {
                                UsageAccountingMode::Delta
                            },
                            input_tokens,
                            output_tokens,
                            cache_read_tokens: cached,
                            cache_write_tokens: 0,
                            estimated_cost_usd: None,
                            cost_source: UsageCostSource::None,
                            is_cumulative,
                            observed_at: emitted_at,
                        },
                    },
                },
            ));
            if context_window > 0 {
                let fill_ratio =
                    (context_tokens_used as f64 / context_window as f64).clamp(0.0, 1.0);
                // Key context metrics by reporting thread so child updates never overwrite lead row (P2).
                let context_session_id = match &thread_scope {
                    ThreadScope::Child { child_id, .. } => format!(
                        "{}::child::{}",
                        fence.harness_session_id.as_deref().unwrap_or("lead"),
                        thread_id.unwrap_or(child_id.as_str())
                    ),
                    ThreadScope::Lead => thread_id
                        .map(str::to_string)
                        .or_else(|| fence.harness_session_id.clone())
                        .unwrap_or_default(),
                };
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope,
                        origin: EventOrigin::LiveTurn,
                        emitted_at,
                        event: DriverEvent::ContextMetricsUpdated {
                            metrics: SessionContextMetrics {
                                seat_id: fence.seat_id.clone(),
                                harness_session_id: context_session_id,
                                daemon_epoch: fence.daemon_epoch,
                                conn_gen: fence.conn_gen,
                                context_tokens_used,
                                context_window_limit: context_window,
                                fill_ratio,
                                updated_at: emitted_at,
                            },
                        },
                    },
                ));
            }
        }
        "error" => {
            if codex_auth_error(params.get("error")) {
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at,
                        event: DriverEvent::AuthStateChanged {
                            provider: "openai".into(),
                            account_id: format!("codex-seat-{}", fence.seat_id),
                            auth_state: acr_core::runtime::AuthState::Expired {
                                reason: Some("HARNESS_SIGNED_OUT".into()),
                            },
                        },
                    },
                ));
            }
            let msg = codex_error_message(params.get("error"), params)
                .unwrap_or_else(|| "Codex protocol error".to_string());
            let will_retry = params
                .get("willRetry")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let thread_id = params
                .get("threadId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or(state.root_thread_id.as_deref());
            let turn_id = params
                .get("turnId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    thread_id
                        .and_then(|tid| state.active_turn_by_thread.get(tid).map(String::as_str))
                });
            if will_retry {
                if let Some(turn_id) = turn_id {
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: scope_for_thread(state, thread_id),
                            origin: EventOrigin::LiveTurn,
                            emitted_at,
                            event: DriverEvent::TurnActivity {
                                turn_id: turn_id.to_owned(),
                                activity: TurnActivity::Retrying {
                                    attempt: params
                                        .get("attempt")
                                        .and_then(Value::as_u64)
                                        .unwrap_or(0)
                                        as u32,
                                    max_attempts: params
                                        .get("maxAttempts")
                                        .and_then(Value::as_u64)
                                        .unwrap_or(0)
                                        as u32,
                                },
                            },
                        },
                    ));
                }
            } else if let Some(turn_id) = turn_id {
                // Codex app-server v2 sends a turn-scoped `error` notification immediately before
                // `turn/completed` (`status: "failed"`). Do NOT emit `TransportFaulted` here, or
                // the runtime manager aborts the loop as `Indeterminate` before `turn/completed`
                // arrives and swallows the actual error message.
                let key = (thread_id.unwrap_or_default().to_owned(), turn_id.to_owned());
                if state.last_turn_errors.len() < 32 || state.last_turn_errors.contains_key(&key) {
                    state.last_turn_errors.insert(key, msg);
                }
            } else {
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at,
                        event: DriverEvent::TransportFaulted {
                            reason: msg,
                            recoverable: false,
                        },
                    },
                ));
            }
        }
        _ => {}
    }
    out
}

fn redact_tool_value(val: &Value) -> Value {
    match val {
        Value::Object(map) => Value::Object(redact_json_map(map)),
        Value::Array(items) => Value::Array(items.iter().map(redact_tool_value).collect()),
        Value::String(s) => Value::String(redact_sensitive_text(s)),
        other => other.clone(),
    }
}

fn codex_thread_parent_id(thread: &Value) -> Option<&str> {
    thread
        .get("parentThreadId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            thread
                .pointer("/source/subagent/thread_spawn/parent_thread_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            thread
                .pointer("/source/subagent/threadSpawn/parentThreadId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
}

fn codex_subagent_nickname_from_path(agent_path: &str) -> Option<String> {
    let seg = agent_path
        .split('/')
        .map(str::trim)
        .rfind(|seg| !seg.is_empty())?;
    let cleaned = redact_sensitive_text(seg);
    let trimmed = cleaned.trim();
    (!trimmed.is_empty()).then(|| trimmed.chars().take(120).collect())
}

fn normalize_codex_subagent_activity(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    item: &Value,
    parent_thread_id: Option<&str>,
    emitted_at: DateTime<Utc>,
    out: &mut Vec<(bool, FencedDriverEvent)>,
) {
    let kind = item.get("kind").and_then(Value::as_str).unwrap_or_default();
    let Some(agent_thread_id) = item
        .get("agentThreadId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return;
    };

    match kind {
        // `interacted` (a follow-up message) wakes a known child, or re-registers one that an
        // earlier `interrupted`/close retired, since the native agent stays addressable.
        "interacted"
            if state.spawned_subagent_threads.contains(agent_thread_id)
                && !state.completed_subagent_threads.contains(agent_thread_id) =>
        {
            state.mark_collab_child_running(agent_thread_id);
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Child {
                        child_id: agent_thread_id.to_string(),
                        native_thread_id: Some(agent_thread_id.to_string()),
                    },
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::Subagent {
                        event: SubagentEvent::Updated {
                            child_id: agent_thread_id.to_string(),
                            status_label: "Running".to_string(),
                            active_tool: None,
                            lifecycle_state: Some(
                                acr_core::domain::SubagentLifecycleState::Running,
                            ),
                        },
                    },
                },
            ));
        }
        "started" | "interacted" => {
            let Some(parent_tid) = parent_thread_id.or(state.root_thread_id.as_deref()) else {
                return;
            };
            if !state.is_known_lineage_thread(parent_tid) {
                return;
            }
            let entry = state
                .parent_to_children
                .entry(parent_tid.to_string())
                .or_default();
            if !entry.iter().any(|c| c == agent_thread_id) {
                entry.push(agent_thread_id.to_string());
            }
            let model = crate::health::model_field(item.get("model"), 160);
            if let Some(m) = &model {
                state
                    .reported_thread_models
                    .insert(agent_thread_id.to_owned(), m.clone());
            }
            if state.spawned_subagent_threads.contains(agent_thread_id) {
                return;
            }
            if state.spawned_subagent_threads.len() < MAX_SETTLED_TURNS {
                state
                    .spawned_subagent_threads
                    .insert(agent_thread_id.to_owned());
            }
            state.completed_subagent_threads.remove(agent_thread_id);

            let agent_path = item.get("agentPath").and_then(Value::as_str);
            let nickname = agent_path
                .and_then(codex_subagent_nickname_from_path)
                .or_else(|| {
                    item.get("agentNickname")
                        .and_then(Value::as_str)
                        .map(redact_sensitive_text)
                        .filter(|s| !s.trim().is_empty())
                })
                .unwrap_or_else(|| "Codex Subagent".to_string());

            let effort = crate::health::model_field(item.get("reasoningEffort"), 64);
            let role_label = item
                .get("agentRole")
                .and_then(Value::as_str)
                .map(redact_sensitive_text)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| match (model.as_deref(), effort.as_deref()) {
                    (Some(m), Some(e)) => format!("{m} ({e})"),
                    (Some(m), None) => m.to_owned(),
                    _ => "subagent".to_string(),
                });

            let parent_child_id = if state.root_thread_id.as_deref() == Some(parent_tid) {
                None
            } else {
                Some(parent_tid.to_string())
            };
            let depth = agent_path
                .map(|p| {
                    p.split('/')
                        .filter(|seg| !seg.trim().is_empty())
                        .count()
                        .saturating_sub(1)
                        .max(1)
                        .min(u8::MAX as usize) as u8
                })
                .unwrap_or(if parent_child_id.is_some() { 2 } else { 1 });

            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Child {
                        child_id: agent_thread_id.to_string(),
                        native_thread_id: Some(agent_thread_id.to_string()),
                    },
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::Subagent {
                        event: SubagentEvent::Spawned {
                            child_id: agent_thread_id.to_string(),
                            parent_child_id,
                            nickname,
                            role_label,
                            native_thread_id: Some(agent_thread_id.to_string()),
                            address_handle: ChildAddressHandle::CodexThread {
                                thread_id: agent_thread_id.to_string(),
                            },
                            interaction_tier: SubagentInteractionTier::DirectNativeThread,
                            supported_actions: vec![
                                SubagentAction::ApproveOrAnswer,
                                SubagentAction::Cancel,
                                SubagentAction::DirectChat,
                                SubagentAction::DirectSteer,
                            ],
                            depth,
                        },
                    },
                },
            ));
        }
        // Live Codex 26.12 (multi-agent v2) sends `completed` after every child turn while the
        // agent stays listed and messageable, so it parks the child as idle; `close_agent`
        // reports `interrupted`, which retires it below.
        "completed" => {
            if state.completed_subagent_threads.contains(agent_thread_id)
                || !state.spawned_subagent_threads.contains(agent_thread_id)
                || state
                    .idle_collab_threads
                    .iter()
                    .any(|id| id == agent_thread_id)
            {
                return;
            }
            let evicted = state.mark_collab_child_idle(agent_thread_id);
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Child {
                        child_id: agent_thread_id.to_string(),
                        native_thread_id: Some(agent_thread_id.to_string()),
                    },
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::Subagent {
                        event: SubagentEvent::Updated {
                            child_id: agent_thread_id.to_string(),
                            status_label: "Idle".to_string(),
                            active_tool: None,
                            lifecycle_state: Some(acr_core::domain::SubagentLifecycleState::Idle),
                        },
                    },
                },
            ));
            for evicted_id in evicted {
                emit_pruned_subagent_completions(
                    fence,
                    state,
                    &evicted_id,
                    Some("Retired oldest idle subagent".to_owned()),
                    emitted_at,
                    out,
                );
            }
        }
        "failed" | "cancelled" | "canceled" | "interrupted" | "errored" => {
            if state.completed_subagent_threads.contains(agent_thread_id) {
                return;
            }
            let authorized = state.is_known_lineage_thread(agent_thread_id)
                || state.spawned_subagent_threads.contains(agent_thread_id)
                || parent_thread_id.is_some_and(|p| state.is_known_lineage_thread(p));
            if !authorized {
                return;
            }
            let summary = item
                .get("summary")
                .or_else(|| item.get("message"))
                .and_then(Value::as_str)
                .map(redact_sensitive_text)
                .filter(|s| !s.trim().is_empty())
                .or_else(|| Some(kind.to_string()));
            emit_pruned_subagent_completions(
                fence,
                state,
                agent_thread_id,
                summary,
                emitted_at,
                out,
            );
        }
        _ => {}
    }
}

fn emit_pruned_subagent_completions(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    root_child_id: &str,
    root_summary: Option<String>,
    emitted_at: DateTime<Utc>,
    out: &mut Vec<(bool, FencedDriverEvent)>,
) {
    let pruned_descendants = state.prune_child_thread(root_child_id);
    for desc_id in pruned_descendants {
        if state.completed_subagent_threads.contains(&desc_id) {
            continue;
        }
        if state.completed_subagent_threads.len() < MAX_SETTLED_TURNS {
            state.completed_subagent_threads.insert(desc_id.clone());
        }
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Child {
                    child_id: desc_id.clone(),
                    native_thread_id: Some(desc_id.clone()),
                },
                origin: EventOrigin::LiveTurn,
                emitted_at,
                event: DriverEvent::Subagent {
                    event: SubagentEvent::Completed {
                        child_id: desc_id,
                        summary: Some("Parent subagent closed".to_owned()),
                    },
                },
            },
        ));
    }
    if state.completed_subagent_threads.len() < MAX_SETTLED_TURNS {
        state
            .completed_subagent_threads
            .insert(root_child_id.to_owned());
    }
    out.push((
        true,
        FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Child {
                child_id: root_child_id.to_owned(),
                native_thread_id: Some(root_child_id.to_owned()),
            },
            origin: EventOrigin::LiveTurn,
            emitted_at,
            event: DriverEvent::Subagent {
                event: SubagentEvent::Completed {
                    child_id: root_child_id.to_owned(),
                    summary: root_summary,
                },
            },
        },
    ));
}

fn normalize_item_started(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    params: &Value,
    emitted_at: DateTime<Utc>,
    out: &mut Vec<(bool, FencedDriverEvent)>,
) {
    let Some(item) = params.get("item") else {
        return;
    };
    let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();
    let item_id = item
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let thread_id = params.get("threadId").and_then(Value::as_str);
    let turn_id = params
        .get("turnId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let thread_scope = scope_for_thread(state, thread_id);
    let child_id = match &thread_scope {
        ThreadScope::Child { child_id, .. } => Some(child_id.clone()),
        ThreadScope::Lead => None,
    };

    let mut push = |event| {
        out.push((
            false,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: thread_scope.clone(),
                origin: EventOrigin::LiveTurn,
                emitted_at,
                event,
            },
        ));
    };
    match item_type {
        "reasoning" => {
            return push(DriverEvent::Thinking {
                turn_id,
                child_id,
                item_id: Some(item_id),
                text: String::new(),
                snapshot: false,
            });
        }
        "contextCompaction" => {
            return push(DriverEvent::TurnActivity {
                turn_id,
                activity: TurnActivity::Compacting,
            });
        }
        "backgroundShell" | "backgroundCommand" | "backgroundTask" | "timer" | "schedule"
        | "cronJob" => {
            use acr_core::runtime::BackgroundTaskKind;
            let kind = match item_type {
                "timer" => BackgroundTaskKind::Timer,
                "schedule" | "cronJob" => BackgroundTaskKind::Schedule,
                _ => BackgroundTaskKind::Command,
            };
            let title = item["command"]
                .as_str()
                .or_else(|| item["title"].as_str())
                .or_else(|| item["prompt"].as_str())
                .unwrap_or("Background task");
            let schedule = item["cron"]
                .as_str()
                .map(|s| redact_sensitive_text(s))
                .or_else(|| item["delaySeconds"].as_u64().map(|d| format!("{d}s")));
            if state.active_bg_tasks.len() < 64 {
                state.active_bg_tasks.insert(item_id.clone());
            }
            return push(DriverEvent::BackgroundTaskStarted {
                task_id: item_id,
                task_kind: kind,
                title: redact_sensitive_text(title).chars().take(120).collect(),
                detail: None,
                schedule,
            });
        }
        "webSearch" => {
            let query = item["query"].as_str().unwrap_or_default();
            state.insert_item_summary(item_id.clone(), query.to_owned());
            return push(codex_web_search_started(turn_id, child_id, item_id, query));
        }
        _ => {}
    }
    match item_type {
        "commandExecution" => {
            let cmd = item
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let is_background = item["isBackground"].as_bool() == Some(true)
                || item["background"].as_bool() == Some(true);
            if is_background && state.active_bg_tasks.len() < 64 {
                state.active_bg_tasks.insert(item_id.clone());
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: thread_scope.clone(),
                        origin: EventOrigin::LiveTurn,
                        emitted_at,
                        event: DriverEvent::BackgroundTaskStarted {
                            task_id: item_id.clone(),
                            task_kind: acr_core::runtime::BackgroundTaskKind::Command,
                            title: redact_sensitive_text(&cmd).chars().take(120).collect(),
                            detail: None,
                            schedule: None,
                        },
                    },
                ));
            }
            // Codex parses each command into read / listFiles / search / unknown actions.
            let actions: Vec<&str> = item["commandActions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|action| action["type"].as_str())
                .filter(|kind| matches!(*kind, "read" | "listFiles" | "search" | "unknown"))
                .take(16)
                .collect();
            let input = if actions.is_empty() {
                json!({ "command": redact_sensitive_text(&cmd) })
            } else {
                json!({ "command": redact_sensitive_text(&cmd), "actions": actions })
            };
            let parsed_command = Some(crate::tool_parser::ToolCommandParser::parse_command(
                &crate::tool_parser::CODEX_TOOL_PARSER,
                &crate::tool_parser::ToolCommandContext {
                    tool_name: "commandExecution",
                    native_name: Some("commandExecution"),
                    title: None,
                    category: None,
                    input: &json!({
                        "command": redact_sensitive_text(&cmd),
                        "cwd": item.get("cwd").and_then(Value::as_str).map(redact_sensitive_text),
                        "actions": actions,
                        "isBackground": is_background,
                    }),
                    locations: None,
                },
            ));
            state.insert_item_summary(item_id.clone(), cmd.clone());
            out.push((
                false,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::ToolStarted {
                        turn_id,
                        child_id,
                        tool_call_id: item_id,
                        tool_name: "commandExecution".to_string(),
                        input,
                        category: None,
                        parsed_command,
                    },
                },
            ));
        }
        "fileChange" => {
            let paths: Vec<String> = item
                .get("changes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| c.get("path").and_then(Value::as_str).map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let summary = if paths.is_empty() {
                format!("fileChange {item_id}")
            } else {
                paths.join(", ")
            };
            let parsed_command = Some(
                crate::tool_parser::CODEX_TOOL_PARSER.parse_file_change_item(item, &paths),
            );
            state.insert_item_summary(item_id.clone(), summary);
            out.push((
                false,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::ToolStarted {
                        turn_id,
                        child_id,
                        tool_call_id: item_id,
                        tool_name: "fileChange".to_string(),
                        input: json!({ "paths": paths }),
                        category: None,
                        parsed_command,
                    },
                },
            ));
        }
        "mcpToolCall" => {
            let server = item.get("server").and_then(Value::as_str).unwrap_or("mcp");
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("call");
            let args = item
                .get("arguments")
                .map(redact_tool_value)
                .unwrap_or(Value::Null);
            let parsed_command = Some(
                crate::tool_parser::CODEX_TOOL_PARSER.parse_mcp_tool_call(server, tool, &args),
            );
            out.push((
                false,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::ToolStarted {
                        turn_id,
                        child_id,
                        tool_call_id: item_id,
                        tool_name: format!("{server}.{tool}"),
                        input: args,
                        category: None,
                        parsed_command,
                    },
                },
            ));
        }
        // A tool the client or a plugin registers with Codex (for example browser or computer
        // use steps in builds that ship them as dynamic tools). Shown like an MCP call.
        "dynamicToolCall" => {
            let namespace = item
                .get("namespace")
                .and_then(Value::as_str)
                .filter(|namespace| !namespace.is_empty())
                .unwrap_or("tool");
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("call");
            let args = item
                .get("arguments")
                .map(redact_tool_value)
                .unwrap_or(Value::Null);
            let parsed_command = Some(
                crate::tool_parser::CODEX_TOOL_PARSER.parse_mcp_tool_call(namespace, tool, &args),
            );
            out.push((
                false,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::ToolStarted {
                        turn_id,
                        child_id,
                        tool_call_id: item_id,
                        tool_name: format!("{namespace}.{tool}"),
                        input: args,
                        category: None,
                        parsed_command,
                    },
                },
            ));
        }
        "subAgentActivity" => {
            normalize_codex_subagent_activity(fence, state, item, thread_id, emitted_at, out);
        }
        "collabAgentToolCall" => {
            if let Ok(collab) = serde_json::from_value::<CollabAgentToolCallItem>(item.clone()) {
                for rid in &collab.receiver_thread_ids {
                    if state.is_known_lineage_thread(&collab.sender_thread_id) {
                        let kids = state
                            .parent_to_children
                            .entry(collab.sender_thread_id.clone())
                            .or_default();
                        if !kids.iter().any(|k| k == rid) {
                            kids.push(rid.clone());
                        }
                    }
                    let status_label = collab
                        .agents_states
                        .get(rid)
                        .map(|s| s.status.clone())
                        .unwrap_or_else(|| collab.status.clone());
                    let lifecycle_state = match collab_tool_kind(&collab.tool) {
                        Some("spawn_agent" | "send_input" | "resume_agent") => {
                            state.mark_collab_child_running(rid);
                            Some(acr_core::domain::SubagentLifecycleState::Running)
                        }
                        _ => None,
                    };
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Child {
                                child_id: rid.clone(),
                                native_thread_id: Some(rid.clone()),
                            },
                            origin: EventOrigin::LiveTurn,
                            emitted_at,
                            event: DriverEvent::Subagent {
                                event: SubagentEvent::Updated {
                                    child_id: rid.clone(),
                                    status_label,
                                    active_tool: Some(collab.tool.clone()),
                                    lifecycle_state,
                                },
                            },
                        },
                    ));
                    if let Some(prompt) = collab
                        .prompt
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let redacted = redact_sensitive_text(prompt);
                        let mut bounded = String::new();
                        crate::protocol::append_bounded_text(
                            &mut bounded,
                            &redacted,
                            crate::protocol::MAX_ASSISTANT_TEXT_BYTES,
                        );
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Child {
                                    child_id: rid.clone(),
                                    native_thread_id: Some(rid.clone()),
                                },
                                origin: EventOrigin::LiveTurn,
                                emitted_at,
                                event: DriverEvent::ChildPrompt {
                                    turn_id: turn_id.clone(),
                                    child_id: rid.clone(),
                                    item_id: Some(format!("codex-{}", collab.id)),
                                    text: bounded,
                                },
                            },
                        ));
                        out.push((
                            false,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Child {
                                    child_id: rid.clone(),
                                    native_thread_id: Some(rid.clone()),
                                },
                                origin: EventOrigin::LiveTurn,
                                emitted_at,
                                event: DriverEvent::TaskSummary {
                                    turn_id: turn_id.clone(),
                                    text: Some(redacted),
                                },
                            },
                        ));
                    }
                }
            }
        }
        _ => {}
    }
}

/// Maps a `collabAgentToolCall` tool name to its snake_case kind. Codex 0.167 reported
/// `spawn_agent`/`close_agent`; Codex 26.12 app-server builds report `spawnAgent`/`closeAgent`.
fn collab_tool_kind(tool: &str) -> Option<&'static str> {
    let key: String = tool
        .chars()
        .filter(|c| *c != '_')
        .flat_map(char::to_lowercase)
        .collect();
    Some(match key.as_str() {
        "spawnagent" => "spawn_agent",
        "sendinput" => "send_input",
        "resumeagent" => "resume_agent",
        "closeagent" => "close_agent",
        "wait" => "wait",
        _ => return None,
    })
}

/// Registers children created by a completed `spawnAgent` collab call. Codex 26.12 sends no
/// child `thread/started` or `subAgentActivity` for them, so this is their only spawn signal.
fn emit_collab_spawned_children(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    collab: &CollabAgentToolCallItem,
    item: &Value,
    turn_id: &str,
    emitted_at: DateTime<Utc>,
    out: &mut Vec<(bool, FencedDriverEvent)>,
) {
    if !state.is_known_lineage_thread(&collab.sender_thread_id) {
        return;
    }
    let parent_child_id = (state.root_thread_id.as_deref()
        != Some(collab.sender_thread_id.as_str()))
    .then(|| collab.sender_thread_id.clone());
    let model = crate::health::model_field(item.get("model"), 160);
    let effort = crate::health::model_field(item.get("reasoningEffort"), 64);
    let role_label = match (model.as_deref(), effort.as_deref()) {
        (Some(m), Some(e)) => format!("{m} ({e})"),
        (Some(m), None) => m.to_owned(),
        _ => "subagent".to_owned(),
    };
    let prompt = collab
        .prompt
        .as_deref()
        .map(redact_sensitive_text)
        .filter(|s| !s.trim().is_empty());
    let nickname = prompt
        .as_deref()
        .and_then(|p| p.lines().map(str::trim).find(|l| !l.is_empty()))
        .map(|line| {
            let mut short: String = line.chars().take(48).collect();
            if line.chars().count() > 48 {
                short.push('…');
            }
            short
        })
        .unwrap_or_else(|| "Codex Subagent".to_owned());
    for rid in &collab.receiver_thread_ids {
        let kids = state
            .parent_to_children
            .entry(collab.sender_thread_id.clone())
            .or_default();
        if !kids.iter().any(|k| k == rid) {
            kids.push(rid.clone());
        }
        if let Some(m) = &model {
            state.reported_thread_models.insert(rid.clone(), m.clone());
        }
        if state.spawned_subagent_threads.contains(rid) {
            continue;
        }
        if state.spawned_subagent_threads.len() < MAX_SETTLED_TURNS {
            state.spawned_subagent_threads.insert(rid.clone());
        }
        state.completed_subagent_threads.remove(rid);
        state.mark_collab_child_running(rid);
        let scope = ThreadScope::Child {
            child_id: rid.clone(),
            native_thread_id: Some(rid.clone()),
        };
        out.push((
            true,
            FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: scope.clone(),
                origin: EventOrigin::LiveTurn,
                emitted_at,
                event: DriverEvent::Subagent {
                    event: SubagentEvent::Spawned {
                        child_id: rid.clone(),
                        parent_child_id: parent_child_id.clone(),
                        nickname: nickname.clone(),
                        role_label: role_label.clone(),
                        native_thread_id: Some(rid.clone()),
                        address_handle: ChildAddressHandle::CodexThread {
                            thread_id: rid.clone(),
                        },
                        interaction_tier: SubagentInteractionTier::DirectNativeThread,
                        supported_actions: vec![
                            SubagentAction::ApproveOrAnswer,
                            SubagentAction::Cancel,
                            SubagentAction::DirectChat,
                            SubagentAction::DirectSteer,
                        ],
                        depth: if parent_child_id.is_some() { 2 } else { 1 },
                    },
                },
            },
        ));
        if let Some(prompt) = prompt.as_deref() {
            let mut bounded = String::new();
            crate::protocol::append_bounded_text(
                &mut bounded,
                prompt,
                crate::protocol::MAX_ASSISTANT_TEXT_BYTES,
            );
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::ChildPrompt {
                        turn_id: turn_id.to_owned(),
                        child_id: rid.clone(),
                        item_id: Some(format!("codex-{}", collab.id)),
                        text: bounded,
                    },
                },
            ));
        }
    }
}

/// The reply text an item carries: an `agentMessage`'s text, or the findings a `/review` turn ends
/// with (`exitedReviewMode.review`, which Codex shows as the review's answer).
fn reply_item_text(item: &Value) -> Option<&str> {
    match item.get("type").and_then(Value::as_str)? {
        "agentMessage" => item.get("text").and_then(Value::as_str),
        "exitedReviewMode" => item.get("review").and_then(Value::as_str),
        _ => None,
    }
}

fn collect_assistant_text<'a>(parts: impl Iterator<Item = &'a str>) -> (String, bool) {
    use crate::protocol::{append_bounded_text, MAX_ASSISTANT_TEXT_BYTES};

    let mut text = String::new();
    let mut truncated = false;
    for part in parts {
        if !text.is_empty() {
            truncated |= append_bounded_text(&mut text, "\n\n", MAX_ASSISTANT_TEXT_BYTES);
        }
        truncated |= append_bounded_text(&mut text, part, MAX_ASSISTANT_TEXT_BYTES);
        if truncated {
            break;
        }
    }
    (text, truncated)
}

fn extract_codex_mcp_output(item: &Value) -> Option<String> {
    if let Some(err) = item.get("error").filter(|v| !v.is_null()) {
        if let Some(msg) = err
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| err.as_str())
        {
            let trimmed = msg.trim();
            if !trimmed.is_empty() {
                return Some(redact_sensitive_text(trimmed));
            }
        }
        return Some(redact_tool_value(err).to_string());
    }
    let result = item.get("result").filter(|v| !v.is_null())?;
    if let Some(structured) = result.get("structuredContent").filter(|v| !v.is_null()) {
        return Some(redact_tool_value(structured).to_string());
    }
    if let Some(blocks) = result.get("content").and_then(Value::as_array) {
        let texts: Vec<&str> = blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if !texts.is_empty() {
            return Some(redact_sensitive_text(&texts.join("\n")));
        }
    }
    match result {
        Value::String(s) if !s.trim().is_empty() => Some(redact_sensitive_text(s.trim())),
        other => Some(redact_tool_value(other).to_string()),
    }
}

/// The text a `dynamicToolCall` returned (`contentItems` of `inputText`); images are left out.
fn extract_codex_dynamic_tool_output(item: &Value) -> Option<String> {
    let texts: Vec<&str> = item
        .get("contentItems")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(|content| content.get("text").and_then(Value::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .collect();
    (!texts.is_empty()).then(|| redact_sensitive_text(&texts.join("\n")))
}

fn codex_web_search_started(
    turn_id: String,
    child_id: Option<String>,
    item_id: String,
    query: &str,
) -> DriverEvent {
    let input = json!({ "query": redact_sensitive_text(query) });
    let parsed_command = Some(crate::tool_parser::ToolCommandParser::parse_command(
        &crate::tool_parser::CODEX_TOOL_PARSER,
        &crate::tool_parser::ToolCommandContext {
            tool_name: "webSearch",
            native_name: Some("webSearch"),
            title: None,
            category: None,
            input: &input,
            locations: None,
        },
    ));
    DriverEvent::ToolStarted {
        turn_id,
        child_id,
        tool_call_id: item_id,
        tool_name: "webSearch".to_string(),
        input,
        category: None,
        parsed_command,
    }
}

fn normalize_item_completed(
    fence: &SessionFence,
    state: &mut CodexNormalizerState,
    params: &Value,
    emitted_at: DateTime<Utc>,
    out: &mut Vec<(bool, FencedDriverEvent)>,
) {
    let Some(item) = params.get("item") else {
        return;
    };
    let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();
    let item_id = item
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let thread_id = params.get("threadId").and_then(Value::as_str);
    let turn_id = params
        .get("turnId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let thread_scope = scope_for_thread(state, thread_id);
    let child_id = match &thread_scope {
        ThreadScope::Child { child_id, .. } => Some(child_id.clone()),
        ThreadScope::Lead => None,
    };

    match item_type {
        "reasoning" => {
            // Prefer the readable summary; open-weight models only stream raw content.
            let field_parts = |field: &str| -> Vec<&str> {
                item[field]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter(|part| !part.trim().is_empty())
                    .collect()
            };
            let mut parts = field_parts("summary");
            if parts.is_empty() {
                parts = field_parts("content");
            }
            let mut text = String::new();
            for (index, part) in parts.into_iter().enumerate() {
                if index > 0 {
                    append_bounded_text(&mut text, "\n\n", MAX_ASSISTANT_TEXT_BYTES);
                }
                if append_bounded_text(&mut text, part, MAX_ASSISTANT_TEXT_BYTES) {
                    break;
                }
            }
            if !text.is_empty() {
                out.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope,
                        origin: EventOrigin::LiveTurn,
                        emitted_at,
                        event: DriverEvent::Thinking {
                            turn_id,
                            child_id,
                            item_id: Some(item_id),
                            text,
                            snapshot: true,
                        },
                    },
                ));
            }
        }
        "contextCompaction" => {
            out.push((
                false,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::TurnActivity {
                        turn_id,
                        activity: TurnActivity::Compacted,
                    },
                },
            ));
        }
        "agentMessage" | "exitedReviewMode" => {
            if let Some(content) = reply_item_text(item) {
                if state.streamed_agent_message_turns.len() < MAX_SETTLED_TURNS {
                    state
                        .streamed_agent_message_turns
                        .insert((thread_id.unwrap_or_default().to_string(), turn_id.clone()));
                }
                if !content.is_empty() {
                    if let ThreadScope::Child { child_id, .. } = &thread_scope {
                        if state.streamed_child_threads.len() < MAX_SETTLED_TURNS {
                            state.streamed_child_threads.insert(child_id.clone());
                        }
                    }
                }
                let (text, truncated) = collect_assistant_text(std::iter::once(content));
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope,
                        origin: EventOrigin::LiveTurn,
                        emitted_at,
                        event: DriverEvent::AssistantSnapshot {
                            turn_id,
                            item_id: Some(item_id),
                            text,
                            truncated,
                        },
                    },
                ));
            }
        }
        "backgroundShell" | "backgroundCommand" | "backgroundTask" | "timer" | "schedule"
        | "cronJob" => {
            state.active_bg_tasks.remove(&item_id);
            let status = match item.get("status").and_then(Value::as_str) {
                Some("failed" | "error") => acr_core::runtime::BackgroundTaskStatus::Failed,
                Some("stopped" | "cancelled" | "canceled") => {
                    acr_core::runtime::BackgroundTaskStatus::Stopped
                }
                _ => acr_core::runtime::BackgroundTaskStatus::Completed,
            };
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::BackgroundTaskEnded {
                        task_id: item_id,
                        status,
                        detail: None,
                    },
                },
            ));
        }
        "commandExecution" | "fileChange" | "mcpToolCall" | "dynamicToolCall" | "webSearch" => {
            // Codex starts a web search before it knows the query and fills it in when the
            // item completes. Restate the card's input then, so it doesn't stay empty.
            if item_type == "webSearch" {
                let query = item["query"].as_str().unwrap_or_default().trim();
                if !query.is_empty()
                    && state.item_summaries.get(&item_id).map(String::as_str) != Some(query)
                {
                    state.insert_item_summary(item_id.clone(), query.to_owned());
                    out.push((
                        false,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: thread_scope.clone(),
                            origin: EventOrigin::LiveTurn,
                            emitted_at,
                            event: codex_web_search_started(
                                turn_id.clone(),
                                child_id.clone(),
                                item_id.clone(),
                                query,
                            ),
                        },
                    ));
                }
            }
            if item_type == "commandExecution" && state.active_bg_tasks.remove(&item_id) {
                let bg_status = match item.get("status").and_then(Value::as_str) {
                    Some("failed" | "error") => acr_core::runtime::BackgroundTaskStatus::Failed,
                    Some("stopped" | "cancelled" | "canceled") => {
                        acr_core::runtime::BackgroundTaskStatus::Stopped
                    }
                    _ => acr_core::runtime::BackgroundTaskStatus::Completed,
                };
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at,
                        event: DriverEvent::BackgroundTaskEnded {
                            task_id: item_id.clone(),
                            status: bg_status,
                            detail: None,
                        },
                    },
                ));
            }
            let status = item
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            let succeeded =
                status == "completed" && item.get("success").and_then(Value::as_bool) != Some(false);
            let summary = item
                .get("aggregatedOutput")
                .and_then(Value::as_str)
                .map(redact_sensitive_text)
                .or_else(|| match item_type {
                    "mcpToolCall" => extract_codex_mcp_output(item),
                    "dynamicToolCall" => extract_codex_dynamic_tool_output(item),
                    _ => None,
                })
                .or_else(|| state.item_summaries.remove(&item_id));
            let raw_mcp_val = if item_type == "mcpToolCall" {
                item.get("result")
                    .or_else(|| item.get("error"))
                    .map(redact_tool_value)
            } else {
                None
            };
            let parsed_output = crate::tool_parser::ToolCommandParser::parse_output(
                &crate::tool_parser::CODEX_TOOL_PARSER,
                item_type,
                raw_mcp_val.as_ref(),
                summary.as_deref(),
            );
            out.push((
                false,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope,
                    origin: EventOrigin::LiveTurn,
                    emitted_at,
                    event: DriverEvent::ToolCompleted {
                        turn_id,
                        child_id,
                        tool_call_id: item_id,
                        succeeded,
                        output_summary: summary,
                        parsed_output,
                    },
                },
            ));
        }
        "subAgentActivity" => {
            normalize_codex_subagent_activity(fence, state, item, thread_id, emitted_at, out);
        }
        "collabAgentToolCall" => {
            if let Ok(collab) = serde_json::from_value::<CollabAgentToolCallItem>(item.clone()) {
                let tool_kind = collab_tool_kind(&collab.tool);
                let closes_agent = tool_kind == Some("close_agent");
                // Spawn/send/resume results snapshot the receiver at send time, which can still
                // read `completed` from its previous run, so only `wait`/close settle a child.
                let settles_children = !matches!(
                    tool_kind,
                    Some("spawn_agent" | "send_input" | "resume_agent")
                );
                if tool_kind == Some("spawn_agent") {
                    emit_collab_spawned_children(
                        fence, state, &collab, item, &turn_id, emitted_at, out,
                    );
                }
                for (rid, astate) in &collab.agents_states {
                    let is_shutdown = closes_agent
                        || matches!(
                            astate.status.as_str(),
                            "shutdown" | "errored" | "not_found"
                        );
                    let is_turn_idle = settles_children
                        && !is_shutdown
                        && matches!(astate.status.as_str(), "completed" | "interrupted");
                    if is_shutdown || is_turn_idle {
                        if let Some(msg) = astate
                            .message
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            let already_streamed = state.streamed_child_threads.remove(rid)
                                || state
                                    .streamed_agent_message_turns
                                    .iter()
                                    .any(|(tid, _)| tid == rid);
                            if !already_streamed {
                                out.push((
                                    false,
                                    FencedDriverEvent {
                                        fence: fence.clone(),
                                        thread_scope: ThreadScope::Child {
                                            child_id: rid.clone(),
                                            native_thread_id: Some(rid.clone()),
                                        },
                                        origin: EventOrigin::LiveTurn,
                                        emitted_at,
                                        event: DriverEvent::AssistantSnapshot {
                                            turn_id: turn_id.clone(),
                                            item_id: Some(format!("collab-final-{rid}")),
                                            text: redact_sensitive_text(msg),
                                            truncated: false,
                                        },
                                    },
                                ));
                            }
                        }
                        if is_shutdown {
                            // P1.6: Revoke closed child address AND its entire descendant subtree!
                            emit_pruned_subagent_completions(
                                fence,
                                state,
                                rid,
                                astate.message.clone(),
                                emitted_at,
                                out,
                            );
                        } else {
                            // Reusable Codex collab thread finished its turn and is now idle/sleeping
                            // until `send_input` wakes it or `close_agent` shuts it down.
                            let evicted = state.mark_collab_child_idle(rid);
                            out.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Child {
                                        child_id: rid.clone(),
                                        native_thread_id: Some(rid.clone()),
                                    },
                                    origin: EventOrigin::LiveTurn,
                                    emitted_at,
                                    event: DriverEvent::Subagent {
                                        event: SubagentEvent::Updated {
                                            child_id: rid.clone(),
                                            status_label: "Idle".to_string(),
                                            active_tool: None,
                                            lifecycle_state: Some(
                                                acr_core::domain::SubagentLifecycleState::Idle,
                                            ),
                                        },
                                    },
                                },
                            ));
                            for evicted_id in evicted {
                                emit_pruned_subagent_completions(
                                    fence,
                                    state,
                                    &evicted_id,
                                    Some("Retired oldest idle subagent".to_owned()),
                                    emitted_at,
                                    out,
                                );
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

/// Converts Codex quota snapshots (primary and distinct keyed `rateLimitsByLimitId` windows)
/// into normalized Ledger 1 & Axis 5 events, tracking multi-bucket exhaustion/recovery (`P1.14`).
pub fn quota_events_from_codex(
    fence: &SessionFence,
    account_id_override: Option<&str>,
    envelope: &CodexRateLimitsEnvelope,
    observed_at: DateTime<Utc>,
) -> Vec<FencedDriverEvent> {
    let mut dummy_state = HashMap::new();
    quota_events_from_codex_stateful(
        fence,
        account_id_override,
        envelope,
        observed_at,
        &mut dummy_state,
    )
}

/// Stateful multi-bucket quota normalizer preserving distinct seat-scoped accounts, emitting
/// distinct keyed windows even when the limit id is shared, and emitting `AuthState::Ok` ONLY
/// when all tracked buckets recover below exhaustion (`P1.14`).
pub fn quota_events_from_codex_stateful(
    fence: &SessionFence,
    account_id_override: Option<&str>,
    envelope: &CodexRateLimitsEnvelope,
    observed_at: DateTime<Utc>,
    bucket_exhausted: &mut HashMap<String, bool>,
) -> Vec<FencedDriverEvent> {
    quota_events_from_codex_stateful_for_model(
        fence,
        account_id_override,
        envelope,
        observed_at,
        bucket_exhausted,
        None,
    )
}

pub(super) fn quota_events_from_codex_stateful_for_model(
    fence: &SessionFence,
    account_id_override: Option<&str>,
    envelope: &CodexRateLimitsEnvelope,
    observed_at: DateTime<Utc>,
    bucket_exhausted: &mut HashMap<String, bool>,
    model: Option<&str>,
) -> Vec<FencedDriverEvent> {
    let mut events = Vec::new();
    let mut snapshots = Vec::new();

    if let Some(rl) = &envelope.rate_limits {
        let key = rl
            .limit_id
            .clone()
            .unwrap_or_else(|| "codex_primary".to_string());
        snapshots.push((key, rl, None));
    }
    for (k, snap) in &envelope.rate_limits_by_limit_id {
        let primary = envelope
            .rate_limits
            .as_ref()
            .filter(|primary| primary.limit_id.as_deref().unwrap_or("codex_primary") == k);
        let key = if primary.is_some() {
            format!("by_id:{k}")
        } else {
            k.clone()
        };
        snapshots.push((key, snap, primary));
    }

    // Never conflate distinct accounts onto `plan_type` (`P1.14`)!
    let account_id = account_id_override
        .map(String::from)
        .unwrap_or_else(|| format!("codex-seat-{}", fence.seat_id));

    let was_any_exhausted = bucket_exhausted.values().any(|&v| v);
    let mut newly_exhausted: Option<(String, Option<DateTime<Utc>>)> = None;
    let using_credits = envelope
        .rate_limits
        .as_ref()
        .is_some_and(|rates| rates.quota_gate(None, None).using_overage);

    for (limit_key, snap, primary) in snapshots {
        let keyed_model = (!matches!(
            limit_key.as_str(),
            "codex" | "codex_primary" | "codex_keyed"
        ))
        .then_some(limit_key.as_str());
        let mut gate = snap.quota_gate(
            if keyed_model.is_none() {
                envelope.ordinary_usage_allowed
            } else {
                None
            },
            keyed_model,
        );
        gate.using_overage |= using_credits;
        for (slot, win_opt, primary_window) in [
            (
                "primary",
                &snap.primary,
                primary.and_then(|snapshot| snapshot.primary.as_ref()),
            ),
            (
                "secondary",
                &snap.secondary,
                primary.and_then(|snapshot| snapshot.secondary.as_ref()),
            ),
        ] {
            let Some(win) = win_opt else { continue };
            let bucket = match win.window_duration_mins {
                Some(300) => format!("{limit_key}:five_hour"),
                Some(10080) => format!("{limit_key}:seven_day"),
                Some(mins) => format!("{limit_key}:{mins}m"),
                None => format!("{limit_key}:{slot}"),
            };
            if primary_window == Some(win) {
                bucket_exhausted.remove(&gate.auth_bucket(&bucket));
                continue;
            }
            let resets_at = win
                .resets_at
                .and_then(|sec| Utc.timestamp_opt(sec, 0).single());
            let Some(used) = crate::health::used_percent(win.used_percent) else {
                continue;
            };
            let util = used / 100.0;
            let auth_bucket = gate.auth_bucket(&bucket);
            let is_exhausted = gate.applies_to(model)
                && gate.blocked()
                && resets_at.is_none_or(|at| at > observed_at);
            if gate.limited.is_some() || gate.using_overage {
                bucket_exhausted.insert(auth_bucket.clone(), is_exhausted);
            }
            events.push(FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin: EventOrigin::LiveTurn,
                emitted_at: observed_at,
                event: DriverEvent::AccountQuotaUpdated {
                    quota: AccountQuotaRecord {
                        provider: "openai-codex".to_string(),
                        account_id: account_id.clone(),
                        limit_bucket: bucket.clone(),
                        utilization: Some(util),
                        resets_at,
                        source: "codex.account.rateLimits".to_string(),
                        observed_at,
                        confidence: QuotaConfidence::Authoritative,
                    },
                },
            });
            if is_exhausted
                && newly_exhausted.as_ref().is_none_or(|(_, prior)| {
                    (resets_at.is_none(), resets_at) > (prior.is_none(), *prior)
                })
            {
                newly_exhausted = Some((auth_bucket, resets_at));
            }
        }
    }

    let now_any_exhausted = bucket_exhausted.values().any(|&v| v);
    if let Some((bucket, reset_at)) = newly_exhausted {
        events.push(FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: observed_at,
            event: DriverEvent::AuthStateChanged {
                provider: "openai-codex".to_string(),
                account_id,
                auth_state: AuthState::QuotaExhausted { bucket, reset_at },
            },
        });
    } else if was_any_exhausted && !now_any_exhausted {
        events.push(FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: observed_at,
            event: DriverEvent::AuthStateChanged {
                provider: "openai-codex".to_string(),
                account_id,
                auth_state: AuthState::Ok,
            },
        });
    }
    events
}

pub(crate) fn codex_auth_error(error: Option<&Value>) -> bool {
    error
        .and_then(|error| error.get("codexErrorInfo"))
        .and_then(Value::as_str)
        == Some("unauthorized")
}

fn codex_error_message(error: Option<&Value>, fallback_params: &Value) -> Option<String> {
    let base = error
        .and_then(|e| {
            e.get("message")
                .and_then(Value::as_str)
                .or_else(|| e.as_str())
        })
        .or_else(|| fallback_params.get("message").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(redact_sensitive_text)?;
    let details = error
        .and_then(|e| e.get("additionalDetails").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(redact_sensitive_text)
        .filter(|s| !base.contains(s.as_str()));
    let combined = match details {
        Some(extra) => format!("{base} ({extra})"),
        None => base,
    };
    Some(combined)
}

#[cfg(test)]
mod thinking_tests {
    use super::*;

    #[test]
    fn turn_start_asks_for_reasoning_summaries() {
        let params = TurnStartParams {
            thread_id: "thread".into(),
            input: Vec::new(),
            client_user_message_id: None,
            cwd: None,
            model: None,
            effort: None,
            summary: Some("auto"),
            approval_policy: None,
            approvals_reviewer: None,
            sandbox_policy: None,
            collaboration_mode: None,
        };
        // Codex models default to no summaries, which leaves reasoning items empty.
        assert_eq!(serde_json::to_value(params).unwrap()["summary"], "auto");
    }

    fn fence() -> SessionFence {
        SessionFence {
            seat_id: "seat".into(),
            connection_id: "conn".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: Some("root".into()),
        }
    }

    fn run(state: &mut CodexNormalizerState, method: &str, params: Value) -> Vec<DriverEvent> {
        let frame = CodexInboundFrame {
            id: None,
            method: Some(method.into()),
            params: Some(params),
            result: None,
            error: None,
            emitted_at_ms: None,
            schema_property_order: Vec::new(),
        };
        normalize_codex_frame(&fence(), state, &frame)
            .into_iter()
            .map(|(_, event)| event.event)
            .collect()
    }

    fn state() -> CodexNormalizerState {
        CodexNormalizerState {
            root_thread_id: Some("root".into()),
            ..Default::default()
        }
    }

    fn request(state: &mut CodexNormalizerState, id: i64, method: &str, params: Value) -> Vec<DriverEvent> {
        let frame = CodexInboundFrame {
            id: Some(CodexRequestId::Int(id)),
            method: Some(method.into()),
            params: Some(params),
            result: None,
            error: None,
            emitted_at_ms: None,
            schema_property_order: Vec::new(),
        };
        normalize_codex_frame(&fence(), state, &frame)
            .into_iter()
            .map(|(_, event)| event.event)
            .collect()
    }

    #[test]
    fn mcp_elicitation_forms_ask_their_fields_and_reply_with_typed_content() {
        let mut state = state();
        let events = request(
            &mut state,
            7,
            "mcpServer/elicitation/request",
            json!({
                "threadId": "root",
                "turnId": "turn",
                "serverName": "probe",
                "mode": "form",
                "message": "Pick a color",
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "color": { "type": "string", "enum": ["red", "blue"] },
                        "count": { "type": "integer" },
                        "notes": { "type": "string" }
                    },
                    "required": ["color", "count"]
                }
            }),
        );
        let [DriverEvent::UserInputRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(payload.title, "probe: Pick a color");
        assert_eq!(payload.questions.len(), 3);
        assert!(payload.questions.iter().find(|q| q.question_id == "notes").unwrap().optional);
        let pending = state
            .pending_server_requests
            .get(&NativeRequestId::Int { value: 7 })
            .unwrap();
        let reply = build_validated_codex_user_input_response(
            pending,
            BTreeMap::from([
                ("color".to_string(), vec!["red".to_string()]),
                ("count".to_string(), vec!["2".to_string()]),
                ("notes".to_string(), Vec::new()),
            ]),
        )
        .unwrap();
        assert_eq!(reply, json!({ "action": "accept", "content": { "color": "red", "count": 2 } }));
        assert!(build_validated_codex_user_input_response(
            pending,
            BTreeMap::from([("color".to_string(), vec!["red".to_string()])]),
        )
        .is_err());
        let decline =
            build_validated_codex_approval_response(pending, None, ApprovalChoice::RejectOnce).unwrap();
        assert_eq!(decline, json!({ "action": "decline" }));
        assert!(build_validated_codex_approval_response(pending, None, ApprovalChoice::AllowOnce).is_err());

        // A request with no fields stays an accept or decline card.
        let plain = request(
            &mut state,
            8,
            "mcpServer/elicitation/request",
            json!({ "threadId": "root", "turnId": "turn", "serverName": "probe", "mode": "form", "message": "Continue?",
                    "requestedSchema": { "type": "object", "properties": {} } }),
        );
        assert!(matches!(&plain[..], [DriverEvent::ApprovalRequested { payload }] if payload.title == "MCP Server Elicitation (probe)"));
    }

    #[test]
    fn mcp_elicitation_fields_keep_the_server_order() {
        let line = r#"{"id":9,"method":"mcpServer/elicitation/request","params":{"threadId":"root","turnId":"turn","serverName":"probe","mode":"form","message":"Sign up","requestedSchema":{"type":"object","properties":{"name":{"type":"string"},"email":{"type":"string"},"age":{"type":"integer"}},"required":["name"]}}}"#;
        let frame = parse_codex_inbound_line(line).unwrap();
        let mut state = state();
        let events: Vec<DriverEvent> = normalize_codex_frame(&fence(), &mut state, &frame)
            .into_iter()
            .map(|(_, event)| event.event)
            .collect();
        let [DriverEvent::UserInputRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        let ids: Vec<&str> = payload
            .questions
            .iter()
            .map(|q| q.question_id.as_str())
            .collect();
        assert_eq!(ids, vec!["name", "email", "age"]);
    }

    #[test]
    fn token_usage_reports_cached_input_separately_from_fresh_input() {
        // Codex's `inputTokens` already includes `cachedInputTokens`; the usage ledger (and the
        // stats page's cache-hit ratio) treats input and cache reads as disjoint, as Claude does.
        let mut state = state();
        let events = run(
            &mut state,
            "thread/tokenUsage/updated",
            json!({"threadId":"root","turnId":"turn","tokenUsage":{
                "total":{"inputTokens":1000,"cachedInputTokens":900,"outputTokens":10,"totalTokens":1010},
                "last":{"inputTokens":1000,"cachedInputTokens":900,"outputTokens":10,"totalTokens":1010},
                "modelContextWindow":200000}}),
        );
        let sample = events
            .iter()
            .find_map(|event| match event {
                DriverEvent::UsageReported { sample } => Some(sample),
                _ => None,
            })
            .expect("usage sample");
        assert_eq!(sample.input_tokens, 100);
        assert_eq!(sample.cache_read_tokens, 900);
        assert_eq!(sample.output_tokens, 10);
    }

    #[test]
    fn reasoning_items_stream_summaries_and_snapshot_on_completion() {
        let mut state = state();
        let started = run(
            &mut state,
            "item/started",
            json!({"threadId":"root","turnId":"turn","item":{"type":"reasoning","id":"r1","summary":[],"content":[]}}),
        );
        assert!(
            matches!(&started[..], [DriverEvent::Thinking { item_id: Some(id), text, snapshot: false, .. }]
            if id == "r1" && text.is_empty())
        );
        let delta = run(
            &mut state,
            "item/reasoning/summaryTextDelta",
            json!({"threadId":"root","turnId":"turn","itemId":"r1","delta":"**Planning**","summaryIndex":0}),
        );
        assert!(
            matches!(&delta[..], [DriverEvent::Thinking { turn_id, text, .. }] if turn_id == "turn" && text == "**Planning**")
        );
        let first_part = run(
            &mut state,
            "item/reasoning/summaryPartAdded",
            json!({"threadId":"root","turnId":"turn","itemId":"r1","summaryIndex":0}),
        );
        assert!(first_part.is_empty());
        let next_part = run(
            &mut state,
            "item/reasoning/summaryPartAdded",
            json!({"threadId":"root","turnId":"turn","itemId":"r1","summaryIndex":1}),
        );
        assert!(matches!(&next_part[..], [DriverEvent::Thinking { text, .. }] if text == "\n\n"));
        let done = run(
            &mut state,
            "item/completed",
            json!({"threadId":"root","turnId":"turn","item":{"type":"reasoning","id":"r1","summary":["**Planning**","Then edit"],"content":[]}}),
        );
        assert!(
            matches!(&done[..], [DriverEvent::Thinking { item_id: Some(id), text, snapshot: true, .. }]
            if id == "r1" && text == "**Planning**\n\nThen edit")
        );
    }

    #[test]
    fn compaction_web_search_and_command_actions_are_reported() {
        let mut state = state();
        let compacting = run(
            &mut state,
            "item/started",
            json!({"threadId":"root","turnId":"turn","item":{"type":"contextCompaction","id":"c1"}}),
        );
        assert!(matches!(
            &compacting[..],
            [DriverEvent::TurnActivity {
                activity: TurnActivity::Compacting,
                ..
            }]
        ));
        let compacted = run(
            &mut state,
            "thread/compacted",
            json!({"threadId":"root","turnId":"turn"}),
        );
        assert!(matches!(
            &compacted[..],
            [DriverEvent::TurnActivity {
                activity: TurnActivity::Compacted,
                ..
            }]
        ));
        let search = run(
            &mut state,
            "item/started",
            json!({"threadId":"root","turnId":"turn","item":{"type":"webSearch","id":"w1","query":"rust serde"}}),
        );
        assert!(
            matches!(&search[..], [DriverEvent::ToolStarted { tool_name, input, .. }]
            if tool_name == "webSearch" && input["query"] == "rust serde")
        );
        // Codex fills the query in only when the search completes.
        run(
            &mut state,
            "item/started",
            json!({"threadId":"root","turnId":"turn","item":{"type":"webSearch","id":"w2","query":""}}),
        );
        let done = run(
            &mut state,
            "item/completed",
            json!({"threadId":"root","turnId":"turn","item":{"type":"webSearch","id":"w2","query":"tokio duplex"}}),
        );
        assert!(
            matches!(&done[..], [
                DriverEvent::ToolStarted { tool_call_id, input, .. },
                DriverEvent::ToolCompleted { tool_call_id: done_id, succeeded: true, .. },
            ] if tool_call_id == "w2" && input["query"] == "tokio duplex" && done_id == "w2"),
            "{done:?}"
        );
        let command = run(
            &mut state,
            "item/started",
            json!({"threadId":"root","turnId":"turn","item":{"type":"commandExecution","id":"x1","command":"rg foo",
                "commandActions":[{"type":"search","command":"rg foo","query":"foo","path":null}]}}),
        );
        assert!(
            matches!(&command[..], [DriverEvent::ToolStarted { input, .. }]
            if input["actions"] == json!(["search"]) && input["command"] == "rg foo")
        );
        let bg_started = run(
            &mut state,
            "item/started",
            json!({"threadId":"root","turnId":"turn","item":{"type":"commandExecution","id":"bg-cmd","command":"npm run dev","isBackground":true}}),
        );
        assert!(bg_started.iter().any(|ev| matches!(
            ev,
            DriverEvent::BackgroundTaskStarted {
                task_id,
                task_kind: acr_core::runtime::BackgroundTaskKind::Command,
                ..
            } if task_id == "bg-cmd"
        )));
        let bg_ended = run(
            &mut state,
            "item/completed",
            json!({"threadId":"root","turnId":"turn","item":{"type":"commandExecution","id":"bg-cmd","status":"completed"}}),
        );
        assert!(bg_ended.iter().any(|ev| matches!(
            ev,
            DriverEvent::BackgroundTaskEnded {
                task_id,
                status: acr_core::runtime::BackgroundTaskStatus::Completed,
                ..
            } if task_id == "bg-cmd"
        )));
    }

    #[test]
    fn turn_scoped_codex_error_waits_for_failed_completion_and_preserves_message() {
        let fence = SessionFence {
            daemon_epoch: 1,
            seat_id: "seat".into(),
            connection_id: "conn".into(),
            conn_gen: 1,
            harness_session_id: Some("root".into()),
        };
        let mut state = CodexNormalizerState {
            root_thread_id: Some("root".into()),
            ..Default::default()
        };
        state
            .active_turn_by_thread
            .insert("root".into(), "turn-1".into());

        let run = |state: &mut CodexNormalizerState, method: &str, params: Value| {
            let frame = CodexInboundFrame {
                id: None,
                method: Some(method.into()),
                params: Some(params),
                result: None,
                error: None,
                emitted_at_ms: None,
                schema_property_order: Vec::new(),
            };
            normalize_codex_frame(&fence, state, &frame)
                .into_iter()
                .map(|(_, ev)| ev.event)
                .collect::<Vec<_>>()
        };

        // 1. Retryable turn error emits Retrying activity and does NOT fault the transport.
        let retrying = run(
            &mut state,
            "error",
            json!({
                "threadId": "root",
                "turnId": "turn-1",
                "willRetry": true,
                "error": { "message": "temporary upstream error" }
            }),
        );
        assert!(matches!(
            &retrying[..],
            [DriverEvent::TurnActivity {
                turn_id,
                activity: TurnActivity::Retrying { .. }
            }] if turn_id == "turn-1"
        ));

        // 2. Non-retriable turn error does NOT abort as TransportFaulted; instead caches message
        //    so the following `turn/completed` (`status: "failed"`) surfaces the real error even
        //    if `turn.error` is absent.
        let turn_err = run(
            &mut state,
            "error",
            json!({
                "threadId": "root",
                "turnId": "turn-1",
                "willRetry": false,
                "error": {
                    "message": "The 'gpt-6.3-astra' model is not supported.",
                    "codexErrorInfo": "model_not_found"
                }
            }),
        );
        assert!(
            turn_err.is_empty(),
            "turn-scoped error must wait for turn/completed, got: {turn_err:?}"
        );

        let completed = run(
            &mut state,
            "turn/completed",
            json!({
                "threadId": "root",
                "turn": { "id": "turn-1", "status": "failed" }
            }),
        );
        assert!(matches!(
            &completed[..],
            [DriverEvent::TurnTerminal {
                turn_id,
                outcome: TurnOutcome::Failed { error_message }
            }] if turn_id == "turn-1" && error_message.contains("gpt-6.3-astra")
        ));

        // 3. Global protocol error with no active turn still emits TransportFaulted.
        let global_err = run(
            &mut state,
            "error",
            json!({
                "willRetry": false,
                "error": { "message": "fatal server failure" }
            }),
        );
        assert!(matches!(
            &global_err[..],
            [DriverEvent::TransportFaulted {
                reason,
                recoverable: false
            }] if reason == "fatal server failure"
        ));

        // 4. Credentials inside `additionalDetails` (wrapped in parentheses) are redacted.
        let secret_err = codex_error_message(
            Some(&json!({
                "message": "Upstream auth failed",
                "additionalDetails": "sk-1234567890abcdef1234"
            })),
            &json!({}),
        )
        .expect("formatted codex error");
        assert!(
            !secret_err.contains("sk-1234567890"),
            "credential in additionalDetails must be redacted: {secret_err}"
        );
        assert_eq!(secret_err, "Upstream auth failed ([REDACTED])");
    }
}

#[cfg(test)]
mod approval_persistence_tests {
    use super::*;

    fn fence() -> SessionFence {
        SessionFence {
            seat_id: "seat".into(),
            connection_id: "conn".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: Some("root".into()),
        }
    }

    fn state() -> CodexNormalizerState {
        CodexNormalizerState {
            root_thread_id: Some("root".into()),
            ..Default::default()
        }
    }

    fn frame(state: &mut CodexNormalizerState, id: Option<i64>, method: &str, params: Value) -> Vec<DriverEvent> {
        let frame = CodexInboundFrame {
            id: id.map(CodexRequestId::Int),
            method: Some(method.into()),
            params: Some(params),
            result: None,
            error: None,
            emitted_at_ms: None,
            schema_property_order: Vec::new(),
        };
        normalize_codex_frame(&fence(), state, &frame)
            .into_iter()
            .map(|(_, event)| event.event)
            .collect()
    }

    fn pending(state: &CodexNormalizerState, id: i64) -> &PendingCodexRequest {
        state
            .pending_server_requests
            .get(&NativeRequestId::Int { value: id })
            .expect("pending request")
    }

    fn choice_ids(choices: &[OfferedApprovalChoice]) -> Vec<&str> {
        choices.iter().map(|choice| choice.choice_id.as_str()).collect()
    }

    /// The approval Codex sends before a `node_repl` (browser / computer use) tool call.
    fn tool_approval(meta: Value) -> Value {
        json!({
            "threadId": "root",
            "turnId": "turn",
            "serverName": "node_repl",
            "mode": "form",
            "message": "Allow the node_repl MCP server to run tool \"js\"?",
            "requestedSchema": { "type": "object", "properties": {} },
            "_meta": meta,
        })
    }

    #[test]
    fn mcp_tool_approval_offers_the_session_and_replies_with_meta_persist_session() {
        let mut state = state();
        let events = frame(
            &mut state,
            Some(21),
            "mcpServer/elicitation/request",
            tool_approval(json!({
                "codex_approval_kind": "mcp_tool_call",
                "persist": ["session", "always"],
                "tool_name": "js",
                "tool_params": { "code": "await sky.click(10, 20)", "api_key": "sk-1234567890abcdef1234" },
            })),
        );
        let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(payload.title, "Approve node_repl tool `js`");
        assert!(payload.canonical_payload.starts_with("Allow the node_repl MCP server"));
        assert!(payload.canonical_payload.contains("sky.click"));
        assert!(!payload.canonical_payload.contains("sk-1234567890abcdef1234"));
        assert_eq!(choice_ids(&payload.offered_choices), ["accept", "acceptForSession", "decline", "cancel"]);

        let pending = pending(&state, 21);
        assert_eq!(
            build_validated_codex_approval_response(pending, Some("acceptForSession"), ApprovalChoice::AllowAlways).unwrap(),
            json!({ "action": "accept", "_meta": { "persist": "session" } })
        );
        assert_eq!(
            build_validated_codex_approval_response(pending, None, ApprovalChoice::AllowAlways).unwrap(),
            json!({ "action": "accept", "_meta": { "persist": "session" } })
        );
        assert_eq!(
            build_validated_codex_approval_response(pending, Some("accept"), ApprovalChoice::AllowOnce).unwrap(),
            json!({ "action": "accept" })
        );
        assert_eq!(
            build_validated_codex_approval_response(pending, None, ApprovalChoice::RejectOnce).unwrap(),
            json!({ "action": "decline" })
        );
        assert_eq!(
            build_validated_codex_approval_response(pending, None, ApprovalChoice::Cancel).unwrap(),
            json!({ "action": "cancel" })
        );
        // A contradictory id and choice pair is refused.
        assert!(build_validated_codex_approval_response(pending, Some("acceptForSession"), ApprovalChoice::AllowOnce).is_err());
    }

    #[test]
    fn mcp_tool_approval_accepts_a_single_persist_option_and_prefers_the_tool_title() {
        let mut state = state();
        let events = frame(
            &mut state,
            Some(22),
            "mcpServer/elicitation/request",
            tool_approval(json!({
                "codex_approval_kind": "mcp_tool_call",
                "persist": "session",
                "tool_name": "js",
                "tool_title": "Browser",
                "connector_name": "Browser Use",
            })),
        );
        let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(payload.title, "Approve Browser Use tool `Browser`");
        assert!(choice_ids(&payload.offered_choices).contains(&"acceptForSession"));
    }

    #[test]
    fn session_is_offered_only_when_codex_lists_it_for_a_tool_call() {
        let cases = [
            // Only a permanent grant: a standing rule this app never sends.
            json!({ "codex_approval_kind": "mcp_tool_call", "persist": "always" }),
            json!({ "codex_approval_kind": "mcp_tool_call", "persist": ["always"] }),
            json!({ "codex_approval_kind": "mcp_tool_call" }),
            // Not a Codex tool approval: a third-party server's own elicitation.
            json!({ "persist": "session" }),
            json!({ "codex_approval_kind": "something_else", "persist": "session" }),
            json!("session"),
            Value::Null,
        ];
        for (index, meta) in cases.into_iter().enumerate() {
            let mut state = state();
            let id = 30 + index as i64;
            let events = frame(&mut state, Some(id), "mcpServer/elicitation/request", tool_approval(meta.clone()));
            let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
                panic!("{meta}: {events:?}");
            };
            assert_eq!(choice_ids(&payload.offered_choices), ["accept", "decline", "cancel"], "{meta}");
            let pending = pending(&state, id);
            assert!(build_validated_codex_approval_response(pending, None, ApprovalChoice::AllowAlways).is_err());
            assert_eq!(
                build_validated_codex_approval_response(pending, None, ApprovalChoice::AllowOnce).unwrap(),
                json!({ "action": "accept" })
            );
        }
    }

    #[test]
    fn url_elicitations_never_offer_the_session() {
        let mut state = state();
        let events = frame(
            &mut state,
            Some(40),
            "mcpServer/elicitation/request",
            json!({
                "threadId": "root", "serverName": "auth", "mode": "url", "elicitationId": "e1",
                "message": "Sign in", "url": "https://example.com/login",
                "_meta": { "codex_approval_kind": "mcp_tool_call", "persist": "session" },
            }),
        );
        let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(choice_ids(&payload.offered_choices), ["accept", "decline", "cancel"]);
        assert!(payload.canonical_payload.ends_with("https://example.com/login"));
    }

    #[test]
    fn form_elicitations_with_tool_meta_still_ask_their_fields() {
        let mut state = state();
        let events = frame(
            &mut state,
            Some(41),
            "mcpServer/elicitation/request",
            json!({
                "threadId": "root", "turnId": "turn", "serverName": "probe", "mode": "form",
                "message": "Pick a color",
                "requestedSchema": { "type": "object", "properties": { "color": { "type": "string" } }, "required": ["color"] },
                "_meta": { "codex_approval_kind": "mcp_tool_call", "persist": "session" },
            }),
        );
        assert!(matches!(&events[..], [DriverEvent::UserInputRequested { payload }] if payload.title == "probe: Pick a color"));
        let pending = pending(&state, 41);
        // Forms are accepted by submitting answers, never by an approval button.
        assert!(build_validated_codex_approval_response(pending, None, ApprovalChoice::AllowAlways).is_err());
        assert_eq!(
            build_validated_codex_user_input_response(
                pending,
                BTreeMap::from([("color".to_string(), vec!["red".to_string()])]),
            )
            .unwrap(),
            json!({ "action": "accept", "content": { "color": "red" } })
        );
    }

    fn command_approval(extra: Value) -> Value {
        let mut params = json!({
            "threadId": "root", "turnId": "turn", "itemId": "cmd-1", "startedAtMs": 1,
            "command": "git status", "cwd": "/project",
        });
        for (key, value) in extra.as_object().unwrap() {
            params[key] = value.clone();
        }
        params
    }

    #[test]
    fn command_approval_follows_available_decisions_and_skips_standing_amendments() {
        let mut state = state();
        let events = frame(
            &mut state,
            Some(50),
            "item/commandExecution/requestApproval",
            command_approval(json!({
                "availableDecisions": [
                    "accept",
                    { "acceptWithExecpolicyAmendment": { "execpolicy_amendment": ["git", "status"] } },
                    { "applyNetworkPolicyAmendment": { "network_policy_amendment": { "host": "example.com", "action": "allow" } } },
                    "decline",
                    "cancel",
                ],
                "proposedExecpolicyAmendment": ["git", "status"],
                "proposedNetworkPolicyAmendments": [{ "host": "example.com", "action": "allow" }],
            })),
        );
        let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(choice_ids(&payload.offered_choices), ["accept", "decline", "cancel"]);
        let pending = pending(&state, 50);
        assert!(build_validated_codex_approval_response(pending, None, ApprovalChoice::AllowAlways).is_err());
        assert_eq!(
            build_validated_codex_approval_response(pending, Some("accept"), ApprovalChoice::AllowOnce).unwrap(),
            json!({ "decision": "accept" })
        );
    }

    #[test]
    fn command_approval_offers_the_session_when_codex_lists_it() {
        let mut state = state();
        let events = frame(
            &mut state,
            Some(51),
            "item/commandExecution/requestApproval",
            command_approval(json!({ "availableDecisions": ["accept", "acceptForSession", "acceptForSession", "decline", "cancel"] })),
        );
        let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(choice_ids(&payload.offered_choices), ["accept", "acceptForSession", "decline", "cancel"]);
        assert_eq!(
            build_validated_codex_approval_response(pending(&state, 51), Some("acceptForSession"), ApprovalChoice::AllowAlways).unwrap(),
            json!({ "decision": "acceptForSession" })
        );
    }

    #[test]
    fn command_approval_without_decisions_keeps_the_standard_choices() {
        for (id, extra) in [
            (52, json!({})),
            (53, json!({ "availableDecisions": null })),
            (54, json!({ "availableDecisions": [] })),
            // Malformed extras never drop the approval.
            (55, json!({ "availableDecisions": "accept", "proposedExecpolicyAmendment": "git", "proposedNetworkPolicyAmendments": 7 })),
        ] {
            let mut state = state();
            let events = frame(&mut state, Some(id), "item/commandExecution/requestApproval", command_approval(extra.clone()));
            let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
                panic!("{extra}: {events:?}");
            };
            assert_eq!(choice_ids(&payload.offered_choices), ["accept", "acceptForSession", "decline", "cancel"], "{extra}");
        }
    }

    #[test]
    fn command_approval_with_only_standing_or_unknown_decisions_can_still_be_declined() {
        let mut state = state();
        let events = frame(
            &mut state,
            Some(56),
            "item/commandExecution/requestApproval",
            command_approval(json!({ "availableDecisions": [
                { "acceptWithExecpolicyAmendment": { "execpolicy_amendment": ["npm", "test"] } },
                "somethingNew",
            ] })),
        );
        let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(choice_ids(&payload.offered_choices), ["decline", "cancel"]);
    }

    #[test]
    fn command_decisions_parse_every_codex_shape() {
        assert_eq!(CodexCommandDecision::parse(&json!("accept")), CodexCommandDecision::Accept);
        assert_eq!(CodexCommandDecision::parse(&json!("acceptForSession")), CodexCommandDecision::AcceptForSession);
        assert_eq!(CodexCommandDecision::parse(&json!("decline")), CodexCommandDecision::Decline);
        assert_eq!(CodexCommandDecision::parse(&json!("cancel")), CodexCommandDecision::Cancel);
        assert_eq!(
            CodexCommandDecision::parse(&json!({ "acceptWithExecpolicyAmendment": { "execpolicy_amendment": ["git", "status"] } })),
            CodexCommandDecision::AcceptWithExecpolicyAmendment(vec!["git".into(), "status".into()])
        );
        assert_eq!(
            CodexCommandDecision::parse(&json!({ "applyNetworkPolicyAmendment": { "network_policy_amendment": { "host": "example.com", "action": "deny" } } })),
            CodexCommandDecision::ApplyNetworkPolicyAmendment { host: "example.com".into(), action: "deny".into() }
        );
        for malformed in [
            json!("acceptAlways"),
            json!({ "acceptWithExecpolicyAmendment": { "execpolicy_amendment": [] } }),
            json!({ "acceptWithExecpolicyAmendment": { "execpolicy_amendment": ["git", 1] } }),
            json!({ "applyNetworkPolicyAmendment": { "network_policy_amendment": { "host": "example.com", "action": "maybe" } } }),
            json!(42),
        ] {
            assert_eq!(CodexCommandDecision::parse(&malformed), CodexCommandDecision::Unknown, "{malformed}");
        }
    }

    #[test]
    fn permissions_for_the_session_grant_the_requested_profile() {
        let mut state = state();
        frame(
            &mut state,
            Some(60),
            "item/permissions/requestApproval",
            json!({ "threadId": "root", "turnId": "turn", "itemId": "p1", "permissions": { "network": { "enabled": true } } }),
        );
        let pending = pending(&state, 60);
        assert_eq!(
            build_validated_codex_approval_response(pending, Some("acceptForSession"), ApprovalChoice::AllowAlways).unwrap(),
            json!({ "permissions": { "network": { "enabled": true } }, "scope": "session" })
        );
        assert_eq!(
            build_validated_codex_approval_response(pending, Some("decline"), ApprovalChoice::RejectOnce).unwrap(),
            json!({ "permissions": {}, "scope": "turn" })
        );
    }

    #[test]
    fn granular_approval_policy_matches_the_codex_schema() {
        let policy = AskForApproval::Granular {
            granular: GranularApproval {
                sandbox_approval: true,
                rules: true,
                mcp_elicitations: true,
                skill_approval: false,
                request_permissions: true,
            },
        };
        let wire = serde_json::to_value(&policy).unwrap();
        assert_eq!(
            wire,
            json!({ "granular": { "sandbox_approval": true, "rules": true, "mcp_elicitations": true,
                                  "skill_approval": false, "request_permissions": true } })
        );
        // A reply naming a granular policy (optional fields left out) reads back.
        let parsed: AskForApproval = serde_json::from_value(
            json!({ "granular": { "sandbox_approval": false, "rules": true, "mcp_elicitations": true } }),
        )
        .unwrap();
        assert!(matches!(parsed, AskForApproval::Granular { granular } if !granular.sandbox_approval && !granular.request_permissions));
        assert!(matches!(serde_json::from_value::<AskForApproval>(json!("on-request")).unwrap(), AskForApproval::Simple(mode) if mode == "on-request"));
    }

    #[test]
    fn turn_sandbox_keeps_the_users_network_setting_only_in_auto_and_smart() {
        let workspace = |network: bool| {
            json!({ "type": "workspaceWrite", "writableRoots": ["/project"], "networkAccess": network })
        };
        for mode in [ApprovalMode::AutoWorkspace, ApprovalMode::Smart] {
            assert_eq!(build_turn_sandbox_policy(mode, "/project", true), workspace(true));
            assert_eq!(build_turn_sandbox_policy(mode, "/project", false), workspace(false));
        }
        assert_eq!(build_turn_sandbox_policy(ApprovalMode::Manual, "/project", true), workspace(false));
        assert_eq!(build_turn_sandbox_policy(ApprovalMode::Manual, "/project", false), workspace(false));
        assert_eq!(
            build_turn_sandbox_policy(ApprovalMode::FullControl, "/project", false),
            json!({ "type": "dangerFullAccess" })
        );
    }

    #[test]
    fn configured_network_access_prefers_the_thread_policy_then_the_config() {
        let config_on = json!({ "config": { "sandbox_workspace_write": { "network_access": true } } });
        let config_off = json!({ "config": { "sandbox_workspace_write": { "network_access": false } } });
        let thread = |sandbox: Value| json!({ "thread": { "id": "t" }, "sandbox": sandbox });

        assert!(configured_network_access(&thread(json!({ "type": "workspaceWrite", "networkAccess": true })), None));
        // The thread's resolved policy (managed requirements included) wins over the raw config.
        assert!(!configured_network_access(
            &thread(json!({ "type": "workspaceWrite", "networkAccess": false })),
            Some(&config_on)
        ));
        assert!(!configured_network_access(&thread(json!({ "type": "workspaceWrite" })), Some(&config_on)));
        // A thread started in Full Control or downgraded to read-only falls back to the config.
        assert!(configured_network_access(&thread(json!({ "type": "dangerFullAccess" })), Some(&config_on)));
        assert!(configured_network_access(&thread(json!({ "type": "readOnly", "networkAccess": false })), Some(&config_on)));
        assert!(!configured_network_access(&thread(json!({ "type": "dangerFullAccess" })), Some(&config_off)));
        assert!(!configured_network_access(&thread(json!({ "type": "dangerFullAccess" })), None));
        // Malformed values read as off.
        assert!(!configured_network_access(&thread(json!({ "type": "workspaceWrite", "networkAccess": "yes" })), None));
        assert!(!configured_network_access(
            &json!({}),
            Some(&json!({ "config": { "sandbox_workspace_write": { "network_access": "true" } } }))
        ));
    }

    #[test]
    fn dynamic_tool_calls_are_reported_like_mcp_calls() {
        let mut state = state();
        let started = frame(
            &mut state,
            None,
            "item/started",
            json!({ "threadId": "root", "turnId": "turn", "item": {
                "type": "dynamicToolCall", "id": "d1", "namespace": "browser", "tool": "navigate",
                "arguments": { "url": "https://example.com", "token": "sk-1234567890abcdef1234" }, "status": "inProgress",
            } }),
        );
        let [DriverEvent::ToolStarted { tool_call_id, tool_name, input, .. }] = &started[..] else {
            panic!("{started:?}");
        };
        assert_eq!((tool_call_id.as_str(), tool_name.as_str()), ("d1", "browser.navigate"));
        assert!(!input.to_string().contains("sk-1234567890abcdef1234"));

        let completed = frame(
            &mut state,
            None,
            "item/completed",
            json!({ "threadId": "root", "turnId": "turn", "item": {
                "type": "dynamicToolCall", "id": "d1", "namespace": "browser", "tool": "navigate",
                "arguments": {}, "status": "completed", "success": true,
                "contentItems": [{ "type": "inputText", "text": "Opened example.com" }, { "type": "inputImage", "imageUrl": "data:image/png;base64,AAAA" }],
            } }),
        );
        assert!(matches!(
            &completed[..],
            [DriverEvent::ToolCompleted { tool_call_id, succeeded: true, output_summary: Some(summary), .. }]
                if tool_call_id == "d1" && summary == "Opened example.com"
        ), "{completed:?}");

        let failed = frame(
            &mut state,
            None,
            "item/completed",
            json!({ "threadId": "root", "turnId": "turn", "item": {
                "type": "dynamicToolCall", "id": "d2", "tool": "click", "arguments": {}, "status": "completed", "success": false,
                "contentItems": [],
            } }),
        );
        assert!(matches!(&failed[..], [DriverEvent::ToolCompleted { succeeded: false, .. }]), "{failed:?}");
    }
}
