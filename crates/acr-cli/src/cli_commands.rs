//! Local user CLI queries, diagnostics, layout transfer, and daemon startup.
//! Connects over authenticated `LocalUser` private IPC (`local-user.token`, P0-5, P2-4).

use std::io::{self, BufRead, IsTerminal, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use acr_core::artifact_fs::{read_regular_file_bounded, write_layout_export_atomic};
use acr_core::error::{CoreError, RejectionCode};
use acr_core::policy::COMPANION_DESKTOP_SCOPE;
use acr_core::settings::{CampusLayoutExport, MAX_LAYOUT_IMPORT_BYTES};
use acr_core::sqlite::{resolve_existing_canonical_db_path, SqliteStore};
use acr_daemon::auth::DefaultCompanionAuthService;
use acr_daemon::companion::{serve_companion_on, serve_dev_http};
use acr_daemon::companion_config::{
    configure_headless_companion, listener_config_path, load_listener_config, normalize_lan_arg,
    normalize_saved_origin, save_listener_config, CompanionCliOverrides, ListenerConfig,
};
use acr_daemon::ipc::{LocalUserMessage, LAYOUT_IMPORT_QUERY};
use acr_daemon::ipc_transport::connect_local_user_client_verified;
use acr_daemon::{DaemonConfig, DaemonHandle, SecretVaultKind};
use clap::Subcommand;
use serde_json::{Map, Value};
use uuid::Uuid;

#[derive(Debug, Subcommand)]
pub enum WorldAction {
    /// Query live campus summary from the running local daemon.
    Status,
}

#[derive(Debug, Subcommand)]
pub enum BoardAction {
    /// Read recent [Guild] Whiteboard posts for a Project Pod.
    Read {
        #[arg(long)]
        project_id: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum StatsAction {
    /// Show derived model career coin balances and quota status.
    Summary,
}

#[derive(Debug, Subcommand)]
pub enum DaemonAction {
    /// Run the embedded Rust Core Daemon in the foreground (supports headless Remote PC / Companion hosting).
    Run {
        #[arg(long)]
        data_dir: Option<PathBuf>,
        #[arg(long)]
        dev_http: Option<SocketAddr>,
        #[arg(long, num_args = 0..=1, default_missing_value = "")]
        companion_lan: Option<String>,
        #[arg(long)]
        companion_origin: Option<String>,
        #[arg(long)]
        companion_bind: Option<String>,
        #[arg(long)]
        companion_disable: bool,
        #[arg(long, hide = true)]
        cloudflare_aud: Option<String>,
        #[arg(long)]
        web_dist: Option<PathBuf>,
        #[arg(long)]
        assets_dir: Option<PathBuf>,
        #[arg(long)]
        vault_file: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum CompanionAction {
    /// Show active Companion / Remote PC listener status from the running daemon or saved config.
    Status {
        #[arg(long)]
        json: bool,
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// Save `companion-listener.json` for direct LAN HTTP, HTTPS reverse proxy, or disabled mode.
    Configure {
        /// Enable direct LAN HTTP mode (optionally specify `IP[:PORT]`, otherwise auto-detect LAN IP).
        #[arg(long, num_args = 0..=1, default_missing_value = "")]
        lan: Option<String>,
        /// Enable HTTPS mode behind a reverse proxy or Cloudflare Access (e.g. `https://host.ts.net`).
        #[arg(long)]
        origin: Option<String>,
        /// Disable the Companion / Remote PC listener.
        #[arg(long)]
        disable: bool,
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// Set or rotate the host Companion passphrase over authenticated local IPC (reads from TTY or stdin).
    SetPassphrase {
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// Generate a short-lived pairing URL for a Remote PC (`--desktop`) or Pocket Companion (`--pocket`).
    Pair {
        /// Grant full Remote PC desktop access (`companion:desktop`, excluding remote security admin).
        #[arg(long, conflicts_with = "pocket")]
        desktop: bool,
        /// Grant standard Pocket Companion access (`companion:read`, `companion:write`).
        #[arg(long, conflicts_with = "desktop")]
        pocket: bool,
        /// Pairing link lifetime in seconds (default: 300).
        #[arg(long, default_value_t = 300)]
        ttl: u64,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// List enrolled Companion / Remote PC devices.
    Devices {
        #[arg(long)]
        json: bool,
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// Revoke an enrolled Companion / Remote PC device and purge its active sessions immediately.
    Revoke {
        device_id: String,
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
}

#[derive(Debug, Subcommand)]
pub enum LayoutAction {
    /// Export a JSON snapshot of floor tiles and unbound decor.
    Export {
        #[arg(long)]
        out: Option<PathBuf>,
        #[arg(long)]
        db: Option<PathBuf>,
    },
    /// Atomically replace the campus floor tiles and unbound decor from JSON.
    Import {
        file: PathBuf,
        #[arg(long)]
        db: Option<PathBuf>,
    },
}

fn read_layout_import_file(path: &Path) -> Result<CampusLayoutExport, CoreError> {
    let bytes = read_regular_file_bounded(path, MAX_LAYOUT_IMPORT_BYTES)?;
    let layout: CampusLayoutExport = serde_json::from_slice(&bytes).map_err(|err| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("invalid layout JSON: {err}"),
        )
    })?;
    layout.validate()?;
    Ok(layout)
}

pub async fn handle_layout(action: LayoutAction) -> Result<(), Box<dyn std::error::Error>> {
    let config = DaemonConfig::default();
    match action {
        LayoutAction::Export { out, db } => {
            let raw_db = db.unwrap_or(config.database_path);
            let layout = SqliteStore::export_campus_layout_read_only(&raw_db).await?;
            let bytes = layout.to_bounded_json_bytes()?;
            if let Some(out) = out {
                write_layout_export_atomic(&out, &raw_db, &bytes)?;
            } else {
                print!("{}", String::from_utf8_lossy(&bytes));
            }
        }
        LayoutAction::Import { file, db } => {
            let layout = read_layout_import_file(&file)?;
            let raw_db = db.unwrap_or_else(|| config.database_path.clone());
            let undo_id = match SqliteStore::open_for_maintenance(&raw_db).await {
                Ok(store) => {
                    let result = store.import_campus_layout(&layout).await;
                    store.close().await;
                    result?.undo_id
                }
                Err(CoreError::Rejected {
                    code: RejectionCode::WriterLeaseHeld,
                    ..
                }) => {
                    let db = resolve_existing_canonical_db_path(&raw_db)?;
                    let args = Map::from_iter([
                        ("databasePath".to_owned(), serde_json::to_value(&db)?),
                        ("layout".to_owned(), serde_json::to_value(&layout)?),
                    ]);
                    let receipt = query_daemon_as_local_user(LAYOUT_IMPORT_QUERY, args).await?;
                    receipt
                        .get("undoId")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            CoreError::rejected(
                                RejectionCode::ServiceUnavailable,
                                "missing undo ID in daemon layout import response",
                            )
                        })?
                        .to_owned()
                }
                Err(err) => return Err(err.into()),
            };
            println!("Imported campus layout. Undo ID {undo_id}");
        }
    }
    Ok(())
}

pub async fn handle_doctor(
    json: bool,
    checkpoint: bool,
    data_dir: Option<PathBuf>,
    db: Option<PathBuf>,
) -> Result<(), Box<dyn std::error::Error>> {
    let config = DaemonConfig::default();
    let data_dir = data_dir.unwrap_or(config.data_dir);
    let database_path = db.unwrap_or_else(|| data_dir.join("guild.sqlite"));
    let report = acr_daemon::doctor::inspect(
        data_dir,
        database_path,
        checkpoint,
        acr_daemon::harness_health::probe_local_harnesses(),
    )
    .await;
    let failure = report.checkpoint_error.clone().or_else(|| {
        report
            .database_error
            .as_ref()
            .map(|err| format!("SQLite inspection failed: {err}"))
    });

    if json {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        println!(
            "Data directory {} (exists {}, readable {}, writable {})",
            report.data_dir.display(),
            report.data_dir_exists,
            report.data_dir_readable,
            report.data_dir_writable
        );
        println!(
            "Database {} (exists {}, readable {})",
            report.database_path.display(),
            report.database_exists,
            report.database_readable
        );
        if let Some(database) = report.database {
            println!("SQLite journal mode {}", database.journal_mode);
            println!("Quick check {}", database.quick_check.join(", "));
            println!(
                "File sizes in bytes (DB {}, WAL {}, SHM {})",
                database.db_file_bytes,
                show_optional(database.wal_file_bytes),
                show_optional(database.shm_file_bytes)
            );
            println!(
                "SQLite pages {} ({} bytes each), freelist pages {} ({} estimated free bytes)",
                database.page_count,
                database.page_size,
                database.freelist_count,
                database.estimated_free_bytes
            );
            println!(
                "Schema version {}, daemon epoch {}",
                show_optional(database.schema_version),
                show_optional(database.daemon_epoch)
            );
            for (table, count) in database.counts {
                println!("  {table} {}", show_optional(count));
            }
        }
        if let Some(checkpoint) = report.checkpoint {
            println!(
                "WAL checkpoint (busy {}, log frames {}, checkpointed frames {})",
                checkpoint.busy, checkpoint.log_frames, checkpoint.checkpointed_frames
            );
            println!(
                "WAL bytes before {}, after {}",
                show_optional(checkpoint.wal_bytes_before),
                show_optional(checkpoint.wal_bytes_after)
            );
        }
        if let Some(error) = report.checkpoint_error {
            println!("WAL checkpoint failed ({error})");
        }
        if let Some(error) = report.database_error {
            println!("SQLite inspection failed ({error})");
        }
        for harness in report.harnesses {
            let state = serde_json::to_value(harness.state)?;
            let auth = serde_json::to_value(harness.auth)?;
            println!(
                "{} {} (version {}, auth {}, reason {})",
                harness.display_name,
                state.as_str().unwrap_or("unknown"),
                harness.version.as_deref().unwrap_or("unknown"),
                auth.as_str().unwrap_or("unknown"),
                harness.reason_code.as_deref().unwrap_or("none")
            );
        }
        for (tool, found) in report.tools {
            println!(
                "{tool} {}",
                found.as_deref().map_or_else(
                    || "missing from PATH".to_owned(),
                    |path| path.display().to_string()
                )
            );
        }
    }
    if let Some(err) = failure {
        return Err(CoreError::Storage(err).into());
    }
    Ok(())
}

fn show_optional<T: std::fmt::Display>(value: Option<T>) -> String {
    value.map_or_else(|| "unavailable".to_owned(), |value| value.to_string())
}

pub async fn handle_world(action: WorldAction) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        WorldAction::Status => {
            let payload = query_daemon_as_local_user("world.status", Map::new()).await?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
    }
    Ok(())
}

pub async fn handle_board(action: BoardAction) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        BoardAction::Read { project_id } => {
            let mut args = Map::new();
            args.insert("projectId".to_string(), Value::String(project_id));
            let payload = query_daemon_as_local_user("board.read", args).await?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
    }
    Ok(())
}

pub async fn handle_stats(action: StatsAction) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        StatsAction::Summary => {
            let payload = query_daemon_as_local_user("stats.summary", Map::new()).await?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
    }
    Ok(())
}

pub async fn handle_daemon(action: DaemonAction) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        DaemonAction::Run {
            data_dir,
            dev_http,
            companion_lan,
            companion_origin,
            companion_bind,
            companion_disable,
            cloudflare_aud,
            web_dist,
            assets_dir,
            vault_file,
        } => {
            let mut config = match data_dir {
                Some(dir) => DaemonConfig::for_data_dir(dir),
                None => DaemonConfig::default(),
            };
            config.secret_vault = if vault_file {
                SecretVaultKind::File
            } else {
                SecretVaultKind::OsKeychainOrFile
            };
            config.dev_http_addr = dev_http;
            config.static_web_dir = web_dist;
            config.static_assets_dir = assets_dir;
            let overrides = CompanionCliOverrides {
                lan: companion_lan.map(|val| {
                    let trimmed = val.trim().to_owned();
                    if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed)
                    }
                }),
                origin: companion_origin,
                bind: companion_bind,
                disable: companion_disable,
                cloudflare_aud,
            };
            let reserved_listener = configure_headless_companion(&mut config, &overrides)?;
            let handle = DaemonHandle::bootstrap(config).await?;
            let ipc = handle.start_local_ipc_server()?;
            handle.track_background_task(ipc).await;
            if let Some(comp) = serve_companion_on(handle.clone(), reserved_listener).await? {
                handle.track_background_task(comp).await;
                eprintln!(
                    "Companion / Remote PC server listening on {} (origin: {})",
                    handle
                        .config()
                        .companion
                        .bind_address
                        .as_deref()
                        .unwrap_or("unknown"),
                    handle
                        .config()
                        .companion
                        .allowed_origin
                        .as_deref()
                        .unwrap_or("none"),
                );
            }
            handle.start_dispatch_worker().await;
            if let Some(addr) = handle.config().dev_http_addr {
                let http = serve_dev_http(handle.clone(), addr).await?;
                handle.track_background_task(http).await;
            }
            #[cfg(unix)]
            {
                use tokio::signal::unix::{signal, SignalKind};
                let mut term = signal(SignalKind::terminate())?;
                tokio::select! {
                    res = tokio::signal::ctrl_c() => { res?; }
                    _ = term.recv() => {}
                }
            }
            #[cfg(not(unix))]
            {
                tokio::signal::ctrl_c().await?;
            }
            handle.graceful_shutdown().await?;
        }
    }
    Ok(())
}

