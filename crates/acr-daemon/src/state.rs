//! Primary DaemonHandle facade coordinating SQLite WAL Store, 5-axis RuntimeManager,
//! UnifiedScheduler, Command Registry, WorldToolHandler, Local IPC, WorktreeManager & Companion Auth.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use acr_core::activity::{ActivityEntry, ActivityKind};
use acr_core::artifact_fs::{
    check_contained_workspace_entry, is_text_artifact_mime, publish_content_addressed_blob,
    read_contained_workspace_artifact, read_contained_workspace_prefix, resolve_artifact_mime_type,
    sanitize_generated_artifact_filename, ContainedEntryKind, MAX_PINNED_ARTIFACT_BYTES,
};
use acr_core::command_registry::{complete_entries_utf16, is_terminal_command};
use acr_core::commands::{
    CommandCatalog, CommandExecClass, CommandInvokeRequest, CommandInvokeResponse,
    CompletionCandidate,
};
use acr_core::domain::{
    ApprovalMode, CollaborationMode, CreateProjectPodRequest, ProjectPod, UpdateProjectRequest,
};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{CatalogRevision, DaemonEpoch, ProjectId, SeatId};
use acr_core::coins::{CoinState, CollectMintResult, GiveTreatRequest, TreatRecord};
use acr_core::ledgers::{AccountQuotaRecord, SessionContextMetrics, UsageSample};
use acr_core::policy::{
    ApprovalDecisionRequest, ApprovalFullPayloadView, OperationAdmissionAck,
    OperationAdmissionRequest, Principal,
};
use acr_core::redaction::strip_bidi_overrides;
use acr_core::runtime::{ApprovalDeliveryState, SeatRuntimeSnapshot};
use acr_core::settings::{BuildEditRequest, BuildUndoEntry, CampusLayoutExport, GuildSettings};
use acr_core::sqlite::{SeatWorkspaceLookup, SqliteStore};
use acr_core::store::{CampusSnapshot, CompanionCampusSnapshot};
use acr_core::whiteboard::{
    ArtifactProvenance, UpdateWhiteboardTaskRequest, WhiteboardArtifact, WhiteboardChannel,
    WhiteboardPost, WhiteboardTask, WhiteboardTaskStatus, WorkspaceFileView,
    DEFAULT_WORKSPACE_FILE_BYTES, MAX_CHECK_WORKSPACE_PATHS, MAX_GENERATED_ARTIFACT_BYTES,
};
use base64::Engine as _;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use tokio::sync::{broadcast, watch, Mutex, RwLock};
use uuid::Uuid;

use crate::activity::record_and_broadcast_activity;
use crate::auth::DefaultCompanionAuthService;
use crate::coins::CoinEngine;
use crate::companion::DeviceWsRegistry;
use crate::config::{DaemonConfig, DaemonConfigSummary, SecretVaultKind};
use crate::events::DaemonEvent;
use crate::ipc::LocalIpcAuthStore;
use crate::ipc_transport::{spawn_local_ipc_listener, LocalIpcRouter};
use crate::mcp_tools::WorldToolHandler;
use crate::runtime_manager::RuntimeManager;
use crate::scheduler::UnifiedScheduler;
use crate::vault::{FileSecretVault, MemorySecretVault, SecretVault};
#[cfg(not(test))]
use crate::vault::{KeyringOrFileSecretVault, KeyringSecretVault};
use crate::worktree::WorktreeManager;

mod workspace_launch;
use workspace_launch::{
    is_default_app_open_allowed, is_workspace_root_rel_path,
    open_workspace_root_in_editor_with_prefs, open_workspace_root_in_explorer,
    open_workspace_root_in_terminal_with_prefs, reveal_workspace_path, validate_workspace_root_dir,
    WorkspaceLaunchPreferences,
};

/// Maximum allowed size (10 MiB) for a user-uploaded whiteboard artifact by default.
pub const MAX_UPLOADED_ARTIFACT_BYTES: u64 = 10 * 1024 * 1024;
/// Upper bound on configurable artifact size (`limits.artifactMb`, max 100 MiB).
pub const MAX_CONFIGURABLE_ARTIFACT_BYTES: u64 = 100 * 1024 * 1024;

/// Decodes a standard base64-encoded uploaded whiteboard artifact payload, enforcing the default 10 MiB cap.
pub fn decode_uploaded_artifact_base64(bytes_base64: &str) -> CoreResult<Vec<u8>> {
    decode_uploaded_artifact_base64_with_limit(bytes_base64, MAX_UPLOADED_ARTIFACT_BYTES)
}

/// Decodes a standard base64-encoded uploaded whiteboard artifact payload, enforcing `max_bytes`.
pub fn decode_uploaded_artifact_base64_with_limit(
    bytes_base64: &str,
    max_bytes: u64,
) -> CoreResult<Vec<u8>> {
    let max_bytes = max_bytes.clamp(1, MAX_CONFIGURABLE_ARTIFACT_BYTES);
    let max_b64_bytes = ((max_bytes as usize).div_ceil(3)).saturating_mul(4).saturating_add(16);
    let trimmed = bytes_base64.trim();
    if trimmed.len() > max_b64_bytes {
        return Err(CoreError::rejected(
            RejectionCode::PolicyDenied,
            format!(
                "uploaded artifact exceeds maximum allowed ceiling ({max_bytes} bytes)"
            ),
        ));
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|_| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "invalid base64 uploaded artifact payload",
            )
        })?;
    if u64::try_from(decoded.len()).unwrap_or(u64::MAX) > max_bytes {
        return Err(CoreError::rejected(
            RejectionCode::PolicyDenied,
            format!(
                "uploaded artifact size ({} bytes) exceeds maximum allowed ceiling ({max_bytes} bytes)",
                decoded.len()
            ),
        ));
    }
    Ok(decoded)
}

/// Registered local preview origin approved by the daemon (P0-6).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisteredPreviewOrigin {
    pub preview_id: String,
    pub origin: String,
    pub title: String,
}

/// Aggregated response for the strictly separated measurement ledgers.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FourLedgersSnapshot {
    pub account_quotas: Vec<AccountQuotaRecord>,
    pub usage_samples: Vec<UsageSample>,
    pub session_contexts: Vec<SessionContextMetrics>,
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

const WORKSPACE_PATH_CACHE_TTL: Duration = Duration::from_secs(5);
const WORKSPACE_PATH_CACHE_MAX_ENTRIES: usize = 512;

#[derive(Default)]
struct WorkspacePathCache {
    entries: HashMap<(PathBuf, String), (Instant, Option<String>)>,
}

impl WorkspacePathCache {
    fn get(&mut self, root: &PathBuf, rel_path: &str, now: Instant) -> Option<Option<String>> {
        let key = (root.clone(), rel_path.to_owned());
        if let Some((inserted_at, cached)) = self.entries.get(&key) {
            if now.duration_since(*inserted_at) < WORKSPACE_PATH_CACHE_TTL {
                return Some(cached.clone());
            }
            self.entries.remove(&key);
        }
        None
    }

    fn insert(&mut self, root: PathBuf, rel_path: String, verified: Option<String>, now: Instant) {
        if self.entries.len() >= WORKSPACE_PATH_CACHE_MAX_ENTRIES {
            self.entries
                .retain(|_, (ts, _)| now.duration_since(*ts) < WORKSPACE_PATH_CACHE_TTL);
            while self.entries.len() >= WORKSPACE_PATH_CACHE_MAX_ENTRIES {
                let oldest_key = self
                    .entries
                    .iter()
                    .min_by_key(|(_, (ts, _))| *ts)
                    .map(|(k, _)| k.clone());
                match oldest_key {
                    Some(k) => {
                        self.entries.remove(&k);
                    }
                    None => break,
                }
            }
        }
        self.entries.insert((root, rel_path), (now, verified));
    }
}

/// Primary handle used by Tauri IPC, Local IPC (`acr mcp serve`), and Companion HTTP/WS.
#[derive(Clone)]
pub struct DaemonHandle {
    config: Arc<DaemonConfig>,
    store: SqliteStore,
    pub(crate) attachment_store: Arc<crate::prompt_attachments::AttachmentStore>,
    runtime: Arc<RuntimeManager>,
    coins: Arc<CoinEngine>,
    scheduler: Arc<UnifiedScheduler>,
    worktrees: Arc<WorktreeManager>,
    tools: Arc<WorldToolHandler>,
    ipc_auth: Arc<LocalIpcAuthStore>,
    cli_env: Arc<crate::cli_env::CliEnvStore>,
    active_settings: Arc<std::sync::RwLock<acr_core::setting_specs::ActiveSettingSpecs>>,
    dev_log: Arc<crate::dev_log::DevLogStore>,
    companion_auth: Arc<DefaultCompanionAuthService>,
    ws_registry: Arc<DeviceWsRegistry>,
    remote_max_connections: Arc<std::sync::atomic::AtomicUsize>,
    remote_pairing_ttl_secs: Arc<std::sync::atomic::AtomicI64>,
    catalogs: Arc<RwLock<HashMap<SeatId, SeatCommandCatalog>>>,
    previews: Arc<RwLock<HashMap<String, RegisteredPreviewOrigin>>>,
    artifact_previews: crate::artifact_preview::InlineHtmlPreviewStore,
    workspace_path_cache: Arc<StdMutex<WorkspacePathCache>>,
    undo_stack: Arc<Mutex<Vec<BuildUndoEntry>>>,
    pub(crate) action_publication: Arc<Mutex<()>>,
    #[cfg(test)]
    pub(crate) action_wait_checks: Arc<std::sync::atomic::AtomicUsize>,
    pub(crate) desktop_management_lock: Arc<Mutex<()>>,
    retention_wake: Arc<tokio::sync::Notify>,
    pub(crate) provider_usage_cache: Arc<crate::history::ProviderUsageCache>,
    pub(crate) harness_health_cache: Arc<Mutex<crate::harness_health::HealthCache>>,
    pub(crate) harness_sign_ins: Arc<
        Mutex<HashMap<acr_core::domain::HarnessKind, crate::harness_health::ActiveHarnessSignIn>>,
    >,
    background_tasks: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
    shutdown_started: Arc<AtomicBool>,
    shutdown_done_tx: Arc<watch::Sender<bool>>,
    /// Kept alive so `shutdown_done_tx.send(true)` never drops state when zero waiters are subscribed (P1-17).
    _shutdown_done_rx: watch::Receiver<bool>,
    pub(crate) events_tx: broadcast::Sender<DaemonEvent>,
    shutdown_tx: broadcast::Sender<()>,
}

