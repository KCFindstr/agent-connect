use std::collections::HashMap;
use std::str::FromStr;
use std::sync::Arc;

use agc_core::commands::{
    CommandCatalog, CommandInvokeRequest, CommandInvokeResponse, CompletionCandidate,
    PromptInputEnvelope,
};
use agc_core::domain::{ApprovalMode, CollaborationMode, DispatchTarget};
use agc_core::error::{CoreError, CoreResult, RejectionCode};
use agc_core::ids::{CatalogRevision, DaemonEpoch, ProjectId, SeatId};
use agc_core::policy::{
    ApprovalDecisionRequest, ApprovalFullPayloadView, OperationAdmissionAck,
    OperationAdmissionRequest, Principal,
};
use agc_core::runtime::{OperationKind, SeatRuntimeSnapshot, ThreadScope};
use agc_core::store::{
    CampusSnapshot, CompanionCampusSnapshot, MIGRATION_0001_INIT_SQL, SCHEMA_VERSION,
};
use agc_drivers::DriverRegistry;
use chrono::Utc;
use sha2::{Digest, Sha256};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{Row, SqlitePool};
use tokio::sync::{broadcast, RwLock};
use uuid::Uuid;

use crate::config::{DaemonConfig, DaemonConfigSummary};
use crate::scheduler::{DispatchPriority, ScheduledItem, UnifiedScheduler};
use crate::worktree::WorktreeManager;

/// Registered local preview origin approved by the daemon (P0-6).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisteredPreviewOrigin {
    pub preview_id: String,
    pub origin: String,
    pub title: String,
}

#[derive(Default)]
struct RuntimeState {
    seats: HashMap<SeatId, SeatRuntimeSnapshot>,
    catalogs: HashMap<SeatId, CommandCatalog>,
    previews: HashMap<String, RegisteredPreviewOrigin>,
}

/// Primary handle used by Tauri IPC, Local IPC (`agc mcp serve`), and Companion HTTP/WS.
#[derive(Clone)]
pub struct DaemonHandle {
    config: Arc<DaemonConfig>,
    pool: SqlitePool,
    daemon_epoch: DaemonEpoch,
    drivers: Arc<RwLock<DriverRegistry>>,
    scheduler: Arc<UnifiedScheduler>,
    worktrees: Arc<WorktreeManager>,
    runtime: Arc<RwLock<RuntimeState>>,
    shutdown_tx: broadcast::Sender<()>,
}

