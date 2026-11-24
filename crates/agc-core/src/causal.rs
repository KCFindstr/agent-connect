use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::error::RejectionCode;
use crate::ids::{ProjectId, RootCausalId, SeatId};

/// Server-owned causal-chain wake budget preventing `A -> B -> C -> A` wake storms (§6.4).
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

    /// Evaluates whether waking `target_seat_id` is allowed within budget & cycle checks.
    pub fn evaluate_wake(&self, target_seat_id: &str) -> WakeDecision {
        if self.visited_seats.iter().any(|s| s == target_seat_id) {
            return WakeDecision::DegradeToPassive {
                code: RejectionCode::CycleDetected,
                reason: format!("seat {target_seat_id} already visited in causal chain"),
            };
        }
        if self.wakes_used >= self.max_wakes {
            return WakeDecision::DegradeToPassive {
                code: RejectionCode::BudgetExhausted,
                reason: format!(
                    "causal chain {} reached max wakes ({})",
                    self.root_id, self.max_wakes
                ),
            };
        }
        WakeDecision::AllowWake
    }
}

/// Outcome of evaluating a cross-seat wake request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WakeDecision {
    AllowWake,
    DegradeToPassive { code: RejectionCode, reason: String },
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

/// Per-Pod resource & cost protection budgets (§6.4).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodBudgetConfig {
    pub project_id: ProjectId,
    pub max_turns_per_hour: Option<u32>,
    pub max_tokens_per_hour: Option<u64>,
    pub max_spend_usd_per_day: Option<f64>,
}

/// Live consumption telemetry for a Project Pod's budget meter.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodBudgetSnapshot {
    pub project_id: ProjectId,
    pub turns_last_hour: u32,
    pub tokens_last_hour: u64,
    pub spend_usd_today: f64,
    pub paused_by_budget: bool,
    pub config: PodBudgetConfig,
}
