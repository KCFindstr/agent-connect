//! Local user CLI queries, diagnostics, layout transfer, and daemon startup.
//! Connects over authenticated `LocalUser` private IPC (`local-user.token`, P0-5, P2-4).

use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use acr_core::artifact_fs::{read_regular_file_bounded, write_layout_export_atomic_safe};
use acr_core::error::{CoreError, RejectionCode};
use acr_core::settings::{CampusLayoutExport, MAX_LAYOUT_IMPORT_BYTES};
use acr_core::sqlite::{resolve_existing_canonical_db_path, SqliteStore};
use acr_daemon::companion::serve_dev_http;
use acr_daemon::ipc::{LocalUserMessage, LAYOUT_IMPORT_QUERY};
use acr_daemon::ipc_transport::connect_local_user_client_verified;
use acr_daemon::{DaemonConfig, DaemonHandle};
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
    /// Run the embedded Rust Core Daemon in the foreground.
    Run {
        #[arg(long)]
        dev_http: Option<SocketAddr>,
        #[arg(long)]
        web_dist: Option<PathBuf>,
        #[arg(long)]
        assets_dir: Option<PathBuf>,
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
            // Pin source DB + parent directory across SQLite open & export and bind protected
            // identities to the exact SQLite DB file opened (zero swap window between capture & open).
            let (layout, protected) =
                SqliteStore::export_campus_layout_read_only_with_protected(&raw_db).await?;
            let bytes = layout.to_bounded_json_bytes()?;
            if let Some(out) = out {
                write_layout_export_atomic_safe(&out, &protected, &bytes)?;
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
            dev_http,
            web_dist,
            assets_dir,
        } => {
            let mut config = DaemonConfig::default();
            config.dev_http_addr = dev_http;
            config.static_web_dir = web_dist;
            config.static_assets_dir = assets_dir;
            let handle = DaemonHandle::bootstrap(config).await?;
            let ipc = handle.start_local_ipc_server()?;
            handle.track_background_task(ipc).await;
            handle.start_dispatch_worker().await;
            if let Some(addr) = handle.config().dev_http_addr {
                let http = serve_dev_http(handle.clone(), addr).await?;
                handle.track_background_task(http).await;
            }
            tokio::signal::ctrl_c().await?;
            handle.graceful_shutdown().await?;
        }
    }
    Ok(())
}

async fn query_daemon_as_local_user(
    command: &str,
    args: Map<String, Value>,
) -> Result<Value, Box<dyn std::error::Error>> {
    let config = DaemonConfig::default();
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
