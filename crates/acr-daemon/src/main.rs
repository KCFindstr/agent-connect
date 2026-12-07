use std::net::SocketAddr;
use std::path::PathBuf;

use acr_daemon::companion::serve_dev_http;
use acr_daemon::{DaemonConfig, DaemonHandle};
use clap::Parser;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(
    name = "acr-daemon",
    version,
    about = "Agent Connect! Re: Code Core Daemon"
)]
struct DaemonCli {
    /// Strictly opt-in loopback-only HTTP address for local Vite frontend dev (e.g. 127.0.0.1:41731).
    #[arg(long)]
    dev_http: Option<SocketAddr>,

    /// Optional built web frontend directory (`apps/web/dist`) to serve.
    #[arg(long)]
    web_dist: Option<PathBuf>,

    /// Optional asset pack directory (`assets/pack-default`) to serve at `/assets/pack-default`.
    #[arg(long)]
    assets_dir: Option<PathBuf>,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("acr_daemon=info".parse()?))
        .init();

    let cli = DaemonCli::parse();
    let mut config = DaemonConfig::default();
    config.dev_http_addr = cli.dev_http;
    config.static_web_dir = cli.web_dist;
    config.static_assets_dir = cli.assets_dir;

    let handle = DaemonHandle::bootstrap(config).await?;
    let ipc_task = handle.start_local_ipc_server()?;
    handle.track_background_task(ipc_task).await;
    if let Some(comp_task) = handle.start_companion_server().await? {
        handle.track_background_task(comp_task).await;
    }
    handle.start_dispatch_worker().await;

    if let Some(addr) = handle.config().dev_http_addr {
        let http_task = serve_dev_http(handle.clone(), addr).await?;
        handle.track_background_task(http_task).await;
        tracing::info!(%addr, "loopback dev HTTP server listening");
    }

    tracing::info!(
        daemon_epoch = handle.daemon_epoch(),
        ipc = %handle.config().ipc_endpoint.display_path(),
        "acr-daemon running; awaiting shutdown signal"
    );

    tokio::signal::ctrl_c().await?;
    tracing::info!("shutdown signal received; draining acr-daemon cleanly");
    handle.graceful_shutdown().await?;
    Ok(())
}