impl DaemonHandle {
    /// Bootstraps the daemon with validated config, SQLite WAL + FULL durability,
    /// schema-version rollback guard, and a persisted monotonic `daemon_epoch` (P0-1).
    pub async fn bootstrap(config: DaemonConfig) -> CoreResult<Self> {
        config.validate()?;
        let worktrees = WorktreeManager::new(config.worktrees_dir.clone())?;

        if !config.in_memory_db {
            if let Some(parent) = config.database_path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    CoreError::Storage(format!("failed to create data directory: {e}"))
                })?;
            }
        }

        let connect_options = if config.in_memory_db {
            SqliteConnectOptions::from_str("sqlite::memory:")
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .foreign_keys(true)
        } else {
            SqliteConnectOptions::new()
                .filename(&config.database_path)
                .create_if_missing(true)
                .journal_mode(SqliteJournalMode::Wal)
                .synchronous(SqliteSynchronous::Full)
                .foreign_keys(true)
        };

        // Single serialized writer connection pool guarantees atomic SQLite WAL commits (§5.3).
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(connect_options)
            .await
            .map_err(|e| CoreError::Storage(format!("failed to open SQLite database: {e}")))?;

        sqlx::raw_sql(MIGRATION_0001_INIT_SQL)
            .execute(&pool)
            .await
            .map_err(|e| CoreError::Storage(format!("failed to apply SQLite migration v1: {e}")))?;

        let daemon_epoch = verify_schema_and_advance_epoch(&pool).await?;
        let (shutdown_tx, _) = broadcast::channel(8);

        Ok(Self {
            config: Arc::new(config),
            pool,
            daemon_epoch,
            drivers: Arc::new(RwLock::new(DriverRegistry::new())),
            scheduler: Arc::new(UnifiedScheduler::new()),
            worktrees: Arc::new(worktrees),
            runtime: Arc::new(RwLock::new(RuntimeState::default())),
            shutdown_tx,
        })
    }

    pub fn config(&self) -> &DaemonConfig {
        &self.config
    }

    pub fn config_summary(&self) -> DaemonConfigSummary {
        self.config.to_summary()
    }

    pub fn db_pool(&self) -> &SqlitePool {
        &self.pool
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

    pub fn subscribe_shutdown(&self) -> broadcast::Receiver<()> {
        self.shutdown_tx.subscribe()
    }

    /// Unified durable, per-principal idempotent operation admission behind both
    /// Desktop IPC and Companion HTTP (P0-1, P1-3).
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

        let principal_id = principal.canonical_id();
        let request_digest = compute_request_digest(&request)?;

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        // 1. Check per-principal idempotency key FIRST.
        if let Some(row) = sqlx::query(
            "SELECT op_id, root_causal_id, request_digest FROM operations WHERE principal_id = ? AND client_request_id = ?",
        )
        .bind(&principal_id)
        .bind(&request.client_request_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        {
            let existing_digest: String = row.get("request_digest");
            if existing_digest != request_digest {
                return Err(CoreError::rejected(
                    RejectionCode::IdempotencyConflict,
                    "clientRequestId reused with a different request payload",
                ));
            }
            return Ok(OperationAdmissionAck {
                accepted: true,
                deduplicated: true,
                operation_id: row.get("op_id"),
                client_request_id: request.client_request_id,
                root_causal_id: row.get("root_causal_id"),
            });
        }

        // 2. Resolve target seat & thread scope against authoritative DB rows (P1-3).
        let (seat_id, target_thread, kind, priority) =
            resolve_dispatch_target(&mut tx, &request.target, &request.input).await?;

        // 3. Persist causal root + queued operation in the SAME transaction (P0-1).
        let now = Utc::now();
        let now_rfc3339 = now.to_rfc3339();
        let now_ms = now.timestamp_millis();
        let op_id = Uuid::new_v4().to_string();
        let root_causal_id = Uuid::new_v4().to_string();

        sqlx::query(
            "INSERT INTO causal_roots (root_id, max_wakes, wakes_used, created_at, created_at_ms) VALUES (?, 6, 0, ?, ?)",
        )
        .bind(&root_causal_id)
        .bind(&now_rfc3339)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let kind_str = operation_kind_str(kind);
        let thread_key = target_thread.storage_key();

        sqlx::query(
            "INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id, target_thread_key, kind, state, daemon_epoch, created_at, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)",
        )
        .bind(&op_id)
        .bind(&seat_id)
        .bind(&principal_id)
        .bind(&request.client_request_id)
        .bind(&request_digest)
        .bind(&root_causal_id)
        .bind(&thread_key)
        .bind(kind_str)
        .bind(self.daemon_epoch)
        .bind(&now_rfc3339)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("idx_unique_live_operation_per_seat_thread") {
                CoreError::rejected(
                    RejectionCode::Conflict,
                    format!("seat `{seat_id}` thread `{thread_key}` already holds an active operation slot"),
                )
            } else {
                CoreError::Storage(msg)
            }
        })?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let payload_text = match &request.input {
            PromptInputEnvelope::LiteralPrompt { text, .. } => text.clone(),
            PromptInputEnvelope::RegistryCommand { request } => {
                format!("{} {}", request.command_id, request.args)
            }
        };

        self.scheduler
            .enqueue_human(ScheduledItem {
                operation_id: op_id.clone(),
                seat_id,
                client_request_id: request.client_request_id.clone(),
                target_thread,
                kind,
                priority,
                root_causal_id: root_causal_id.clone(),
                payload_text,
            })
            .await?;

        Ok(OperationAdmissionAck {
            accepted: true,
            deduplicated: false,
            operation_id: op_id,
            client_request_id: request.client_request_id,
            root_causal_id,
        })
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

    /// Scope-filtered Companion snapshot omitting host filesystem paths & raw payloads (P1-13).
    pub async fn companion_snapshot(&self) -> CoreResult<CompanionCampusSnapshot> {
        Ok(CompanionCampusSnapshot {
            daemon_epoch: self.daemon_epoch,
            projects: Vec::new(),
            seats: Vec::new(),
            pending_approvals: Vec::new(),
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
        _arg_text: &str,
        _cursor_utf16: u32,
    ) -> CoreResult<Vec<CompletionCandidate>> {
        let state = self.runtime.read().await;
        let catalog = state.catalogs.get(seat_id).ok_or_else(|| {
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
        Ok(Vec::new())
    }

    pub async fn invoke_command(
        &self,
        principal: &Principal,
        request: CommandInvokeRequest,
    ) -> CoreResult<CommandInvokeResponse> {
        let state = self.runtime.read().await;
        let Some(catalog) = state.catalogs.get(&request.target_seat_id) else {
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
        else {
            return Ok(CommandInvokeResponse::Rejected {
                code: RejectionCode::NotFound,
                reason: format!("unknown command `{}`", request.command_id),
            });
        };
        if principal.is_remote() && entry.has_shell_pre_exec {
            return Ok(CommandInvokeResponse::Rejected {
                code: RejectionCode::UnavailableOnRemote,
                reason: "commands with `!` shell pre-execution are blocked on Remote Companion"
                    .to_string(),
            });
        }
        Ok(CommandInvokeResponse::Rejected {
            code: RejectionCode::ServiceUnavailable,
            reason: "driver session dispatch not attached yet".to_string(),
        })
    }

    /// Authorized full-action read issuing a single-use server-bound remote challenge token (P1-12).
    pub async fn read_approval_full_payload(
        &self,
        principal: &Principal,
        approval_id: &str,
    ) -> CoreResult<ApprovalFullPayloadView> {
        let device_id = match principal {
            Principal::RemoteDevice { device_id, .. } => device_id.clone(),
            Principal::Desktop => "desktop".to_string(),
            _ => {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "only Desktop or authenticated Companion devices may read full approval payloads",
                ));
            }
        };

        let row = sqlx::query(
            "SELECT approval_id, seat_id, connection_id, daemon_epoch, conn_gen, title, canonical_payload, payload_byte_len, canonical_action_digest, risk_class, expires_at, expires_at_ms
             FROM approvals WHERE approval_id = ? AND decision_state = 'pending'",
        )
        .bind(approval_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("pending approval `{approval_id}` not found"),
            )
        })?;

        let now_ms = Utc::now().timestamp_millis();
        let expires_at_ms: i64 = row.get("expires_at_ms");
        if now_ms > expires_at_ms {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "approval request has expired",
            ));
        }

        let challenge_token = Uuid::new_v4().to_string();
        let canonical_action_digest: String = row.get("canonical_action_digest");
        let payload_byte_len: i64 = row.get("payload_byte_len");

        if matches!(principal, Principal::RemoteDevice { .. }) {
            sqlx::query(
                "INSERT INTO remote_approval_challenges (challenge_token, approval_id, approver_device_id, canonical_action_digest, payload_byte_len, expires_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?)",
            )
            .bind(&challenge_token)
            .bind(approval_id)
            .bind(&device_id)
            .bind(&canonical_action_digest)
            .bind(payload_byte_len)
            .bind(expires_at_ms)
            .execute(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        let risk_str: String = row.get("risk_class");
        let risk_class = parse_risk_class(&risk_str)?;
        let expires_at_str: String = row.get("expires_at");
        let expires_at = chrono::DateTime::parse_from_rfc3339(&expires_at_str)
            .map_err(|e| CoreError::Storage(e.to_string()))?
            .to_utc();

        Ok(ApprovalFullPayloadView {
            approval_id: row.get("approval_id"),
            seat_id: row.get("seat_id"),
            connection_id: row.get("connection_id"),
            daemon_epoch: row.get("daemon_epoch"),
            conn_gen: row.get("conn_gen"),
            title: row.get("title"),
            canonical_payload: row.get("canonical_payload"),
            payload_byte_len: u32::try_from(payload_byte_len).unwrap_or(u32::MAX),
            canonical_action_digest,
            risk_class,
            expires_at,
            remote_challenge_token: challenge_token,
        })
    }

    /// Atomic pending-state CAS enforcing full fence, expiry, canonical digest,
    /// RemoteApprovalPolicy, and single-use challenge consumption (P0-3, P1-12).
    pub async fn decide_approval(
        &self,
        principal: &Principal,
        request: ApprovalDecisionRequest,
    ) -> CoreResult<()> {
        if request.daemon_epoch != self.daemon_epoch {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                format!(
                    "approval epoch {} does not match active daemon epoch {}",
                    request.daemon_epoch, self.daemon_epoch
                ),
            ));
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let row = sqlx::query(
            "SELECT seat_id, connection_id, daemon_epoch, conn_gen, canonical_action_digest, risk_class, decision_state, expires_at_ms
             FROM approvals WHERE approval_id = ?",
        )
        .bind(&request.approval_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("pending approval `{}` not found", request.approval_id),
            )
        })?;

        let decision_state: String = row.get("decision_state");
        if decision_state != "pending" {
            return Err(CoreError::rejected(
                RejectionCode::AlreadyDecided,
                format!("approval `{}` is already `{decision_state}`", request.approval_id),
            ));
        }

        let now_ms = Utc::now().timestamp_millis();
        let expires_at_ms: i64 = row.get("expires_at_ms");
        if now_ms > expires_at_ms {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "approval request expired",
            ));
        }

        let db_seat: String = row.get("seat_id");
        let db_conn: String = row.get("connection_id");
        let db_conn_gen: i64 = row.get("conn_gen");
        let db_digest: String = row.get("canonical_action_digest");

        if db_seat != request.seat_id
            || db_conn != request.connection_id
            || db_conn_gen != request.conn_gen
        {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "approval fence (seatId/connectionId/connGen) mismatch",
            ));
        }
        if db_digest != request.canonical_action_digest {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "canonicalActionDigest mismatch",
            ));
        }

        let risk_str: String = row.get("risk_class");
        let risk_class = parse_risk_class(&risk_str)?;

        if let Principal::RemoteDevice { device_id, .. } = principal {
            if !self
                .config
                .companion
                .remote_approval_policy
                .permits_remote_choice(risk_class, request.choice)
            {
                return Err(CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    "current RemoteApprovalPolicy requires desktop approval for this risk level",
                ));
            }
            let token = request.remote_challenge_token.as_deref().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    "remote approvals require a server-issued single-use challenge token from full payload view",
                )
            })?;
            let consumed = sqlx::query(
                "UPDATE remote_approval_challenges
                 SET consumed_at_ms = ?
                 WHERE challenge_token = ?
                   AND approval_id = ?
                   AND approver_device_id = ?
                   AND canonical_action_digest = ?
                   AND consumed_at_ms IS NULL
                   AND expires_at_ms >= ?",
            )
            .bind(now_ms)
            .bind(token)
            .bind(&request.approval_id)
            .bind(device_id)
            .bind(&db_digest)
            .bind(now_ms)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

            if consumed.rows_affected() != 1 {
                return Err(CoreError::rejected(
                    RejectionCode::AlreadyDecided,
                    "remote approval challenge token is invalid, expired, or already consumed",
                ));
            }
        }

        let choice_str = serde_json::to_string(&request.choice)?;
        let decided_by = principal.canonical_id();
        let updated = sqlx::query(
            "UPDATE approvals
             SET decision_state = 'decided', chosen = ?, decided_by = ?
             WHERE approval_id = ? AND decision_state = 'pending'",
        )
        .bind(choice_str.trim_matches('"'))
        .bind(&decided_by)
        .bind(&request.approval_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        if updated.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::AlreadyDecided,
                "approval was concurrently decided",
            ));
        }

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    pub async fn set_seat_approval_mode(
        &self,
        seat_id: &SeatId,
        mode: ApprovalMode,
    ) -> CoreResult<()> {
        let mode_str = serde_json::to_string(&mode)?;
        let res = sqlx::query("UPDATE seat_instances SET approval_mode = ? WHERE seat_id = ?")
            .bind(mode_str.trim_matches('"'))
            .bind(seat_id)
            .execute(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("seat `{seat_id}`")));
        }
        Ok(())
    }

    pub async fn set_pod_collaboration_mode(
        &self,
        project_id: &ProjectId,
        mode: CollaborationMode,
    ) -> CoreResult<()> {
        let mode_str = serde_json::to_string(&mode)?;
        let res = sqlx::query("UPDATE projects SET collaboration_mode = ? WHERE id = ?")
            .bind(mode_str.trim_matches('"'))
            .bind(project_id)
            .execute(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("project `{project_id}`")));
        }
        Ok(())
    }

    /// Registers an exact approved localhost preview origin (rejecting app dev `:1420` & Companion, P0-6).
    pub async fn register_preview_origin(
        &self,
        preview_id: String,
        origin: String,
        title: String,
    ) -> CoreResult<()> {
        if origin.contains(":1420") {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "cannot register the privileged desktop app dev origin as a preview origin",
            ));
        }
        let mut state = self.runtime.write().await;
        state.previews.insert(
            preview_id.clone(),
            RegisteredPreviewOrigin {
                preview_id,
                origin,
                title,
            },
        );
        Ok(())
    }

    pub async fn get_registered_preview(
        &self,
        preview_id: &str,
    ) -> Option<RegisteredPreviewOrigin> {
        self.runtime.read().await.previews.get(preview_id).cloned()
    }

    /// Shared graceful daemon shutdown sequence routed by both standalone `main` and Tauri Tray Quit (P1-17).
    pub async fn graceful_shutdown(&self) -> CoreResult<()> {
        self.scheduler.stop_admission().await;
        let _ = self.shutdown_tx.send(());
        self.pool.close().await;
        Ok(())
    }
}

