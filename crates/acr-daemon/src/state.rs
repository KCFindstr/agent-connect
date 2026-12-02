//! Primary DaemonHandle facade coordinating SQLite WAL Store, 5-axis RuntimeManager,
//! UnifiedScheduler, Command Registry, WorldToolHandler, Local IPC, WorktreeManager & Companion Auth.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use acr_core::activity::{ActivityEntry, ActivityKind};
use acr_core::command_registry::{builtin_guild_commands, complete_entries_utf16, PtyLeaseManager};
use acr_core::commands::{
    CommandCatalog, CommandExecClass, CommandInvokeRequest, CommandInvokeResponse,
    CompletionCandidate,
};
use acr_core::domain::{ApprovalMode, CollaborationMode, ProjectPod, UpdateProjectRequest};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{CatalogRevision, DaemonEpoch, ProjectId, SeatId};
use acr_core::ledgers::{
    AccountQuotaRecord, ModelCareerView, RewardEvent, SessionContextMetrics, SnackType, UsageSample,
};
use acr_core::policy::{
    ApprovalDecisionRequest, ApprovalFullPayloadView, OperationAdmissionAck,
    OperationAdmissionRequest, Principal,
};
use acr_core::runtime::{ApprovalDeliveryState, SeatRuntimeSnapshot};
use acr_core::settings::{BuildEditRequest, BuildUndoEntry, CampusLayoutExport, GuildSettings};
use acr_core::sqlite::SqliteStore;
use acr_core::store::{CampusSnapshot, CompanionCampusSnapshot};
use acr_core::whiteboard::{
    WhiteboardArtifact, WhiteboardChannel, WhiteboardPost, WhiteboardTask, WhiteboardTaskStatus,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use tokio::sync::{broadcast, watch, Mutex, RwLock};
use uuid::Uuid;

use crate::activity::record_and_broadcast_activity;
use crate::auth::DefaultCompanionAuthService;
use crate::companion::DeviceWsRegistry;
use crate::config::{DaemonConfig, DaemonConfigSummary};
use crate::events::DaemonEvent;
use crate::ipc::LocalIpcAuthStore;
use crate::ipc_transport::{spawn_local_ipc_listener, LocalIpcRouter};
use crate::mcp_tools::WorldToolHandler;
use crate::runtime_manager::RuntimeManager;
use crate::scheduler::UnifiedScheduler;
use crate::vault::{KeyringSecretVault, MemorySecretVault, SecretVault};
use crate::worktree::WorktreeManager;

/// Registered local preview origin approved by the daemon (P0-6).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisteredPreviewOrigin {
    pub preview_id: String,
    pub origin: String,
    pub title: String,
}

/// Aggregated response for the 4 strictly separated ledgers.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FourLedgersSnapshot {
    pub account_quotas: Vec<AccountQuotaRecord>,
    pub usage_samples: Vec<UsageSample>,
    pub session_contexts: Vec<SessionContextMetrics>,
    pub model_careers: Vec<ModelCareerView>,
}

/// Complete Project Pod Whiteboard modal snapshot (Guild + UI-only native feeds + Tasks + Artifacts).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiteboardSnapshot {
    pub project_id: ProjectId,
    pub has_physical_whiteboard: bool,
    pub guild_posts: Vec<WhiteboardPost>,
    pub native_projection_posts: Vec<WhiteboardPost>,
    pub tasks: Vec<WhiteboardTask>,
    pub artifacts: Vec<WhiteboardArtifact>,
}

/// Honest result of committing & delivering an approval decision (P0-04).
/// Distinguishes live driver delivery (`dispatched_to_driver`) from durable-only (`not_sent`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionOutcome {
    pub approval_id: String,
    pub seat_id: SeatId,
    pub delivery_state: ApprovalDeliveryState,
    pub delivered: bool,
}

/// Primary handle used by Tauri IPC, Local IPC (`acr mcp serve`), and Companion HTTP/WS.
#[derive(Clone)]
pub struct DaemonHandle {
    config: Arc<DaemonConfig>,
    store: SqliteStore,
    runtime: Arc<RuntimeManager>,
    scheduler: Arc<UnifiedScheduler>,
    worktrees: Arc<WorktreeManager>,
    tools: Arc<WorldToolHandler>,
    ipc_auth: Arc<LocalIpcAuthStore>,
    companion_auth: Arc<DefaultCompanionAuthService>,
    ws_registry: Arc<DeviceWsRegistry>,
    catalogs: Arc<RwLock<HashMap<SeatId, CommandCatalog>>>,
    pty_leases: Arc<Mutex<PtyLeaseManager>>,
    previews: Arc<RwLock<HashMap<String, RegisteredPreviewOrigin>>>,
    undo_stack: Arc<Mutex<Vec<BuildUndoEntry>>>,
    background_tasks: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
    shutdown_started: Arc<AtomicBool>,
    shutdown_done_tx: Arc<watch::Sender<bool>>,
    /// Kept alive so `shutdown_done_tx.send(true)` never drops state when zero waiters are subscribed (P1-17).
    _shutdown_done_rx: watch::Receiver<bool>,
    events_tx: broadcast::Sender<DaemonEvent>,
    shutdown_tx: broadcast::Sender<()>,
}

