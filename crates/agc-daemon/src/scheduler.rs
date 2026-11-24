use std::collections::VecDeque;

use agc_core::causal::{CausalChainBudget, WakeDecision};
use agc_core::ids::{ClientRequestId, RootCausalId, SeatId};
use agc_core::runtime::OperationKind;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

/// Scheduling priority class — human prompts always preempt agent wakes (§5.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchPriority {
    HumanDirect = 0,
    HumanProjectTalk = 1,
    AgentWake = 2,
}

/// Queued dispatch intent awaiting a seat's exclusive Operation Slot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledItem {
    pub seat_id: SeatId,
    pub client_request_id: ClientRequestId,
    pub kind: OperationKind,
    pub priority: DispatchPriority,
    pub root_causal_id: RootCausalId,
    pub payload_text: String,
    pub target_child_thread_id: Option<String>,
}

/// Unified priority scheduler for prompts, slash commands, and causal-gated wakes (§5.2).
#[derive(Default)]
pub struct UnifiedScheduler {
    human_queue: Mutex<VecDeque<ScheduledItem>>,
    wake_queue: Mutex<VecDeque<ScheduledItem>>,
}

impl UnifiedScheduler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Enqueues a human-originated prompt or command (preempts agent wakes).
    pub async fn enqueue_human(&self, item: ScheduledItem) {
        self.human_queue.lock().await.push_back(item);
    }

    /// Evaluates causal budget before queueing an inter-agent wake.
    pub async fn enqueue_agent_wake(
        &self,
        item: ScheduledItem,
        budget: &CausalChainBudget,
    ) -> WakeDecision {
        let decision = budget.evaluate_wake(&item.seat_id);
        if matches!(decision, WakeDecision::AllowWake) {
            self.wake_queue.lock().await.push_back(item);
        }
        decision
    }

    /// Dequeues the next highest-priority item (human items strictly first).
    pub async fn pop_next(&self) -> Option<ScheduledItem> {
        if let Some(human) = self.human_queue.lock().await.pop_front() {
            return Some(human);
        }
        self.wake_queue.lock().await.pop_front()
    }
}
