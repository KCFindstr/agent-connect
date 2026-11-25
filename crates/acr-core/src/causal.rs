use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::error::RejectionCode;
use crate::ids::{DeliveryId, ProjectId, RootCausalId, SeatId};

/// Per-branch causal lineage carried on every outbox wake evaluation (P1-7).
/// Separating `branch_ancestors` from the root-wide `wakes_used` ensures sibling
/// branches do not false-positive as cycles while cycles on a branch degrade cleanly.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CausalBranchContext {
    pub root_id: RootCausalId,
    pub parent_delivery_id: Option<DeliveryId>,
    pub branch_ancestors: Vec<SeatId>,
}

/// Server-owned causal-chain wake budget preventing `A -> B -> C -> A` wake storms (§6.4, P1-7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CausalChainBudget {
    pub root_id: RootCausalId,
    pub max_wakes: u32,
    pub wakes_used: u32,
    pub visited_seats: Vec<SeatId>,
    pub created_at: DateTime<Utc>,
}

impl CausalChainBudget {
    pub const DEFAULT_MAX_WAKES: u32 = 6;

    pub fn new(root_id: RootCausalId, origin_seat: Option<SeatId>) -> Self {
        let mut visited_seats = Vec::new();
        if let Some(seat) = origin_seat {
            visited_seats.push(seat);
        }
        Self {
            root_id,
            max_wakes: Self::DEFAULT_MAX_WAKES,
            wakes_used: 0,
            visited_seats,
            created_at: Utc::now(),
        }
    }

    /// Evaluates AND atomically reserves one wake slot on this root budget (P1-7).
    /// Must execute inside the single serialized SQLite writer transaction in production.
    pub fn try_reserve_wake(
        &mut self,
        branch: &CausalBranchContext,
        target_seat_id: &str,
    ) -> WakeDecision {
        if branch.root_id != self.root_id {
            return WakeDecision::DegradeToPassive {
                code: RejectionCode::InvalidInput,
                reason: format!(
                    "branch root `{}` does not match budget root `{}`",
                    branch.root_id, self.root_id
                ),
            };
        }
        if branch.branch_ancestors.iter().any(|s| s == target_seat_id) {
            return WakeDecision::DegradeToPassive {
                code: RejectionCode::CycleDetected,
                reason: format!("seat `{target_seat_id}` already visited on causal branch"),
            };
        }
        if self.wakes_used >= self.max_wakes {
            return WakeDecision::DegradeToPassive {
                code: RejectionCode::BudgetExhausted,
                reason: format!(
                    "causal chain `{}` reached max wakes ({})",
                    self.root_id, self.max_wakes
                ),
            };
        }
        self.wakes_used += 1;
        if !self.visited_seats.iter().any(|s| s == target_seat_id) {
            self.visited_seats.push(target_seat_id.to_string());
        }
        WakeDecision::AllowWake
    }
}

/// Outcome of evaluating a cross-seat wake request (P0-7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum WakeDecision {
    AllowWake,
    DegradeToPassive { code: RejectionCode, reason: String },
}

/// Durable reservation record returned when a wake is committed in the outbox transaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeReservation {
    pub root_id: RootCausalId,
    pub target_seat_id: SeatId,
    pub wake_sequence: u32,
    pub coalesce_until: DateTime<Utc>,
}

/// Coalescing debounce window for repeated `@mentions` to the same seat (§6.4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebouncePolicy {
    pub window_seconds: u32,
}

impl Default for DebouncePolicy {
    fn default() -> Self {
        Self { window_seconds: 30 }
    }
}

/// Per-Pod resource & cost protection budgets (§6.4, P1-14 safe integer bounds).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodBudgetConfig {
    pub project_id: ProjectId,
    pub max_turns_per_hour: Option<u32>,
    pub max_tokens_per_hour: Option<i64>,
    pub max_spend_usd_per_day: Option<f64>,
}

/// Live consumption telemetry for a Project Pod's budget meter.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodBudgetSnapshot {
    pub project_id: ProjectId,
    pub turns_last_hour: u32,
    pub tokens_last_hour: i64,
    pub spend_usd_today: f64,
    pub paused_by_budget: bool,
    pub config: PodBudgetConfig,
}
