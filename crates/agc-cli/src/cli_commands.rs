//! Local user CLI subcommands (`agc world`, `agc board`, `agc stats`, `agc daemon`).
//! Connects over authenticated `LocalUser` private IPC (`local-user.token`, P0-5, P2-4).

use std::net::SocketAddr;
use std::path::PathBuf;

use agc_core::error::{CoreError, RejectionCode};
use agc_daemon::companion::serve_dev_http;
use agc_daemon::ipc::LocalUserMessage;
use agc_daemon::ipc_transport::connect_local_user_client_verified;
use agc_daemon::{DaemonConfig, DaemonHandle};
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

    // Fail closed if `run/daemon.pid` is missing, unreadable, or invalid — NEVER transmit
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
                serde_json::from_value::<agc_core::error::CoreRejection>(payload.clone())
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
