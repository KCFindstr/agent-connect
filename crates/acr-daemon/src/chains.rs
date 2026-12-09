use crate::{DaemonEvent, DaemonHandle};
use acr_core::error::CoreResult;
use acr_core::history::HistoryPage;
use acr_core::inbox::{CausalChain, ChainQuery, InboxItem, StoppedChains};
use acr_core::policy::Principal;
use chrono::Utc;
use tokio::sync::broadcast;

pub(crate) fn broadcast_inbox(
    tx: &broadcast::Sender<DaemonEvent>,
    epoch: i64,
    items: &[InboxItem],
) {
    for item in items {
        let preview = item
            .text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(80)
            .collect();
        let _ = tx.send(DaemonEvent::AgentMessageSent {
            daemon_epoch: epoch,
            from_seat_id: item.from_seat_id.clone(),
            to_seat_id: item.target_seat_id.clone(),
            mode: item.kind,
            preview,
            text: Some(item.text.clone()),
            inbox_id: Some(item.id.clone()),
            inbox_state: Some(item.state),
            root_id: Some(item.root_id.clone()),
        });
    }
}

impl DaemonHandle {
    pub async fn list_causal_chains(
        &self,
        principal: &Principal,
        query: &ChainQuery,
    ) -> CoreResult<HistoryPage<CausalChain>> {
        self.store().list_causal_chains(principal, query).await
    }

    pub async fn stop_causal_chain(
        &self,
        principal: &Principal,
        root: &str,
    ) -> CoreResult<CausalChain> {
        let chain = self
            .store()
            .stop_causal_chain(principal, root, Utc::now())
            .await?;
        self.runtime().notify_dispatch();
        Ok(chain)
    }

    pub async fn stop_all_causal_chains(
        &self,
        principal: &Principal,
        project: Option<&str>,
    ) -> CoreResult<StoppedChains> {
        let stopped = self
            .store()
            .stop_all_causal_chains(principal, project, Utc::now())
            .await?;
        self.runtime().notify_dispatch();
        Ok(StoppedChains { stopped })
    }
}