fn daemon_config_for(data_dir: Option<PathBuf>) -> DaemonConfig {
    match data_dir {
        Some(dir) => DaemonConfig::for_data_dir(dir),
        None => DaemonConfig::default(),
    }
}

pub async fn handle_companion(action: CompanionAction) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        CompanionAction::Status { json, data_dir } => {
            let config = daemon_config_for(data_dir.clone());
            match query_daemon_as_local_user_with_config(&config, "companion.status", Map::new())
                .await
            {
                Ok(payload) => {
                    if json {
                        println!("{}", serde_json::to_string_pretty(&payload)?);
                    } else {
                        let enabled = payload
                            .get("enabled")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let origin = payload
                            .get("allowedOrigin")
                            .and_then(Value::as_str)
                            .unwrap_or("disabled");
                        let bind = payload
                            .get("bindAddress")
                            .and_then(Value::as_str)
                            .unwrap_or("none");
                        let passphrase = payload
                            .get("passphraseConfigured")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let active = payload
                            .get("activeDevices")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        println!("Daemon: running");
                        println!("Companion enabled: {enabled}");
                        println!("Origin: {origin}");
                        println!("Bind address: {bind}");
                        println!("Passphrase configured: {passphrase}");
                        println!("Active devices: {active}");
                    }
                }
                Err(_) => {
                    let saved = load_listener_config(&listener_config_path(&config.data_dir))?;
                    if json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&serde_json::json!({
                                "daemonRunning": false,
                                "savedConfig": saved,
                            }))?
                        );
                    } else {
                        println!("Daemon: not running");
                        println!("Saved enabled: {}", saved.enabled);
                        println!(
                            "Saved origin: {}",
                            saved.origin.as_deref().unwrap_or("auto-detect LAN")
                        );
                    }
                }
            }
        }
        CompanionAction::Configure {
            lan,
            origin,
            disable,
            data_dir,
        } => {
            let modes = usize::from(lan.is_some())
                + usize::from(origin.is_some())
                + usize::from(disable);
            if modes != 1 {
                return Err(Box::new(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "specify exactly one of --lan, --origin, or --disable",
                )));
            }
            let config = daemon_config_for(data_dir);
            let path = listener_config_path(&config.data_dir);
            let next = if disable {
                let prev = load_listener_config(&path).unwrap_or_default();
                ListenerConfig {
                    enabled: false,
                    origin: prev.origin,
                    ..ListenerConfig::default()
                }
            } else if let Some(raw_origin) = origin {
                let normalized = normalize_saved_origin(&raw_origin)?;
                ListenerConfig {
                    enabled: true,
                    origin: Some(normalized),
                    ..ListenerConfig::default()
                }
            } else {
                let raw_lan = lan.unwrap_or_default();
                let normalized = if raw_lan.trim().is_empty() {
                    None
                } else {
                    Some(normalize_lan_arg(&raw_lan)?)
                };
                ListenerConfig {
                    enabled: true,
                    origin: normalized,
                    ..ListenerConfig::default()
                }
            };
            save_listener_config(&path, &next)?;
            println!("Saved Companion listener configuration to {}", path.display());
            println!("Enabled: {}", next.enabled);
            println!(
                "Origin: {}",
                next.origin.as_deref().unwrap_or("auto-detect LAN")
            );
            println!("Restart the daemon for listener changes to take effect.");
        }
        CompanionAction::SetPassphrase { data_dir } => {
            let config = daemon_config_for(data_dir);
            let passphrase = read_passphrase_from_stdin()?;
            let mut args = Map::new();
            args.insert("passphrase".to_owned(), Value::String(passphrase));
            query_daemon_as_local_user_with_config(&config, "companion.set_passphrase", args)
                .await?;
            println!("Companion passphrase configured.");
        }
        CompanionAction::Pair {
            desktop,
            pocket,
            ttl,
            json,
            data_dir,
        } => {
            let config = daemon_config_for(data_dir);
            let use_desktop = desktop || !pocket;
            let scopes: Vec<Value> = if use_desktop {
                vec![Value::String(COMPANION_DESKTOP_SCOPE.to_owned())]
            } else {
                vec![
                    Value::String("companion:read".to_owned()),
                    Value::String("companion:write".to_owned()),
                ]
            };
            let mut args = Map::new();
            args.insert("scopes".to_owned(), Value::Array(scopes));
            args.insert("ttlSecs".to_owned(), Value::Number(ttl.into()));
            let payload =
                query_daemon_as_local_user_with_config(&config, "companion.pair", args).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&payload)?);
            } else {
                let url = payload
                    .get("pairingUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let tier = if use_desktop {
                    "Remote PC (full desktop, local security admin disabled)"
                } else {
                    "Pocket Companion (read/write)"
                };
                println!("Access tier: {tier}");
                println!("Pairing URL: {url}");
                println!("Expires in: {ttl}s");
            }
        }
        CompanionAction::Devices { json, data_dir } => {
            let config = daemon_config_for(data_dir);
            let payload =
                query_daemon_as_local_user_with_config(&config, "companion.devices", Map::new())
                    .await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&payload)?);
            } else if let Some(devices) = payload.get("devices").and_then(Value::as_array) {
                if devices.is_empty() {
                    println!("No enrolled Companion devices.");
                } else {
                    for dev in devices {
                        let id = dev.get("deviceId").and_then(Value::as_str).unwrap_or("?");
                        let label = dev.get("label").and_then(Value::as_str).unwrap_or("?");
                        let revoked = dev
                            .get("revokedAt")
                            .and_then(Value::as_str)
                            .map(|ts| format!("revoked {ts}"))
                            .unwrap_or_else(|| "active".to_owned());
                        let scopes = dev
                            .get("scopes")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .collect::<Vec<_>>()
                                    .join(",")
                            })
                            .unwrap_or_default();
                        println!("{id}\t{label}\t[{scopes}]\t{revoked}");
                    }
                }
            }
        }
        CompanionAction::Revoke {
            device_id,
            data_dir,
        } => {
            let config = daemon_config_for(data_dir);
            let mut args = Map::new();
            args.insert("deviceId".to_owned(), Value::String(device_id.clone()));
            query_daemon_as_local_user_with_config(&config, "companion.revoke", args).await?;
            println!("Revoked device {device_id} and purged its active sessions.");
        }
    }
    Ok(())
}

