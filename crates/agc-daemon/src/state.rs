use std::collections::HashMap;
use std::sync::Arc;

use agc_core::commands::{
    CommandCatalog, CommandInvokeRequest, CommandInvokeResponse, CompletionCandidate,
};
use agc_core::domain::{ApprovalMode, CollaborationMode};
use agc_core::error::{CoreError, CoreResult, RejectionCode};
use agc_core::ids::{CatalogRevision, DaemonEpoch, ProjectId, SeatId};
use agc_core::policy::ApprovalDecisionRequest;
use agc_core::runtime::SeatRuntimeSnapshot;
use agc_core::store::{CampusSnapshot, SCHEMA_VERSION};
use agc_drivers::DriverRegistry;
use chrono::Utc;
use tokio::sync::RwLock;

use crate::config::DaemonConfig;
use crate::scheduler::UnifiedScheduler;
use crate::worktree::WorktreeManager;

/// Shared in-memory runtime view owned by the daemon (backed by SQLite WAL).
#[derive(Default)]
struct RuntimeState {
    seats: HashMap<SeatId, SeatRuntimeSnapshot>,
    catalogs: HashMap<SeatId, CommandCatalog>,
}

/// Primary handle used by Tauri IPC, Local IPC (`agc mcp serve`), and Companion HTTP/WS.
#[derive(Clone)]
pub struct DaemonHandle {
    config: Arc<DaemonConfig>,
    daemon_epoch: DaemonEpoch,
    drivers: Arc<RwLock<DriverRegistry>>,
    scheduler: Arc<UnifiedScheduler>,
    worktrees: Arc<WorktreeManager>,
    runtime: Arc<RwLock<RuntimeState>>,
}

impl DaemonHandle {
    /// Bootstraps the daemon state with a fresh monotonic epoch.
    pub async fn bootstrap(config: DaemonConfig) -> CoreResult<Self> {
        let worktrees = WorktreeManager::new(config.worktrees_dir.clone());
        Ok(Self {
            config: Arc::new(config),
            daemon_epoch: 1,
            drivers: Arc::new(RwLock::new(DriverRegistry::new())),
            scheduler: Arc::new(UnifiedScheduler::new()),
            worktrees: Arc::new(worktrees),
            runtime: Arc::new(RwLock::new(RuntimeState::default())),
        })
    }

    pub fn config(&self) -> &DaemonConfig {
        &self.config
    }

    pub fn daemon_epoch(&self) -> DaemonEpoch {
        self.daemon_epoch
    }

    pub fn drivers(&self) -> &Arc<RwLock<DriverRegistry>> {
        &self.drivers
    }

    pub fn scheduler(&self) -> &Arc<UnifiedScheduler> {
        &self.scheduler
    }

    pub fn worktrees(&self) -> &Arc<WorktreeManager> {
        &self.worktrees
    }

    pub async fn campus_snapshot(&self) -> CoreResult<CampusSnapshot> {
        let state = self.runtime.read().await;
        Ok(CampusSnapshot {
            daemon_epoch: self.daemon_epoch,
            schema_version: SCHEMA_VERSION,
            tiles: Vec::new(),
            objects: Vec::new(),
            projects: Vec::new(),
            seats: Vec::new(),
            runtimes: state.seats.values().cloned().collect(),
            generated_at: Utc::now(),
        })
    }

    pub async fn get_seat_runtime(&self, seat_id: &str) -> CoreResult<Option<SeatRuntimeSnapshot>> {
        let state = self.runtime.read().await;
        Ok(state.seats.get(seat_id).cloned())
    }

    pub async fn list_commands(&self, seat_id: &str) -> CoreResult<CommandCatalog> {
        let state = self.runtime.read().await;
        if let Some(catalog) = state.catalogs.get(seat_id) {
            return Ok(catalog.clone());
        }
        Ok(CommandCatalog {
            seat_id: seat_id.to_string(),
            catalog_revision: 0,
            stale: false,
            cached: false,
            entries: Vec::new(),
            updated_at: Utc::now(),
        })
    }

    pub async fn complete_command(
        &self,
        _seat_id: &str,
        _catalog_revision: CatalogRevision,
        _command_id: &str,
        _arg_text: &str,
        _cursor: usize,
    ) -> CoreResult<Vec<CompletionCandidate>> {
        Ok(Vec::new())
    }

    pub async fn invoke_command(
        &self,
        request: CommandInvokeRequest,
    ) -> CoreResult<CommandInvokeResponse> {
        Ok(CommandInvokeResponse::Rejected {
            code: RejectionCode::NotFound,
            reason: format!(
                "command `{}` not yet bound for seat `{}`",
                request.command_id, request.target_seat_id
            ),
        })
    }

    pub async fn decide_approval(&self, request: ApprovalDecisionRequest) -> CoreResult<()> {
        if request.daemon_epoch != self.daemon_epoch {
            return Err(CoreError::Rejected {
                code: RejectionCode::StaleConnGen,
                message: format!(
                    "approval epoch {} does not match active daemon epoch {}",
                    request.daemon_epoch, self.daemon_epoch
                ),
            });
        }
        Err(CoreError::Rejected {
            code: RejectionCode::NotFound,
            message: format!("pending approval `{}` not found", request.approval_id),
        })
    }

    pub async fn set_seat_approval_mode(
        &self,
        seat_id: &SeatId,
        _mode: ApprovalMode,
    ) -> CoreResult<()> {
        Err(CoreError::NotFound(format!("seat `{seat_id}`")))
    }

    pub async fn set_pod_collaboration_mode(
        &self,
        project_id: &ProjectId,
        _mode: CollaborationMode,
    ) -> CoreResult<()> {
        Err(CoreError::NotFound(format!("project `{project_id}`")))
    }
}
