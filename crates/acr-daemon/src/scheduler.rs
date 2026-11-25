use std::collections::VecDeque;

use acr_core::causal::{CausalBranchContext, CausalChainBudget, WakeDecision};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{ClientRequestId, OperationId, RootCausalId, SeatId};
use acr_core::runtime::{OperationKind, ThreadScope};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

/// Scheduling priority class — human prompts always preempt agent wakes (§5.2, P1-7).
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
    pub operation_id: OperationId,
    pub seat_id: SeatId,
    pub client_request_id: ClientRequestId,
    pub target_thread: ThreadScope,
    pub kind: OperationKind,
    pub priority: DispatchPriority,
    pub root_causal_id: RootCausalId,
    pub payload_text: String,
}

#[derive(Default)]
struct SchedulerInner {
    human_direct: VecDeque<ScheduledItem>,
    human_project_talk: VecDeque<ScheduledItem>,
    agent_wakes: VecDeque<ScheduledItem>,
    draining: bool,
}

/// Unified priority scheduler owned under ONE mutex authority (eliminates dual-lock race, P1-7).
#[derive(Default)]
pub struct UnifiedScheduler {
    inner: Mutex<SchedulerInner>,
}

impl UnifiedScheduler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Stops new dispatch admissions during graceful daemon shutdown (P1-17).
    pub async fn stop_admission(&self) {
        self.inner.lock().await.draining = true;
    }

    pub async fn is_draining(&self) -> bool {
        self.inner.lock().await.draining
    }

    /// Enqueues an already-persisted human operation under the single scheduler authority.
    pub async fn enqueue_human(&self, item: ScheduledItem) -> CoreResult<()> {
        let mut inner = self.inner.lock().await;
        if inner.draining {
            return Err(CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "daemon scheduler is draining for shutdown",
            ));
        }
        match item.priority {
            DispatchPriority::HumanDirect => inner.human_direct.push_back(item),
            DispatchPriority::HumanProjectTalk => inner.human_project_talk.push_back(item),
            DispatchPriority::AgentWake => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "agent wakes must use enqueue_agent_wake with causal reservation",
                ));
            }
        }
        Ok(())
    }

    /// Atomically reserves wake budget on the causal root before queueing an inter-agent wake (P1-7).
    pub async fn enqueue_agent_wake(
        &self,
        item: ScheduledItem,
        branch: &CausalBranchContext,
        budget: &mut CausalChainBudget,
    ) -> CoreResult<WakeDecision> {
        let mut inner = self.inner.lock().await;
        if inner.draining {
            return Err(CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "daemon scheduler is draining for shutdown",
            ));
        }
        let decision = budget.try_reserve_wake(branch, &item.seat_id);
        if matches!(decision, WakeDecision::AllowWake) {
            inner.agent_wakes.push_back(item);
        }
        Ok(decision)
    }

    /// Atomically pops the next highest-priority item: HumanDirect > HumanProjectTalk > AgentWake.
    /// Returns `None` once shutdown draining has started (P1-17).
    pub async fn pop_next(&self) -> Option<ScheduledItem> {
        let mut inner = self.inner.lock().await;
        if inner.draining {
            return None;
        }
        if let Some(item) = inner.human_direct.pop_front() {
            return Some(item);
        }
        if let Some(item) = inner.human_project_talk.pop_front() {
            return Some(item);
        }
        inner.agent_wakes.pop_front()
    }

    pub async fn pending_len(&self) -> usize {
        let inner = self.inner.lock().await;
        inner.human_direct.len() + inner.human_project_talk.len() + inner.agent_wakes.len()
    }
}
