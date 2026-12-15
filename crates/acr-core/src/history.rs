use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::activity::ActivityKind;
use crate::domain::HarnessKind;
use crate::ledgers::QuotaConfidence;
use crate::runtime::{
    ApprovalChoice, ApprovalDecisionState, ApprovalDeliveryState, ApprovalRiskClass, OperationKind,
    OperationState,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageQuery {
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
    pub bucket: UsageBucket,
    pub utc_offset_minutes: i32,
    pub group_by: Vec<UsageGroup>,
    pub project_id: Option<String>,
    pub seat_id: Option<String>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageBucket {
    None,
    Hour,
    Day,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageGroup {
    Project,
    Seat,
    Harness,
    Model,
    Child,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRow {
    pub keys: BTreeMap<String, Option<String>>,
    pub bucket_start: Option<DateTime<Utc>>,
    pub turns: i64,
    #[serde(flatten)]
    pub tokens: TokenCounts,
    pub cost_usd: Option<f64>,
    pub unpriced_turns: i64,
}

#[derive(Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TokenCounts {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnQuery {
    pub project_id: Option<String>,
    pub seat_id: Option<String>,
    pub kinds: Option<Vec<OperationKind>>,
    pub states: Option<Vec<OperationState>>,
    pub from: Option<DateTime<Utc>>,
    pub to: Option<DateTime<Utc>>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum HistoryPrincipal {
    Desktop,
    Device {
        device_label: Option<String>,
    },
    Agent {
        seat_id: String,
        root_id: Option<String>,
    },
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalCounts {
    pub count: i64,
    pub denied: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRow {
    pub op_id: String,
    pub seat_id: String,
    pub project_id: String,
    pub kind: OperationKind,
    pub state: OperationState,
    pub created_at: DateTime<Utc>,
    pub started_at: Option<DateTime<Utc>>,
    pub terminal_at: Option<DateTime<Utc>>,
    pub queued_ms: Option<i64>,
    pub duration_ms: Option<i64>,
    pub requested_model: Option<String>,
    pub actual_model: Option<String>,
    pub effort: Option<String>,
    pub tokens: Option<TokenCounts>,
    pub cost_usd: Option<f64>,
    pub tool_counts: BTreeMap<String, i64>,
    pub approvals: ApprovalCounts,
    pub error_code: Option<crate::error::RejectionCode>,
    pub started_by: Option<HistoryPrincipal>,
    pub attachments: Vec<crate::policy::PromptAttachment>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStats {
    pub counts_by_state: BTreeMap<String, i64>,
    pub p50_duration_ms: Option<i64>,
    pub p90_duration_ms: Option<i64>,
    pub tool_totals: BTreeMap<String, i64>,
    pub other_tool_calls: i64,
    pub approvals_by_risk: BTreeMap<String, i64>,
    pub approvals_by_decision: BTreeMap<String, i64>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalHistoryQuery {
    pub project_id: Option<String>,
    pub seat_id: Option<String>,
    pub risk: Option<ApprovalRiskClass>,
    pub decision: Option<ApprovalChoice>,
    pub from: Option<DateTime<Utc>>,
    pub to: Option<DateTime<Utc>>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalHistoryRow {
    pub approval_id: String,
    pub seat_id: String,
    pub title: String,
    pub risk: ApprovalRiskClass,
    pub chosen: Option<ApprovalChoice>,
    pub decision_state: ApprovalDecisionState,
    pub delivery_state: ApprovalDeliveryState,
    pub decided_by: Option<ApprovalHistoryDecider>,
    pub created_at: DateTime<Utc>,
    pub decided_at: Option<DateTime<Utc>>,
    pub wait_ms: Option<i64>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActivityPageQuery {
    pub project_id: Option<String>,
    pub seat_id: Option<String>,
    pub kinds: Option<Vec<ActivityKind>>,
    pub text: Option<String>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuotaHistoryQuery {
    pub provider: String,
    pub account_id: String,
    pub bucket: String,
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderUsageQuery {
    pub harness: HarnessKind,
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsage {
    pub harness: HarnessKind,
    pub read_at: DateTime<Utc>,
    pub daily: Option<Vec<ProviderDailyUsage>>,
    pub lifetime_tokens: Option<i64>,
    pub session: Option<ProviderSessionUsage>,
    pub windows: Vec<ProviderUsageWindow>,
    pub note: Option<String>,
}

impl ProviderUsage {
    pub fn empty(harness: HarnessKind, note: Option<String>) -> Self {
        Self {
            harness,
            read_at: Utc::now(),
            daily: None,
            lifetime_tokens: None,
            session: None,
            windows: Vec::new(),
            note,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDailyUsage {
    pub date: chrono::NaiveDate,
    pub tokens: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSessionUsage {
    pub total_cost_usd: Option<f64>,
    pub total_lines_added: Option<i64>,
    pub total_lines_removed: Option<i64>,
    pub model_usage: BTreeMap<String, ProviderModelUsage>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelUsage {
    pub input: Option<i64>,
    pub output: Option<i64>,
    pub cache_read: Option<i64>,
    pub cache_write: Option<i64>,
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsageWindow {
    pub bucket: String,
    pub utilization: Option<f64>,
    pub resets_at: Option<DateTime<Utc>>,
    pub window_minutes: Option<u32>,
    pub confidence: QuotaConfidence,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum ApprovalHistoryDecider {
    Principal(HistoryPrincipal),
    CliReviewer(CliReviewer),
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CliReviewer {
    CliReviewer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchKind {
    Chat,
    Turn,
    Whiteboard,
    Quest,
    Message,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchQuery {
    pub query: String,
    pub project_id: Option<String>,
    pub seat_id: Option<String>,
    pub kinds: Option<Vec<SearchKind>>,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub id: String,
    pub kind: SearchKind,
    pub project_id: Option<String>,
    pub seat_id: Option<String>,
    pub title: String,
    pub snippet: String,
    pub ranges: Vec<(usize, usize)>,
    pub at: DateTime<Utc>,
    pub thread_key: Option<String>,
    pub entry_id: Option<String>,
    pub turn_id: Option<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub items: Vec<SearchHit>,
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub incomplete: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatHistoryAroundQuery {
    pub thread_key: String,
    pub entry_id: String,
    pub before: u32,
    pub after: u32,
}

#[cfg(feature = "sqlite")]
#[derive(Debug, Serialize)]
pub struct ChatHistoryAroundResult {
    pub entries: Vec<crate::sqlite::chat::ChatEntry>,
}
