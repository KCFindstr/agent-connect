use std::net::SocketAddr;
use std::path::PathBuf;

use acr_daemon::companion::{serve_companion_on, serve_dev_http};
use acr_daemon::companion_config::{configure_headless_companion, CompanionCliOverrides};
use acr_daemon::{DaemonConfig, DaemonHandle, SecretVaultKind};
use clap::Parser;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(
    name = "acr-daemon",
    version,
    about = "Agent Connect! Re: Code Core Daemon (supports headless Remote PC & Companion hosting)"
)]
struct DaemonCli {
    /// Override the daemon data directory (default: `~/.agent-connect` or `$ACR_DATA_DIR`).
    #[arg(long)]
    data_dir: Option<PathBuf>,

    /// Strictly opt-in loopback-only HTTP address for local Vite frontend dev (e.g. 127.0.0.1:41731).
    #[arg(long)]
    dev_http: Option<SocketAddr>,

    /// Enable direct LAN HTTP Companion/Remote PC listener. Optionally pass `IP[:PORT]` (default: auto-detect LAN IP).
    #[arg(long, num_args = 0..=1, default_missing_value = "")]
    companion_lan: Option<String>,

    /// Enable Companion/Remote PC behind an HTTPS reverse proxy or Cloudflare Access (e.g. `https://host.ts.net`).
    #[arg(long)]
    companion_origin: Option<String>,

    /// Override the Companion TCP bind address (e.g. `127.0.0.1:41732` behind a reverse proxy).
    #[arg(long)]
    companion_bind: Option<String>,

    /// Disable the Companion/Remote PC listener even if `companion-listener.json` has it enabled.
    #[arg(long)]
    companion_disable: bool,

    /// Hidden legacy Cloudflare Access AUD flag (not enabled in v0.1.0).
    #[arg(long, hide = true)]
    cloudflare_aud: Option<String>,

    /// Optional built web frontend directory (`apps/web/dist`) to serve.
    #[arg(long)]
    web_dist: Option<PathBuf>,

    /// Optional asset packs root directory (`assets/`, containing `pack-fantasy/`, `pack-modern/`, `pack-cyberpunk/`).
    #[arg(long)]
    assets_dir: Option<PathBuf>,

    /// Store Companion/BYOK secrets in owner-only `<data_dir>/vault.json` instead of OS Keychain.
    #[arg(long)]
    vault_file: bool,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("acr_daemon=info".parse()?))
        .init();

    let cli = DaemonCli::parse();
    let mut config = match cli.data_dir {
        Some(dir) => DaemonConfig::for_data_dir(dir),
        None => DaemonConfig::default(),
    };
    config.secret_vault = if cli.vault_file {
        SecretVaultKind::File
    } else {
        SecretVaultKind::OsKeychainOrFile
    };
    config.dev_http_addr = cli.dev_http;
    config.static_web_dir = cli.web_dist;
    config.static_assets_dir = cli.assets_dir;

    let overrides = CompanionCliOverrides {
        lan: cli.companion_lan.map(|val| {
            let trimmed = val.trim().to_owned();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        }),
        origin: cli.companion_origin,
        bind: cli.companion_bind,
        disable: cli.companion_disable,
        cloudflare_aud: cli.cloudflare_aud,
    };
    let reserved_listener = configure_headless_companion(&mut config, &overrides)?;

    let handle = match DaemonHandle::bootstrap(config).await {
        Ok(handle) => handle,
        Err(acr_core::error::CoreError::NewerDatabase(message)) => {
            eprintln!("{message}");
            std::process::exit(1);
        }
        Err(err) => return Err(err.into()),
    };
    let ipc_task = handle.start_local_ipc_server()?;
    handle.track_background_task(ipc_task).await;
    if let Some(comp_task) = serve_companion_on(handle.clone(), reserved_listener).await? {
        handle.track_background_task(comp_task).await;
        tracing::info!(
            origin = ?handle.config().companion.allowed_origin,
            bind = ?handle.config().companion.bind_address,
            web_dir = ?handle.config().static_web_dir,
            "Companion / Remote PC server listening"
        );
    }
    handle.start_dispatch_worker().await;

    if let Some(addr) = handle.config().dev_http_addr {
        let http_task = serve_dev_http(handle.clone(), addr).await?;
        handle.track_background_task(http_task).await;
        tracing::info!(%addr, "loopback dev HTTP server listening");
    }

    tracing::info!(
        daemon_epoch = handle.daemon_epoch(),
        data_dir = %handle.config().data_dir.display(),
        ipc = %handle.config().ipc_endpoint.display_path(),
        "acr-daemon running; awaiting shutdown signal"
    );

    wait_for_shutdown_signal().await?;
    tracing::info!("shutdown signal received; draining acr-daemon cleanly");
    handle.graceful_shutdown().await?;
    Ok(())
}

async fn wait_for_shutdown_signal() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate())?;
        tokio::select! {
            res = tokio::signal::ctrl_c() => res,
            _ = term.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await
    }
}
