//! Shared read-only view for world_list_agents and world_look. Callers decide visibility
//! before adding these fields. No CLI probes, transcript reads or account identifiers.
use super::*;
use crate::workspaces::ResolvedPeerPaths;
use acr_core::ledgers::AccountQuotaRecord;
use acr_core::runtime::{DerivedAnimationState, SeatRuntimeSnapshot};

pub(super) struct PeerDirectory {
    paths: HashMap<SeatId, ResolvedPeerPaths>,
    runtime: HashMap<SeatId, SeatRuntimeSnapshot>,
    held: Vec<SeatId>,
    windows: Vec<AccountQuotaRecord>,
}

impl WorldToolHandler {
    pub(super) async fn peer_directory(
        &self,
        scoped: bool,
        seats: &[SeatInstance],
        projects: &HashMap<String, acr_core::domain::ProjectPod>,
    ) -> CoreResult<PeerDirectory> {
        let paths = self.resolve_peer_paths(scoped, seats, projects).await?;
        let (runtime, held) = match &self.runtime {
            Some(manager) => (
                manager.all_snapshots().await,
                manager.quota_held_seats().await,
            ),
            None => (Vec::new(), Vec::new()),
        };
        let now = chrono::Utc::now();
        let mut windows = self.store.list_account_quotas().await?;
        windows.retain(|w| {
            w.account_id == "local"
                && w.utilization.is_some()
                && w.resets_at.is_none_or(|at| at > now)
                && !w.limit_bucket.starts_with("by_id:")
        });
        Ok(PeerDirectory {
            paths,
            runtime: runtime
                .into_iter()
                .map(|s| (s.seat_id.clone(), s))
                .collect(),
            held,
            windows,
        })
    }
}

impl PeerDirectory {
    pub(super) fn entry(&self, seat: &SeatInstance) -> Value {
        let live = self.runtime.get(&seat.seat_id);
        let limited = self.held.contains(&seat.seat_id);
        let status = match live.map(|s| s.derived_animation) {
            _ if seat.user_paused => "paused",
            _ if seat.user_asleep => "asleep",
            Some(DerivedAnimationState::AwaitingApproval) => "awaiting_approval",
            Some(DerivedAnimationState::RunningTurn) => "running",
            _ if limited => "quota_limited",
            Some(_) => "idle",
            None => "unknown",
        };
        let provider = crate::history::quota_source(seat.harness).map(|(provider, _)| provider);
        let quota: Vec<_> = self.windows.iter()
            .filter(|w| Some(w.provider.as_str()) == provider)
            .map(|w| json!({
                "bucket": w.limit_bucket,
                "remainingPercent": w.utilization.map(|u| ((1.0 - u).clamp(0.0, 1.0) * 10000.0).round() / 100.0),
                "resetAt": w.resets_at,
                "observedAt": w.observed_at,
            }))
            .collect();
        let mut entry = json!({
            "seatId": seat.seat_id,
            "displayName": seat.display_name,
            "role": seat.seat_role,
            "modelFamily": seat.canonical_model_family,
            "model": seat.model_slug,
            "harness": seat.harness,
            "status": status,
            "transport": live.map(|s| s.transport),
            "quotaWindows": quota,
        });
        if let Some((_, reset_at)) = live.filter(|_| limited).and_then(|s| s.auth_state.limit()) {
            entry["usageLimit"] = json!({ "resetAt": reset_at });
        }
        if let Some(paths) = self.paths.get(&seat.seat_id) {
            if let Some(ws) = &paths.workspace_path {
                entry["workspacePath"] = json!(ws);
            }
            if let Some(sp) = &paths.session_path {
                entry["sessionPath"] = json!(sp);
            }
        }
        entry
    }
}