impl DaemonHandle {
    /// Bootstraps the daemon with SQLite WAL + FULL durability, schema rollback guard,
    /// persisted `daemon_epoch`, optional starter campus seed, and runtime hydration.
    pub async fn bootstrap(config: DaemonConfig) -> CoreResult<Self> {
        config.validate()?;
        let worktrees = WorktreeManager::new(config.worktrees_dir.clone())?;
        let store = SqliteStore::open(&config.database_path, config.in_memory_db).await?;
        if config.seed_starter_campus {
            store.seed_starter_campus_if_empty().await?;
        }

        let (events_tx, _) = broadcast::channel(256);
        let (shutdown_tx, _) = broadcast::channel(8);
        let (shutdown_done_tx, shutdown_done_rx) = watch::channel(false);

        let runtime = Arc::new(RuntimeManager::new(store.clone(), events_tx.clone()));
        if !config.in_memory_db {
            let _ = runtime.register_builtin_drivers().await;
        }
        runtime.hydrate_from_store().await?;

        let tools = Arc::new(WorldToolHandler::new(
            store.clone(),
            config.blobs_dir.clone(),
            events_tx.clone(),
        ));
        let ipc_auth = Arc::new(LocalIpcAuthStore::new(store.daemon_epoch()));
        runtime
            .configure_ipc_bootstrap(ipc_auth.clone(), config.data_dir.join("run"))
            .await;
        let vault: Arc<dyn SecretVault> = if config.in_memory_db {
            Arc::new(MemorySecretVault::new())
        } else {
            Arc::new(KeyringSecretVault::new())
        };
        let companion_auth = Arc::new(DefaultCompanionAuthService::new(
            store.clone(),
            vault,
            config.companion.transport_mode,
            config.companion.cloudflare_access_aud.clone(),
        ));
        let ws_registry = Arc::new(DeviceWsRegistry::new());

        // Populate initial `/guild:*` command catalogs for every seeded/active seat.
        let mut initial_catalogs = HashMap::new();
        let guild_cmds = builtin_guild_commands();
        for seat in store.list_seats().await? {
            initial_catalogs.insert(
                seat.seat_id.clone(),
                CommandCatalog {
                    seat_id: seat.seat_id,
                    catalog_revision: 1,
                    scope: None,
                    stale: false,
                    cached: true,
                    entries: guild_cmds.clone(),
                    updated_at: Utc::now(),
                },
            );
        }
        let catalogs = Arc::new(RwLock::new(initial_catalogs));
        runtime
            .configure_command_catalogs(Arc::clone(&catalogs))
            .await;

        Ok(Self {
            config: Arc::new(config),
            store,
            runtime,
            scheduler: Arc::new(UnifiedScheduler::new()),
            worktrees: Arc::new(worktrees),
            tools,
            ipc_auth,
            companion_auth,
            ws_registry,
            catalogs,
            pty_leases: Arc::new(Mutex::new(PtyLeaseManager::new())),
            previews: Arc::new(RwLock::new(HashMap::new())),
            undo_stack: Arc::new(Mutex::new(Vec::new())),
            background_tasks: Arc::new(Mutex::new(Vec::new())),
            shutdown_started: Arc::new(AtomicBool::new(false)),
            shutdown_done_tx: Arc::new(shutdown_done_tx),
            _shutdown_done_rx: shutdown_done_rx,
            events_tx,
            shutdown_tx,
        })
    }

    /// Starts the supervised durable operation dispatch worker and tracks its join handle (P0-01, P1-17).
    pub async fn start_dispatch_worker(&self) {
        let handle = self
            .runtime
            .start_dispatch_worker(self.shutdown_tx.subscribe());
        self.background_tasks.lock().await.push(handle);
    }

    /// Starts the Remote Companion HTTP/WS server if enabled in `DaemonConfig::companion` (FE-P0-05).
    pub async fn start_companion_server(&self) -> CoreResult<Option<tokio::task::JoinHandle<()>>> {
        crate::companion::serve_companion(self.clone()).await
    }

    /// Tracks an additional daemon background service task (e.g. dev HTTP / Companion) for shutdown.
    pub async fn track_background_task(&self, handle: tokio::task::JoinHandle<()>) {
        self.background_tasks.lock().await.push(handle);
    }