fn companion_passphrase_prompt() -> String {
    format!(
        "Enter Companion passphrase (min {} chars, letters and numbers): ",
        DefaultCompanionAuthService::MIN_COMPANION_PASSPHRASE_LEN
    )
}

fn read_passphrase_from_reader(
    reader: &mut impl BufRead,
    is_tty: bool,
    prompt_out: &mut impl Write,
) -> Result<String, CoreError> {
    if is_tty {
        let _ = write!(prompt_out, "{}", companion_passphrase_prompt());
        let _ = prompt_out.flush();
    }
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .map_err(|e| CoreError::Storage(format!("failed reading passphrase from stdin: {e}")))?;
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]).to_owned();
    if trimmed.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "passphrase must not be empty",
        ));
    }
    DefaultCompanionAuthService::validate_passphrase_strength(&trimmed)?;
    Ok(trimmed)
}

fn read_passphrase_from_stdin() -> Result<String, CoreError> {
    let stdin = io::stdin();
    let is_tty = stdin.is_terminal();
    let _echo_guard = if is_tty {
        Some(disable_tty_echo())
    } else {
        None
    };
    let mut lock = stdin.lock();
    let mut stderr = io::stderr();
    let result = read_passphrase_from_reader(&mut lock, is_tty, &mut stderr);
    if is_tty {
        let _ = writeln!(stderr);
    }
    result
}