async fn verify_schema_and_advance_epoch(pool: &SqlitePool) -> CoreResult<DaemonEpoch> {
    let mut tx = pool
        .begin()
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

    let now = Utc::now();
    let now_rfc3339 = now.to_rfc3339();
    let now_ms = now.timestamp_millis();

    if let Some(row) = sqlx::query("SELECT value FROM daemon_meta WHERE key = 'schema_version'")
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
    {
        let raw: String = row.get("value");
        let persisted_version: u32 = raw.parse().map_err(|_| {
            CoreError::Storage(format!("corrupt schema_version `{raw}` in daemon_meta"))
        })?;
        if persisted_version > SCHEMA_VERSION {
            return Err(CoreError::Storage(format!(
                "refusing incompatible rollback: database schema v{persisted_version} > binary v{SCHEMA_VERSION}"
            )));
        }
    } else {
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('schema_version', ?, ?, ?)",
        )
        .bind(SCHEMA_VERSION.to_string())
        .bind(&now_rfc3339)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    }

    let next_epoch = if let Some(row) =
        sqlx::query("SELECT value FROM daemon_meta WHERE key = 'daemon_epoch'")
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
    {
        let raw: String = row.get("value");
        let prev: i64 = raw.parse().map_err(|_| {
            CoreError::Storage(format!("corrupt daemon_epoch `{raw}` in daemon_meta"))
        })?;
        let next = prev + 1;
        sqlx::query(
            "UPDATE daemon_meta SET value = ?, updated_at = ?, updated_at_ms = ? WHERE key = 'daemon_epoch'",
        )
        .bind(next.to_string())
        .bind(&now_rfc3339)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        next
    } else {
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms) VALUES ('daemon_epoch', '1', ?, ?)",
        )
        .bind(&now_rfc3339)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        1
    };

    tx.commit()
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok(next_epoch)
}