/// Frees the folders and turns an earlier run of this app left open, once the system confirms that
/// its process is gone. Its agents ended with it: their job object closes with its last handle.
async fn release_earlier_runs(store: &SqliteStore) -> CoreResult<()> {
    use acr_drivers::process_identity::{process_state, ProcessState};
    for run in store.earlier_daemon_runs().await? {
        let gone = match process_state(run.pid) {
            ProcessState::Gone => true,
            ProcessState::Running(started) => started != run.process_started,
            ProcessState::Unknown => false,
        };
        if gone {
            let (leases, turns) = store
                .release_ended_epoch(
                    run.daemon_epoch,
                    acr_core::sqlite::OsReapMechanism::WindowsJobObject,
                )
                .await?;
            tracing::info!(
                epoch = run.daemon_epoch,
                leases,
                turns,
                "released what an earlier run left open"
            );
        }
    }
    let pid = std::process::id();
    if let ProcessState::Running(started) = process_state(pid) {
        store.record_daemon_run(pid, &started).await?;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspacePathMode {
    Editor,
    Reveal,
    WorkspaceEditor,
    Terminal,
}

#[derive(Debug, Clone)]
pub(crate) struct DesktopFileTarget {
    pub(crate) root: PathBuf,
    pub(crate) rel_path: String,
    pub(crate) enforce_remote_host_blocklist: bool,
}

/// MIME type reported for a folder in a `WorkspaceFileView`.
const WORKSPACE_DIRECTORY_MIME: &str = "inode/directory";

/// Media up to this size comes inside a `WorkspaceFileView`. Larger media would take several copies of
/// base64 text in memory, so viewers read it as plain bytes ([`DaemonHandle::read_file_content`]).
const MAX_INLINE_MEDIA_BYTES: u64 = 10 * 1024 * 1024;

/// Images, video and audio that viewers play from bytes have their own budget; text-like media (SVG)
/// stays on the text budget.
fn is_previewable_media_mime(mime: &str) -> bool {
    let base = mime
        .split(';')
        .next()
        .unwrap_or(mime)
        .trim()
        .to_ascii_lowercase();
    (base.starts_with("image/") || base.starts_with("video/") || base.starts_with("audio/"))
        && !is_text_artifact_mime(&base)
}

fn local_file_root(path: &str) -> CoreResult<(PathBuf, String)> {
    let invalid = || {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "expected an absolute local file path",
        )
    };
    let path = Path::new(path);
    #[cfg(windows)]
    let path = {
        use std::path::{Component, Prefix};
        let path = acr_core::artifact_fs::normalize_windows_verbatim_prefix(path)?;
        if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
            || path
                .components()
                .skip(1)
                .any(|part| part.as_os_str().to_string_lossy().contains(':'))
        {
            return Err(invalid());
        }
        path
    };
    let canonical = path.canonicalize().map_err(|err| {
        CoreError::rejected(
            RejectionCode::NotFound,
            format!("could not locate local file: {err}"),
        )
    })?;
    #[cfg(windows)]
    if !matches!(canonical.components().next(), Some(std::path::Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::VerbatimDisk(_)))
    {
        return Err(invalid());
    }
    let name = canonical
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(invalid)?;
    let parent = canonical.parent().ok_or_else(invalid)?;
    Ok((parent.to_path_buf(), name.to_owned()))
}

impl DaemonHandle {
    /// Bootstraps the daemon with SQLite WAL + FULL durability, schema rollback guard,
    /// persisted `daemon_epoch`, optional starter campus seed, and runtime hydration.
    pub async fn bootstrap(config: DaemonConfig) -> CoreResult<Self> {
        config.validate()?;
        let worktrees = Arc::new(WorktreeManager::new(
            config.worktrees_dir.clone(),
            config.data_dir.join("workspaces"),
        )?);
        let store = SqliteStore::open(&config.database_path, config.in_memory_db).await?;
        let _ = store.prune_expired_companion_sessions().await;
        if config.seed_starter_campus {
            store.seed_starter_campus_if_empty().await?;
        }
        store.ensure_coin_mint().await?;

        let (events_tx, _) = broadcast::channel(256);
        let (shutdown_tx, _) = broadcast::channel(8);
        let (shutdown_done_tx, shutdown_done_rx) = watch::channel(false);

        let attachment_root = if config.in_memory_db {
            config
                .data_dir
                .join(format!("prompt-attachments-{}", uuid::Uuid::new_v4()))
        } else {
            config.data_dir.join("prompt-attachments")
        };
        let attachment_store = Arc::new(crate::prompt_attachments::AttachmentStore::new(
            attachment_root,
        ));
        let peer_read_access =
            acr_drivers::peer_access::PeerReadAccessRegistry::new_with_allowed_data_subroots(
                vec![config.data_dir.clone(), config.blobs_dir.clone()],
                vec![
                    config.worktrees_dir.clone(),
                    config.data_dir.join("workspaces"),
                    attachment_store.artifact_reads_dir(),
                ],
            );
        let runtime = Arc::new(
            RuntimeManager::new(store.clone(), events_tx.clone(), Arc::clone(&worktrees))
                .with_attachment_store(Arc::clone(&attachment_store))
                .with_peer_read_access(peer_read_access.clone()),
        );
        if !config.in_memory_db {
            release_earlier_runs(&store).await?;
            runtime.register_builtin_drivers().await?;
        }
        runtime.hydrate_from_store().await?;
        let coins = CoinEngine::new(store.clone(), Arc::clone(&runtime), events_tx.clone());

        let tools = Arc::new(
            WorldToolHandler::new(store.clone(), config.blobs_dir.clone(), events_tx.clone())
                .with_dispatch_notify(runtime.dispatch_notifier())
                .with_runtime(Arc::clone(&runtime))
                .with_coins(Arc::clone(&coins))
                .with_attachment_store(Arc::clone(&attachment_store))
                .with_peer_read_access(peer_read_access),
        );
        let ipc_auth = Arc::new(LocalIpcAuthStore::new(store.daemon_epoch()));
        runtime
            .configure_ipc_bootstrap(ipc_auth.clone(), config.data_dir.join("run"))
            .await;
        let vault: Arc<dyn SecretVault> = match config.effective_secret_vault() {
            SecretVaultKind::Memory => Arc::new(MemorySecretVault::new()),
            SecretVaultKind::File => Arc::new(FileSecretVault::in_data_dir(&config.data_dir)),
            SecretVaultKind::OsKeychain => {
                #[cfg(test)]
                panic!("daemon unit tests must select the memory secret vault");
                #[cfg(not(test))]
                Arc::new(KeyringSecretVault::for_data_dir(&config.data_dir))
            }
            SecretVaultKind::OsKeychainOrFile => {
                #[cfg(test)]
                panic!("daemon unit tests must select the memory secret vault");
                #[cfg(not(test))]
                Arc::new(KeyringOrFileSecretVault::in_data_dir(&config.data_dir))
            }
        };
        let cli_env = Arc::new(crate::cli_env::CliEnvStore::new(Arc::clone(&vault)));
        runtime.set_cli_env_store(Arc::clone(&cli_env));
        let active_settings = Arc::new(std::sync::RwLock::new(
            crate::settings_registry::default_active_settings(),
        ));
        let dev_log = Arc::new(crate::dev_log::DevLogStore::new());
        let initial_settings = store.load_guild_settings().await.ok();
        let companion_auth = Arc::new(DefaultCompanionAuthService::try_new(
            store.clone(),
            vault,
            config.companion.transport_mode,
            config.companion.cloudflare_access_aud.clone(),
        )?);
        let ws_registry = Arc::new(DeviceWsRegistry::new());
        let remote_max_connections = Arc::new(std::sync::atomic::AtomicUsize::new(32));
        let remote_pairing_ttl_secs = Arc::new(std::sync::atomic::AtomicI64::new(180));

        // Populate initial command catalogs for every seeded/active seat: `/guild:*` plus the
        // harness's baseline built-ins, then the cached CLI catalog if trust/cwd matches. Going
        // over the baseline adds `/btw` to a catalog saved before the app had it.
        let mut initial_catalogs = HashMap::new();
        for seat in store.list_seats().await? {
            filter_and_insert_command_catalog(
                &mut initial_catalogs,
                baseline_command_catalog(&seat),
            );
            let Some((mut catalog, trust, cwd)) =
                store.load_seat_cli_catalog(&seat.seat_id).await?
            else {
                continue;
            };
            let project = store.get_project(&seat.project_id).await?;
            let trusted = crate::runtime_manager::launch_trust(
                seat.trust_profile,
                project.repo_trust_hash.as_deref(),
            );
            let recorded_trust = serde_json::to_string(&trusted)?;
            let folder_matches = store
                .load_latest_resume_tuple(&seat.seat_id)
                .await?
                .is_some_and(|(_, recorded, profile)| recorded == cwd && profile == trusted);
            if trust == recorded_trust && folder_matches {
                catalog.cached = true;
                filter_and_insert_command_catalog(&mut initial_catalogs, catalog);
                if let Some(stored) = initial_catalogs.get_mut(&seat.seat_id) {
                    stored.native_trust = Some(trusted);
                }
            }
        }
        let catalogs = Arc::new(RwLock::new(initial_catalogs));
        runtime
            .configure_command_catalogs(Arc::clone(&catalogs))
            .await;

        let pending_retention = match crate::diagnostics::retain_pass(&store).await {
            Ok(pending) => pending,
            Err(error) => {
                tracing::warn!(%error, "startup history retention pass failed");
                false
            }
        };
        if let Err(error) = attachment_store.retain(&store).await {
            tracing::warn!(%error, "startup attachment retention failed");
        }
        let retention_wake = Arc::new(tokio::sync::Notify::new());
        let retention_worker = tokio::spawn(crate::diagnostics::retention_worker(
            store.clone(),
            shutdown_tx.subscribe(),
            pending_retention,
            Arc::clone(&retention_wake),
            Arc::clone(&attachment_store),
        ));

        let handle = Self {
            config: Arc::new(config),
            store,
            attachment_store,
            runtime,
            coins,
            scheduler: Arc::new(UnifiedScheduler::new()),
            worktrees,
            tools,
            ipc_auth,
            cli_env,
            active_settings,
            dev_log,
            companion_auth,
            ws_registry,
            remote_max_connections,
            remote_pairing_ttl_secs,
            catalogs,
            previews: Arc::new(RwLock::new(HashMap::new())),
            artifact_previews: crate::artifact_preview::InlineHtmlPreviewStore::default(),
            workspace_path_cache: Arc::new(StdMutex::new(WorkspacePathCache::default())),
            undo_stack: Arc::new(Mutex::new(Vec::new())),
            action_publication: Default::default(),
            #[cfg(test)]
            action_wait_checks: Default::default(),
            desktop_management_lock: Arc::new(Mutex::new(())),
            retention_wake,
            provider_usage_cache: Default::default(),
            harness_health_cache: Default::default(),
            harness_sign_ins: Arc::new(Mutex::new(HashMap::new())),
            background_tasks: Arc::new(Mutex::new(vec![retention_worker])),
            shutdown_started: Arc::new(AtomicBool::new(false)),
            shutdown_done_tx: Arc::new(shutdown_done_tx),
            _shutdown_done_rx: shutdown_done_rx,
            events_tx,
            shutdown_tx,
        };
        if let Some(settings) = initial_settings.as_ref() {
            handle.sync_runtime_settings_with_filter(settings, |key| {
                settings.options.contains_key(key)
            });
        }
        Ok(handle)
    }

    /// Synchronizes all in-memory global runtime controls with the latest `GuildSettings`.
    pub fn sync_runtime_global_settings(&self, settings: &GuildSettings) {
        self.sync_runtime_settings_with_filter(settings, |_| true);
    }

    fn sync_runtime_settings_with_filter(
        &self,
        settings: &GuildSettings,
        mut sync_process_global_key: impl FnMut(&str) -> bool,
    ) {
        self.dev_log.sync_from_settings(settings);
        if sync_process_global_key("persona.quieterInFocus") {
            acr_core::persona::set_quieter_in_focus(
                settings.effective_bool("persona.quieterInFocus", None),
            );
        }
        if sync_process_global_key("approval.smartFallback") {
            acr_core::approval_modes::set_smart_fallback_manual(
                settings.effective_str("approval.smartFallback", None) == "manual",
            );
        }
        if sync_process_global_key("autoWake.jitter") {
            acr_core::auto_wake::set_auto_wake_jitter(
                settings.effective_bool("autoWake.jitter", None),
            );
        }
        if sync_process_global_key("limits.toolOutputKb") {
            let tool_output_kb = settings
                .effective_u64("limits.toolOutputKb", None)
                .clamp(4, 256);
            acr_core::tool_command::set_tool_output_max_bytes((tool_output_kb * 1024) as usize);
        }
        self.coins.sync_settings(settings);
        self.companion_auth.sync_settings(settings);
        let preview_minutes = settings
            .effective_u64("remote.previewMinutes", None)
            .clamp(5, 240);
        self.artifact_previews
            .set_scope_token_ttl_secs(preview_minutes * 60);
        let max_conns = settings
            .effective_u32("remote.maxConnections", None)
            .clamp(4, 256) as usize;
        self.remote_max_connections
            .store(max_conns, Ordering::Relaxed);
        let pairing_secs = (settings
            .effective_f64("remote.pairingMinutes", None)
            .clamp(0.5, 30.0)
            * 60.0)
            .round() as i64;
        self.remote_pairing_ttl_secs
            .store(pairing_secs.clamp(30, 1800), Ordering::Relaxed);
        if sync_process_global_key("git.timeoutSeconds")
            || sync_process_global_key("git.longTimeoutSeconds")
            || sync_process_global_key("git.pushTags")
        {
            crate::git_actions::sync_git_action_settings(settings);
        }
        if sync_process_global_key("git.maxChangedFiles") {
            let max_changed_files = settings
                .effective_u32("git.maxChangedFiles", None)
                .clamp(100, 5000) as usize;
            crate::repository_inspection::set_max_changed_files(max_changed_files);
        }
        self.worktrees.sync_settings(settings);
        self.runtime.sync_runtime_settings(settings);
    }

    /// Returns the configured maximum concurrent Remote Companion WebSocket connections (`remote.maxConnections`).
    pub fn remote_max_connections(&self) -> usize {
        self.remote_max_connections.load(Ordering::Relaxed)
    }

    /// Returns true when any seat currently has active runnable work (used by `desktop.closeAction = "ask"`).
    pub async fn has_active_work(&self) -> bool {
        self.runtime.has_runnable_work().await
    }

    /// Returns the effective per-file prompt attachment size cap for `principal` in bytes.
    pub async fn configured_attachment_file_limit(&self, principal: &Principal) -> usize {
        let settings = self.store.load_guild_settings().await.ok();
        if !principal.has_desktop_authority() {
            settings
                .as_ref()
                .map(|s| {
                    (s.effective_u64("limits.attachmentRemoteMb", None).clamp(5, 250)
                        * 1024
                        * 1024) as usize
                })
                .unwrap_or(acr_core::attachments::REMOTE_FILE_LIMIT)
        } else {
            settings
                .as_ref()
                .map(|s| {
                    (s.effective_u64("limits.attachmentLocalMb", None).clamp(5, 250) * 1024 * 1024)
                        as usize
                })
                .unwrap_or(acr_core::attachments::FILE_LIMIT)
        }
    }

    /// Returns the effective maximum whiteboard artifact size in bytes (`limits.artifactMb`).
    pub async fn configured_artifact_limit_bytes(&self) -> u64 {
        self.store
            .load_guild_settings()
            .await
            .ok()
            .map(|s| s.effective_u64("limits.artifactMb", None).clamp(5, 100) * 1024 * 1024)
            .unwrap_or(MAX_UPLOADED_ARTIFACT_BYTES)
    }

    /// Largest picture, video or audio file a viewer shows (`limits.previewMb`), in bytes.
    pub async fn configured_preview_limit_bytes(&self) -> u64 {
        self.store
            .load_guild_settings()
            .await
            .map_or(8, |s| s.effective_u64("limits.previewMb", None).clamp(2, 128))
            * 1024
            * 1024
    }

    /// Largest file that can be downloaded (`limits.downloadMb`), in bytes.
    pub async fn configured_download_limit_bytes(&self) -> u64 {
        self.store
            .load_guild_settings()
            .await
            .map_or(128, |s| {
                s.effective_u64("limits.downloadMb", None).clamp(2, 4096)
            })
            * 1024
            * 1024
    }

    /// Starts the supervised durable operation dispatch worker and tracks its join handle (P0-01, P1-17).
    pub async fn start_dispatch_worker(&self) {
        let handle = self
            .runtime
            .start_dispatch_worker(self.shutdown_tx.subscribe());
        let mut tasks = self.background_tasks.lock().await;
        tasks.push(handle);
        tasks.push(self.coins.spawn(self.shutdown_tx.subscribe()));
        #[cfg(windows)]
        tasks.push(crate::keep_awake::start(
            self.store.clone(),
            self.runtime.clone(),
            self.shutdown_tx.subscribe(),
        ));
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
        self.admit_operation_inner(principal, request, None).await
    }

    pub(crate) async fn admit_operation_inner(
        &self,
        principal: &Principal,
        mut request: OperationAdmissionRequest,
        action: Option<acr_core::sqlite::project_actions::ActionAdmission<'_>>,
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
                        .resolve_project_coordinator_seat(project_id)
                        .await?;
                    if coord.as_deref() != Some(cmd_req.target_seat_id.as_str()) {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            "nested command targetSeatId does not match project coordinator seat",
                        ));
                    }
                }
            }
            let skill = acr_core::command_registry::skill_name(&cmd_req.command_id).is_some();
            let current_trust = if skill {
                Some(self.catalog_trust(&cmd_req.target_seat_id).await?)
            } else {
                None
            };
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
            if catalog.visible.catalog_revision != cmd_req.catalog_revision {
                return Err(CoreError::rejected(
                    RejectionCode::StaleCatalog,
                    "command catalog revision is stale",
                ));
            }
            if catalog.is_terminal(&cmd_req.command_id) {
                return Err(CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    TERMINAL_ONLY_REASON,
                ));
            }
            let entry = catalog
                .visible
                .entries
                .iter()
                .find(|e| e.command_id == cmd_req.command_id)
                .ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::NotFound,
                        format!("unknown command `{}`", cmd_req.command_id),
                    )
                })?;
            if skill && current_trust != catalog.native_trust {
                return Err(CoreError::rejected(
                    RejectionCode::UntrustedWorkspace,
                    "Skill provenance is unavailable in this trust profile",
                ));
            }
            if (skill || cmd_req.command_id == "plan")
                && (request.expected_turn_id.is_some()
                    || !matches!(
                        request.target,
                        acr_core::domain::DispatchTarget::Seat { .. }
                    ))
            {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "Native skills and plan mode require a new lead turn",
                ));
            }
            if cmd_req.command_id == "plan" && cmd_req.args.trim().is_empty() {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "Plan mode requires a task",
                ));
            }
            if matches!(
                cmd_req.command_id.as_str(),
                "codex:revert"
                    | "codex:stop"
                    | "codex:fork"
                    | "codex:model"
                    | "claude:stop"
                    | "claude:model"
                    | "acp:stop"
                    | "acp:model"
                    | "acp:mode"
            ) || entry.exec_class == CommandExecClass::GuildReimplemented
            {
                return Err(CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    "Use the command control endpoint",
                ));
            }
            if entry.exec_class == CommandExecClass::Blocked {
                return Err(CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    "command is blocked by daemon policy",
                ));
            }
            if !principal.has_desktop_authority() && entry.has_shell_pre_exec {
                return Err(CoreError::rejected(
                    RejectionCode::UnavailableOnRemote,
                    "command is unavailable on Remote Companion",
                ));
            }
        }

        if !request.mentions.is_empty()
            || !request.artifact_mentions.is_empty()
            || !request.btw_mentions.is_empty()
        {
            use acr_core::domain::DispatchTarget;
            let (project, seat) = match &request.target {
                DispatchTarget::Seat { seat_id }
                | DispatchTarget::SubagentDirect {
                    parent_seat_id: seat_id,
                    ..
                }
                | DispatchTarget::SubagentSteerViaLead {
                    parent_seat_id: seat_id,
                    ..
                } => (
                    self.store.get_seat(seat_id).await?.project_id,
                    Some(seat_id.clone()),
                ),
                DispatchTarget::ProjectTalk { project_id } => (
                    project_id.clone(),
                    self.store
                        .resolve_project_coordinator_seat(project_id)
                        .await?,
                ),
            };
            if !request.mentions.is_empty() {
                self.validate_mentions(principal, &project, seat.as_deref(), &request.mentions)
                    .await?;
            }
            if !request.artifact_mentions.is_empty() || !request.btw_mentions.is_empty() {
                use acr_core::commands::{CommandArgs, PromptInputEnvelope};
                let unsupported_msg = if !request.artifact_mentions.is_empty() {
                    "This command cannot receive artifacts"
                } else {
                    "This command cannot receive side chats"
                };
                let attributed_context = match &mut request.input {
                    PromptInputEnvelope::LiteralPrompt {
                        attributed_context, ..
                    } => attributed_context,
                    PromptInputEnvelope::RegistryCommand { request: cmd }
                        if acr_core::command_registry::native_turn_spelling(&cmd.command_id)
                            .is_some() =>
                    {
                        match cmd
                            .structured_args
                            .get_or_insert_with(|| CommandArgs::Context { blocks: Vec::new() })
                        {
                            CommandArgs::Context { blocks } => blocks,
                            _ => {
                                return Err(CoreError::rejected(
                                    RejectionCode::InvalidInput,
                                    "Expected review context",
                                ))
                            }
                        }
                    }
                    _ => {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            unsupported_msg,
                        ))
                    }
                };
                if !request.artifact_mentions.is_empty() {
                    let blocks = self
                        .resolve_artifact_mentions_for_project(&project, &request.artifact_mentions)
                        .await?;
                    attributed_context.extend(blocks);
                }
                if !request.btw_mentions.is_empty() {
                    // Resolve btwMentions AFTER all other attributed blocks (including
                    // artifact_mentions) are placed so they evenly split the remaining total
                    // budget without causing long side chats to reject the message.
                    let blocks = self
                        .resolve_btw_mentions_for_project(
                            principal,
                            &project,
                            &request.btw_mentions,
                            attributed_context,
                        )
                        .await?;
                    attributed_context.extend(blocks);
                }
            }
        }
        if let acr_core::commands::PromptInputEnvelope::LiteralPrompt {
            ref attributed_context,
            ..
        } = request.input
        {
            validate_attributed_context_caps(attributed_context)?;
        }
        if let acr_core::commands::PromptInputEnvelope::RegistryCommand { request: cmd } =
            &request.input
        {
            if let Some(acr_core::commands::CommandArgs::Context { blocks }) = &cmd.structured_args
            {
                validate_attributed_context_caps(blocks)?;
            }
        }
        let held = match &request.target {
            acr_core::domain::DispatchTarget::Seat { seat_id } => {
                self.runtime
                    .sweep_expired_quota_holds_for_seat(seat_id)
                    .await;
                self.runtime.is_seat_quota_held(seat_id).await
                    || self.runtime.cli_restart_pending(seat_id).await
            }
            _ => false,
        };
        let admitted = if let Some(action) = action {
            self.store
                .admit_action_step(principal, &request, action)
                .await?
        } else if request.attachment_ids.is_empty() && !held {
            self.store.admit_operation(principal, &request).await?
        } else {
            let support = self.runtime.attachment_support_for_admission().await;
            self.store
                .admit_operation_with_hold(principal, &request, support, held)
                .await?
        };
        if !admitted.ack.deduplicated {
            if let Ok(Some(entry)) = self.store.chat_user_entry(&admitted.ack.operation_id).await {
                crate::chat::broadcast_entry(&self.events_tx, self.daemon_epoch(), entry);
            }
            let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
                daemon_epoch: self.daemon_epoch(),
                reason: "operation_admitted".to_string(),
            });
        }
        if !admitted.ack.deduplicated {
            self.runtime.cancel_prediction(&admitted.seat_id).await;
            self.runtime.refresh_prompt_queue(&admitted.seat_id).await;
        }
        // Wake durable dispatch on fresh and deduplicated admissions.
        self.runtime.notify_dispatch();
        Ok(admitted.ack)
    }

    pub async fn get_chat_history(
        &self,
        principal: &Principal,
        request: acr_core::sqlite::chat::ChatHistoryRequest,
    ) -> CoreResult<acr_core::sqlite::chat::ChatHistoryPage> {
        self.store.chat_history(principal, request).await
    }

    async fn workspace_views(
        &self,
    ) -> CoreResult<HashMap<SeatId, acr_core::runtime::SeatWorkspaceView>> {
        crate::workspaces::workspace_views(&self.store, &self.worktrees).await
    }

    /// Adds what a Companion may know about each seat's workspace (never a path, and never who else
    /// is working outside its grant) and when the seat last worked.
    async fn add_companion_seat_details(&self, snap: &mut CompanionCampusSnapshot) -> CoreResult<()> {
        let mut views = self.workspace_views().await?;
        let mut turn_times = self.store.seat_turn_times().await?;
        for s in &mut snap.seats {
            s.turn_times = turn_times.remove(&s.seat.seat_id).unwrap_or_default();
            s.workspace =
                views
                    .remove(&s.seat.seat_id)
                    .map(|view| acr_core::store::CompanionSeatWorkspace {
                        kind: view.kind,
                        branch: view.branch,
                    });
        }
        Ok(())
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
            for subagent in &mut snap.subagents {
                subagent.pending_approval_count = snap
                    .pending_approvals
                    .iter()
                    .filter(|a| a.child_id.as_deref() == Some(subagent.child_id.as_str()))
                    .count()
                    .try_into()
                    .unwrap_or(u32::MAX);
            }
        }
        let mut views = self.workspace_views().await?;
        let mut turn_times = self.store.seat_turn_times().await?;
        for snap in &mut runtimes {
            snap.workspace = views.remove(&snap.seat_id);
            snap.turn_times = turn_times.remove(&snap.seat_id).unwrap_or_default();
        }
        let mut snapshot = self.store.load_campus_snapshot(runtimes).await?;
        snapshot.health_problems = self.runtime.health_problems();
        for project in &mut snapshot.projects {
            project.project_settings =
                crate::project_settings::status(&self.store, project, None).await;
        }
        for seat in &mut snapshot.seats {
            seat.smart_approval = self.runtime.smart_approval_for_seat(seat).await;
        }
        Ok(snapshot)
    }

    async fn hydrate_companion_seat_summaries(&self, snap: &mut CompanionCampusSnapshot) {
        let active_turns = self.runtime.live_active_turn_ids().await;
        for s in &mut snap.seats {
            s.active_turn_id = active_turns.get(&s.seat.seat_id).cloned();
            if let Some(runtime) = self.runtime.get_snapshot(&s.seat.seat_id).await {
                if let Some(ref op) = runtime.active_operation {
                    if op.terminal_at.is_none() {
                        s.live_turn_kind = Some(op.kind);
                        s.live_turn_thread_key = Some(match (&op.kind, &op.target_thread) {
                            (acr_core::runtime::OperationKind::ProjectTalk, _) => {
                                format!("pod:{}", s.seat.project_id)
                            }
                            (_, acr_core::runtime::ThreadScope::Child { child_id, .. }) => {
                                format!("child:{}:{}", s.seat.seat_id, child_id)
                            }
                            _ => s.seat.seat_id.clone(),
                        });
                    } else if s.last_turn_id.is_none() {
                        let outcome = match op.state {
                            acr_core::runtime::OperationState::Completed => {
                                Some(acr_core::store::CompanionTurnOutcome::Completed)
                            }
                            acr_core::runtime::OperationState::Interrupted => {
                                Some(acr_core::store::CompanionTurnOutcome::Cancelled)
                            }
                            acr_core::runtime::OperationState::Failed
                            | acr_core::runtime::OperationState::Indeterminate => {
                                Some(acr_core::store::CompanionTurnOutcome::Failed)
                            }
                            _ => None,
                        };
                        if let Some(outcome) = outcome {
                            let tid = op
                                .harness_turn_id
                                .as_deref()
                                .filter(|t| !t.trim().is_empty())
                                .unwrap_or(&op.op_id);
                            if !tid.trim().is_empty() {
                                s.last_turn_id = Some(tid.to_owned());
                                s.last_turn_outcome = Some(outcome);
                            }
                        }
                    }
                }
                s.active_task_list = runtime.active_task_list;
                s.background_tasks = runtime.background_tasks;
                s.prompt_options = runtime.prompt_options;
                s.model_change = runtime.model_change;
                s.next_scheduled_wake_at = runtime.next_scheduled_wake_at;
                s.quota_resume = runtime.quota_resume;
                s.cli_restart_pending = runtime.cli_restart_pending;
            }
            s.seat.smart_approval = self.runtime.smart_approval_for_seat(&s.seat).await;
        }
    }

    pub async fn companion_snapshot(&self) -> CoreResult<CompanionCampusSnapshot> {
        let mut snap = self.store.load_companion_snapshot().await?;
        snap.require_step_up_for_high_risk = self.config.companion.require_step_up_for_high_risk;
        snap.seat_model = true;
        snap.project_approval_mode = true;
        self.hydrate_companion_seat_summaries(&mut snap).await;
        self.add_companion_seat_details(&mut snap).await?;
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
        snap.quota_history_available = proj_scope.is_none() && seat_scope.is_none();
        snap.seat_model = match principal {
            Principal::Desktop => true,
            Principal::RemoteDevice { scopes, .. } => {
                acr_core::policy::scopes_permit_action(scopes, "companion:write")
            }
            _ => false,
        };
        snap.project_approval_mode = snap.seat_model && seat_scope.is_none();
        snap.desktop_access = principal.has_desktop_authority();
        snap.keep_awake_available = snap.desktop_access && cfg!(windows);
        self.hydrate_companion_seat_summaries(&mut snap).await;
        self.add_companion_seat_details(&mut snap).await?;
        if snap.desktop_access {
            snap.full_snapshot = Some(self.campus_snapshot().await?);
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
        snap.workspace = self.workspace_views().await?.remove(seat_id);
        snap.turn_times = self
            .store
            .seat_turn_times()
            .await?
            .remove(seat_id)
            .unwrap_or_default();
        Ok(Some(snap))
    }

    pub async fn set_seat_command_catalog(&self, catalog: CommandCatalog) {
        let mut guard = self.catalogs.write().await;
        filter_and_insert_command_catalog(&mut guard, catalog);
    }

    pub(crate) async fn ensure_seat_command_catalog(&self, seat: &acr_core::domain::SeatInstance) {
        let revision = {
            let mut guard = self.catalogs.write().await;
            if guard.contains_key(&seat.seat_id) {
                return;
            }
            let catalog = baseline_command_catalog(seat);
            let rev = catalog.catalog_revision;
            filter_and_insert_command_catalog(&mut guard, catalog);
            rev
        };
        let _ = self.events_tx.send(DaemonEvent::CommandCatalogUpdated {
            daemon_epoch: self.daemon_epoch(),
            seat_id: seat.seat_id.clone(),
            catalog_revision: revision,
        });
    }

    async fn catalog_trust(&self, seat_id: &str) -> CoreResult<acr_core::domain::TrustProfile> {
        let seat = self.store.get_seat(&seat_id.to_owned()).await?;
        let project = self.store.get_project(&seat.project_id).await?;
        Ok(crate::runtime_manager::launch_trust(
            seat.trust_profile,
            project.repo_trust_hash.as_deref(),
        ))
    }

    pub async fn list_commands(&self, seat_id: &str) -> CoreResult<CommandCatalog> {
        let catalog = {
            self.catalogs
                .read()
                .await
                .get(seat_id)
                .map(|value| (value.visible.clone(), value.native_trust))
        };
        let (mut catalog, trust) = match catalog {
            Some(found) => found,
            None => {
                let seat = self.store.get_seat(&seat_id.to_owned()).await?;
                let mut guard = self.catalogs.write().await;
                let entry = guard.entry(seat.seat_id.clone()).or_insert_with(|| {
                    let mut tmp = HashMap::new();
                    filter_and_insert_command_catalog(&mut tmp, baseline_command_catalog(&seat));
                    tmp.remove(&seat.seat_id)
                        .expect("baseline catalog inserted")
                });
                (entry.visible.clone(), entry.native_trust)
            }
        };
        if catalog
            .entries
            .iter()
            .any(|entry| acr_core::command_registry::skill_name(&entry.command_id).is_some())
            && Some(self.catalog_trust(seat_id).await?) != trust
        {
            catalog.entries.retain(|entry| {
                !matches!(
                    entry.source,
                    acr_core::commands::CommandSource::Skill
                        | acr_core::commands::CommandSource::Plugin
                )
            });
        }
        Ok(catalog)
    }

    pub async fn complete_command(
        &self,
        seat_id: &str,
        catalog_revision: CatalogRevision,
        command_id: &str,
        arg_text: &str,
        cursor_utf16: u32,
    ) -> CoreResult<Vec<CompletionCandidate>> {
        let catalog = self.list_commands(seat_id).await?;
        if catalog.catalog_revision != catalog_revision {
            return Err(CoreError::rejected(
                RejectionCode::StaleCatalog,
                format!(
                    "catalog revision {} does not match active revision {}",
                    catalog_revision, catalog.catalog_revision
                ),
            ));
        }
        Ok(complete_command_candidates(
            &catalog.entries,
            command_id,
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
            if catalog.visible.catalog_revision != request.catalog_revision {
                return Ok(CommandInvokeResponse::Rejected {
                    code: RejectionCode::StaleCatalog,
                    reason: "command catalog revision is stale; refresh commands/list".to_string(),
                });
            }
            if catalog.is_terminal(&request.command_id) {
                return Ok(CommandInvokeResponse::Rejected {
                    code: RejectionCode::PolicyDenied,
                    reason: TERMINAL_ONLY_REASON.into(),
                });
            }
            let Some(entry) = catalog
                .visible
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
        if !principal.has_desktop_authority() && entry.has_shell_pre_exec {
            return Ok(CommandInvokeResponse::Rejected {
                code: RejectionCode::UnavailableOnRemote,
                reason: "commands with `!` shell pre-execution are blocked on Remote Companion"
                    .to_string(),
            });
        }
        // Controls finish on acknowledgement. They never occupy a model turn slot.
        let message = match request.command_id.as_str() {
            "codex:stop" | "claude:stop" | "acp:stop" => {
                let interrupted = self
                    .interrupt_turn(
                        principal,
                        &request.target_seat_id,
                        acr_core::runtime::ThreadScope::Lead,
                        None,
                        Some(request.client_request_id.clone()),
                    )
                    .await?;
                Some(
                    if interrupted {
                        "Stop requested"
                    } else {
                        "Nothing running"
                    }
                    .to_owned(),
                )
            }
            "codex:model" | "claude:model" | "acp:model" => {
                let model = request.args.trim();
                if model.is_empty() {
                    return Ok(CommandInvokeResponse::Rejected {
                        code: RejectionCode::InvalidInput,
                        reason: "Specify a model ID".into(),
                    });
                }
                self.set_seat_model(
                    principal,
                    &request.target_seat_id,
                    acr_core::policy::SetSeatModelRequest {
                        expected_daemon_epoch: self.daemon_epoch(),
                        model_id: model.to_owned(),
                        effort: None,
                    },
                )
                .await?;
                Some(format!("Model set to {model}"))
            }
            "acp:mode" => {
                let raw = request.args.trim().to_ascii_lowercase();
                let mode = match raw.as_str() {
                    "manual" | "default" | "ask" => ApprovalMode::Manual,
                    "auto_workspace" | "auto-workspace" | "workspace" | "auto" => {
                        ApprovalMode::AutoWorkspace
                    }
                    "smart" => ApprovalMode::Smart,
                    "full_control" | "full-control" | "full" => ApprovalMode::FullControl,
                    _ => {
                        return Ok(CommandInvokeResponse::Rejected {
                            code: RejectionCode::InvalidInput,
                            reason:
                                "Specify a mode: manual, auto_workspace, smart, or full_control"
                                    .into(),
                        });
                    }
                };
                self.set_seat_approval_mode_authorized(principal, &request.target_seat_id, mode)
                    .await?;
                let label = match mode {
                    ApprovalMode::Manual => "manual",
                    ApprovalMode::AutoWorkspace => "auto_workspace",
                    ApprovalMode::Smart => "smart",
                    ApprovalMode::FullControl => "full_control",
                };
                Some(format!("Approval mode set to {label}"))
            }
            "codex:fork" => {
                let seat = self
                    .fork_seat(
                        principal,
                        acr_core::management::ForkSeatRequest {
                            expected_daemon_epoch: self.daemon_epoch(),
                            client_request_id: request.client_request_id.clone(),
                            source_seat_id: request.target_seat_id.clone(),
                            display_name: None,
                            seat_object_id: None,
                        },
                    )
                    .await?;
                Some(format!("Created {}", seat.display_name))
            }
            _ if entry.exec_class == CommandExecClass::GuildReimplemented => {
                return Ok(CommandInvokeResponse::Rejected {
                    code: RejectionCode::PolicyDenied,
                    reason: "Unavailable command".into(),
                });
            }
            _ => None,
        };
        if let Some(message) = message {
            return Ok(CommandInvokeResponse::GuildResult { message });
        }

        if request.command_id == "codex:revert" {
            self.require_desktop(principal, None)?;
            let count = request
                .args
                .trim()
                .parse::<usize>()
                .unwrap_or(1)
                .clamp(1, 50);
            let points = self
                .list_rewind_points(principal, &request.target_seat_id)
                .await?;
            let Some(target) = points.get(count - 1) else {
                return Ok(CommandInvokeResponse::Rejected {
                    code: RejectionCode::NotFound,
                    reason: "No matching rewind point".into(),
                });
            };
            let result = self
                .rewind_seat(
                    principal,
                    acr_core::review::RewindRequest {
                        seat_id: request.target_seat_id,
                        turn_id: target.turn_id.clone(),
                        conversation: true,
                        files: false,
                        expected_daemon_epoch: self.daemon_epoch(),
                    },
                )
                .await?;
            return Ok(match result.outcome {
                acr_core::review::RewindOutcome::Rewound => CommandInvokeResponse::GuildResult {
                    message: "Conversation rewound".into(),
                },
                _ => CommandInvokeResponse::Rejected {
                    code: RejectionCode::Conflict,
                    reason: "Conversation rewind could not be completed".into(),
                },
            });
        }
        let ack = self
            .admit_operation(
                principal,
                OperationAdmissionRequest {
                    attachment_ids: Vec::new(),
                    client_request_id: request.client_request_id.clone(),
                    target: acr_core::domain::DispatchTarget::Seat {
                        seat_id: request.target_seat_id.clone(),
                    },
                    input: acr_core::commands::PromptInputEnvelope::RegistryCommand { request },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                    artifact_mentions: Vec::new(),
                    btw_mentions: Vec::new(),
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
        self.store
            .read_approval_full_payload(principal, approval_id)
            .await
    }

    pub async fn decide_approval(
        &self,
        principal: &Principal,
        request: ApprovalDecisionRequest,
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
        if resolved.approval_id.starts_with("worldq-") {
            self.runtime.notify_dispatch();
            if newly_decided {
                let _ = self.events_tx.send(DaemonEvent::ApprovalResolved {
                    approval_id: resolved.approval_id.clone(),
                    seat_id: resolved.seat_id.clone(),
                });
            }
            return Ok(ApprovalDecisionOutcome {
                approval_id: resolved.approval_id,
                seat_id: resolved.seat_id,
                delivery_state: resolved.delivery_state,
                delivered: true,
            });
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
    ) -> CoreResult<acr_core::policy::ApprovalModeOutcome> {
        self.set_seat_approval_mode_authorized(&Principal::Desktop, seat_id, mode)
            .await
    }

    /// Transactionally verifies remote grant/scope + `RemoteApprovalPolicy` no-escalation matrix (P0-07, FE-P0-08).
    pub async fn set_seat_approval_mode_authorized(
        &self,
        principal: &Principal,
        seat_id: &SeatId,
        mode: ApprovalMode,
    ) -> CoreResult<acr_core::policy::ApprovalModeOutcome> {
        if !matches!(
            principal,
            Principal::Desktop | Principal::RemoteDevice { .. }
        ) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "seat approval mode requires desktop or Companion authority",
            ));
        }
        let seat = self.store.get_seat(seat_id).await?;
        let _policy = self.runtime.lock_project_policy(&seat.project_id).await;
        let previous_mode = self
            .store
            .set_seat_approval_mode_authorized(principal, seat_id, mode)
            .await?;
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: "seat_approval_mode_changed".to_string(),
        });
        let applies_from = self
            .runtime
            .apply_live_approval_mode(seat_id, previous_mode, mode)
            .await;
        drop(_policy);
        self.runtime.refresh_launch_options(seat_id).await;
        Ok(acr_core::policy::ApprovalModeOutcome { applies_from })
    }

    /// Sends a live fenced `InterruptTurn` to a seat's active session with optional turn/request
    /// fencing so delayed retries can never cancel a newer turn (FE-P0-07).
    pub async fn interrupt_turn(
        &self,
        principal: &Principal,
        seat_id: &SeatId,
        thread_scope: acr_core::runtime::ThreadScope,
        expected: impl Into<acr_core::runtime::ExpectedTurn>,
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
            .interrupt_seat_turn(
                principal,
                seat_id,
                thread_scope,
                expected,
                client_request_id,
            )
            .await
    }

    async fn conversation_tool_seat(
        &self,
        principal: &Principal,
        seat_id: &SeatId,
        expected_daemon_epoch: Option<DaemonEpoch>,
    ) -> CoreResult<acr_core::domain::SeatInstance> {
        if !matches!(
            principal,
            Principal::Desktop | Principal::RemoteDevice { .. }
        ) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "Conversation tools require desktop or Companion authority",
            ));
        }
        if expected_daemon_epoch.is_some_and(|epoch| epoch != self.daemon_epoch()) {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "stale daemonEpoch",
            ));
        }
        self.verify_remote_principal_active(principal).await?;
        let seat = self.store.get_seat(seat_id).await?;
        if seat.lifecycle_state != acr_core::domain::SeatLifecycleState::Active {
            return Err(CoreError::rejected(
                RejectionCode::SeatNotFound,
                "seat is retired",
            ));
        }
        if let Principal::RemoteDevice { scopes, .. } = principal {
            if !acr_core::policy::scopes_permit_action(scopes, "companion:write") {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "Companion device grant lacks companion:write scope",
                ));
            }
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
        Ok(seat)
    }

    pub async fn list_prompt_prediction_capabilities(
        &self,
    ) -> CoreResult<Vec<PromptPredictionCapability>> {
        let settings = self.get_settings().await?;
        Ok(self
            .runtime
            .list_driver_manifests()
            .await
            .into_iter()
            .filter_map(|manifest| {
                let mode = manifest.prediction?;
                let harness = manifest.harness;
                Some(PromptPredictionCapability {
                    harness,
                    default_enabled: mode.default_enabled(),
                    confirm_usage: mode.confirm_usage(),
                    enabled: settings
                        .prompt_predictions
                        .get(&harness)
                        .copied()
                        .unwrap_or(mode.default_enabled()),
                })
            })
            .collect())
    }

    pub async fn predict_next_prompt(
        &self,
        principal: &Principal,
        seat_id: &SeatId,
        turn_id: &str,
        expected_daemon_epoch: Option<DaemonEpoch>,
    ) -> CoreResult<Option<String>> {
        let seat = self
            .conversation_tool_seat(principal, seat_id, expected_daemon_epoch)
            .await?;
        let suggestion = self.runtime.predict_next_prompt(&seat, turn_id).await;
        self.verify_remote_principal_active(principal).await?;
        Ok(suggestion)
    }

    pub async fn list_quota_resets(
        &self,
        principal: &Principal,
        refresh: bool,
    ) -> CoreResult<Vec<acr_core::quota_resets::QuotaResets>> {
        self.require_desktop(principal, None)?;
        Ok(self.runtime.list_quota_resets(refresh).await)
    }

    pub async fn use_quota_reset(
        &self,
        principal: &Principal,
        request: &acr_core::quota_resets::UseQuotaResetRequest,
    ) -> CoreResult<acr_core::quota_resets::UseQuotaResetResult> {
        self.require_desktop(principal, None)?;
        let result = self.runtime.use_quota_reset(request).await?;
        if result.outcome == acr_core::quota_resets::UseQuotaResetOutcome::Reset {
            // Invalidate the active provider usage cache so the UI immediately sees the reset.
            let cache = {
                let mut cache = self.provider_usage_cache.lock().await;
                cache.entry(request.harness).or_default().clone()
            };
            *cache.lock().await = None;
        }
        Ok(result)
    }

    async fn resolve_artifact_mentions_for_project(
        &self,
        project_id: &str,
        artifact_mentions: &[acr_core::policy::ArtifactMention],
    ) -> CoreResult<Vec<acr_core::commands::AttributedContextBlock>> {
        if artifact_mentions.len() > acr_core::policy::MAX_ARTIFACT_MENTIONS {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "artifactMentions exceeds maximum of {} items",
                    acr_core::policy::MAX_ARTIFACT_MENTIONS
                ),
            ));
        }
        let mut seen = std::collections::HashSet::new();
        let mut blocks = Vec::with_capacity(artifact_mentions.len());
        for mention in artifact_mentions {
            acr_core::ids::validate_single_component_id("artifactId", &mention.artifact_id)?;
            if !seen.insert(mention.artifact_id.clone()) {
                continue;
            }
            let artifact = self
                .store
                .get_whiteboard_artifact(&mention.artifact_id)
                .await?
                .ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::NotFound,
                        format!("artifact `{}` not found", mention.artifact_id),
                    )
                })?;
            if artifact.project_id != project_id {
                return Err(CoreError::rejected(
                    RejectionCode::CrossProjectDenied,
                    format!(
                        "artifact `{}` belongs to another project",
                        mention.artifact_id
                    ),
                ));
            }
            blocks.push(acr_core::commands::AttributedContextBlock {
                source_kind: "artifact_mention".to_string(),
                source_label: artifact.title.clone(),
                content: serde_json::json!({
                    "artifactId": artifact.artifact_id,
                    "title": artifact.title,
                    "relPath": artifact.source_rel_path,
                    "mimeType": artifact.mime_type,
                    "byteSize": artifact.byte_size,
                    "readViaTool": "board_read_artifact",
                })
                .to_string(),
            });
        }
        Ok(blocks)
    }

    async fn resolve_btw_mentions_for_project(
        &self,
        principal: &Principal,
        project_id: &str,
        btw_mentions: &[acr_core::policy::BtwMention],
        existing_blocks: &[acr_core::commands::AttributedContextBlock],
    ) -> CoreResult<Vec<acr_core::commands::AttributedContextBlock>> {
        if btw_mentions.len() > acr_core::policy::MAX_BTW_MENTIONS {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "btwMentions exceeds maximum of {} items",
                    acr_core::policy::MAX_BTW_MENTIONS
                ),
            ));
        }
        let mut seen = std::collections::HashSet::new();
        let mut unique_ids = Vec::with_capacity(btw_mentions.len());
        for mention in btw_mentions {
            acr_core::ids::validate_single_component_id("btwId", &mention.btw_id)?;
            if seen.insert(mention.btw_id.clone()) {
                unique_ids.push(mention.btw_id.clone());
            }
        }

        let mut resolved = Vec::with_capacity(unique_ids.len());
        for btw_id in unique_ids {
            let Some((btw_project_id, chat, entries_with_turns)) =
                self.runtime.load_btw_chat_with_live(&btw_id).await?
            else {
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("side chat `{btw_id}` not found"),
                ));
            };
            if btw_project_id != project_id {
                return Err(CoreError::rejected(
                    RejectionCode::CrossProjectDenied,
                    format!("side chat `{btw_id}` belongs to another project"),
                ));
            }
            crate::runtime_manager::btw::authorize_btw_resource_scope(
                principal,
                &btw_project_id,
                &chat.summary.seat_id,
            )?;
            resolved.push((btw_id, chat, entries_with_turns));
        }

        let mut used_bytes: usize = existing_blocks
            .iter()
            .map(|block| {
                block
                    .source_kind
                    .len()
                    .saturating_add(block.source_label.len())
                    .saturating_add(block.content.len())
            })
            .sum();

        let total_resolved = resolved.len();
        let mut blocks = Vec::with_capacity(total_resolved);
        for (idx, (btw_id, chat, entries_with_turns)) in resolved.into_iter().enumerate() {
            let remaining_count = total_resolved - idx;
            let remaining_total =
                acr_core::policy::MAX_ATTRIBUTED_TOTAL_BYTES.saturating_sub(used_bytes);
            let per_block_cap = acr_core::policy::MAX_ATTRIBUTED_BLOCK_BYTES
                .min(remaining_total / remaining_count);

            let source_kind = "btw_mention".to_string();
            let mut source_label = if chat.summary.title.is_empty() {
                btw_id
            } else {
                chat.summary.title
            };
            if per_block_cap >= source_kind.len()
                && source_kind.len().saturating_add(source_label.len()) > per_block_cap
            {
                let mut max_label = per_block_cap - source_kind.len();
                while max_label > 0 && !source_label.is_char_boundary(max_label) {
                    max_label -= 1;
                }
                source_label.truncate(max_label);
            }
            let overhead = source_kind.len().saturating_add(source_label.len());
            let content_budget = per_block_cap.saturating_sub(overhead);
            let content = crate::runtime_manager::btw::format_btw_qa_context(
                &entries_with_turns,
                chat.summary.phase,
                chat.summary.turn,
                content_budget,
                None,
                true,
            );
            used_bytes = used_bytes
                .saturating_add(overhead)
                .saturating_add(content.len());
            blocks.push(acr_core::commands::AttributedContextBlock {
                source_kind,
                source_label,
                content,
            });
        }
        Ok(blocks)
    }

    /// Starts a durable read-only `/btw` side chat or asks a follow-up in an existing one
    /// (`request.btw_id`) without touching main-conversation `operations` / `chat_entries` or
    /// blocking any active turn.
    pub async fn start_btw(
        &self,
        principal: &Principal,
        seat_id: &SeatId,
        request: acr_core::btw::BtwStartRequest,
    ) -> CoreResult<acr_core::btw::BtwStartResult> {
        let seat = self
            .conversation_tool_seat(principal, seat_id, request.expected_daemon_epoch)
            .await?;
        let trimmed = request.prompt.trim();
        if trimmed.is_empty() && request.attachment_ids.is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Side question prompt or attachments cannot both be empty",
            ));
        }
        if !request.mentions.is_empty() {
            self.validate_mentions(principal, &seat.project_id, Some(&seat.seat_id), &request.mentions)
                .await?;
        }
        let artifact_blocks_json = if !request.artifact_mentions.is_empty() {
            let blocks = self
                .resolve_artifact_mentions_for_project(&seat.project_id, &request.artifact_mentions)
                .await?;
            validate_attributed_context_caps(&blocks)?;
            if blocks.is_empty() {
                None
            } else {
                Some(
                    serde_json::to_string(&blocks)
                        .map_err(|err| CoreError::Storage(err.to_string()))?,
                )
            }
        } else {
            None
        };
        // Keep `request.prompt` untouched so saved entries, title, reopen background, and main-chat
        // `btwMentions` all preserve the user's raw prompt text; `artifact_blocks_json` is merged
        // into the driver prompt only.
        self.runtime
            .start_btw_question(principal, &seat, request, artifact_blocks_json)
            .await
    }

    /// Convenience single-prompt wrapper over [`start_btw`].
    pub async fn start_btw_question(
        &self,
        principal: &Principal,
        seat_id: &SeatId,
        prompt: String,
        expected_daemon_epoch: Option<DaemonEpoch>,
    ) -> CoreResult<acr_core::btw::BtwStartResult> {
        self.start_btw(
            principal,
            seat_id,
            acr_core::btw::BtwStartRequest {
                prompt,
                btw_id: None,
                create: false,
                replace_newest: false,
                attachment_ids: Vec::new(),
                mentions: Vec::new(),
                artifact_mentions: Vec::new(),
                expected_daemon_epoch,
            },
        )
        .await
    }

    /// Stops ONLY the active turn in a `/btw` side chat; the side chat stays open.
    /// When `turn` is `Some(n)`, only cancels if the currently running turn matches `n`.
    pub async fn cancel_btw_question(
        &self,
        principal: &Principal,
        btw_id: &str,
        turn: Option<u32>,
    ) -> CoreResult<acr_core::btw::BtwCancelResult> {
        self.require_btw_write_principal(principal).await?;
        self.runtime
            .cancel_btw_question(principal, btw_id, turn)
            .await
    }

    /// Lists every open `/btw` side chat the caller may see, oldest first.
    pub async fn list_btws(
        &self,
        principal: &Principal,
    ) -> CoreResult<Vec<acr_core::btw::BtwSummary>> {
        self.require_btw_read_principal(principal).await?;
        self.runtime.list_btws(principal).await
    }

    /// Reads one open `/btw` side chat with every question and answer, oldest first (including
    /// in-progress content if currently answering).
    pub async fn read_btw(
        &self,
        principal: &Principal,
        btw_id: &str,
    ) -> CoreResult<acr_core::btw::BtwChat> {
        self.require_btw_read_principal(principal).await?;
        self.runtime.read_btw(principal, btw_id).await
    }

    /// Permanently closes an open `/btw` side chat, deletes its persisted records, and removes
    /// any live fork.
    pub async fn close_btw(&self, principal: &Principal, btw_id: &str) -> CoreResult<()> {
        self.require_btw_write_principal(principal).await?;
        self.runtime.close_btw(principal, btw_id).await
    }

    async fn require_btw_read_principal(&self, principal: &Principal) -> CoreResult<()> {
        if !matches!(
            principal,
            Principal::Desktop | Principal::RemoteDevice { .. }
        ) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "Reading side chats requires desktop or Companion authority",
            ));
        }
        self.verify_remote_principal_active(principal).await?;
        if let Principal::RemoteDevice { scopes, .. } = principal {
            if !acr_core::policy::scopes_permit_action(scopes, "companion:read") {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "Companion device grant lacks companion:read scope",
                ));
            }
        }
        Ok(())
    }

    async fn require_btw_write_principal(&self, principal: &Principal) -> CoreResult<()> {
        if !matches!(
            principal,
            Principal::Desktop | Principal::RemoteDevice { .. }
        ) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "Side question control requires desktop or Companion authority",
            ));
        }
        self.verify_remote_principal_active(principal).await?;
        if let Principal::RemoteDevice { scopes, .. } = principal {
            if !acr_core::policy::scopes_permit_action(scopes, "companion:write") {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "Companion device grant lacks companion:write scope",
                ));
            }
        }
        Ok(())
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
        let effective_ttl = ttl_secs.unwrap_or_else(|| {
            self.remote_pairing_ttl_secs
                .load(Ordering::Relaxed)
                .clamp(30, 1800)
        });
        let ch = self
            .companion_auth
            .create_pairing_challenge_with_scopes(effective_ttl, effective_scopes)?;
        let pairing_url = match ch.pairing_code.as_deref() {
            Some(code) => format!(
                "{}/pair?challenge={}&code={}",
                base_origin.trim_end_matches('/'),
                ch.challenge_id,
                code
            ),
            None => format!(
                "{}/pair?challenge={}",
                base_origin.trim_end_matches('/'),
                ch.challenge_id
            ),
        };
        Ok((ch, pairing_url))
    }

    /// Cancels an active Companion pairing challenge server-side.
    pub fn cancel_companion_pairing_challenge(&self, challenge_id: &str) -> CoreResult<bool> {
        self.companion_auth.cancel_pairing_challenge(challenge_id)
    }

    pub async fn set_pod_collaboration_mode(
        &self,
        project_id: &ProjectId,
        mode: CollaborationMode,
    ) -> CoreResult<()> {
        let _policy = self.runtime.lock_project_policy(project_id).await;
        self.store
            .set_pod_collaboration_mode(project_id, mode)
            .await?;
        self.runtime.notify_dispatch();
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: "pod_collaboration_mode_changed".to_string(),
        });
        Ok(())
    }

    pub async fn create_project_pod(
        &self,
        request: CreateProjectPodRequest,
    ) -> CoreResult<ProjectPod> {
        let trimmed_repo = request.draft.repo_path.trim();
        if !trimmed_repo.is_empty() {
            let repo_buf = PathBuf::from(trimmed_repo);
            let blocked_roots = self.remote_host_blocked_roots();
            tokio::task::spawn_blocking(move || {
                let normalized_input =
                    acr_core::artifact_fs::normalize_windows_verbatim_prefix(&repo_buf)?;
                let canon = normalized_input
                    .canonicalize()
                    .ok()
                    .and_then(|p| acr_core::artifact_fs::normalize_windows_verbatim_prefix(&p).ok())
                    .unwrap_or(normalized_input);
                acr_core::artifact_fs::check_project_repo_root_allowed(&canon, &blocked_roots)
            })
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))??;
        }
        let (pod, created) = self.store.found_project(&request).await?;
        if created {
            let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
                daemon_epoch: self.daemon_epoch(),
                reason: "project_created".into(),
            });
        }
        Ok(pod)
    }

    pub async fn abandon_project_pod(
        &self,
        project_id: &str,
        expected_daemon_epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.store
            .abandon_unanchored_project(project_id, expected_daemon_epoch)
            .await?;
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: "project_founding_abandoned".into(),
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
        if let Some(Some(ref raw_repo)) = request.repo_path {
            let trimmed_repo = raw_repo.trim();
            if !trimmed_repo.is_empty() {
                let repo_buf = PathBuf::from(trimmed_repo);
                let blocked_roots = self.remote_host_blocked_roots();
                tokio::task::spawn_blocking(move || {
                    let normalized_input =
                        acr_core::artifact_fs::normalize_windows_verbatim_prefix(&repo_buf)?;
                    let canon = normalized_input
                        .canonicalize()
                        .ok()
                        .and_then(|p| {
                            acr_core::artifact_fs::normalize_windows_verbatim_prefix(&p).ok()
                        })
                        .unwrap_or(normalized_input);
                    acr_core::artifact_fs::check_project_repo_root_allowed(&canon, &blocked_roots)
                })
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))??;
            }
        }
        let project_id = request.project_id.clone();
        let _policy = self.runtime.lock_project_policy(&project_id).await;
        // A failed folder change must leave both trust and running work untouched.
        let (mut updated, repo_path_changed, rug_bounds) =
            self.store.update_project(principal, &request).await?;
        if repo_path_changed {
            self.runtime
                .invalidate_project_resume_bindings(&project_id)
                .await;
        }
        self.runtime
            .recompute_project_scheduled_wakes(&project_id)
            .await;
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: "project_updated".to_string(),
        });
        self.runtime.notify_dispatch();
        updated.project_settings =
            crate::project_settings::status(&self.store, &updated, None).await;
        Ok((updated, rug_bounds))
    }

    /// Updates Project Pod metadata, collaboration settings, and agent wake rules.
    pub async fn update_project(
        &self,
        principal: &Principal,
        request: UpdateProjectRequest,
    ) -> CoreResult<ProjectPod> {
        self.update_project_with_rug_bounds(principal, request)
            .await
            .map(|(updated, _)| updated)
    }

    pub async fn shelve_project_pod(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        expected_daemon_epoch: i64,
    ) -> CoreResult<ProjectPod> {
        self.require_desktop(principal, Some(expected_daemon_epoch))?;
        let _guard = self.undo_stack.lock().await;
        let mut project = self
            .store
            .shelve_project_pod(project_id, expected_daemon_epoch)
            .await?;
        self.runtime
            .recompute_project_scheduled_wakes(project_id)
            .await;
        self.management_updated("project_shelved");
        self.runtime.notify_dispatch();
        project.project_settings =
            crate::project_settings::status(&self.store, &project, None).await;
        Ok(project)
    }

    pub async fn get_whiteboard_snapshot(
        &self,
        project_id: &ProjectId,
    ) -> CoreResult<WhiteboardSnapshot> {
        self.get_whiteboard_snapshot_for(project_id, None).await
    }

    /// `get_whiteboard_snapshot` for a viewer limited to `notice_seats` (a seat-scoped Companion
    /// device): notices about other seats are left out. `None` sees every notice.
    pub async fn get_whiteboard_snapshot_for(
        &self,
        project_id: &ProjectId,
        notice_seats: Option<&[SeatId]>,
    ) -> CoreResult<WhiteboardSnapshot> {
        // Verify project exists rather than returning an empty snapshot for missing IDs (P2-03).
        let _ = self.store.get_project(project_id).await?;
        let has_wb = self
            .store
            .project_has_physical_whiteboard(project_id)
            .await?;
        let guild_posts = self
            .store
            .list_whiteboard_posts_for_ui_for(
                project_id,
                Some(WhiteboardChannel::Guild),
                100,
                notice_seats,
            )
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

    pub async fn get_whiteboard_posts_page(
        &self,
        project_id: &ProjectId,
        channel: Option<WhiteboardChannel>,
        before_seq: Option<i64>,
        limit: Option<u32>,
    ) -> CoreResult<acr_core::whiteboard::WhiteboardPostsPage> {
        self.get_whiteboard_posts_page_for(project_id, channel, before_seq, limit, None)
            .await
    }

    /// `get_whiteboard_posts_page` for a viewer limited to `notice_seats`, filtered before the
    /// page is cut.
    pub async fn get_whiteboard_posts_page_for(
        &self,
        project_id: &ProjectId,
        channel: Option<WhiteboardChannel>,
        before_seq: Option<i64>,
        limit: Option<u32>,
        notice_seats: Option<&[SeatId]>,
    ) -> CoreResult<acr_core::whiteboard::WhiteboardPostsPage> {
        let _ = self.store.get_project(project_id).await?;
        self.store
            .list_whiteboard_posts_page_for(
                project_id,
                channel,
                before_seq,
                limit.unwrap_or(50),
                notice_seats,
            )
            .await
    }

    /// An artifact's newest version MIME type and bytes, read from its blob and verified.
    pub async fn read_whiteboard_artifact(
        &self,
        project_id: &ProjectId,
        artifact_id: &str,
    ) -> CoreResult<(String, Vec<u8>)> {
        self.read_whiteboard_artifact_version(project_id, artifact_id, None)
            .await
    }

    /// Reads either the newest version (`version = None`) or a specific version (`version = Some(v)`)
    /// of an artifact (pinned or unpinned), verifying its blob digest before returning bytes.
    pub async fn read_whiteboard_artifact_version(
        &self,
        project_id: &ProjectId,
        artifact_id: &str,
        version: Option<u32>,
    ) -> CoreResult<(String, Vec<u8>)> {
        acr_core::ids::validate_single_component_id("artifact_id", artifact_id)?;
        let artifact = self
            .store
            .get_whiteboard_artifact_version(project_id, artifact_id, version)
            .await?
            .ok_or_else(|| {
                acr_core::error::CoreError::rejected(
                    acr_core::error::RejectionCode::NotFound,
                    "artifact not found",
                )
            })?;
        let path = acr_core::artifact_fs::content_addressed_blob_path(
            &self.config.blobs_dir,
            &artifact.sha256,
        )?;
        let size = u64::try_from(artifact.byte_size).unwrap_or(u64::MAX);
        let bytes = tokio::task::spawn_blocking(move || {
            acr_core::artifact_fs::read_verified_blob(
                &path,
                &artifact.sha256,
                size,
                MAX_CONFIGURABLE_ARTIFACT_BYTES,
            )
        })
        .await
        .map_err(|e| acr_core::error::CoreError::Storage(e.to_string()))??;
        let mime = acr_core::artifact_fs::resolve_artifact_mime_type(
            Some(&artifact.mime_type),
            &artifact.source_rel_path,
            &bytes,
        );
        Ok((mime, bytes))
    }

    /// Pins or unpins an artifact on the project Whiteboard (desktop authority required).
    pub async fn set_artifact_pinned(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        artifact_id: &str,
        pinned: bool,
    ) -> CoreResult<WhiteboardArtifact> {
        self.require_desktop(principal, None)?;
        acr_core::ids::validate_single_component_id("artifact_id", artifact_id)?;
        let art = self
            .store
            .set_whiteboard_artifact_pinned(principal, project_id, artifact_id, pinned)
            .await?;
        let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
            project_id: project_id.clone(),
        });
        Ok(art)
    }

    /// Lists all saved versions of a project's artifact, newest first (desktop authority required).
    pub async fn list_artifact_versions(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        artifact_id: &str,
    ) -> CoreResult<Vec<acr_core::whiteboard::ArtifactVersion>> {
        self.require_desktop(principal, None)?;
        acr_core::ids::validate_single_component_id("artifact_id", artifact_id)?;
        self.store
            .list_whiteboard_artifact_versions(project_id, artifact_id)
            .await
    }

    /// Returns true iff the project exists and has a valid accepted workspace trust hash.
    pub async fn is_project_trusted(&self, project_id: &ProjectId) -> CoreResult<bool> {
        match self.store.get_project(project_id).await {
            Ok(project) => Ok(project.trusted),
            Err(CoreError::NotFound(_)) => Ok(false),
            Err(err) => Err(err),
        }
    }

    async fn resolve_workspace_root(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        seat_id: Option<&str>,
    ) -> CoreResult<PathBuf> {
        if !principal.has_desktop_authority() {
            return Err(CoreError::rejected(
                RejectionCode::UnavailableOnRemote,
                "workspace filesystem access is unavailable on Remote Companion",
            ));
        }
        let project = self.store.get_project(project_id).await?;
        let fallback_repo = || -> CoreResult<PathBuf> {
            project
                .repo_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .map_or_else(|| self.worktrees().app_folder_path(project_id), Ok)
        };
        if let Some(sid) = seat_id {
            let seat = self.store.get_seat(&sid.to_string()).await?;
            if seat.project_id != *project_id {
                return Err(CoreError::rejected(
                    RejectionCode::CrossProjectDenied,
                    "seat does not belong to project",
                ));
            }
            match self.store.lookup_seat_workspace(sid).await? {
                SeatWorkspaceLookup::ActiveWorktree(wt) => Ok(PathBuf::from(wt)),
                SeatWorkspaceLookup::InactiveWorktree { .. } => Err(CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    "seat worktree binding is inactive or quarantined",
                )),
                SeatWorkspaceLookup::NoBinding => fallback_repo(),
            }
        } else {
            fallback_repo()
        }
    }

    async fn resolve_validated_workspace_root(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        seat_id: Option<&str>,
    ) -> CoreResult<PathBuf> {
        let root = self
            .resolve_workspace_root(principal, project_id, seat_id)
            .await?;
        tokio::task::spawn_blocking(move || validate_workspace_root_dir(&root))
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?
    }

    /// Absolute path of a workspace file or folder (or an explicit desktop path), after the same
    /// no-follow containment and Remote PC blocklist checks as a file read.
    pub async fn resolve_workspace_full_path(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        seat_id: Option<&str>,
        rel_path: &str,
    ) -> CoreResult<String> {
        self.resolve_workspace_entry(principal, project_id, seat_id, rel_path)
            .await
            .map(|(path, _)| path)
    }

    async fn resolve_workspace_entry(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        seat_id: Option<&str>,
        rel_path: &str,
    ) -> CoreResult<(String, ContainedEntryKind)> {
        self.require_desktop(principal, None)?;
        if is_workspace_root_rel_path(rel_path) {
            let root = self
                .resolve_validated_workspace_root(principal, project_id, seat_id)
                .await?;
            return root
                .into_os_string()
                .into_string()
                .map(|path| (path, ContainedEntryKind::Directory))
                .map_err(|_| {
                    CoreError::rejected(RejectionCode::InvalidInput, "workspace path is not Unicode")
                });
        }
        let target = self
            .resolve_desktop_file_target(principal, project_id, seat_id, rel_path)
            .await?;
        let blocked_roots = if target.enforce_remote_host_blocklist {
            self.remote_host_blocked_roots()
        } else {
            Vec::new()
        };
        tokio::task::spawn_blocking(move || {
            let (resolved, kind) = acr_core::artifact_fs::resolve_contained_workspace_entry(
                &target.root,
                &target.rel_path,
            )?;
            if target.enforce_remote_host_blocklist {
                acr_core::artifact_fs::check_remote_host_file_allowed_with_data_dirs(
                    Path::new(&resolved),
                    &blocked_roots,
                )?;
            }
            Ok((resolved, kind))
        })
        .await
        .map_err(|err| CoreError::Storage(err.to_string()))?
    }

    pub async fn open_workspace_path(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        seat_id: Option<&str>,
        rel_path: &str,
        mode: WorkspacePathMode,
    ) -> CoreResult<()> {
        self.require_local_host(principal, None)?;
        let launch_prefs = self
            .store
            .load_guild_settings()
            .await
            .map(|s| WorkspaceLaunchPreferences::from_settings(&s))
            .unwrap_or_default();
        if is_workspace_root_rel_path(rel_path) {
            if mode == WorkspacePathMode::Editor {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "artifact relative path must reference a file",
                ));
            }
            let root = self
                .resolve_validated_workspace_root(principal, project_id, seat_id)
                .await?;
            return tokio::task::spawn_blocking(move || match mode {
                WorkspacePathMode::WorkspaceEditor => {
                    open_workspace_root_in_editor_with_prefs(&root, &launch_prefs)
                }
                WorkspacePathMode::Terminal => {
                    open_workspace_root_in_terminal_with_prefs(&root, &launch_prefs)
                }
                WorkspacePathMode::Reveal => open_workspace_root_in_explorer(&root),
                WorkspacePathMode::Editor => unreachable!(),
            })
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        }
        if mode == WorkspacePathMode::WorkspaceEditor {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "workspace root actions must target the checkout root",
            ));
        }
        let (path, kind) = self
            .resolve_workspace_entry(principal, project_id, seat_id, rel_path)
            .await?;
        match (mode, kind) {
            (WorkspacePathMode::Reveal, kind) => {
                tokio::task::spawn_blocking(move || reveal_workspace_path(Path::new(&path), kind))
                    .await
                    .map_err(|err| CoreError::Storage(err.to_string()))?
            }
            (WorkspacePathMode::Terminal, ContainedEntryKind::Directory) => {
                tokio::task::spawn_blocking(move || {
                    open_workspace_root_in_terminal_with_prefs(Path::new(&path), &launch_prefs)
                })
                .await
                .map_err(|err| CoreError::Storage(err.to_string()))?
            }
            (WorkspacePathMode::Terminal, ContainedEntryKind::File) => Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "a terminal can only open in a folder",
            )),
            (WorkspacePathMode::Editor, ContainedEntryKind::Directory) => Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "folders open in the file explorer, not a default app",
            )),
            (WorkspacePathMode::Editor, ContainedEntryKind::File) => {
                if !is_default_app_open_allowed(Path::new(&path))? {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "This file format cannot be opened with its default app",
                    ));
                }
                #[cfg(windows)]
                let mut command = {
                    let mut command = std::process::Command::new("rundll32.exe");
                    command.arg("url.dll,FileProtocolHandler");
                    command
                };
                #[cfg(target_os = "macos")]
                let mut command = std::process::Command::new("/usr/bin/open");
                #[cfg(all(not(windows), not(target_os = "macos")))]
                let mut command = std::process::Command::new("xdg-open");
                command.arg(path).spawn().map_err(|err| {
                    CoreError::Storage(format!("could not open workspace path: {err}"))
                })?;
                Ok(())
            }
            (WorkspacePathMode::WorkspaceEditor, _) => unreachable!(),
        }
    }

    /// Reads a containment-verified regular file from the project or seat workspace, returning
    /// `(normalized_rel_path, mime_type, bytes)`.
    pub async fn read_workspace_file_bytes(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        seat_id: Option<&str>,
        rel_path: &str,
        max_bytes: Option<u64>,
    ) -> CoreResult<(String, String, Vec<u8>)> {
        let root = self
            .resolve_workspace_root(principal, project_id, seat_id)
            .await?;
        let cap = max_bytes
            .unwrap_or(DEFAULT_WORKSPACE_FILE_BYTES)
            .clamp(1, MAX_PINNED_ARTIFACT_BYTES);
        let rel_owned = rel_path.to_owned();
        let blob = tokio::task::spawn_blocking(move || {
            read_contained_workspace_artifact(&root, &rel_owned, cap)
        })
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))??;
        let mime = resolve_artifact_mime_type(None, &blob.normalized_rel_path, &blob.bytes);
        Ok((blob.normalized_rel_path, mime, blob.bytes))
    }

    pub(crate) fn remote_host_blocked_roots(&self) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        for dir in [&self.config.data_dir, &self.config.blobs_dir] {
            if !dir.as_os_str().is_empty() {
                if let Ok(canon) = dir.canonicalize() {
                    if !roots.contains(&canon) {
                        roots.push(canon);
                    }
                }
                if !roots.contains(dir) {
                    roots.push(dir.clone());
                }
            }
        }
        roots
    }

    /// Folders the app makes for seats to work in. They sit inside the data directory by default.
    fn managed_workspace_dirs(&self) -> Vec<PathBuf> {
        [
            self.config.worktrees_dir.clone(),
            self.config.data_dir.join("workspaces"),
        ]
        .iter()
        .filter_map(|dir| dir.canonicalize().ok())
        .collect()
    }

    /// Resolves file viewer targets. Raw reads for HTML subresources and project artifacts use the
    /// workspace root directly, so they cannot use this desktop-only absolute path branch.
    pub(crate) async fn resolve_desktop_file_target(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        seat_id: Option<&str>,
        path: &str,
    ) -> CoreResult<DesktopFileTarget> {
        if !principal.has_desktop_authority() {
            return Err(CoreError::rejected(
                RejectionCode::UnavailableOnRemote,
                "desktop file access is unavailable on Remote Companion",
            ));
        }
        if !Path::new(path).is_absolute() {
            let root = self
                .resolve_workspace_root(principal, project_id, seat_id)
                .await?;
            return Ok(DesktopFileTarget {
                root,
                rel_path: path.to_owned(),
                enforce_remote_host_blocklist: false,
            });
        }

        // Remote PC grants (`companion:desktop`) can read regular local files outside the bound
        // workspace under a strict canonical-path sensitive directory/file blocklist (while files
        // inside the bound project/seat workspace remain accessible as normal workspace files).
        if principal.is_remote() {
            let root = self
                .resolve_workspace_root(principal, project_id, seat_id)
                .await
                .ok();
            let blocked_roots = self.remote_host_blocked_roots();
            let managed_dirs = self.managed_workspace_dirs();
            let path_owned = path.to_owned();
            return tokio::task::spawn_blocking(move || {
                let (parent, file_name) = local_file_root(&path_owned)?;
                let canonical_file = parent.join(&file_name);
                if let Some(ws_root) = root {
                    if let Ok(canonical_root) = ws_root.canonicalize() {
                        if let Ok(rel) = canonical_file.strip_prefix(&canonical_root) {
                            if let Some(rel_str) = rel.to_str().filter(|s| !s.is_empty()) {
                                // Defense-in-depth: even inside a bound workspace, a remote
                                // principal must never read ACR's own data/blobs roots. The one
                                // exception is the seat's own Worktree or app-made folder: it sits
                                // inside the data directory, and its files are already readable by
                                // relative path.
                                let own_managed_workspace = managed_dirs.iter().any(|dir| {
                                    canonical_root != *dir && canonical_root.starts_with(dir)
                                });
                                let in_acr_root = blocked_roots.iter().any(|blocked| {
                                    if own_managed_workspace
                                        && canonical_root != *blocked
                                        && canonical_root.starts_with(blocked)
                                    {
                                        return false;
                                    }
                                    canonical_file.starts_with(blocked)
                                        || canonical_file
                                            .to_string_lossy()
                                            .to_ascii_lowercase()
                                            .starts_with(
                                                &blocked.to_string_lossy().to_ascii_lowercase(),
                                            )
                                });
                                if in_acr_root {
                                    return Err(CoreError::rejected(
                                        RejectionCode::Forbidden,
                                        "remote host file access blocked for application data directory",
                                    ));
                                }
                                return Ok(DesktopFileTarget {
                                    root: ws_root,
                                    rel_path: rel_str.replace('\\', "/"),
                                    enforce_remote_host_blocklist: false,
                                });
                            }
                        }
                    }
                }
                acr_core::artifact_fs::check_remote_host_file_allowed_with_data_dirs(
                    &canonical_file,
                    &blocked_roots,
                )?;
                Ok(DesktopFileTarget {
                    root: parent,
                    rel_path: file_name,
                    enforce_remote_host_blocklist: true,
                })
            })
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        }

        self.require_local_host(principal, None)?;
        let path = path.to_owned();
        let (root, rel_path) = tokio::task::spawn_blocking(move || local_file_root(&path))
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))??;
        Ok(DesktopFileTarget {
            root,
            rel_path,
            enforce_remote_host_blocklist: false,
        })
    }

    /// Reads a workspace file or an explicit desktop file path into a text/binary `WorkspaceFileView`,
    /// returning `truncated: true` cleanly when the file exceeds `max_bytes`. Media over
    /// `MAX_INLINE_MEDIA_BYTES` comes back that way too, without its bytes.
    pub async fn read_workspace_file(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        seat_id: Option<&str>,
        rel_path: &str,
        max_bytes: Option<u64>,
    ) -> CoreResult<WorkspaceFileView> {
        let target = self
            .resolve_desktop_file_target(principal, project_id, seat_id, rel_path)
            .await?;
        let blocked_roots = if target.enforce_remote_host_blocklist {
            self.remote_host_blocked_roots()
        } else {
            Vec::new()
        };
        let path_mime = resolve_artifact_mime_type(None, &target.rel_path, &[]);
        let settings = self.store.load_guild_settings().await.ok();
        let preview_cap = settings
            .as_ref()
            .map(|s| s.effective_u64("limits.previewKb", None).clamp(128, 4096) * 1024)
            .unwrap_or(DEFAULT_WORKSPACE_FILE_BYTES);
        let media_cap = self
            .configured_preview_limit_bytes()
            .await
            .min(MAX_INLINE_MEDIA_BYTES);
        let default_cap = if is_previewable_media_mime(&path_mime) {
            media_cap
        } else {
            preview_cap
        };
        let cap = max_bytes
            .unwrap_or(default_cap)
            .clamp(1, media_cap.max(preview_cap));
        let read_prefix = |cap: u64,
                           root: PathBuf,
                           rel_path: String,
                           enforce_blocklist: bool,
                           blocked_roots: Vec<PathBuf>| async move {
            tokio::task::spawn_blocking(move || {
                if enforce_blocklist {
                    acr_core::artifact_fs::read_contained_workspace_prefix_verified(
                        &root,
                        &rel_path,
                        cap,
                        |opened_path| {
                            acr_core::artifact_fs::check_remote_host_file_allowed_with_data_dirs(
                                opened_path,
                                &blocked_roots,
                            )
                        },
                    )
                } else {
                    read_contained_workspace_prefix(&root, &rel_path, cap)
                }
            })
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
        };
        let mut prefix = match read_prefix(
            cap,
            target.root.clone(),
            target.rel_path.clone(),
            target.enforce_remote_host_blocklist,
            blocked_roots.clone(),
        )
        .await
        {
            Ok(prefix) => prefix,
            // A folder never reads as a file; report it as one (no listing, no bytes) so viewers can
            // offer the OS file manager. Any other failure keeps the original file error.
            Err(file_err) => {
                let root = target.root.clone();
                let rel_path = target.rel_path.clone();
                let enforce_blocklist = target.enforce_remote_host_blocklist;
                let blocked = blocked_roots.clone();
                let directory = tokio::task::spawn_blocking(move || {
                    let normalized =
                        acr_core::artifact_fs::check_contained_workspace_dir(&root, &rel_path)?;
                    if enforce_blocklist {
                        let canonical_root = root
                            .canonicalize()
                            .map_err(|err| CoreError::Storage(err.to_string()))?;
                        acr_core::artifact_fs::check_remote_host_file_allowed_with_data_dirs(
                            &canonical_root.join(&normalized),
                            &blocked,
                        )?;
                    }
                    Ok::<_, CoreError>(normalized)
                })
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
                return match directory {
                    Ok(normalized) => Ok(WorkspaceFileView {
                        rel_path: normalized,
                        mime_type: WORKSPACE_DIRECTORY_MIME.to_owned(),
                        byte_size: 0,
                        truncated: false,
                        binary: false,
                        text: None,
                        base64: None,
                        is_directory: true,
                    }),
                    Err(_) => Err(file_err),
                };
            }
        };
        let sniff_bytes = if prefix.truncated {
            match std::str::from_utf8(&prefix.bytes) {
                Ok(_) => prefix.bytes.as_slice(),
                Err(err) if err.error_len().is_none() => &prefix.bytes[..err.valid_up_to()],
                Err(_) => prefix.bytes.as_slice(),
            }
        } else {
            prefix.bytes.as_slice()
        };
        let mut mime = resolve_artifact_mime_type(None, &prefix.normalized_rel_path, sniff_bytes);
        if max_bytes.is_none()
            && cap < media_cap
            && prefix.truncated
            && is_previewable_media_mime(&mime)
            && u64::try_from(prefix.total_byte_size).unwrap_or(u64::MAX) <= media_cap
        {
            prefix = read_prefix(
                media_cap,
                target.root,
                target.rel_path,
                target.enforce_remote_host_blocklist,
                blocked_roots,
            )
            .await?;
            mime = resolve_artifact_mime_type(None, &prefix.normalized_rel_path, &prefix.bytes);
        }

        if is_text_artifact_mime(&mime) {
            let decoded_text = match std::str::from_utf8(&prefix.bytes) {
                Ok(text) => Some(text.to_owned()),
                Err(err) if prefix.truncated && err.error_len().is_none() => {
                    std::str::from_utf8(&prefix.bytes[..err.valid_up_to()])
                        .ok()
                        .map(str::to_owned)
                }
                Err(_) => None,
            };
            if let Some(text) = decoded_text {
                return Ok(WorkspaceFileView {
                    rel_path: prefix.normalized_rel_path,
                    mime_type: mime,
                    byte_size: prefix.total_byte_size,
                    truncated: prefix.truncated,
                    binary: false,
                    text: Some(text),
                    base64: None,
                    is_directory: false,
                });
            }
        }

        let base64 = (!prefix.truncated)
            .then(|| base64::engine::general_purpose::STANDARD.encode(&prefix.bytes));
        Ok(WorkspaceFileView {
            rel_path: prefix.normalized_rel_path,
            mime_type: mime,
            byte_size: prefix.total_byte_size,
            truncated: prefix.truncated,
            binary: true,
            text: None,
            base64,
            is_directory: false,
        })
    }

    /// Containment-checks up to `MAX_CHECK_WORKSPACE_PATHS` (32) candidate relative paths against
    /// the project/seat workspace root using a bounded short-TTL cache, returning deduplicated
    /// verified normalized relative paths.
    pub async fn check_workspace_paths(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        seat_id: Option<&str>,
        rel_paths: Vec<String>,
    ) -> CoreResult<Vec<String>> {
        if !principal.has_desktop_authority() {
            return Err(CoreError::rejected(
                RejectionCode::UnavailableOnRemote,
                "workspace filesystem access is unavailable on Remote Companion",
            ));
        }
        if rel_paths.len() > MAX_CHECK_WORKSPACE_PATHS {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "at most {MAX_CHECK_WORKSPACE_PATHS} workspace paths may be checked per call"
                ),
            ));
        }
        let root = self
            .resolve_workspace_root(principal, project_id, seat_id)
            .await?;
        if rel_paths.is_empty() {
            return Ok(Vec::new());
        }

        let now = Instant::now();
        let mut resolved: Vec<Option<String>> = vec![None; rel_paths.len()];
        let mut misses: Vec<(usize, String)> = Vec::new();
        {
            let mut cache = self
                .workspace_path_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for (idx, raw) in rel_paths.iter().enumerate() {
                if let Some(cached) = cache.get(&root, raw, now) {
                    resolved[idx] = cached;
                } else {
                    misses.push((idx, raw.clone()));
                }
            }
        }

        if !misses.is_empty() {
            let root_for_task = root.clone();
            let checked = tokio::task::spawn_blocking(move || {
                misses
                    .into_iter()
                    .map(|(idx, raw)| {
                        let verified = check_contained_workspace_entry(&root_for_task, &raw).ok();
                        (idx, raw, verified)
                    })
                    .collect::<Vec<_>>()
            })
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

            let finish_now = Instant::now();
            let mut cache = self
                .workspace_path_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for (idx, raw, verified) in checked {
                cache.insert(root.clone(), raw, verified.clone(), finish_now);
                resolved[idx] = verified;
            }
        }

        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for verified in resolved.into_iter().flatten() {
            if seen.insert(verified.clone()) {
                out.push(verified);
            }
        }
        Ok(out)
    }

    /// Durably pins an in-memory generated artifact (`ArtifactProvenance::Generated`) directly into
    /// content-addressed `blobs_dir` without touching the user's Git workspace.
    pub async fn pin_generated_artifact(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        seat_id: Option<&SeatId>,
        title: &str,
        content: &str,
        filename: &str,
        mime_type: Option<&str>,
    ) -> CoreResult<WhiteboardArtifact> {
        let clean_title = strip_bidi_overrides(title).trim().to_owned();
        if clean_title.is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "generated artifact title must not be empty",
            ));
        }
        let clean_filename = sanitize_generated_artifact_filename(filename)?;
        let content_len = u64::try_from(content.len()).unwrap_or(u64::MAX);
        if content_len > MAX_GENERATED_ARTIFACT_BYTES {
            return Err(CoreError::rejected(
                RejectionCode::PolicyDenied,
                format!(
                    "generated artifact size ({content_len} bytes) exceeds maximum allowed ceiling ({MAX_GENERATED_ARTIFACT_BYTES} bytes)"
                ),
            ));
        }

        // Validate the asset source before publishing the blob.
        let _ = self.store.get_project(project_id).await?;
        if let Some(seat_id) = seat_id {
            self.require_desktop(principal, None)?;
            if self.store.get_seat(seat_id).await?.project_id != *project_id {
                return Err(CoreError::rejected(
                    RejectionCode::CrossProjectDenied,
                    "seat does not belong to project",
                ));
            }
        }
        self.store
            .verify_remote_project_write(principal, project_id)
            .await?;

        let bytes = content.as_bytes().to_vec();
        let sha256_hex = hex::encode(Sha256::digest(&bytes));
        let byte_size = i64::try_from(bytes.len()).map_err(|_| {
            CoreError::rejected(RejectionCode::InvalidInput, "artifact byte size overflow")
        })?;
        let resolved_mime = resolve_artifact_mime_type(mime_type, &clean_filename, &bytes);
        let blobs_dir = self.config.blobs_dir.clone();
        let sha_for_task = sha256_hex.clone();
        let blob_path = tokio::task::spawn_blocking(move || {
            publish_content_addressed_blob(
                &blobs_dir,
                &bytes,
                &sha_for_task,
                MAX_GENERATED_ARTIFACT_BYTES,
            )
        })
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))??;

        let art = self
            .store
            .pin_whiteboard_artifact_authorized(
                principal,
                project_id,
                &clean_title,
                &sha256_hex,
                byte_size,
                &resolved_mime,
                ArtifactProvenance::Generated {
                    producer: "guild".into(),
                    rel_path: clean_filename,
                },
                &blob_path.to_string_lossy(),
                seat_id,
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
            "Whiteboard artifact pinned",
            None,
        )
        .await;
        Ok(art)
    }

    /// Durably pins a binary or text uploaded file directly into content-addressed `blobs_dir`
    /// (max 10 MiB) without touching the user's Git workspace.
    pub async fn pin_uploaded_artifact(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        file_name: &str,
        mime_type: Option<&str>,
        bytes: Vec<u8>,
        title: Option<&str>,
    ) -> CoreResult<WhiteboardArtifact> {
        let clean_filename = sanitize_generated_artifact_filename(file_name)?;
        let artifact_limit_bytes = self.configured_artifact_limit_bytes().await;
        let byte_len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        if byte_len > artifact_limit_bytes {
            return Err(CoreError::rejected(
                RejectionCode::PolicyDenied,
                format!(
                    "uploaded artifact size ({byte_len} bytes) exceeds maximum allowed ceiling ({artifact_limit_bytes} bytes)"
                ),
            ));
        }
        let fallback_title = clean_filename
            .rsplit('/')
            .next()
            .unwrap_or(clean_filename.as_str());
        let raw_title = title
            .map(strip_bidi_overrides)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| strip_bidi_overrides(fallback_title).trim().to_owned());
        if raw_title.is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "uploaded artifact title must not be empty",
            ));
        }

        let _ = self.store.get_project(project_id).await?;
        self.store
            .verify_remote_project_write(principal, project_id)
            .await?;

        let sha256_hex = hex::encode(Sha256::digest(&bytes));
        let byte_size = i64::try_from(bytes.len()).map_err(|_| {
            CoreError::rejected(RejectionCode::InvalidInput, "artifact byte size overflow")
        })?;
        let resolved_mime = resolve_artifact_mime_type(mime_type, &clean_filename, &bytes);
        let blobs_dir = self.config.blobs_dir.clone();
        let sha_for_task = sha256_hex.clone();
        let blob_path = tokio::task::spawn_blocking(move || {
            publish_content_addressed_blob(
                &blobs_dir,
                &bytes,
                &sha_for_task,
                artifact_limit_bytes,
            )
        })
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))??;

        let art = self
            .store
            .pin_whiteboard_artifact_authorized(
                principal,
                project_id,
                &raw_title,
                &sha256_hex,
                byte_size,
                &resolved_mime,
                ArtifactProvenance::Generated {
                    producer: "upload".into(),
                    rel_path: clean_filename,
                },
                &blob_path.to_string_lossy(),
                None,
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
            "Whiteboard artifact uploaded",
            None,
        )
        .await;
        Ok(art)
    }

    pub async fn post_human_whiteboard_message(
        &self,
        project_id: &ProjectId,
        author_label: &str,
        content_md: &str,
        mention_seat_ids: &[SeatId],
    ) -> CoreResult<acr_core::whiteboard::WhiteboardPostResult> {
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
    ) -> CoreResult<acr_core::whiteboard::WhiteboardPostResult> {
        let (post, items) = self
            .store
            .post_inbox_board_message(
                principal,
                project_id,
                author_label,
                content_md,
                mention_seat_ids,
                acr_core::inbox::InboxKind::Mention,
            )
            .await?
            .ok_or_else(|| {
                CoreError::rejected(RejectionCode::QueueFull, "inbox full, try again later")
            })?;
        self.runtime.notify_dispatch();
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
        let undelivered = post
            .mention_seat_ids
            .iter()
            .filter(|id| !items.iter().any(|item| &item.target_seat_id == *id))
            .cloned()
            .collect();
        Ok(acr_core::whiteboard::WhiteboardPostResult { post, undelivered })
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
        self.create_whiteboard_task_with_assignee_authorized(
            principal,
            project_id,
            title,
            description_md,
            None,
        )
        .await
    }

    pub async fn create_whiteboard_task_with_assignee_authorized(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        title: &str,
        description_md: &str,
        claimed_by_seat_id: Option<&SeatId>,
    ) -> CoreResult<WhiteboardTask> {
        let task = self
            .store
            .create_whiteboard_task_with_assignee_authorized(
                principal,
                project_id,
                title,
                description_md,
                claimed_by_seat_id,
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
            claimed_by_seat_id.map(String::as_str),
            "Created whiteboard task",
            None,
        )
        .await;
        Ok(task)
    }

    pub async fn update_whiteboard_task_authorized(
        &self,
        principal: &Principal,
        request: &UpdateWhiteboardTaskRequest,
    ) -> CoreResult<WhiteboardTask> {
        let task = self
            .store
            .update_whiteboard_task_authorized(principal, request)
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
            task.claimed_by_seat_id.as_deref(),
            "Whiteboard task updated",
            Some(format!("Updated whiteboard task ({status_label})")),
        )
        .await;
        Ok(task)
    }

    pub async fn delete_whiteboard_task_authorized(
        &self,
        principal: &Principal,
        task_id: &String,
        expected_version: i64,
    ) -> CoreResult<()> {
        let project_id = self
            .store
            .delete_whiteboard_task_authorized(principal, task_id, expected_version)
            .await?;
        let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
            project_id: project_id.clone(),
        });
        record_and_broadcast_activity(
            &self.store,
            &self.events_tx,
            ActivityKind::WhiteboardUpdated,
            Some(&project_id),
            None,
            "Whiteboard task deleted",
            None,
        )
        .await;
        Ok(())
    }

    /// Groups selected Whiteboard tasks by assignee and sends one inbox message per owner through
    /// the standard board-mention inbox pipeline (obeying project wake switch, rate limit & trust).
    /// Unassigned tasks are skipped and counted; only delivered owners' tasks are marked seen.
    pub async fn send_whiteboard_tasks_to_owners_authorized(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        task_ids: &[acr_core::ids::TaskId],
        author_label: Option<&str>,
    ) -> CoreResult<acr_core::whiteboard::SendWhiteboardTasksResult> {
        let author_label = match author_label {
            Some(label) => label.to_owned(),
            None => self.store.user_label().await?,
        };
        let author_label = author_label.as_str();
        let project = self.store.get_project(project_id).await?;
        if project.collaboration_mode == acr_core::domain::CollaborationMode::NativeTeam {
            return Err(CoreError::rejected(
                RejectionCode::PolicyDenied,
                "cannot send Guild Whiteboard tasks in Native Team mode",
            ));
        }
        let mut seen_ids = std::collections::HashSet::new();
        let requested: Vec<&str> = task_ids
            .iter()
            .map(String::as_str)
            .filter(|id| !id.trim().is_empty() && seen_ids.insert(*id))
            .collect();
        let all_tasks = self.store.list_whiteboard_tasks(project_id).await?;
        let by_id: std::collections::HashMap<&str, &WhiteboardTask> = all_tasks
            .iter()
            .map(|task| (task.task_id.as_str(), task))
            .collect();

        let mut skipped_unassigned: u32 = 0;
        let mut grouped: std::collections::BTreeMap<SeatId, Vec<&WhiteboardTask>> =
            std::collections::BTreeMap::new();
        for id in requested {
            let Some(task) = by_id.get(id).copied() else {
                continue;
            };
            if task.status == WhiteboardTaskStatus::Archived {
                continue;
            }
            match &task.claimed_by_seat_id {
                Some(owner) => grouped.entry(owner.clone()).or_default().push(task),
                None => skipped_unassigned = skipped_unassigned.saturating_add(1),
            }
        }

        let locale = self
            .store
            .load_guild_settings()
            .await
            .map(|s| s.locale)
            .unwrap_or_else(|_| "en".to_owned());
        let is_zh = acr_core::prompt_templates::normalize_locale(&locale) == "zh-CN";
        let active_seat_names: std::collections::HashMap<SeatId, String> = self
            .store
            .list_seats()
            .await?
            .into_iter()
            .filter(|seat| {
                seat.project_id == *project_id
                    && seat.lifecycle_state == acr_core::domain::SeatLifecycleState::Active
            })
            .map(|seat| (seat.seat_id, seat.display_name))
            .collect();

        let mut sent_task_count: u32 = 0;
        let mut sent_seat_ids: Vec<SeatId> = Vec::new();
        let mut undelivered_seat_ids: Vec<SeatId> = Vec::new();

        for (owner_seat_id, owner_tasks) in grouped {
            let Some(owner_name) = active_seat_names.get(&owner_seat_id).map(String::as_str) else {
                undelivered_seat_ids.push(owner_seat_id);
                continue;
            };
            let chunks = build_whiteboard_handoff_chunks(
                owner_name,
                &owner_seat_id,
                &owner_tasks,
                is_zh,
                acr_core::sqlite::inbox::PEER_MESSAGE_LIMIT,
            );
            let targets = [owner_seat_id.clone()];
            let mut owner_sent_any = false;
            let mut owner_failed = false;

            for (body, chunk_tasks) in chunks {
                let delivered = match self
                    .store
                    .post_inbox_board_message(
                        principal,
                        project_id,
                        author_label,
                        &body,
                        &targets,
                        acr_core::inbox::InboxKind::Handoff,
                    )
                    .await
                {
                    Ok(posted) => posted.as_ref().is_some_and(|(_, items)| {
                        items
                            .iter()
                            .any(|item| item.target_seat_id == owner_seat_id)
                    }),
                    Err(err) => {
                        tracing::warn!(
                            project_id = %project_id,
                            seat_id = %owner_seat_id,
                            error = %err,
                            "failed delivering whiteboard task batch to owner"
                        );
                        false
                    }
                };
                if delivered {
                    owner_sent_any = true;
                    let task_versions: Vec<(acr_core::ids::TaskId, i64)> = chunk_tasks
                        .iter()
                        .map(|t| (t.task_id.clone(), t.version))
                        .collect();
                    if let Err(err) = self
                        .store
                        .mark_whiteboard_tasks_seen_by_assignee(
                            project_id,
                            &owner_seat_id,
                            &task_versions,
                        )
                        .await
                    {
                        tracing::warn!(
                            project_id = %project_id,
                            seat_id = %owner_seat_id,
                            error = %err,
                            "failed marking whiteboard tasks seen after sending batch to owner"
                        );
                    }
                    sent_task_count = sent_task_count
                        .saturating_add(u32::try_from(task_versions.len()).unwrap_or(u32::MAX));
                } else {
                    owner_failed = true;
                    break;
                }
            }

            if owner_sent_any {
                sent_seat_ids.push(owner_seat_id.clone());
            }
            if owner_failed || !owner_sent_any {
                undelivered_seat_ids.push(owner_seat_id);
            }
        }

        if !sent_seat_ids.is_empty() {
            self.runtime.notify_dispatch();
            let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                project_id: project_id.clone(),
            });
            record_and_broadcast_activity(
                &self.store,
                &self.events_tx,
                ActivityKind::WhiteboardUpdated,
                Some(project_id),
                None,
                "Whiteboard tasks sent to owners",
                Some(format!(
                    "Sent {sent_task_count} task(s) to {} owner(s)",
                    sent_seat_ids.len()
                )),
            )
            .await;
        }

        Ok(acr_core::whiteboard::SendWhiteboardTasksResult {
            sent_task_count,
            sent_seat_ids,
            skipped_unassigned,
            undelivered_seat_ids,
        })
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

    pub async fn get_four_ledgers(&self) -> CoreResult<FourLedgersSnapshot> {
        Ok(FourLedgersSnapshot {
            account_quotas: self.store.list_account_quotas().await?,
            usage_samples: self.store.list_usage_samples(200).await?,
            session_contexts: self.store.list_session_contexts().await?,
        })
    }

    pub fn coins(&self) -> &Arc<CoinEngine> {
        &self.coins
    }

    pub async fn get_coin_state(&self) -> CoreResult<CoinState> {
        self.coins.state().await
    }

    pub async fn collect_mint(&self) -> CoreResult<CollectMintResult> {
        self.collect_mint_authorized(&Principal::Desktop).await
    }

    /// Spending as `principal`: its grant is rechecked inside the coin write.
    pub async fn collect_mint_authorized(
        &self,
        principal: &Principal,
    ) -> CoreResult<CollectMintResult> {
        self.coins.collect(principal).await
    }

    pub async fn give_treat(&self, request: GiveTreatRequest) -> CoreResult<TreatRecord> {
        self.give_treat_authorized(&Principal::Desktop, request)
            .await
    }

    pub async fn give_treat_authorized(
        &self,
        principal: &Principal,
        request: GiveTreatRequest,
    ) -> CoreResult<TreatRecord> {
        self.coins.give_treat(principal, request).await
    }

    pub async fn undo_treat(&self, treat_id: &str) -> CoreResult<CoinState> {
        self.undo_treat_authorized(&Principal::Desktop, treat_id)
            .await
    }

    pub async fn undo_treat_authorized(
        &self,
        principal: &Principal,
        treat_id: &str,
    ) -> CoreResult<CoinState> {
        self.coins.undo_treat(principal, treat_id).await
    }

    pub async fn list_treats(&self, seat_id: &str, limit: Option<u32>) -> CoreResult<Vec<TreatRecord>> {
        self.coins.list_treats(seat_id, limit).await
    }

    /// `client` names one guildhouse view (a desktop window or a Companion device).
    pub fn set_campus_presence(&self, client: &str, visible: bool) {
        self.coins.set_presence(client, visible);
    }

    /// Build edits may buy or refund furniture: save live minting first so a purchase can
    /// collect it, and put the Mint back if it went missing.
    async fn before_build_edit(&self) -> CoreResult<()> {
        self.coins.flush().await
    }

    async fn after_build_edit(&self) {
        if let Err(error) = self.store.ensure_coin_mint().await {
            tracing::warn!(%error, "could not place the Coin Mint");
        }
        self.coins.mark_dirty();
    }

    pub async fn apply_build_edit(&self, edit: BuildEditRequest) -> CoreResult<BuildUndoEntry> {
        self.apply_build_edit_authorized(&Principal::Desktop, edit)
            .await
    }

    /// A build edit may buy furniture, so `principal`'s grant is rechecked inside the edit.
    pub async fn apply_build_edit_authorized(
        &self,
        principal: &Principal,
        edit: BuildEditRequest,
    ) -> CoreResult<BuildUndoEntry> {
        let _guard = self.undo_stack.lock().await;
        let activity_summary = summarize_build_edit_safe(&edit);
        self.before_build_edit().await?;
        // Edit + durable `build_undo_log` insert commit atomically in ONE SQLite tx (P1-18).
        let entry = self
            .store
            .apply_build_edit_authorized(principal, edit)
            .await?;
        self.after_build_edit().await;
        self.runtime.recompute_all_scheduled_wakes(false).await;
        self.runtime.notify_dispatch();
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
        self.undo_last_build_edit_authorized(&Principal::Desktop)
            .await
    }

    /// Undoes the latest build edit for `principal`, whose spender grant is rechecked inside the
    /// undo transaction.
    pub async fn undo_last_build_edit_authorized(
        &self,
        principal: &Principal,
    ) -> CoreResult<Option<BuildUndoEntry>> {
        let _guard = self.undo_stack.lock().await;
        // Inverse edit + `build_undo_log` consumption commit atomically in ONE SQLite tx (P1-18).
        let entry = self.store.undo_last_build_edit_authorized(principal).await?;
        self.after_build_edit().await;
        if let Some(ref entry) = entry {
            self.runtime.recompute_all_scheduled_wakes(false).await;
            self.runtime.notify_dispatch();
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

    pub async fn import_campus_layout(
        &self,
        layout: &CampusLayoutExport,
        max_coins: u64,
    ) -> CoreResult<BuildUndoEntry> {
        self.import_campus_layout_authorized(&Principal::Desktop, layout, max_coins)
            .await
    }

    /// One transaction, one undo entry and one all-or-nothing coin charge; `principal`'s grant
    /// is rechecked inside it, and a charge above `max_coins` (the confirmed total) is refused
    /// with `PRICE_CHANGED`.
    pub async fn import_campus_layout_authorized(
        &self,
        principal: &Principal,
        layout: &CampusLayoutExport,
        max_coins: u64,
    ) -> CoreResult<BuildUndoEntry> {
        let _guard = self.undo_stack.lock().await;
        self.before_build_edit().await?;
        let entry = self
            .store
            .import_campus_layout_authorized(principal, layout, max_coins)
            .await?;
        self.after_build_edit().await;
        self.runtime.recompute_all_scheduled_wakes(false).await;
        self.runtime.notify_dispatch();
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

    /// Returns the shared active-settings registry so runtime/driver subsystems can register
    /// specs once their behavior is wired.
    pub fn active_settings_handle(
        &self,
    ) -> Arc<std::sync::RwLock<acr_core::setting_specs::ActiveSettingSpecs>> {
        Arc::clone(&self.active_settings)
    }

    /// Marks one setting spec as implemented and active so `list_setting_specs` exposes it and
    /// `patch_settings` accepts it.
    pub fn enable_setting_spec(
        &self,
        key: &str,
        harness: Option<acr_core::domain::HarnessKind>,
    ) {
        if let Ok(mut guard) = self.active_settings.write() {
            guard.enable(key, harness);
        }
    }

    /// Lists every setting spec currently wired and effective in this daemon.
    pub fn list_setting_specs(&self) -> Vec<acr_core::setting_specs::SettingSpec> {
        self.active_settings
            .read()
            .map(|guard| guard.list())
            .unwrap_or_default()
    }

    /// Lists active setting specs safe to expose to a restricted remote device without desktop
    /// authority (omitting host paths, CLI launch args/env, local commands, and `local_only` keys).
    pub fn list_setting_specs_for_restricted_remote(
        &self,
    ) -> Vec<acr_core::setting_specs::SettingSpec> {
        self.active_settings
            .read()
            .map(|guard| guard.list_for_restricted_remote())
            .unwrap_or_default()
    }

    /// Atomically patches `GuildSettings.options` or `GuildSettings.cli_options`.
    /// Requires `has_desktop_authority()` and rejects `localOnly` keys from remote callers.
    pub async fn patch_settings(
        &self,
        principal: &Principal,
        request: acr_core::setting_specs::PatchSettingsRequest,
    ) -> CoreResult<GuildSettings> {
        if !principal.has_desktop_authority() {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "changing settings requires desktop authority",
            ));
        }
        let specs = self.list_setting_specs();
        let saved = self
            .store
            .patch_guild_settings_checked(&request, &specs, principal.is_local_host())
            .await?;
        self.sync_runtime_settings_with_filter(&saved, |key| {
            request.harness.is_none()
                && (request.set.contains_key(key) || request.reset.iter().any(|k| k == key))
        });
        if !self.config.in_memory_db {
            let port = saved.effective_u32("remote.port", None).clamp(1024, 65535) as u16;
            if let Err(err) =
                crate::companion_config::sync_preferred_port(&self.config.data_dir, port)
            {
                tracing::warn!(%err, "failed to sync Companion preferred port to listener config");
            }
        }
        self.runtime.notify_dispatch();
        self.retention_wake.notify_one();
        let _ = self.events_tx.send(DaemonEvent::SettingsUpdated {
            daemon_epoch: self.daemon_epoch(),
        });
        Ok(saved)
    }

    /// Returns the shared in-memory developer-mode log store.
    pub fn dev_log(&self) -> Arc<crate::dev_log::DevLogStore> {
        Arc::clone(&self.dev_log)
    }

    /// Reads buffered developer-mode logs. Strictly requires `has_desktop_authority()`.
    pub async fn read_dev_log(
        &self,
        principal: &Principal,
        query: acr_core::dev_log::DevLogQuery,
    ) -> CoreResult<acr_core::dev_log::DevLogPage> {
        self.require_desktop(principal, None)?;
        Ok(self.dev_log.read(&query))
    }

    /// Clears buffered developer-mode logs. Strictly requires `has_desktop_authority()`.
    pub async fn clear_dev_log(&self, principal: &Principal) -> CoreResult<()> {
        self.require_desktop(principal, None)?;
        self.dev_log.clear();
        Ok(())
    }

    /// Records client-side log entries from any signed-in device or desktop window.
    /// Silently ignored while developer mode (`dev.enabled`) is off.
    pub async fn report_client_log(
        &self,
        principal: &Principal,
        entries: Vec<acr_core::dev_log::ClientLogEntry>,
    ) -> CoreResult<()> {
        if matches!(principal, Principal::SeatMcp { .. }) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "agents cannot report client logs",
            ));
        }
        if !self.dev_log.is_enabled() {
            return Ok(());
        }
        let reporter_kind = if principal.is_local_host() {
            "desktop"
        } else {
            "remote"
        };
        for entry in &entries {
            let safe_target = acr_core::redaction::redact_sensitive_text(&entry.target);
            let safe_msg = acr_core::redaction::redact_sensitive_text(&entry.message);
            match entry.level {
                acr_core::dev_log::DevLogLevel::Error => {
                    tracing::error!(target: "acr_client", reporter = reporter_kind, area = %safe_target, "{safe_msg}");
                }
                acr_core::dev_log::DevLogLevel::Warn => {
                    tracing::warn!(target: "acr_client", reporter = reporter_kind, area = %safe_target, "{safe_msg}");
                }
                acr_core::dev_log::DevLogLevel::Info => {
                    tracing::info!(target: "acr_client", reporter = reporter_kind, area = %safe_target, "{safe_msg}");
                }
                acr_core::dev_log::DevLogLevel::Debug => {
                    tracing::debug!(target: "acr_client", reporter = reporter_kind, area = %safe_target, "{safe_msg}");
                }
            }
        }
        self.dev_log.record_client(reporter_kind, entries)
    }

    /// Internal vault-backed CLI environment store for driver launches (values never leave Rust).
    pub fn cli_env_store(&self) -> Arc<crate::cli_env::CliEnvStore> {
        Arc::clone(&self.cli_env)
    }

    /// Loads decrypted CLI env overrides strictly for launching a child process.
    pub fn load_cli_env_secrets(
        &self,
        harness: acr_core::domain::HarnessKind,
    ) -> CoreResult<std::collections::BTreeMap<String, acr_core::ids::RedactedSecret>> {
        self.cli_env.load_secrets_for_launch(harness)
    }

    /// Lists stored CLI environment variable names (never values). Requires desktop authority.
    pub fn list_cli_env(
        &self,
        principal: &Principal,
        harness: acr_core::domain::HarnessKind,
    ) -> CoreResult<Vec<acr_core::setting_specs::CliEnvVar>> {
        if !principal.has_desktop_authority() {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "reading CLI environment variables requires desktop authority",
            ));
        }
        self.cli_env.list_vars(harness)
    }

    /// Validates and persists a CLI environment variable in `SecretVault`, returning names only.
    pub fn set_cli_env(
        &self,
        principal: &Principal,
        harness: acr_core::domain::HarnessKind,
        name: &str,
        value: &str,
    ) -> CoreResult<Vec<acr_core::setting_specs::CliEnvVar>> {
        if !principal.has_desktop_authority() {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "modifying CLI environment variables requires desktop authority",
            ));
        }
        let vars = self.cli_env.set_var(harness, name, value)?;
        if let Ok(mut cache) = self.harness_health_cache.try_lock() {
            cache.clear();
        }
        self.runtime.invalidate_quota_resets_cache(Some(harness));
        Ok(vars)
    }

    /// Removes a stored CLI environment variable from `SecretVault`, returning remaining names.
    pub fn remove_cli_env(
        &self,
        principal: &Principal,
        harness: acr_core::domain::HarnessKind,
        name: &str,
    ) -> CoreResult<Vec<acr_core::setting_specs::CliEnvVar>> {
        if !principal.has_desktop_authority() {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "modifying CLI environment variables requires desktop authority",
            ));
        }
        let vars = self.cli_env.remove_var(harness, name)?;
        if let Ok(mut cache) = self.harness_health_cache.try_lock() {
            cache.clear();
        }
        self.runtime.invalidate_quota_resets_cache(Some(harness));
        Ok(vars)
    }

    pub async fn list_wake_prompts(
        &self,
        locale: Option<&str>,
    ) -> CoreResult<Vec<acr_core::auto_wake::WakePromptTemplate>> {
        let effective = match locale.map(str::trim).filter(|s| !s.is_empty()) {
            Some(tag) => tag.to_string(),
            None => self.store.load_guild_settings().await?.locale,
        };
        Ok(acr_core::prompt_templates::list_wake_prompts(&effective))
    }

    pub async fn update_settings(&self, settings: &GuildSettings) -> CoreResult<()> {
        self.update_settings_checked(settings, None, false)
            .await
            .map(|_| ())
    }

    pub async fn update_settings_checked(
        &self,
        settings: &GuildSettings,
        expected_revision: Option<u64>,
        forbid_remote_policy_change: bool,
    ) -> CoreResult<GuildSettings> {
        let previous = self.store.load_guild_settings().await?;
        let saved = self
            .store
            .save_guild_settings_checked(settings, expected_revision, forbid_remote_policy_change)
            .await?;
        self.runtime
            .apply_stay_awake_setting(saved.stay_awake_minutes)
            .await;
        if saved.prompt_predictions != previous.prompt_predictions {
            self.runtime.reset_predictions(Some(&saved)).await;
        }
        if saved.scope_agents_to_projects != previous.scope_agents_to_projects {
            self.runtime
                .apply_peer_scope_setting(saved.scope_agents_to_projects)
                .await;
        }
        self.runtime.notify_dispatch();
        if saved.activity_retention < previous.activity_retention
            || (saved.usage_retention_days != 0
                && (previous.usage_retention_days == 0
                    || saved.usage_retention_days < previous.usage_retention_days))
        {
            self.retention_wake.notify_one();
        }
        let _ = self.events_tx.send(DaemonEvent::SettingsUpdated {
            daemon_epoch: self.daemon_epoch(),
        });
        if saved.remote_approval_policy != previous.remote_approval_policy {
            let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
                daemon_epoch: self.daemon_epoch(),
                reason: "remote_approval_policy_changed".to_string(),
            });
        }
        Ok(saved)
    }

    pub(crate) fn notify_devices_updated(&self) {
        let _ = self.events_tx.send(DaemonEvent::DevicesUpdated {
            daemon_epoch: self.daemon_epoch(),
        });
    }

    /// Revokes a Companion device grant, purges its sessions, and closes all its open WebSockets atomically.
    pub async fn revoke_companion_device(&self, device_id: &str) -> CoreResult<()> {
        self.store.revoke_device(device_id).await?;
        self.companion_auth
            .purge_device_sessions_async(device_id)
            .await;
        self.ws_registry.revoke_device_sockets(device_id).await;
        self.notify_devices_updated();
        Ok(())
    }

    pub fn artifact_previews(&self) -> &crate::artifact_preview::InlineHtmlPreviewStore {
        &self.artifact_previews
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
        // Cancel any active harness OAuth/sign-in child processes and shut down pinned sessions.
        {
            let sign_ins = {
                let mut guard = self.harness_sign_ins.lock().await;
                std::mem::take(&mut *guard)
            };
            for (_, entry) in sign_ins {
                let _ = entry.cancel_tx.send(true);
            }
        }
        // Persist uncertainty on any live in-flight operations BEFORE signaling/aborting tasks (P1-17).
        self.runtime.persist_shutdown_uncertainty().await;
        self.runtime.shutdown_all_pinned_sessions().await;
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
        BuildEditRequest::SetWall { wall } => {
            format!("Restyled back wall segment to {}", wall.style)
        }
        BuildEditRequest::RemoveWall { .. } => "Reset back wall segment".to_string(),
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
    principal.resource_scopes()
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
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Foundation::GENERIC_WRITE;
            use windows_sys::Win32::Storage::FileSystem::WRITE_DAC;
            opts.access_mode(GENERIC_WRITE | WRITE_DAC);
        }
        let mut f = opts
            .open(&tmp)
            .map_err(|e| CoreError::Storage(format!("failed creating temp file: {e}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            f.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|e| {
                    let _ = std::fs::remove_file(&tmp);
                    CoreError::Storage(format!("failed chmod 0600 temp file: {e}"))
                })?;
        }
        #[cfg(windows)]
        {
            if let Err(err) = apply_windows_owner_only_file_dacl(&f) {
                drop(f);
                let _ = std::fs::remove_file(&tmp);
                return Err(err);
            }
        }
        if let Err(e) = f.write_all(content.as_bytes()) {
            drop(f);
            let _ = std::fs::remove_file(&tmp);
            return Err(CoreError::Storage(format!("failed writing temp file: {e}")));
        }
        if let Err(e) = f.sync_all() {
            drop(f);
            let _ = std::fs::remove_file(&tmp);
            return Err(CoreError::Storage(format!("failed syncing temp file: {e}")));
        }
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

