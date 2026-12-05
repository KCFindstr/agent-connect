use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::error::RejectionCode;
use crate::ids::{DeliveryId, RootCausalId, SeatId};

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

/// Legacy in-memory scheduler lineage. Durable agent wakes use the project token bucket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CausalChainBudget {
    pub root_id: RootCausalId,
    pub wakes_used: u32,
    pub visited_seats: Vec<SeatId>,
    pub created_at: DateTime<Utc>,
}

impl CausalChainBudget {
    pub fn new(root_id: RootCausalId, origin_seat: Option<SeatId>) -> Self {
        let mut visited_seats = Vec::new();
        if let Some(seat) = origin_seat {
            visited_seats.push(seat);
        }
        Self {
            root_id,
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
        self.wakes_used = self.wakes_used.saturating_add(1);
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
        Self { window_seconds: 5 }
    }
}