async fn resolve_dispatch_target(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    target: &DispatchTarget,
    input: &PromptInputEnvelope,
) -> CoreResult<(SeatId, ThreadScope, OperationKind, DispatchPriority)> {
    let is_command = matches!(input, PromptInputEnvelope::RegistryCommand { .. });
    match target {
        DispatchTarget::Seat { seat_id } => {
            ensure_active_seat(tx, seat_id).await?;
            let kind = if is_command {
                OperationKind::SlashCommand
            } else {
                OperationKind::UserPrompt
            };
            Ok((
                seat_id.clone(),
                ThreadScope::Lead,
                kind,
                DispatchPriority::HumanDirect,
            ))
        }
        DispatchTarget::ProjectTalk { project_id } => {
            let row = sqlx::query(
                "SELECT coordinator_seat_id FROM projects WHERE id = ?",
            )
            .bind(project_id)
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
            .ok_or_else(|| CoreError::NotFound(format!("project `{project_id}`")))?;
            let coord: Option<String> = row.get("coordinator_seat_id");
            let seat_id = coord.ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Conflict,
                    format!("project `{project_id}` has no assigned coordinator seat for Project-Talk"),
                )
            })?;
            ensure_active_seat(tx, &seat_id).await?;
            Ok((
                seat_id,
                ThreadScope::Lead,
                OperationKind::ProjectTalk,
                DispatchPriority::HumanProjectTalk,
            ))
        }
        DispatchTarget::SubagentDirect {
            parent_seat_id,
            child_id,
            handle,
        } => {
            ensure_active_seat(tx, parent_seat_id).await?;
            let native_id = match handle {
                agc_core::domain::ChildAddressHandle::CodexThread { thread_id } => {
                    Some(thread_id.clone())
                }
                agc_core::domain::ChildAddressHandle::ClaudeTeammate { teammate_id } => {
                    Some(teammate_id.clone())
                }
                agc_core::domain::ChildAddressHandle::AcpSession { session_id } => {
                    Some(session_id.clone())
                }
                agc_core::domain::ChildAddressHandle::AgyWorker { worker_name } => {
                    Some(worker_name.clone())
                }
                agc_core::domain::ChildAddressHandle::ParentRelayOnly { .. } => {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "ParentRelayOnly subagents must use SubagentSteerViaLead target",
                    ));
                }
            };
            Ok((
                parent_seat_id.clone(),
                ThreadScope::Child {
                    child_id: child_id.clone(),
                    native_thread_id: native_id,
                },
                OperationKind::SubagentDirectTurn,
                DispatchPriority::HumanDirect,
            ))
        }
        DispatchTarget::SubagentSteerViaLead {
            parent_seat_id,
            ..
        } => {
            ensure_active_seat(tx, parent_seat_id).await?;
            Ok((
                parent_seat_id.clone(),
                ThreadScope::Lead,
                OperationKind::SubagentRelaySteer,
                DispatchPriority::HumanDirect,
            ))
        }
    }
}