#[cfg(windows)]
fn apply_windows_owner_only_file_dacl(file: &std::fs::File) -> CoreResult<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::ptr;

    use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SetSecurityInfo, SDDL_REVISION_1,
        SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        GetSecurityDescriptorDacl, ACL, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION,
    };

    let sid = crate::ipc_transport::windows_pipe::current_user_sid_string()?;
    let sddl = format!("D:P(A;;FA;;;{sid})");
    let wide_sddl: Vec<u16> = OsStr::new(&sddl)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut sd_ptr: *mut core::ffi::c_void = ptr::null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide_sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut sd_ptr,
            ptr::null_mut(),
        )
    };
    if ok == 0 || sd_ptr.is_null() {
        return Err(CoreError::Storage(
            "failed to build owner-only file security descriptor".into(),
        ));
    }

    let mut dacl_present: i32 = 0;
    let mut dacl_ptr: *mut ACL = ptr::null_mut();
    let mut dacl_defaulted: i32 = 0;
    let dacl_ok = unsafe {
        GetSecurityDescriptorDacl(
            sd_ptr,
            &mut dacl_present,
            &mut dacl_ptr,
            &mut dacl_defaulted,
        )
    };
    let status = if dacl_ok != 0 && dacl_present != 0 && !dacl_ptr.is_null() {
        unsafe {
            SetSecurityInfo(
                file.as_raw_handle() as HANDLE,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                dacl_ptr,
                ptr::null_mut(),
            )
        }
    } else {
        u32::MAX
    };
    unsafe {
        LocalFree(sd_ptr);
    }
    if dacl_ok == 0 || dacl_present == 0 || dacl_ptr.is_null() {
        return Err(CoreError::Storage(
            "failed to extract owner-only DACL for file".into(),
        ));
    }
    if status != ERROR_SUCCESS {
        return Err(CoreError::Storage(format!(
            "SetSecurityInfo failed applying owner-only DACL (win32 error {status})"
        )));
    }
    Ok(())
}

