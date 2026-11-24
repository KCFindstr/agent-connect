use agc_daemon::{DaemonConfig, DaemonHandle};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("agc_daemon=info".parse()?))
        .init();

    let config = DaemonConfig::default();
    let handle = DaemonHandle::bootstrap(config).await?;
    tracing::info!(
        daemon_epoch = handle.daemon_epoch(),
        ipc = %handle.config().ipc_endpoint.display_path(),
        "agc-daemon running; awaiting shutdown signal"
    );

    tokio::signal::ctrl_c().await?;
    tracing::info!("shutdown signal received; draining agc-daemon cleanly");
    handle.graceful_shutdown().await?;
    Ok(())
}