    /// Starts the OS-hardened private local IPC server (`\\.\pipe\...` or UDS `0600`)
    /// and atomically publishes `local-user.token` + `daemon.pid` with owner-only permissions (P0-08).
    pub fn start_local_ipc_server(&self) -> CoreResult<tokio::task::JoinHandle<()>> {
        if !self.config.in_memory_db {
            let run_dir = self.config.data_dir.join("run");
            std::fs::create_dir_all(&run_dir)
                .map_err(|e| CoreError::Storage(format!("failed creating IPC run dir: {e}")))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&run_dir, std::fs::Permissions::from_mode(0o700))
                    .map_err(|e| CoreError::Storage(format!("failed chmod 0700 run dir: {e}")))?;
            }
            write_atomic_owner_file(
                &run_dir.join("local-user.token"),
                self.ipc_auth.local_user_token().expose_secret(),
            )?;
            write_atomic_owner_file(&run_dir.join("daemon.pid"), &std::process::id().to_string())?;
        }
        let router = LocalIpcRouter {
            auth: self.ipc_auth.clone(),
            tools: self.tools.clone(),
            daemon: self.clone(),
        };
        spawn_local_ipc_listener(
            self.config.ipc_endpoint.clone(),
            router,
            self.shutdown_tx.subscribe(),
        )
    }

    pub fn config(&self) -> &DaemonConfig {
        &self.config
    }

    pub fn config_summary(&self) -> DaemonConfigSummary {
        self.config.to_summary()
    }

    pub fn store(&self) -> &SqliteStore {
        &self.store
    }

    pub fn db_pool(&self) -> &SqlitePool {
        self.store.pool()
    }

    pub fn daemon_epoch(&self) -> DaemonEpoch {
        self.store.daemon_epoch()
    }

    pub fn runtime(&self) -> &Arc<RuntimeManager> {
        &self.runtime
    }

    pub fn scheduler(&self) -> &Arc<UnifiedScheduler> {
        &self.scheduler
    }

    pub fn worktrees(&self) -> &Arc<WorktreeManager> {
        &self.worktrees
    }

    pub fn tools(&self) -> &Arc<WorldToolHandler> {
        &self.tools
    }

    pub fn ipc_auth(&self) -> &Arc<LocalIpcAuthStore> {
        &self.ipc_auth
    }

    pub fn companion_auth(&self) -> &Arc<DefaultCompanionAuthService> {
        &self.companion_auth
    }

    pub fn ws_registry(&self) -> &Arc<DeviceWsRegistry> {
        &self.ws_registry
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<DaemonEvent> {
        self.events_tx.subscribe()
    }

    pub fn subscribe_shutdown(&self) -> broadcast::Receiver<()> {
        self.shutdown_tx.subscribe()
    }

    /// Unified durable, per-principal idempotent operation admission behind Desktop & Companion.
    /// SQLite IS the sole authoritative dispatch queue - no duplicated undrained in-memory queue (P0-01).
    /// Also enforces command-registry policy if `RegistryCommand` enters via direct admission (P1-04).
    pub async fn admit_operation(
        &self,
        principal: &Principal,
        request: OperationAdmissionRequest,
    ) -> CoreResult<OperationAdmissionAck> {
        if self.scheduler.is_draining().await {
            return Err(CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "daemon is shutting down and no longer admitting new operations",
            ));
        }

        // Enforce command authority even on direct `admit_operation` with `RegistryCommand` (P1-04).
        if let acr_core::commands::PromptInputEnvelope::RegistryCommand {
            request: ref cmd_req,
        } = request.input
        {
            if cmd_req.client_request_id != request.client_request_id {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "nested command clientRequestId must match operation clientRequestId",
                ));
            }
            // Enforce validated target matches outer dispatch target seat (P1-04).
            match &request.target {
                acr_core::domain::DispatchTarget::Seat { seat_id }
                | acr_core::domain::DispatchTarget::SubagentDirect {
                    parent_seat_id: seat_id,
                    ..
                }
                | acr_core::domain::DispatchTarget::SubagentSteerViaLead {
                    parent_seat_id: seat_id,
                    ..
                } => {
                    if seat_id != &cmd_req.target_seat_id {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            "nested command targetSeatId must match outer dispatch target seat",
                        ));
                    }
                }
                acr_core::domain::DispatchTarget::ProjectTalk { project_id } => {
                    let coord = self
                        .store
                        .get_project(project_id)
                        .await?
                        .coordinator_seat_id;
                    if coord.as_deref() != Some(cmd_req.target_seat_id.as_str()) {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            "nested command targetSeatId does not match project coordinator seat",
                        ));
                    }
                }
            }
            let catalogs = self.catalogs.read().await;
            let catalog = catalogs.get(&cmd_req.target_seat_id).ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::NotFound,
                    format!(
                        "command catalog not initialized for seat `{}`",
                        cmd_req.target_seat_id
                    ),
                )
            })?;
            if catalog.catalog_revision != cmd_req.catalog_revision {
                return Err(CoreError::rejected(
                    RejectionCode::StaleCatalog,
                    "command catalog revision is stale",
                ));
            }
            let entry = catalog
                .entries
                .iter()
                .find(|e| e.command_id == cmd_req.command_id)
                .ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::NotFound,
                        format!("unknown command `{}`", cmd_req.command_id),
                    )
                })?;
            if entry.exec_class == CommandExecClass::Blocked {
                return Err(CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    "command is blocked by daemon policy",
                ));
            }
            if principal.is_remote()
                && (entry.has_shell_pre_exec || entry.exec_class == CommandExecClass::PtyOnly)
            {
                return Err(CoreError::rejected(
                    RejectionCode::UnavailableOnRemote,
                    "command is unavailable on Remote Companion",
                ));
            }
        }

        let admitted = self.store.admit_operation(principal, &request).await?;
        // Wake durable dispatch coordinator on BOTH fresh and deduplicated admissions (P0-01).
        self.runtime.notify_dispatch();
        if !admitted.ack.deduplicated {
            let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
                daemon_epoch: self.daemon_epoch(),
                reason: "operation_admitted".to_string(),
            });
        }
        Ok(admitted.ack)
    }

    pub async fn campus_snapshot(&self) -> CoreResult<CampusSnapshot> {
        let mut runtimes = self.runtime.all_snapshots().await;
        // Always hydrate live pending approvals from authoritative SQLite store (P0-04).
        let all_pending = self.store.list_pending_approvals(None).await?;
        for snap in &mut runtimes {
            snap.pending_approvals = all_pending
                .iter()
                .filter(|a| a.seat_id == snap.seat_id)
                .cloned()
                .collect();
        }
        self.store.load_campus_snapshot(runtimes).await
    }

    pub async fn companion_snapshot(&self) -> CoreResult<CompanionCampusSnapshot> {
        let mut snap = self.store.load_companion_snapshot().await?;
        snap.require_step_up_for_high_risk = self.config.companion.require_step_up_for_high_risk;
        let active_turns = self.runtime.live_active_turn_ids().await;
        for s in &mut snap.seats {
            s.active_turn_id = active_turns.get(&s.seat.seat_id).cloned();
        }
        Ok(snap)
    }

    pub async fn list_activity(
        &self,
        principal: &Principal,
        limit: Option<u32>,
        project_id: Option<&str>,
    ) -> CoreResult<Vec<ActivityEntry>> {
        self.list_activity_paginated(principal, limit, None, project_id)
            .await
    }

    pub async fn list_activity_paginated(
        &self,
        principal: &Principal,
        limit: Option<u32>,
        offset: Option<u32>,
        project_id: Option<&str>,
    ) -> CoreResult<Vec<ActivityEntry>> {
        let (projects, seats) = extract_resource_scopes(principal);
        if let Some(pid) = project_id {
            if let Some(ref allowed_projects) = projects {
                if !allowed_projects.iter().any(|p| p == pid) {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!("Companion device grant does not include project `{pid}`"),
                    ));
                }
            }
            if let Some(ref allowed_seats) = seats {
                let all_seats = self.store.list_seats().await?;
                let owns_allowed_seat = all_seats.iter().any(|s| {
                    s.project_id == pid && allowed_seats.iter().any(|id| id == &s.seat_id)
                });
                if !owns_allowed_seat {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!(
                            "seat-scoped Companion device grant does not cover project `{pid}`"
                        ),
                    ));
                }
            }
        }
        self.store
            .list_activity_scoped_with_offset(
                limit.unwrap_or(50),
                offset.unwrap_or(0),
                project_id,
                projects.as_deref(),
                seats.as_deref(),
            )
            .await
    }

    /// Resource-scoped Companion snapshot respecting `project:<id>` / `seat:<id>` device scopes (P0-07).
    pub async fn companion_snapshot_for_principal(
        &self,
        principal: &Principal,
    ) -> CoreResult<CompanionCampusSnapshot> {
        let (proj_scope, seat_scope) = extract_resource_scopes(principal);
        let mut snap = self
            .store
            .load_companion_snapshot_scoped(proj_scope.as_deref(), seat_scope.as_deref())
            .await?;
        snap.require_step_up_for_high_risk = self.config.companion.require_step_up_for_high_risk;
        let active_turns = self.runtime.live_active_turn_ids().await;
        for s in &mut snap.seats {
            s.active_turn_id = active_turns.get(&s.seat.seat_id).cloned();
        }
        Ok(snap)
    }

    /// Re-verifies a `Principal::RemoteDevice` grant has not been revoked in SQLite (P0-07).
    pub async fn verify_remote_principal_active(&self, principal: &Principal) -> CoreResult<()> {
        if let Principal::RemoteDevice { device_id, .. } = principal {
            if self.store.get_active_device(device_id).await?.is_none() {
                return Err(CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "Companion device grant revoked",
                ));
            }
        }
        Ok(())
    }

    pub async fn get_seat_runtime(&self, seat_id: &str) -> CoreResult<Option<SeatRuntimeSnapshot>> {
        let Some(mut snap) = self.runtime.get_snapshot(seat_id).await else {
            return Ok(None);
        };
        snap.pending_approvals = self.store.list_pending_approvals(Some(seat_id)).await?;
        Ok(Some(snap))
    }

    pub async fn set_seat_command_catalog(&self, catalog: CommandCatalog) {
        let mut guard = self.catalogs.write().await;
        filter_and_insert_command_catalog(&mut guard, catalog);
    }

    pub async fn list_commands(&self, seat_id: &str) -> CoreResult<CommandCatalog> {
        let catalogs = self.catalogs.read().await;
        if let Some(catalog) = catalogs.get(seat_id) {
            return Ok(catalog.clone());
        }
        Err(CoreError::rejected(
            RejectionCode::NotFound,
            format!("no command catalog initialized for seat `{seat_id}`"),
        ))
    }

    pub async fn complete_command(
        &self,
        seat_id: &str,
        catalog_revision: CatalogRevision,
        _command_id: &str,
        arg_text: &str,
        cursor_utf16: u32,
    ) -> CoreResult<Vec<CompletionCandidate>> {
        let catalogs = self.catalogs.read().await;
        let catalog = catalogs.get(seat_id).ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("no command catalog initialized for seat `{seat_id}`"),
            )
        })?;
        if catalog.catalog_revision != catalog_revision {
            return Err(CoreError::rejected(
                RejectionCode::StaleCatalog,
                format!(
                    "catalog revision {} does not match active revision {}",
                    catalog_revision, catalog.catalog_revision
                ),
            ));
        }
        Ok(complete_entries_utf16(
            &catalog.entries,
            arg_text,
            cursor_utf16,
        ))
    }

    pub async fn invoke_command(
        &self,
        principal: &Principal,
        request: CommandInvokeRequest,
    ) -> CoreResult<CommandInvokeResponse> {
        let entry = {
            let catalogs = self.catalogs.read().await;
            let Some(catalog) = catalogs.get(&request.target_seat_id) else {
                return Ok(CommandInvokeResponse::Rejected {
                    code: RejectionCode::NotFound,
                    reason: format!(
                        "command catalog not initialized for seat `{}`",
                        request.target_seat_id
                    ),
                });
            };
            if catalog.catalog_revision != request.catalog_revision {
                return Ok(CommandInvokeResponse::Rejected {
                    code: RejectionCode::StaleCatalog,
                    reason: "command catalog revision is stale; refresh commands/list".to_string(),
                });
            }
            let Some(entry) = catalog
                .entries
                .iter()
                .find(|e| e.command_id == request.command_id)
                .cloned()
            else {
                return Ok(CommandInvokeResponse::Rejected {
                    code: RejectionCode::NotFound,
                    reason: format!("unknown command `{}`", request.command_id),
                });
            };
            entry
        };

        if entry.exec_class == CommandExecClass::Blocked {
            return Ok(CommandInvokeResponse::Rejected {
                code: RejectionCode::PolicyDenied,
                reason: format!("command `{}` is blocked by daemon policy", entry.command_id),
            });
        }
        if principal.is_remote() && entry.has_shell_pre_exec {
            return Ok(CommandInvokeResponse::Rejected {
                code: RejectionCode::UnavailableOnRemote,
                reason: "commands with `!` shell pre-execution are blocked on Remote Companion"
                    .to_string(),
            });
        }
        if entry.exec_class == CommandExecClass::PtyOnly {
            if principal.is_remote() {
                return Ok(CommandInvokeResponse::Rejected {
                    code: RejectionCode::UnavailableOnRemote,
                    reason: "PtyOnly terminal handoffs are available on desktop only".to_string(),
                });
            }
            let mut leases = self.pty_leases.lock().await;
            let lease = leases.request_lease(
                Uuid::new_v4().to_string(),
                request.target_seat_id,
                entry.command_id,
                // P1-05: Keep same-session PTY transfer disabled until ownership transfer is wired.
                false,
                300,
            )?;
            return Ok(CommandInvokeResponse::TerminalHandoff { lease });
        }
        if entry.exec_class == CommandExecClass::GuildReimplemented {
            return Ok(CommandInvokeResponse::GuildResult {
                message: format!("Executed Guild command {}", entry.display_name),
            });
        }

        let ack = self
            .admit_operation(
                principal,
                OperationAdmissionRequest {
                    client_request_id: request.client_request_id.clone(),
                    target: acr_core::domain::DispatchTarget::Seat {
                        seat_id: request.target_seat_id.clone(),
                    },
                    input: acr_core::commands::PromptInputEnvelope::RegistryCommand { request },
                    expected_turn_id: None,
                },
            )
            .await?;
        Ok(CommandInvokeResponse::Dispatched {
            operation_id: ack.operation_id,
        })
    }

    pub async fn read_approval_full_payload(
        &self,
        principal: &Principal,
        approval_id: &str,
    ) -> CoreResult<ApprovalFullPayloadView> {
        self.read_approval_full_payload_for_session(principal, approval_id, None)
            .await
    }

    pub async fn read_approval_full_payload_for_session(
        &self,
        principal: &Principal,
        approval_id: &str,
        browser_session_id: Option<&str>,
    ) -> CoreResult<ApprovalFullPayloadView> {
        self.store
            .read_approval_full_payload_for_session(principal, approval_id, browser_session_id)
            .await
    }

    pub async fn decide_approval(
        &self,
        principal: &Principal,
        request: ApprovalDecisionRequest,
    ) -> CoreResult<ApprovalDecisionOutcome> {
        self.decide_approval_with_session(principal, request, None)
            .await
    }

    pub async fn decide_approval_with_session(
        &self,
        principal: &Principal,
        request: ApprovalDecisionRequest,
        browser_session_id: Option<&str>,
    ) -> CoreResult<ApprovalDecisionOutcome> {
        // Load live RemoteApprovalPolicy from persisted GuildSettings (P1-11) and enforce
        // host `require_step_up_for_high_risk` fail-closed inside the decision tx (R3 P1 #3).
        let settings = self.store.load_guild_settings().await?;
        let policy = settings.remote_approval_policy;
        let require_step_up_for_high_risk = self.config.companion.require_step_up_for_high_risk;
        let (resolved, newly_decided) = self
            .store
            .decide_pending_approval_with_status(
                principal,
                &request,
                policy,
                require_step_up_for_high_risk,
                browser_session_id,
            )
            .await?;
        if newly_decided {
            record_and_broadcast_activity(
                &self.store,
                &self.events_tx,
                ActivityKind::ApprovalResolved,
                None,
                Some(&resolved.seat_id),
                "Approval decision recorded",
                Some(resolved.approval_id.clone()),
            )
            .await;
        }
        // Attempt single-flight fenced handoff to live DriverSession; ONLY marks
        // `dispatched_to_driver` and emits `ApprovalResolved` after `send_fenced` succeeds (P0-04).
        let delivered = self
            .runtime
            .deliver_approval_decision(principal, &resolved, &request)
            .await?;
        let final_state = if delivered {
            ApprovalDeliveryState::DispatchedToDriver
        } else {
            resolved.delivery_state
        };
        if delivered {
            let _ = self.events_tx.send(DaemonEvent::ApprovalResolved {
                approval_id: resolved.approval_id.clone(),
                seat_id: resolved.seat_id.clone(),
            });
        }
        Ok(ApprovalDecisionOutcome {
            approval_id: resolved.approval_id,
            seat_id: resolved.seat_id,
            delivery_state: final_state,
            delivered,
        })
    }

    pub async fn set_seat_approval_mode(
        &self,
        seat_id: &SeatId,
        mode: ApprovalMode,
    ) -> CoreResult<()> {
        self.set_seat_approval_mode_authorized(&Principal::Desktop, seat_id, mode)
            .await
    }

    /// Transactionally verifies remote grant/scope + `RemoteApprovalPolicy` no-escalation matrix (P0-07, FE-P0-08).
    pub async fn set_seat_approval_mode_authorized(
        &self,
        principal: &Principal,
        seat_id: &SeatId,
        mode: ApprovalMode,
    ) -> CoreResult<()> {
        self.store
            .set_seat_approval_mode_authorized(principal, seat_id, mode)
            .await?;
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: "seat_approval_mode_changed".to_string(),
        });
        Ok(())
    }

    /// Sends a live fenced `InterruptTurn` to a seat's active session with optional turn/request
    /// fencing so delayed retries can never cancel a newer turn (FE-P0-07).
    pub async fn interrupt_turn(
        &self,
        principal: &Principal,
        seat_id: &SeatId,
        thread_scope: acr_core::runtime::ThreadScope,
        expected_turn_id: Option<String>,
        client_request_id: Option<String>,
    ) -> CoreResult<bool> {
        // Verify seat exists and remote principal is active/in-scope before signaling driver.
        let seat = self.store.get_seat(seat_id).await?;
        self.verify_remote_principal_active(principal).await?;
        if let Principal::RemoteDevice { .. } = principal {
            let (proj_allow, seat_allow) = extract_resource_scopes(principal);
            if let Some(allowed) = proj_allow {
                if !allowed.iter().any(|p| p == &seat.project_id) {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        "Companion device grant does not include target seat's project",
                    ));
                }
            }
            if let Some(allowed) = seat_allow {
                if !allowed.iter().any(|s| s == seat_id) {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        "Companion device grant does not include target seat",
                    ));
                }
            }
        }
        self.runtime
            .interrupt_seat_turn(seat_id, thread_scope, expected_turn_id, client_request_id)
            .await
    }

    /// Desktop-only Companion passphrase setup (FE-P0-05).
    pub fn set_companion_passphrase(&self, passphrase: &str) -> CoreResult<bool> {
        self.companion_auth.set_passphrase(passphrase)?;
        Ok(true)
    }

    /// Desktop-only Companion pairing challenge creation; fails closed when Companion transport
    /// is disabled or has no configured public origin (FE-P0-05).
    pub fn create_companion_pairing_challenge(
        &self,
        scopes: Vec<String>,
        ttl_secs: Option<i64>,
    ) -> CoreResult<(crate::auth::PairingChallenge, String)> {
        if self.config.companion.transport_mode
            == acr_core::policy::CompanionTransportMode::Disabled
        {
            return Err(CoreError::rejected(
                RejectionCode::PolicyDenied,
                "Companion transport is disabled; enable Companion in settings before pairing",
            ));
        }
        let base_origin = self
            .config
            .companion
            .allowed_origin
            .as_deref()
            .filter(|o| !o.trim().is_empty())
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    "Companion allowedOrigin must be configured before generating a pairing URL",
                )
            })?;
        let effective_scopes = if scopes.is_empty() {
            vec!["companion:read".to_string(), "companion:write".to_string()]
        } else {
            scopes
        };
        let ch = self
            .companion_auth
            .create_pairing_challenge_with_scopes(ttl_secs.unwrap_or(180), effective_scopes)?;
        let pairing_url = format!(
            "{}/pair?challenge={}",
            base_origin.trim_end_matches('/'),
            ch.challenge_id
        );
        Ok((ch, pairing_url))
    }

    pub async fn set_pod_collaboration_mode(
        &self,
        project_id: &ProjectId,
        mode: CollaborationMode,
    ) -> CoreResult<()> {
        self.store
            .set_pod_collaboration_mode(project_id, mode)
            .await?;
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: "pod_collaboration_mode_changed".to_string(),
        });
        Ok(())
    }

    /// Updates Project Pod metadata, collaboration settings, and optional budget limits,
    /// atomically returning the project's `rug_bounds` read inside the same SQLite write transaction.
    /// When `repo_path` changes, also invalidates in-memory cached resume bindings for all seats
    /// in the project so no subsequent turn resumes against the old repository (#6, R2 P2).
    pub async fn update_project_with_rug_bounds(
        &self,
        principal: &Principal,
        request: UpdateProjectRequest,
    ) -> CoreResult<(ProjectPod, Option<acr_core::domain::ProjectRugBounds>)> {
        let project_id = request.project_id.clone();
        let (updated, repo_path_changed, rug_bounds) =
            self.store.update_project(principal, &request).await?;
        if repo_path_changed {
            self.runtime
                .invalidate_project_resume_bindings(&project_id)
                .await;
        }
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: "project_updated".to_string(),
        });
        Ok((updated, rug_bounds))
    }

    /// Updates Project Pod metadata, collaboration settings, and optional budget limits.
    pub async fn update_project(
        &self,
        principal: &Principal,
        request: UpdateProjectRequest,
    ) -> CoreResult<ProjectPod> {
        self.update_project_with_rug_bounds(principal, request)
            .await
            .map(|(updated, _)| updated)
    }

    pub async fn get_whiteboard_snapshot(
        &self,
        project_id: &ProjectId,
    ) -> CoreResult<WhiteboardSnapshot> {
        // Verify project exists rather than returning an empty snapshot for missing IDs (P2-03).
        let _ = self.store.get_project(project_id).await?;
        let has_wb = self
            .store
            .project_has_physical_whiteboard(project_id)
            .await?;
        let guild_posts = self
            .store
            .list_whiteboard_posts_for_ui(project_id, Some(WhiteboardChannel::Guild), 100)
            .await?;
        let native_posts = self
            .store
            .list_whiteboard_posts_for_ui(
                project_id,
                Some(WhiteboardChannel::NativeProjection),
                100,
            )
            .await?;
        let tasks = self.store.list_whiteboard_tasks(project_id).await?;
        let artifacts = self.store.list_whiteboard_artifacts(project_id).await?;
        Ok(WhiteboardSnapshot {
            project_id: project_id.clone(),
            has_physical_whiteboard: has_wb,
            guild_posts,
            native_projection_posts: native_posts,
            tasks,
            artifacts,
        })
    }

    pub async fn post_human_whiteboard_message(
        &self,
        project_id: &ProjectId,
        author_label: &str,
        content_md: &str,
        mention_seat_ids: &[SeatId],
    ) -> CoreResult<WhiteboardPost> {
        self.post_human_whiteboard_message_authorized(
            &Principal::Desktop,
            project_id,
            author_label,
            content_md,
            mention_seat_ids,
        )
        .await
    }

    /// Transactionally authorized Whiteboard post checking remote grant/scope inside the write tx (P0-07).
    pub async fn post_human_whiteboard_message_authorized(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        author_label: &str,
        content_md: &str,
        mention_seat_ids: &[SeatId],
    ) -> CoreResult<WhiteboardPost> {
        let root_id = Uuid::new_v4().to_string();
        self.store.create_causal_root(&root_id, 6).await?;
        let post = self
            .store
            .post_guild_message_authorized(
                principal,
                project_id,
                None,
                author_label,
                content_md,
                mention_seat_ids,
                Some(&root_id),
            )
            .await?;
        let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
            project_id: project_id.clone(),
        });
        record_and_broadcast_activity(
            &self.store,
            &self.events_tx,
            ActivityKind::WhiteboardUpdated,
            Some(project_id),
            None,
            "Whiteboard message posted",
            None,
        )
        .await;
        Ok(post)
    }

    pub async fn create_whiteboard_task(
        &self,
        project_id: &ProjectId,
        title: &str,
        description_md: &str,
    ) -> CoreResult<WhiteboardTask> {
        self.create_whiteboard_task_authorized(
            &Principal::Desktop,
            project_id,
            title,
            description_md,
        )
        .await
    }

    pub async fn create_whiteboard_task_authorized(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        title: &str,
        description_md: &str,
    ) -> CoreResult<WhiteboardTask> {
        let task = self
            .store
            .create_whiteboard_task_authorized(principal, project_id, title, description_md)
            .await?;
        let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
            project_id: project_id.clone(),
        });
        record_and_broadcast_activity(
            &self.store,
            &self.events_tx,
            ActivityKind::WhiteboardUpdated,
            Some(project_id),
            None,
            "Created whiteboard task",
            None,
        )
        .await;
        Ok(task)
    }

    pub async fn transition_whiteboard_task(
        &self,
        principal: &Principal,
        task_id: &String,
        expected_version: i64,
        status: WhiteboardTaskStatus,
        claim_seat_id: Option<&SeatId>,
    ) -> CoreResult<WhiteboardTask> {
        let task = self
            .store
            .transition_whiteboard_task(
                principal,
                None,
                task_id,
                expected_version,
                status,
                claim_seat_id,
            )
            .await?;
        let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
            project_id: task.project_id.clone(),
        });
        let status_label = enum_label(&task.status);
        record_and_broadcast_activity(
            &self.store,
            &self.events_tx,
            ActivityKind::WhiteboardUpdated,
            Some(&task.project_id),
            claim_seat_id.map(String::as_str),
            "Whiteboard task updated",
            Some(format!("Updated whiteboard task status: {status_label}")),
        )
        .await;
        Ok(task)
    }

    /// Awards Guild Coins / Mana Snacks to a seat's model family (append-only `reward_events`, §8.2).
    pub async fn award_reward(
        &self,
        seat_id: &SeatId,
        amount: i64,
        snack_type: SnackType,
        rating: Option<u8>,
        note: Option<String>,
    ) -> CoreResult<RewardEvent> {
        self.award_reward_authorized(
            &Principal::Desktop,
            seat_id,
            amount,
            snack_type,
            rating,
            note,
        )
        .await
    }

    /// Transactionally authorized reward event checking remote grant/scope inside the write tx (P0-07).
    pub async fn award_reward_authorized(
        &self,
        principal: &Principal,
        seat_id: &SeatId,
        amount: i64,
        snack_type: SnackType,
        rating: Option<u8>,
        note: Option<String>,
    ) -> CoreResult<RewardEvent> {
        let seat = self.store.get_seat(seat_id).await?;
        let event = RewardEvent {
            reward_id: Uuid::new_v4().to_string(),
            harness: seat.harness,
            model_slug: seat.model_slug,
            canonical_model_family: seat.canonical_model_family,
            seat_id: seat.seat_id,
            amount,
            snack_type,
            rating,
            note,
            created_at: Utc::now(),
        };
        self.store
            .append_reward_event_authorized(principal, &event)
            .await?;
        let _ = self.events_tx.send(DaemonEvent::LedgerUpdated {
            ledger: "rewards".to_string(),
        });
        let snack_label = enum_label(&event.snack_type);
        record_and_broadcast_activity(
            &self.store,
            &self.events_tx,
            ActivityKind::RewardGranted,
            Some(&seat.project_id),
            Some(&event.seat_id),
            "Reward granted",
            Some(format!("Granted reward: {snack_label} (+{})", event.amount)),
        )
        .await;
        Ok(event)
    }

    pub async fn get_four_ledgers(&self) -> CoreResult<FourLedgersSnapshot> {
        Ok(FourLedgersSnapshot {
            account_quotas: self.store.list_account_quotas().await?,
            usage_samples: self.store.list_usage_samples(200).await?,
            session_contexts: self.store.list_session_contexts().await?,
            model_careers: self.store.list_model_careers().await?,
        })
    }

    pub async fn apply_build_edit(&self, edit: BuildEditRequest) -> CoreResult<BuildUndoEntry> {
        let _guard = self.undo_stack.lock().await;
        let activity_summary = summarize_build_edit_safe(&edit);
        // Edit + durable `build_undo_log` insert commit atomically in ONE SQLite tx (P1-18).
        let entry = self.store.apply_build_edit(edit).await?;
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: "build_edit_applied".to_string(),
        });
        record_and_broadcast_activity(
            &self.store,
            &self.events_tx,
            ActivityKind::BuildEdited,
            None,
            None,
            "Build edit applied",
            Some(activity_summary),
        )
        .await;
        Ok(entry)
    }

    pub async fn undo_last_build_edit(&self) -> CoreResult<Option<BuildUndoEntry>> {
        let _guard = self.undo_stack.lock().await;
        // Inverse edit + `build_undo_log` consumption commit atomically in ONE SQLite tx (P1-18).
        let entry = self.store.undo_last_build_edit().await?;
        if let Some(ref entry) = entry {
            let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
                daemon_epoch: self.daemon_epoch(),
                reason: "build_edit_undone".to_string(),
            });
            let undo_summary = summarize_build_undo_safe(&entry.inverse);
            record_and_broadcast_activity(
                &self.store,
                &self.events_tx,
                ActivityKind::BuildEdited,
                None,
                None,
                "Build edit undone",
                Some(undo_summary),
            )
            .await;
        }
        Ok(entry)
    }

    pub async fn undo_build_edit(&self) -> CoreResult<Option<BuildUndoEntry>> {
        self.undo_last_build_edit().await
    }

    pub async fn import_campus_layout(
        &self,
        layout: &CampusLayoutExport,
    ) -> CoreResult<BuildUndoEntry> {
        let _guard = self.undo_stack.lock().await;
        let entry = self.store.import_campus_layout(layout).await?;
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: "layout_imported".to_string(),
        });
        record_and_broadcast_activity(
            &self.store,
            &self.events_tx,
            ActivityKind::BuildEdited,
            None,
            None,
            "Campus layout imported",
            None,
        )
        .await;
        Ok(entry)
    }

    pub async fn get_settings(&self) -> CoreResult<GuildSettings> {
        self.store.load_guild_settings().await
    }

    pub async fn update_settings(&self, settings: &GuildSettings) -> CoreResult<()> {
        self.store.save_guild_settings(settings).await?;
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: "settings_updated".to_string(),
        });
        Ok(())
    }

    /// Revokes a Companion device grant, purges its sessions, and closes all its open WebSockets atomically.
    pub async fn revoke_companion_device(&self, device_id: &str) -> CoreResult<()> {
        self.store.revoke_device(device_id).await?;
        self.companion_auth.purge_device_sessions(device_id);
        self.ws_registry.revoke_device_sockets(device_id).await;
        Ok(())
    }

    /// Registers an exact approved localhost preview origin (strictly `http://localhost:<port>`
    /// or `http://127.0.0.1:<port>`, rejecting `:1420`, Companion bind, and URL userinfo, F1/P0-6).
    pub async fn register_preview_origin(
        &self,
        preview_id: String,
        origin: String,
        title: String,
    ) -> CoreResult<()> {
        let rest = origin.strip_prefix("http://").ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::Forbidden,
                "preview origin must use exact http://localhost:<port> or http://127.0.0.1:<port>",
            )
        })?;
        if rest.contains('/') || rest.contains('@') || rest.contains('?') || rest.contains('#') {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "preview origin must not include paths, credentials, queries, or fragments",
            ));
        }
        let (host, port_str) = rest.split_once(':').ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::Forbidden,
                "preview origin must specify an explicit port",
            )
        })?;
        let port: u16 = port_str.parse().map_err(|_| {
            CoreError::rejected(RejectionCode::InvalidInput, "invalid preview port")
        })?;
        let canonical_host = host.to_ascii_lowercase();
        if (canonical_host != "localhost" && canonical_host != "127.0.0.1")
            || port == 1420
            || port == 0
        {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "preview origin host/port is forbidden (blocks privileged app dev origin :1420)",
            ));
        }
        let canonical_origin = format!("http://{canonical_host}:{port}");
        if let Some(dev_addr) = self.config.dev_http_addr {
            if port == dev_addr.port() {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "cannot register daemon dev HTTP port as preview origin",
                ));
            }
        }
        if let Some(bind_str) = self.config.companion.bind_address.as_deref() {
            if let Ok(comp_addr) = bind_str.parse::<std::net::SocketAddr>() {
                if port == comp_addr.port() {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        "cannot register daemon Companion bind port as preview origin",
                    ));
                }
            }
        }
        self.previews.write().await.insert(
            preview_id.clone(),
            RegisteredPreviewOrigin {
                preview_id,
                origin: canonical_origin,
                title,
            },
        );
        Ok(())
    }

    pub async fn get_registered_preview(
        &self,
        preview_id: &str,
    ) -> Option<RegisteredPreviewOrigin> {
        self.previews.read().await.get(preview_id).cloned()
    }

    /// Single-flight graceful daemon shutdown sequence routed by both standalone `main` and
    /// Tauri Tray Quit (P1-17). Uses level-triggered `watch::Sender<bool>` so a 2nd caller can
    /// NEVER miss completion, persists `Indeterminate` uncertainty BEFORE abort, awaits all
    /// tracked background tasks, and closes SQLite exactly once.
    pub async fn graceful_shutdown(&self) -> CoreResult<()> {
        if self.shutdown_started.swap(true, Ordering::SeqCst) {
            let mut rx = self.shutdown_done_tx.subscribe();
            let _ = rx.wait_for(|&done| done).await;
            return Ok(());
        }

        self.scheduler.stop_admission().await;
        let _ = self.events_tx.send(DaemonEvent::DaemonDraining);
        // Persist uncertainty on any live in-flight operations BEFORE signaling/aborting tasks (P1-17).
        self.runtime.persist_shutdown_uncertainty().await;
        let _ = self.shutdown_tx.send(());
        let tasks: Vec<tokio::task::JoinHandle<()>> = {
            let mut guard = self.background_tasks.lock().await;
            std::mem::take(&mut *guard)
        };
        for mut handle in tasks {
            if tokio::time::timeout(std::time::Duration::from_secs(5), &mut handle)
                .await
                .is_err()
            {
                handle.abort();
                let _ = handle.await;
            }
        }
        self.store.close().await;
        let _ = self.shutdown_done_tx.send(true);
        Ok(())
    }
}