fn validate_attributed_context_caps(
    blocks: &[acr_core::commands::AttributedContextBlock],
) -> CoreResult<()> {
    if blocks.len() > acr_core::policy::MAX_ATTRIBUTED_BLOCKS {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "attributedContext exceeds maximum of {} blocks",
                acr_core::policy::MAX_ATTRIBUTED_BLOCKS
            ),
        ));
    }
    let mut total_bytes: usize = 0;
    for (idx, block) in blocks.iter().enumerate() {
        let block_bytes = block
            .source_kind
            .len()
            .saturating_add(block.source_label.len())
            .saturating_add(block.content.len());
        if block_bytes > acr_core::policy::MAX_ATTRIBUTED_BLOCK_BYTES {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "attributedContext block {idx} exceeds maximum of {} bytes",
                    acr_core::policy::MAX_ATTRIBUTED_BLOCK_BYTES
                ),
            ));
        }
        total_bytes = total_bytes.saturating_add(block_bytes);
        if total_bytes > acr_core::policy::MAX_ATTRIBUTED_TOTAL_BYTES {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "attributedContext total size exceeds maximum of {} bytes",
                    acr_core::policy::MAX_ATTRIBUTED_TOTAL_BYTES
                ),
            ));
        }
    }
    Ok(())
}