struct TtyEchoGuard {
    #[cfg(unix)]
    original: Option<libc::termios>,
    #[cfg(windows)]
    handle: Option<windows_sys::Win32::Foundation::HANDLE>,
    #[cfg(windows)]
    original_mode: u32,
}

impl Drop for TtyEchoGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(orig) = self.original.take() {
            unsafe {
                libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &orig);
            }
        }
        #[cfg(windows)]
        if let Some(h) = self.handle.take() {
            unsafe {
                windows_sys::Win32::System::Console::SetConsoleMode(h, self.original_mode);
            }
        }
    }
}

fn disable_tty_echo() -> TtyEchoGuard {
    #[cfg(unix)]
    {
        let mut term: libc::termios = unsafe { std::mem::zeroed() };
        if unsafe { libc::tcgetattr(libc::STDIN_FILENO, &mut term) } == 0 {
            let orig = term;
            term.c_lflag &= !libc::ECHO;
            if unsafe { libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &term) } == 0 {
                return TtyEchoGuard {
                    original: Some(orig),
                };
            }
        }
        TtyEchoGuard { original: None }
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
        use windows_sys::Win32::System::Console::{
            GetConsoleMode, GetStdHandle, SetConsoleMode, ENABLE_ECHO_INPUT, STD_INPUT_HANDLE,
        };
        let handle = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
        if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
            let mut mode: u32 = 0;
            if unsafe { GetConsoleMode(handle, &mut mode) } != 0 {
                if unsafe { SetConsoleMode(handle, mode & !ENABLE_ECHO_INPUT) } != 0 {
                    return TtyEchoGuard {
                        handle: Some(handle),
                        original_mode: mode,
                    };
                }
            }
        }
        TtyEchoGuard {
            handle: None,
            original_mode: 0,
        }
    }
}