fn enum_label<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "unknown".to_string())
}

fn summarize_build_edit_safe(edit: &BuildEditRequest) -> String {
    match edit {
        BuildEditRequest::Batch { edits, .. } => {
            format!("Applied batch layout update ({} edits)", edits.len())
        }
        BuildEditRequest::PlaceObject { object } => {
            format!("Placed {} object", enum_label(&object.kind))
        }
        BuildEditRequest::MoveObject { .. } => "Moved campus object".to_string(),
        BuildEditRequest::RemoveObject { .. } => "Removed campus object".to_string(),
        BuildEditRequest::SetTile { tile } => {
            format!("Painted floor tile ({}, {})", tile.gx, tile.gz)
        }
        BuildEditRequest::RemoveTile { gx, gz } => {
            format!("Removed floor tile ({gx}, {gz})")
        }
        BuildEditRequest::RestoreOrphanedProject { .. } => {
            "Restored orphaned project anchor".to_string()
        }
        BuildEditRequest::UnassignDeskProject { .. } => {
            "Unassigned desk project anchor".to_string()
        }
    }
}

fn summarize_build_undo_safe(inverse: &BuildEditRequest) -> String {
    match inverse {
        BuildEditRequest::Batch { edits, .. } => {
            format!("Reverted batch layout update ({} edits)", edits.len())
        }
        _ => "Reverted campus build edit".to_string(),
    }
}