const TERMINAL_ONLY_REASON: &str = "This command runs only in the CLI's own terminal.";

pub(crate) struct SeatCommandCatalog {
    pub(crate) visible: CommandCatalog,
    pub(crate) native_trust: Option<acr_core::domain::TrustProfile>,
    terminal_ids: HashSet<String>,
}

impl SeatCommandCatalog {
    fn is_terminal(&self, command_id: &str) -> bool {
        self.terminal_ids.contains(command_id)
            || command_id.split_once(':').is_some_and(|(source, name)| {
                matches!(source, "claude" | "codex" | "acp") && is_terminal_command(name)
            })
    }
}

/// Baseline command catalog for a seat before its first live CLI handshake completes.
/// Includes `/guild:*` host commands plus the harness's guaranteed built-in commands so
/// `/compact`, `/plan`, `/review`, etc. are discoverable immediately; live discovery replaces
/// this with the CLI's full runtime list of built-ins, skills, and plugins.
pub(crate) fn baseline_command_catalog(seat: &acr_core::domain::SeatInstance) -> CommandCatalog {
    let mut entries = Vec::new();
    match seat.harness {
        acr_core::domain::HarnessKind::Codex => {
            entries.extend(acr_drivers::codex::default_codex_commands());
            entries.push(acr_core::command_registry::native_plan_command(false));
            entries.push(acr_core::command_registry::native_btw_command());
        }
        acr_core::domain::HarnessKind::ClaudeCode => {
            entries.extend(acr_drivers::claude::wire::build_claude_command_catalog(
                &[
                    "compact".to_string(),
                    "model".to_string(),
                    "stop".to_string(),
                ],
                &[],
                &[],
            ));
            entries.push(acr_core::command_registry::native_plan_command(false));
            entries.push(acr_core::command_registry::native_btw_command());
        }
        // ACP and Grok agents only gain `/plan` when their live handshake advertises a plan mode,
        // while `/btw` is always available via the daemon's read-only ephemeral fork.
        acr_core::domain::HarnessKind::Acp | acr_core::domain::HarnessKind::Grok => {
            entries.push(acr_core::command_registry::native_btw_command());
        }
        acr_core::domain::HarnessKind::Byok => {}
    }
    CommandCatalog {
        seat_id: seat.seat_id.clone(),
        catalog_revision: 1,
        scope: None,
        stale: false,
        cached: true,
        entries,
        updated_at: Utc::now(),
    }
}

