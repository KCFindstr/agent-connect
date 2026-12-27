use crate::chat::broadcast_entry;
use crate::{DaemonEvent, DaemonHandle};
use acr_core::error::CoreResult;
use acr_core::history::HistoryPage;
use acr_core::inbox::{CausalChain, ChainQuery, InboxItem, StoppedChains};
use acr_core::policy::Principal;
use acr_core::sqlite::SqliteStore;
use chrono::Utc;
use tokio::sync::broadcast;

/// Announces new and changed messages. The stored cards go to both sides first, so a client that
/// only hears of a message after its delivery still shows it in the right place.
pub(crate) async fn broadcast_inbox(
    store: &SqliteStore,
    tx: &broadcast::Sender<DaemonEvent>,
    items: &[InboxItem],
) {
    let epoch = store.daemon_epoch();
    for item in items {
        for side in ["to", "from"] {
            if let Ok(Some(entry)) = store
                .chat_user_entry(&format!("xchg:{}:{side}", item.id))
                .await
            {
                broadcast_entry(tx, epoch, entry);
            }
        }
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