/// Extracts optional `project:<id>` and `seat:<id>` resource allowlists from a `Principal` (P0-07).
pub fn extract_resource_scopes(
    principal: &Principal,
) -> (Option<Vec<String>>, Option<Vec<String>>) {
    let Principal::RemoteDevice { scopes, .. } = principal else {
        return (None, None);
    };
    let projects: Vec<String> = scopes
        .iter()
        .filter_map(|s| s.strip_prefix("project:").map(ToString::to_string))
        .collect();
    let seats: Vec<String> = scopes
        .iter()
        .filter_map(|s| s.strip_prefix("seat:").map(ToString::to_string))
        .collect();
    (
        if projects.is_empty() {
            None
        } else {
            Some(projects)
        },
        if seats.is_empty() { None } else { Some(seats) },
    )
}

/// Atomically publishes an owner-restricted credential/PID file (zero remove-then-rename race, P0-08).
pub fn write_atomic_owner_file(dest: &std::path::Path, content: &str) -> CoreResult<()> {
    let parent = dest.parent().ok_or_else(|| {
        CoreError::Storage("atomic file destination has no parent directory".into())
    })?;
    std::fs::create_dir_all(parent)
        .map_err(|e| CoreError::Storage(format!("failed creating parent dir: {e}")))?;
    let tmp = parent.join(format!(
        ".{}.tmp-{}",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("acr"),
        Uuid::new_v4().simple()
    ));
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| CoreError::Storage(format!("failed creating temp file: {e}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            f.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|e| CoreError::Storage(format!("failed chmod 0600 temp file: {e}")))?;
        }
        f.write_all(content.as_bytes())
            .map_err(|e| CoreError::Storage(format!("failed writing temp file: {e}")))?;
        f.sync_all()
            .map_err(|e| CoreError::Storage(format!("failed syncing temp file: {e}")))?;
    }

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let src_w: Vec<u16> = tmp
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let dst_w: Vec<u16> = dest
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ok = unsafe {
            MoveFileExW(
                src_w.as_ptr(),
                dst_w.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            let _ = std::fs::remove_file(&tmp);
            return Err(CoreError::Storage(format!(
                "MoveFileExW failed publishing `{}`: {err}",
                dest.display()
            )));
        }
    }
    #[cfg(not(windows))]
    {
        if let Err(err) = std::fs::rename(&tmp, dest) {
            let _ = std::fs::remove_file(&tmp);
            return Err(CoreError::Storage(format!(
                "atomic rename failed publishing `{}`: {err}",
                dest.display()
            )));
        }
    }
    Ok(())
}

/// Shared reserved-namespace guard (`guild`, `acr`) applied to both explicit catalog updates
/// and live `DriverEvent::CommandCatalogDiscovered` ingestion (#18).
pub(crate) fn filter_and_insert_command_catalog(
    map: &mut HashMap<SeatId, CommandCatalog>,
    mut catalog: CommandCatalog,
) {
    catalog.entries.retain(|entry| {
        if entry.source == acr_core::commands::CommandSource::Guild {
            return true;
        }
        if let Some((ns, _)) = entry.command_id.split_once(':') {
            if acr_core::command_registry::validate_plugin_namespace(ns).is_err() {
                return false;
            }
        }
        if let Some(trimmed) = entry.display_name.strip_prefix('/') {
            if let Some((ns, _)) = trimmed.split_once(':') {
                if acr_core::command_registry::validate_plugin_namespace(ns).is_err() {
                    return false;
                }
            }
        }
        true
    });
    map.insert(catalog.seat_id.clone(), catalog);
}