/// Shared reserved-namespace guard (`guild`, `acr`) applied to both explicit catalog updates
/// and live `DriverEvent::CommandCatalogDiscovered` ingestion (#18).
pub(crate) fn filter_and_insert_command_catalog(
    map: &mut HashMap<SeatId, SeatCommandCatalog>,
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
    let mut terminal_ids = HashSet::new();
    catalog.entries.retain(|entry| {
        if entry.exec_class == CommandExecClass::PtyOnly
            || (matches!(
                entry.source,
                acr_core::commands::CommandSource::Acp
                    | acr_core::commands::CommandSource::Claude
                    | acr_core::commands::CommandSource::Codex
            ) && is_terminal_command(&entry.native_spelling))
        {
            terminal_ids.insert(entry.command_id.clone());
            return false;
        }
        true
    });
    let prev_had_btw = map.get(&catalog.seat_id).is_some_and(|existing| {
        existing
            .visible
            .entries
            .iter()
            .any(|entry| entry.command_id == "btw")
    });
    let inject_btw = if map.contains_key(&catalog.seat_id) {
        prev_had_btw
    } else {
        !catalog.cached
    };
    if inject_btw && !catalog.entries.iter().any(|entry| entry.command_id == "btw") {
        catalog
            .entries
            .push(acr_core::command_registry::native_btw_command());
    }
    map.insert(
        catalog.seat_id.clone(),
        SeatCommandCatalog {
            visible: catalog,
            native_trust: None,
            terminal_ids,
        },
    );
}

