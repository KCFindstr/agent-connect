use acr_core::activity::ActivityKind;
use acr_core::sqlite::SqliteStore;
use tokio::sync::broadcast;

use crate::events::DaemonEvent;

pub(crate) async fn record_and_broadcast_activity(
    store: &SqliteStore,
    events_tx: &broadcast::Sender<DaemonEvent>,
    kind: ActivityKind,
    project_id: Option<&str>,
    seat_id: Option<&str>,
    title: impl Into<String>,
    detail: Option<String>,
) {
    let seat_id = seat_id.map(str::to_owned);
    let project_id = match (project_id, &seat_id) {
        (Some(project), _) => Some(project.to_owned()),
        (None, Some(seat)) => match store.get_seat(seat).await {
            Ok(seat) => Some(seat.project_id),
            Err(err) => {
                tracing::warn!(?kind, error = %err, "could not resolve activity seat project");
                return;
            }
        },
        (None, None) => None,
    };
    match store
        .append_activity(kind, project_id, seat_id, title, detail)
        .await
    {
        Ok(entry) => {
            let _ = events_tx.send(DaemonEvent::ActivityLogged {
                entry,
                daemon_epoch: Some(store.daemon_epoch()),
            });
        }
        Err(err) => tracing::warn!(?kind, error = %err, "could not persist activity"),
    }
}
