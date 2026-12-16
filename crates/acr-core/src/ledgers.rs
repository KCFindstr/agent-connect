//! Four strictly separated measurement ledgers (§5.3, §8.2, P1-11):
//! 1. Provider Quota Ledger (`account_quotas`)
//! 2. Usage & Cost Ledger (`usage_samples`)
//! 3. Context Fill State (`session_context_metrics`)
//! 4. Model-Family Career & Rewards (`reward_events` + derived `model_career_view`)

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::domain::HarnessKind;
use crate::ids::{ConnGen, DaemonEpoch, SeatId};

/// Honesty / confidence level for provider account quota readings (§5.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaConfidence {
    Authoritative,
    Estimated,
    Stale,
    Unavailable,
}

/// Explicit accounting semantics for deduplicating usage observations (P1-11).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageAccountingMode {
    /// Incremental turn/step delta deduplicated by `(seat_id, harness_turn_id, child_key, source_frame_id)`.
    Delta,
    /// Monotonic session/turn cumulative watermark (replaces prior lower watermark for same turn/child).
    CumulativeWatermark,
}

/// Provenance of a usage sample's USD amount.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageCostSource {
    Reported,
    None,
}

impl UsageCostSource {
    pub fn from_cost(cost_usd: Option<f64>) -> Self {
        if cost_usd.is_some() {
            Self::Reported
        } else {
            Self::None
        }
    }
}

/// Ledger 1: Provider Account Quota record (`account_quotas`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountQuotaRecord {
    pub provider: String,
    pub account_id: String,
    pub limit_bucket: String,
    /// Fraction in `[0.0, 1.0]` when available.
    pub utilization: Option<f64>,
    pub resets_at: Option<DateTime<Utc>>,
    pub source: String,
    pub observed_at: DateTime<Utc>,
    pub confidence: QuotaConfidence,
}

/// Suffix of Codex cumulative usage watermark keys whose `input_tokens` exclude cached input.
pub const CODEX_NET_WATERMARK_SUFFIX: &str = "-net-cum";
/// Suffix of the v0.1.1 Codex watermark keys, whose `input_tokens` still include cached input.
pub const CODEX_GROSS_WATERMARK_SUFFIX: &str = "-cum";

/// Ledger 2: Deduplicated Usage & Cost sample (`usage_samples`, P1-11 & P1-14).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSample {
    pub id: String,
    pub seat_id: SeatId,
    pub harness: HarnessKind,
    /// Requested model, retained under its original wire name.
    pub model_slug: String,
    #[serde(default)]
    pub actual_model: Option<String>,
    pub harness_turn_id: String,
    pub child_id: Option<String>,
    /// Canonical non-null child key (`""` for root turn, explicit child ID for subagents).
    pub child_key: String,
    /// Unique vendor frame/event ID or monotonic watermark preventing replay double-counts.
    pub source_frame_id: String,
    pub accounting_mode: UsageAccountingMode,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    /// Provider-reported USD, retained under its original wire name.
    pub estimated_cost_usd: Option<f64>,
    pub cost_source: UsageCostSource,
    pub is_cumulative: bool,
    pub observed_at: DateTime<Utc>,
}

/// Ledger 3: Live Session Context Window Fill State (`session_context_metrics`, P1-11).
/// Strictly separate from account-level quota and fenced by `(daemon_epoch, conn_gen)`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionContextMetrics {
    pub seat_id: SeatId,
    pub harness_session_id: String,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub context_tokens_used: i64,
    pub context_window_limit: i64,
    pub fill_ratio: f64,
    pub updated_at: DateTime<Utc>,
}

/// Snack / reward treat types awarded by the Guild Master (§8.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnackType {
    GuildCoin,
    ManaParfait,
    HoneyScone,
    MvpCrown,
}

/// Ledger 4a: Immutable append-only reward event (`reward_events`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewardEvent {
    pub reward_id: String,
    pub harness: HarnessKind,
    pub model_slug: String,
    pub canonical_model_family: String,
    pub seat_id: SeatId,
    pub amount: i64,
    pub snack_type: SnackType,
    pub rating: Option<u8>,
    pub note: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Ledger 4b: Derived aggregate career summary (`model_career_view`).
/// `coins_balance` is strictly derived from `reward_events`, never a mutable counter.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCareerView {
    pub canonical_model_family: String,
    pub coins_balance: i64,
    pub total_rewards_count: i64,
    pub average_rating: Option<f64>,
    pub last_rewarded_at: Option<DateTime<Utc>>,
}