#[cfg(test)]
mod secret_vault_tests {
    use super::*;

    #[tokio::test]
    async fn file_backed_test_daemon_uses_an_ephemeral_companion_passphrase() {
        let dir = std::env::temp_dir().join(format!("acr-test-vault-{}", Uuid::new_v4()));
        let mut config = DaemonConfig::for_testing();
        config.in_memory_db = false;
        config.data_dir = dir.clone();
        config.database_path = dir.join("guild.sqlite");
        config.worktrees_dir = dir.join("worktrees");
        config.blobs_dir = dir.join("blobs");

        let passphrase = "file-backed-fixture-passphrase-1";
        let daemon = DaemonHandle::bootstrap(config.clone()).await.unwrap();
        assert!(config.database_path.is_file());
        assert!(daemon.set_companion_passphrase(passphrase).unwrap());
        daemon
            .companion_auth()
            .verify_passphrase("fixture", passphrase)
            .unwrap();
        assert!(matches!(
            daemon
                .companion_auth()
                .verify_passphrase("fixture", "wrong"),
            Err(CoreError::Rejected {
                code: RejectionCode::Unauthorized,
                ..
            })
        ));
        daemon.graceful_shutdown().await.unwrap();
        drop(daemon);

        let restarted = DaemonHandle::bootstrap(config).await.unwrap();
        assert!(matches!(
            restarted
                .companion_auth()
                .verify_passphrase("fixture", passphrase),
            Err(CoreError::Rejected {
                code: RejectionCode::Unauthorized,
                ..
            })
        ));
        restarted.graceful_shutdown().await.unwrap();
        drop(restarted);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod command_catalog_tests {
    use super::*;
    use acr_core::commands::{CommandSchedulingPolicy, CommandSource, PromptInputEnvelope};
    use acr_core::domain::DispatchTarget;

    #[tokio::test]
    async fn terminal_ids_are_hidden_and_cannot_be_dispatched_directly() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seat_id = "seat-claude-lead".to_owned();
        let mut catalog = daemon.list_commands(&seat_id).await.unwrap();
        let guild_entries = catalog.entries.clone();
        let command = |id: &str, name: &str, class: CommandExecClass| {
            let mut entry = guild_entries[0].clone();
            entry.command_id = id.into();
            entry.display_name = name.into();
            entry.native_spelling = name.into();
            entry.source = CommandSource::Claude;
            entry.exec_class = class;
            entry.scheduling_policy = CommandSchedulingPolicy::QueueOnTurnSlot;
            entry
        };
        let terminal = [
            command("claude:login", "/login", CommandExecClass::Passthrough),
            command(
                "claude:native-special",
                "/native-special",
                CommandExecClass::PtyOnly,
            ),
        ];
        catalog.entries.extend(terminal.clone());
        daemon.set_seat_command_catalog(catalog).await;
        let visible = daemon.list_commands(&seat_id).await.unwrap();
        assert_eq!(visible.entries, guild_entries);

        for entry in terminal {
            let request = CommandInvokeRequest {
                target_seat_id: seat_id.clone(),
                catalog_revision: visible.catalog_revision,
                command_id: entry.command_id,
                args: String::new(),
                structured_args: None,
                client_request_id: "terminal-id".into(),
            };
            assert_eq!(
                daemon
                    .invoke_command(&Principal::Desktop, request.clone())
                    .await
                    .unwrap(),
                CommandInvokeResponse::Rejected {
                    code: RejectionCode::PolicyDenied,
                    reason: TERMINAL_ONLY_REASON.into(),
                },
            );
            let err = daemon
                .admit_operation(
                    &Principal::Desktop,
                    OperationAdmissionRequest {
                        attachment_ids: Vec::new(),
                        client_request_id: request.client_request_id.clone(),
                        target: DispatchTarget::Seat {
                            seat_id: seat_id.clone(),
                        },
                        input: PromptInputEnvelope::RegistryCommand { request },
                        expected_turn_id: None,
                        mentions: Vec::new(),
                        artifact_mentions: Vec::new(),
                        btw_mentions: Vec::new(),
                    },
                )
                .await
                .unwrap_err();
            assert_eq!(err.to_wire_rejection().code, RejectionCode::PolicyDenied);
        }
        assert!(daemon
            .store()
            .claim_next_queued_operation()
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn a_cli_catalog_saved_before_btw_existed_offers_it_after_a_restart() {
        let dir = std::env::temp_dir().join(format!("acr-test-btw-{}", Uuid::new_v4()));
        let mut config = DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        config.in_memory_db = false;
        config.data_dir = dir.clone();
        config.database_path = dir.join("guild.sqlite");
        config.worktrees_dir = dir.join("worktrees");
        config.blobs_dir = dir.join("blobs");
        let seat_id = "seat-claude-lead".to_owned();
        let trust = acr_core::domain::TrustProfile::Untrusted;

        let daemon = DaemonHandle::bootstrap(config.clone()).await.unwrap();
        let mut saved = daemon.list_commands(&seat_id).await.unwrap();
        saved
            .entries
            .retain(|entry| entry.command_id == "claude:compact");
        assert_eq!(saved.entries.len(), 1);
        saved.catalog_revision = 7;
        let connection = "conn-before-btw".to_owned();
        let store = daemon.store();
        store
            .record_harness_session(
                &connection,
                &seat_id,
                acr_core::domain::HarnessKind::ClaudeCode,
                "1.0.0",
                "schema",
                None,
                "/work",
                trust,
                None,
                1,
            )
            .await
            .unwrap();
        store
            .bind_harness_session_id(&connection, "session-before-btw")
            .await
            .unwrap();
        store
            .save_seat_cli_catalog(&saved, &serde_json::to_string(&trust).unwrap(), "/work")
            .await
            .unwrap();
        daemon.graceful_shutdown().await.unwrap();
        drop(daemon);

        let restarted = DaemonHandle::bootstrap(config).await.unwrap();
        let catalog = restarted.list_commands(&seat_id).await.unwrap();
        assert_eq!(catalog.catalog_revision, 7, "the saved catalog is in use");
        let ids: Vec<_> = catalog
            .entries
            .iter()
            .map(|entry| entry.command_id.as_str())
            .collect();
        assert_eq!(ids, ["claude:compact", "btw"]);
        restarted.graceful_shutdown().await.unwrap();
        drop(restarted);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn baseline_catalog_exposes_native_commands_and_new_seats_initialize_cleanly() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();

        let claude = daemon.list_commands("seat-claude-lead").await.unwrap();
        assert!(
            claude
                .entries
                .iter()
                .any(|entry| entry.command_id == "claude:compact"),
            "Claude baseline catalog must include /compact"
        );
        let codex_seat_id = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|seat| seat.harness == acr_core::domain::HarnessKind::Codex)
            .expect("starter campus includes a Codex seat")
            .seat_id;
        let codex = daemon.list_commands(&codex_seat_id).await.unwrap();
        assert!(
            codex
                .entries
                .iter()
                .any(|entry| entry.command_id == "codex:compact"),
            "Codex baseline catalog must include /compact"
        );
        assert!(
            codex
                .entries
                .iter()
                .any(|entry| entry.command_id == "codex:review"),
            "Codex baseline catalog must include /review"
        );

        for (command, args) in [("codex:stop", ""), ("codex:model", "custom-model")] {
            let result = daemon
                .invoke_command(
                    &Principal::Desktop,
                    CommandInvokeRequest {
                        target_seat_id: codex_seat_id.clone(),
                        catalog_revision: codex.catalog_revision,
                        command_id: command.into(),
                        args: args.into(),
                        structured_args: None,
                        client_request_id: uuid::Uuid::new_v4().to_string(),
                    },
                )
                .await
                .unwrap();
            assert!(
                matches!(result, CommandInvokeResponse::GuildResult { .. }),
                "{result:?}"
            );
        }
        let changed = daemon.store().get_seat(&codex_seat_id).await.unwrap();
        assert_eq!(changed.model_slug, "custom-model");
        assert!(changed.effort.is_none());

        let project_id = daemon.store().list_projects().await.unwrap()[0].id.clone();
        let created = daemon
            .create_seat(
                &Principal::Desktop,
                acr_core::management::CreateSeatRequest {
                    expected_daemon_epoch: daemon.daemon_epoch(),
                    client_request_id: "fresh-claude-seat".into(),
                    draft: acr_core::management::SeatDraft {
                        project_id,
                        display_name: "Fresh Claude".into(),
                        seat_object_id: None,
                        seat_role: acr_core::domain::SeatRole::Worker,
                        source: acr_core::management::SeatSource::Custom {
                            settings: acr_core::management::SeatSettingsDraft {
                                harness: acr_core::domain::HarnessKind::ClaudeCode,
                                family: "claude".into(),
                                model_id: "claude-sonnet".into(),
                                effort: None,
                                approval_mode: None,
                                autonomy_mode: None,
                            },
                        },
                    },
                },
            )
            .await
            .unwrap();
        let fresh_catalog = daemon.list_commands(&created.seat_id).await.unwrap();
        assert!(
            fresh_catalog
                .entries
                .iter()
                .any(|entry| entry.command_id == "claude:compact"),
            "newly created seat must have an initialized command catalog"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_explorer_select_raw_arg_quotes_paths_with_spaces_cleanly() {
        let arg = windows_explorer_select_raw_arg(
            r"\\?\C:/workspace/fixture/scratch area/hello sample.txt",
        )
        .unwrap();
        assert_eq!(
            arg,
            r#"/select,"C:\workspace\fixture\scratch area\hello sample.txt""#
        );
        assert!(windows_explorer_select_raw_arg(r#"D:\bad"quote.txt"#).is_err());
    }

    #[tokio::test]
    async fn pin_uploaded_artifact_stores_binary_blob_and_enforces_size_limit() {
        let mut config = DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let project_id: ProjectId = "proj-starter-guild".into();
        let mut events = daemon.subscribe_events();

        // PNG magic header + dummy payload.
        let png_bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
        let decoded = decode_uploaded_artifact_base64(&encoded).unwrap();
        assert_eq!(decoded, png_bytes);

        let art = daemon
            .pin_uploaded_artifact(
                &Principal::Desktop,
                &project_id,
                "mockup.png",
                None,
                decoded,
                Some("Design Mockup"),
            )
            .await
            .unwrap();
        assert_eq!(art.title, "Design Mockup");
        assert_eq!(art.mime_type, "image/png");
        assert_eq!(art.byte_size, png_bytes.len() as i64);

        let (read_mime, read_bytes) = daemon
            .read_whiteboard_artifact(&project_id, &art.artifact_id)
            .await
            .unwrap();
        assert_eq!(read_mime, "image/png");
        assert_eq!(read_bytes, png_bytes);
        assert!(
            std::iter::from_fn(|| events.try_recv().ok()).any(|ev| matches!(
                ev,
                DaemonEvent::WhiteboardUpdated { project_id: pid } if pid == project_id
            ))
        );

        // Exceeding 10 MiB is rejected with PolicyDenied.
        let oversized = vec![0u8; (MAX_UPLOADED_ARTIFACT_BYTES as usize) + 1];
        let err = daemon
            .pin_uploaded_artifact(
                &Principal::Desktop,
                &project_id,
                "huge.bin",
                None,
                oversized,
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.to_wire_rejection().code, RejectionCode::PolicyDenied);
    }

    #[test]
    fn whiteboard_handoff_chunks_keep_every_task_within_peer_message_limit() {
        let make_task = |id: &str, title: &str, desc: String| WhiteboardTask {
            task_id: id.to_owned(),
            project_id: "pod-1".to_owned(),
            title: title.to_owned(),
            description_md: desc,
            status: WhiteboardTaskStatus::Todo,
            claimed_by_seat_id: Some("seat-1".to_owned()),
            version: 1,
            assignee_seen_version: 0,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        let tasks = vec![
            make_task("task-1", "First long task", "a\n".repeat(1500)),
            make_task("task-2", "Second long task", "b".repeat(2500)),
            make_task("task-3", "Third long task", "c".repeat(2500)),
        ];
        let task_refs: Vec<&WhiteboardTask> = tasks.iter().collect();
        // Tight limit forces splitting into multiple bounded messages without dropping any task.
        let limit = 4000;
        let chunks = build_whiteboard_handoff_chunks("Claude", "seat-1", &task_refs, false, limit);
        assert!(
            chunks.len() >= 2,
            "3 long tasks should split into multiple chunks under 4000-char limit"
        );
        let mut seen_ids = Vec::new();
        for (body, chunk_tasks) in &chunks {
            assert!(
                body.chars().count() <= limit,
                "chunk exceeded limit: {} > {}",
                body.chars().count(),
                limit
            );
            for task in chunk_tasks {
                assert!(
                    body.contains(&task.task_id),
                    "chunk body must include task id {}",
                    task.task_id
                );
                assert!(
                    body.contains(&task.title),
                    "chunk body must include task title {}",
                    task.title
                );
                seen_ids.push(task.task_id.clone());
            }
        }
        assert_eq!(seen_ids, vec!["task-1", "task-2", "task-3"]);
    }
}

fn format_whiteboard_handoff_header(
    owner_name: &str,
    owner_seat_id: &str,
    total_tasks: usize,
    part_index: usize,
    part_count: usize,
    is_zh: bool,
) -> String {
    if part_count <= 1 {
        if is_zh {
            format!(
                "[{}](acr://agent/{}) 以下白板任务已指派给你（共 {} 项）：",
                owner_name, owner_seat_id, total_tasks
            )
        } else {
            format!(
                "[{}](acr://agent/{}) Assigned whiteboard tasks ({}):",
                owner_name, owner_seat_id, total_tasks
            )
        }
    } else if is_zh {
        format!(
            "[{}](acr://agent/{}) 以下白板任务已指派给你（第 {}/{} 批，共 {} 项）：",
            owner_name, owner_seat_id, part_index, part_count, total_tasks
        )
    } else {
        format!(
            "[{}](acr://agent/{}) Assigned whiteboard tasks (part {}/{}, {} total):",
            owner_name, owner_seat_id, part_index, part_count, total_tasks
        )
    }
}

fn format_whiteboard_handoff_task_block(task: &WhiteboardTask, max_block_chars: usize) -> String {
    let mut block = format!("\n- **{}** (`{}`)", task.title, task.task_id);
    let head_len = block.chars().count();
    let desc = task.description_md.trim();
    if desc.is_empty() || max_block_chars <= head_len + 4 {
        return block;
    }

    const MAX_EXCERPT_CHARS: usize = 2000;
    const TRUNCATION_NOTE: &str = "\n  ...(truncated; call board_list_tasks for full details)";
    let note_len = TRUNCATION_NOTE.chars().count();
    let indented = format!("\n  {}", desc.replace('\n', "\n  "));
    let remaining = max_block_chars.saturating_sub(head_len);

    if indented.chars().count() <= remaining && desc.chars().count() <= MAX_EXCERPT_CHARS {
        block.push_str(&indented);
        return block;
    }

    // Account for `\n  ` indentation and the truncation notice so the final formatted block stays
    // strictly within `max_block_chars`.
    let max_indented_chars = remaining.saturating_sub(note_len);
    if max_indented_chars <= 3 {
        if remaining >= note_len {
            block.push_str(TRUNCATION_NOTE);
        }
        return block;
    }
    let mut excerpt = String::from("\n  ");
    let mut raw_count = 0usize;
    let mut out_count = 3usize; // "\n  "
    for ch in desc.chars() {
        if raw_count >= MAX_EXCERPT_CHARS {
            break;
        }
        let step = if ch == '\n' { 3 } else { 1 };
        if out_count + step > max_indented_chars {
            break;
        }
        if ch == '\n' {
            excerpt.push_str("\n  ");
        } else {
            excerpt.push(ch);
        }
        raw_count += 1;
        out_count += step;
    }
    block.push_str(&excerpt);
    block.push_str(TRUNCATION_NOTE);
    block
}

fn build_whiteboard_handoff_chunks<'a>(
    owner_name: &str,
    owner_seat_id: &str,
    owner_tasks: &[&'a WhiteboardTask],
    is_zh: bool,
    max_chars: usize,
) -> Vec<(String, Vec<&'a WhiteboardTask>)> {
    if owner_tasks.is_empty() {
        return Vec::new();
    }
    let total = owner_tasks.len();
    let worst_header_len =
        format_whiteboard_handoff_header(owner_name, owner_seat_id, total, total, total, is_zh)
            .chars()
            .count();
    let body_budget = max_chars.saturating_sub(worst_header_len).max(128);

    let mut raw_chunks: Vec<(String, Vec<&'a WhiteboardTask>)> = Vec::new();
    let mut current_blocks = String::new();
    let mut current_len = 0usize;
    let mut current_tasks: Vec<&'a WhiteboardTask> = Vec::new();

    for &task in owner_tasks {
        let block = format_whiteboard_handoff_task_block(task, body_budget);
        let block_len = block.chars().count();
        if !current_tasks.is_empty() && current_len + block_len > body_budget {
            raw_chunks.push((
                std::mem::take(&mut current_blocks),
                std::mem::take(&mut current_tasks),
            ));
            current_len = 0;
        }
        current_blocks.push_str(&block);
        current_len += block_len;
        current_tasks.push(task);
    }
    if !current_tasks.is_empty() {
        raw_chunks.push((current_blocks, current_tasks));
    }

    let part_count = raw_chunks.len();
    raw_chunks
        .into_iter()
        .enumerate()
        .map(|(idx, (blocks, tasks))| {
            let header = format_whiteboard_handoff_header(
                owner_name,
                owner_seat_id,
                total,
                idx + 1,
                part_count,
                is_zh,
            );
            (format!("{header}{blocks}"), tasks)
        })
        .collect()
}

#[cfg(windows)]
fn windows_explorer_select_raw_arg(path: &str) -> CoreResult<String> {
    Ok(format!("/select,{}", windows_explorer_quoted_path(path)?))
}

/// `"path"` for an Explorer command line, passed with `raw_arg`. Explorer splits unquoted
/// arguments at commas, and `.arg()` only quotes arguments that contain whitespace.
#[cfg(windows)]
fn windows_explorer_quoted_path(path: &str) -> CoreResult<String> {
    let trimmed = path.trim();
    if trimmed.is_empty()
        || trimmed.contains('"')
        || trimmed.contains('\0')
        || trimmed.chars().any(char::is_control)
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace path cannot be revealed in Explorer",
        ));
    }
    let normalized = trimmed
        .strip_prefix(r"\\?\")
        .unwrap_or(trimmed)
        .replace('/', "\\");
    Ok(format!("\"{normalized}\""))
}

// An empty command ID requests command names. Argument completion has no provider yet;
// returning command names for a selected command would insert them into its arguments.
fn complete_command_candidates(
    entries: &[acr_core::commands::CommandEntry],
    command_id: &str,
    text: &str,
    cursor_utf16: u32,
) -> Vec<CompletionCandidate> {
    if command_id.is_empty() {
        complete_entries_utf16(entries, text, cursor_utf16)
    } else {
        Vec::new()
    }
}

#[cfg(test)]
mod acp_control_command_tests {
    use super::*;
    use acr_core::commands::{
        CommandArgSchema, CommandAvailability, CommandEntry, CommandSchedulingPolicy,
        CommandSource, PromptInputEnvelope,
    };
    use acr_core::domain::{DispatchTarget, HarnessKind, SeatRole};

    #[tokio::test]
    async fn acp_stop_model_and_mode_are_intercepted_and_handled() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let epoch = daemon.daemon_epoch();
        let seat = daemon
            .create_seat(
                &Principal::Desktop,
                acr_core::management::CreateSeatRequest {
                    expected_daemon_epoch: epoch,
                    client_request_id: "create-acp-seat".into(),
                    draft: acr_core::management::SeatDraft {
                        project_id: "proj-starter-guild".into(),
                        display_name: "Agy".into(),
                        seat_object_id: None,
                        seat_role: SeatRole::Worker,
                        source: acr_core::management::SeatSource::Custom {
                            settings: acr_core::management::SeatSettingsDraft {
                                harness: HarnessKind::Acp,
                                family: "gemini".into(),
                                model_id: "gemini-2.5-pro".into(),
                                effort: None,
                                approval_mode: Some(ApprovalMode::Manual),
                                autonomy_mode: Some(acr_core::domain::AutonomyMode::WorkFocused),
                            },
                        },
                    },
                },
            )
            .await
            .unwrap();

        let make_entry = |id: &str, spelling: &str| CommandEntry {
            command_id: id.into(),
            display_name: spelling.into(),
            native_spelling: spelling.into(),
            description: None,
            source: CommandSource::Acp,
            exec_class: CommandExecClass::MappedRpc,
            availability: CommandAvailability::Available,
            arg_hint: None,
            arg_schema: CommandArgSchema::None,
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::ImmediateControl,
        };
        let named = make_entry("acp:compact", "/compact");
        let mut freeform = named.clone();
        freeform.arg_schema = CommandArgSchema::Freeform { hint: "instructions".into() };
        let candidates = vec![named, freeform];
        assert!(!complete_command_candidates(&candidates, "", "comp", 4).is_empty());
        assert!(complete_command_candidates(&candidates, "acp:compact", "", 0).is_empty());
        assert!(complete_command_candidates(&candidates, "missing", "", 0).is_empty());

        daemon
            .set_seat_command_catalog(CommandCatalog {
                seat_id: seat.seat_id.clone(),
                catalog_revision: 2,
                scope: None,
                stale: false,
                cached: false,
                entries: vec![
                    make_entry("acp:stop", "/stop"),
                    make_entry("acp:model", "/model"),
                    make_entry("acp:mode", "/mode"),
                ],
                updated_at: Utc::now(),
            })
            .await;

        for (idx, (command_id, args)) in [
            ("acp:stop", ""),
            ("acp:model", "gemini-2.5-flash"),
            ("acp:mode", "manual"),
        ]
        .into_iter()
        .enumerate()
        {
            let err = daemon
                .admit_operation(
                    &Principal::Desktop,
                    OperationAdmissionRequest {
                        client_request_id: format!("cmd-{idx}"),
                        target: DispatchTarget::Seat {
                            seat_id: seat.seat_id.clone(),
                        },
                        input: PromptInputEnvelope::RegistryCommand {
                            request: CommandInvokeRequest {
                                client_request_id: format!("cmd-{idx}"),
                                target_seat_id: seat.seat_id.clone(),
                                command_id: command_id.into(),
                                args: args.into(),
                                structured_args: None,
                                catalog_revision: 2,
                            },
                        },
                        expected_turn_id: None,
                        mentions: Vec::new(),
                        artifact_mentions: Vec::new(),
                        btw_mentions: Vec::new(),
                        attachment_ids: Vec::new(),
                    },
                )
                .await
                .unwrap_err();
            assert_eq!(
                err.to_wire_rejection().code,
                RejectionCode::PolicyDenied,
                "{command_id} must not be queued as a turn"
            );
        }

        let stop_res = daemon
            .invoke_command(
                &Principal::Desktop,
                CommandInvokeRequest {
                    client_request_id: "invoke-stop".into(),
                    target_seat_id: seat.seat_id.clone(),
                    command_id: "acp:stop".into(),
                    args: String::new(),
                    structured_args: None,
                    catalog_revision: 2,
                },
            )
            .await
            .unwrap();
        assert!(matches!(
            stop_res,
            CommandInvokeResponse::GuildResult { message } if message == "Nothing running"
        ));

        let model_res = daemon
            .invoke_command(
                &Principal::Desktop,
                CommandInvokeRequest {
                    client_request_id: "invoke-model".into(),
                    target_seat_id: seat.seat_id.clone(),
                    command_id: "acp:model".into(),
                    args: "gemini-2.5-flash".into(),
                    structured_args: None,
                    catalog_revision: 2,
                },
            )
            .await
            .unwrap();
        assert!(matches!(
            model_res,
            CommandInvokeResponse::GuildResult { message } if message == "Model set to gemini-2.5-flash"
        ));
        assert_eq!(
            daemon
                .store()
                .get_seat(&seat.seat_id)
                .await
                .unwrap()
                .model_slug,
            "gemini-2.5-flash"
        );

        let bad_mode = daemon
            .invoke_command(
                &Principal::Desktop,
                CommandInvokeRequest {
                    client_request_id: "invoke-bad-mode".into(),
                    target_seat_id: seat.seat_id.clone(),
                    command_id: "acp:mode".into(),
                    args: "bogus".into(),
                    structured_args: None,
                    catalog_revision: 2,
                },
            )
            .await
            .unwrap();
        assert!(matches!(
            bad_mode,
            CommandInvokeResponse::Rejected {
                code: RejectionCode::InvalidInput,
                ..
            }
        ));

        let mode_res = daemon
            .invoke_command(
                &Principal::Desktop,
                CommandInvokeRequest {
                    client_request_id: "invoke-mode".into(),
                    target_seat_id: seat.seat_id.clone(),
                    command_id: "acp:mode".into(),
                    args: "manual".into(),
                    structured_args: None,
                    catalog_revision: 2,
                },
            )
            .await
            .unwrap();
        assert!(matches!(
            mode_res,
            CommandInvokeResponse::GuildResult { message } if message == "Approval mode set to manual"
        ));
    }

    #[tokio::test]
    async fn read_workspace_file_previews_images_above_default_text_cap() {
        let outside_dir =
            std::env::temp_dir().join(format!("acr-img-preview-ext-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&outside_dir).unwrap();

        let img_path = outside_dir.join("large-shot.png");
        let mut png_bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        png_bytes.resize((DEFAULT_WORKSPACE_FILE_BYTES as usize) + 128 * 1024, 0x5A);
        std::fs::write(&img_path, &png_bytes).unwrap();

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();

        let view = daemon
            .read_workspace_file(
                &Principal::Desktop,
                &"proj-starter-guild".to_string(),
                None,
                &img_path.to_string_lossy(),
                None,
            )
            .await
            .unwrap();

        let _ = std::fs::remove_dir_all(&outside_dir);

        assert!(view.binary);
        assert!(!view.truncated, "images up to 10 MiB must not truncate at text cap");
        assert_eq!(view.mime_type, "image/png");
        assert_eq!(view.byte_size as usize, png_bytes.len());
        assert!(view.base64.is_some(), "image preview must include base64 payload");
    }

    #[tokio::test]
    async fn read_workspace_file_gives_video_and_audio_the_media_budget() {
        let outside_dir =
            std::env::temp_dir().join(format!("acr-media-preview-ext-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&outside_dir).unwrap();
        let over_text_cap = (DEFAULT_WORKSPACE_FILE_BYTES as usize) + 64 * 1024;
        let mut mp4 = b"\0\0\0\x18ftypmp42".to_vec();
        mp4.resize(over_text_cap, 0x11);
        let mut mp3 = b"ID3\x04\0\0".to_vec();
        mp3.resize(over_text_cap, 0x22);
        let text = "x".repeat(over_text_cap);
        let mut oversized_video = b"\0\0\0\x18ftypmp42".to_vec();
        oversized_video.resize((MAX_PINNED_ARTIFACT_BYTES as usize) + 1, 0x33);
        std::fs::write(outside_dir.join("clip.mp4"), &mp4).unwrap();
        std::fs::write(outside_dir.join("voice.mp3"), &mp3).unwrap();
        std::fs::write(outside_dir.join("notes.txt"), &text).unwrap();
        std::fs::write(outside_dir.join("huge.webm"), &oversized_video).unwrap();

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let project: ProjectId = "proj-starter-guild".into();
        let read = |name: &str| {
            let path = outside_dir.join(name).to_string_lossy().into_owned();
            let daemon = &daemon;
            let project = &project;
            async move {
                daemon
                    .read_workspace_file(&Principal::Desktop, project, None, &path, None)
                    .await
                    .unwrap()
            }
        };

        for (name, mime, len) in [("clip.mp4", "video/mp4", mp4.len()), ("voice.mp3", "audio/mpeg", mp3.len())] {
            let view = read(name).await;
            assert!(view.binary && !view.truncated, "{name} plays whole up to the media budget");
            assert_eq!(view.mime_type, mime);
            assert_eq!(view.byte_size as usize, len);
            assert!(view.base64.is_some(), "{name} carries its bytes");
            assert!(!view.is_directory);
        }
        let text_view = read("notes.txt").await;
        assert!(text_view.truncated, "text stays on the small text budget");
        let huge = read("huge.webm").await;
        assert!(huge.truncated && huge.base64.is_none(), "larger media is not sent as text");
        assert_eq!(huge.byte_size as usize, oversized_video.len());

        // Its viewer reads the bytes themselves, up to the preview limit.
        let content = |name: &str| crate::downloads::FileSource::File {
            project_id: project.clone(),
            seat_id: None,
            path: outside_dir.join(name).to_string_lossy().into_owned(),
        };
        let refused = daemon
            .read_file_content(&Principal::Desktop, &content("huge.webm"))
            .await
            .unwrap_err();
        assert_eq!(
            refused.to_wire_rejection().code,
            RejectionCode::AttachmentTooLarge
        );
        daemon
            .patch_settings(
                &Principal::Desktop,
                acr_core::setting_specs::PatchSettingsRequest {
                    harness: None,
                    set: [(
                        "limits.previewMb".into(),
                        acr_core::setting_specs::SettingValue::int(16),
                    )]
                    .into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();
        let (mime, bytes) = daemon
            .read_file_content(&Principal::Desktop, &content("huge.webm"))
            .await
            .unwrap();
        assert_eq!(mime, "video/webm");
        assert!(bytes == oversized_video);
        assert!(
            read("huge.webm").await.base64.is_none(),
            "a higher limit still sends larger media on its own"
        );

        let _ = std::fs::remove_dir_all(&outside_dir);
    }

    #[tokio::test]
    async fn folders_report_as_folders_and_never_reach_a_default_app_or_file_reader() {
        let outside_dir =
            std::env::temp_dir().join(format!("acr-folder-view-ext-{}", Uuid::new_v4()));
        let folder = outside_dir.join("docs folder");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(outside_dir.join("main.rs"), b"fn main() {}").unwrap();
        std::fs::write(outside_dir.join("run.js"), b"WScript.Echo(1)").unwrap();

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let project: ProjectId = "proj-starter-guild".into();
        let folder_path = folder.to_string_lossy().into_owned();
        let file_path = outside_dir.join("main.rs").to_string_lossy().into_owned();
        let script_path = outside_dir.join("run.js").to_string_lossy().into_owned();

        let view = daemon
            .read_workspace_file(&Principal::Desktop, &project, None, &folder_path, None)
            .await
            .unwrap();
        assert!(view.is_directory, "a folder reads back as a folder");
        assert_eq!(view.mime_type, WORKSPACE_DIRECTORY_MIME);
        assert_eq!(view.rel_path, "docs folder");
        assert!(view.text.is_none() && view.base64.is_none() && view.byte_size == 0);
        let wire = serde_json::to_value(&view).unwrap();
        assert_eq!(wire["isDirectory"], serde_json::Value::Bool(true));
        let file_view = daemon
            .read_workspace_file(&Principal::Desktop, &project, None, &file_path, None)
            .await
            .unwrap();
        assert!(
            serde_json::to_value(&file_view).unwrap().get("isDirectory").is_none(),
            "files keep the old wire shape"
        );

        let resolved = daemon
            .resolve_workspace_full_path(&Principal::Desktop, &project, None, &folder_path)
            .await
            .unwrap();
        assert_eq!(
            Path::new(&resolved).canonicalize().unwrap(),
            folder.canonicalize().unwrap()
        );

        let invalid = |result: CoreResult<()>| {
            matches!(
                result,
                Err(CoreError::Rejected {
                    code: RejectionCode::InvalidInput,
                    ..
                })
            )
        };
        assert!(invalid(
            daemon
                .open_workspace_path(&Principal::Desktop, &project, None, &folder_path, WorkspacePathMode::Editor)
                .await
        ));
        assert!(invalid(
            daemon
                .open_workspace_path(&Principal::Desktop, &project, None, &file_path, WorkspacePathMode::Terminal)
                .await
        ));
        assert!(invalid(
            daemon
                .open_workspace_path(&Principal::Desktop, &project, None, &script_path, WorkspacePathMode::Editor)
                .await
        ));
        assert!(invalid(
            daemon
                .open_workspace_path(&Principal::Desktop, &project, None, &folder_path, WorkspacePathMode::WorkspaceEditor)
                .await
        ));

        let _ = std::fs::remove_dir_all(&outside_dir);
    }

    #[tokio::test]
    async fn companion_snapshot_exposes_settled_turn_outcomes_without_assuming_success() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let seats = daemon.store().list_seats().await.unwrap();
        assert!(seats.len() >= 3, "starter campus should have at least 3 seats");
        let seat_ok = &seats[0].seat_id;
        let seat_fail = &seats[1].seat_id;
        let seat_cancel = &seats[2].seat_id;
        let now = Utc::now().to_rfc3339();
        let now_ms = Utc::now().timestamp_millis();

        sqlx::query(
            "INSERT INTO causal_roots (root_id, created_at, created_at_ms) VALUES ('root-test', ?, ?)",
        )
        .bind(&now)
        .bind(now_ms)
        .execute(daemon.store().pool())
        .await
        .unwrap();

        let insert_settled = |op_id: &str, seat_id: &str, turn_id: &str, state: &str| {
            sqlx::query(
                "INSERT INTO operations (
                    op_id, seat_id, principal_id, client_request_id, request_digest,
                    root_causal_id, kind, state, harness_turn_id, daemon_epoch, created_at,
                    created_at_ms, terminal_at, terminal_at_ms
                 ) VALUES (?, ?, 'desktop', ?, 'digest', 'root-test', 'user_prompt', ?, ?, 1, ?, ?, ?, ?)",
            )
            .bind(op_id)
            .bind(seat_id)
            .bind(format!("req-{op_id}"))
            .bind(state)
            .bind(turn_id)
            .bind(&now)
            .bind(now_ms)
            .bind(&now)
            .bind(now_ms)
        };

        insert_settled("op-ok", seat_ok, "turn-ok", "completed")
            .execute(daemon.store().pool())
            .await
            .unwrap();
        insert_settled("op-fail", seat_fail, "turn-fail", "failed")
            .execute(daemon.store().pool())
            .await
            .unwrap();
        insert_settled("op-cancel", seat_cancel, "turn-cancel", "interrupted")
            .execute(daemon.store().pool())
            .await
            .unwrap();

        let remote_principal = Principal::RemoteDevice {
            device_id: "dev-pocket".into(),
            scopes: vec!["companion:read".into()],
        };
        let snap = daemon
            .companion_snapshot_for_principal(&remote_principal)
            .await
            .unwrap();
        let find = |id: &str| snap.seats.iter().find(|s| s.seat.seat_id == id).unwrap();

        assert_eq!(find(seat_ok).last_turn_id.as_deref(), Some("turn-ok"));
        assert_eq!(
            find(seat_ok).last_turn_outcome,
            Some(acr_core::store::CompanionTurnOutcome::Completed)
        );
        assert_eq!(find(seat_fail).last_turn_id.as_deref(), Some("turn-fail"));
        assert_eq!(
            find(seat_fail).last_turn_outcome,
            Some(acr_core::store::CompanionTurnOutcome::Failed)
        );
        assert_eq!(
            find(seat_cancel).last_turn_id.as_deref(),
            Some("turn-cancel")
        );
        assert_eq!(
            find(seat_cancel).last_turn_outcome,
            Some(acr_core::store::CompanionTurnOutcome::Cancelled)
        );

        // Both snapshots carry the times the phone sorts its squad by.
        let at = serde_json::to_value(chrono::DateTime::from_timestamp_millis(now_ms)).unwrap();
        let summary = serde_json::to_value(find(seat_ok)).unwrap();
        assert_eq!([&summary["lastTurnAt"], &summary["lastPromptAt"]], [&at; 2]);
        let full = daemon.campus_snapshot().await.unwrap();
        let runtime = full.runtimes.iter().find(|r| r.seat_id == *seat_ok);
        let runtime = serde_json::to_value(runtime.unwrap()).unwrap();
        assert_eq!([&runtime["lastTurnAt"], &runtime["lastPromptAt"]], [&at; 2]);
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptPredictionCapability {
    pub harness: acr_core::domain::HarnessKind,
    pub default_enabled: bool,
    pub confirm_usage: bool,
    pub enabled: bool,
}