async fn ensure_active_seat(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    seat_id: &str,
) -> CoreResult<()> {
    let row = sqlx::query(
        "SELECT lifecycle_state FROM seat_instances WHERE seat_id = ?",
    )
    .bind(seat_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?
    .ok_or_else(|| CoreError::NotFound(format!("seat `{seat_id}`")))?;

    let lifecycle: String = row.get("lifecycle_state");
    if lifecycle != "active" {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            format!("seat `{seat_id}` is not active (state: {lifecycle})"),
        ));
    }
    Ok(())
}

fn compute_request_digest(request: &OperationAdmissionRequest) -> CoreResult<String> {
    let serialized = serde_json::to_vec(request)?;
    let mut hasher = Sha256::new();
    hasher.update(serialized);
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn operation_kind_str(kind: OperationKind) -> &'static str {
    match kind {
        OperationKind::UserPrompt => "user_prompt",
        OperationKind::SlashCommand => "slash_command",
        OperationKind::AgentWake => "agent_wake",
        OperationKind::ProjectTalk => "project_talk",
        OperationKind::SubagentDirectTurn => "subagent_direct_turn",
        OperationKind::SubagentRelaySteer => "subagent_relay_steer",
        OperationKind::PtyHandoff => "pty_handoff",
    }
}

fn parse_risk_class(raw: &str) -> CoreResult<agc_core::runtime::ApprovalRiskClass> {
    match raw {
        "low" => Ok(agc_core::runtime::ApprovalRiskClass::Low),
        "medium" => Ok(agc_core::runtime::ApprovalRiskClass::Medium),
        "high" => Ok(agc_core::runtime::ApprovalRiskClass::High),
        other => Err(CoreError::Storage(format!("invalid risk_class `{other}`"))),
    }
}