async fn query_daemon_as_local_user(
    command: &str,
    args: Map<String, Value>,
) -> Result<Value, Box<dyn std::error::Error>> {
    let config = DaemonConfig::default();
    query_daemon_as_local_user_with_config(&config, command, args).await
}

async fn query_daemon_as_local_user_with_config(
    config: &DaemonConfig,
    command: &str,
    args: Map<String, Value>,
) -> Result<Value, Box<dyn std::error::Error>> {
    let token_path = config.data_dir.join("run").join("local-user.token");
    let token = std::fs::read_to_string(&token_path).map_err(|_| {
        CoreError::rejected(
            RejectionCode::ServiceUnavailable,
            format!(
                "daemon is not running or local-user token missing at `{}`",
                token_path.display()
            ),
        )
    })?;

    // Fail closed if `run/daemon.pid` is missing, unreadable, or invalid - NEVER transmit
    // local-user credentials without a verified expected daemon server PID (P0-08).
    let pid_path = config.data_dir.join("run").join("daemon.pid");
    let expected_pid = std::fs::read_to_string(&pid_path)
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|&p| p > 0)
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                format!(
                    "daemon PID file missing or invalid at `{}`; refusing unverified local IPC connection",
                    pid_path.display()
                ),
            )
        })?;
    let (mut client, _peer) =
        connect_local_user_client_verified(&config.ipc_endpoint, token.trim(), expected_pid)
            .await?;
    let expected_req_id = Uuid::new_v4().to_string();
    let req = LocalUserMessage::CliQuery {
        request_id: expected_req_id.clone(),
        command: command.to_string(),
        args,
    };
    client
        .write_json_timeout(&req, std::time::Duration::from_secs(30))
        .await?;
    let line = client
        .read_line_timeout(std::time::Duration::from_secs(30))
        .await?;
    let reply: LocalUserMessage = serde_json::from_str(&line)?;
    match reply {
        LocalUserMessage::CliResponse {
            request_id,
            ok: true,
            payload,
        } if request_id == expected_req_id => Ok(payload),
        LocalUserMessage::CliResponse {
            request_id,
            ok: false,
            payload,
        } if request_id == expected_req_id => {
            if let Ok(rej) =
                serde_json::from_value::<acr_core::error::CoreRejection>(payload.clone())
            {
                return Err(Box::new(CoreError::rejected(rej.code, rej.message)));
            }
            Err(Box::new(CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                payload.to_string(),
            )))
        }
        _ => Err(Box::new(CoreError::rejected(
            RejectionCode::ServiceUnavailable,
            "unexpected or mismatched IPC response frame",
        ))),
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    #[test]
    fn passphrase_prompt_matches_strength_policy() {
        let prompt = companion_passphrase_prompt();
        assert_eq!(
            prompt,
            "Enter Companion passphrase (min 8 chars, letters and numbers): "
        );
    }

    #[test]
    fn read_passphrase_from_reader_prompts_tty_and_enforces_strength() {
        let mut out = Vec::new();
        let mut cursor = Cursor::new("guild2026\r\n");
        let parsed = read_passphrase_from_reader(&mut cursor, true, &mut out).unwrap();
        assert_eq!(parsed, "guild2026");
        assert_eq!(
            String::from_utf8(out).unwrap(),
            companion_passphrase_prompt()
        );

        let mut non_tty_out = Vec::new();
        let mut non_tty_cursor = Cursor::new("guild2026\n");
        let parsed =
            read_passphrase_from_reader(&mut non_tty_cursor, false, &mut non_tty_out).unwrap();
        assert_eq!(parsed, "guild2026");
        assert!(non_tty_out.is_empty());

        let mut empty_cursor = Cursor::new("\n");
        let empty_err =
            read_passphrase_from_reader(&mut empty_cursor, false, &mut Vec::new()).unwrap_err();
        assert_eq!(
            empty_err.to_wire_rejection().code,
            RejectionCode::InvalidInput
        );

        for weak in ["123456", "abc1234", "12345678", "abcdefgh"] {
            let mut weak_cursor = Cursor::new(format!("{weak}\n"));
            let err =
                read_passphrase_from_reader(&mut weak_cursor, false, &mut Vec::new()).unwrap_err();
            assert_eq!(err.to_wire_rejection().code, RejectionCode::InvalidInput);
        }
    }
}
