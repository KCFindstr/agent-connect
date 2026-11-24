use agc_core::error::{CoreError, RejectionCode};
use agc_daemon::DaemonConfig;
use clap::Subcommand;

#[derive(Debug, Subcommand)]
pub enum WorldAction {
    /// Print configured local IPC endpoint and daemon paths.
    Status,
}

#[derive(Debug, Subcommand)]
pub enum BoardAction {
    /// Show recent [Guild] Whiteboard posts for a Project Pod (requires running daemon IPC).
    Read {
        #[arg(long)]
        project_id: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum StatsAction {
    /// Show derived model career coin balances and quota status (requires running daemon IPC).
    Summary,
}

pub async fn handle_world(action: WorldAction) -> Result<(), Box<dyn std::error::Error>> {
    let config = DaemonConfig::default();
    match action {
        WorldAction::Status => {
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "config": config.to_summary(),
                    "daemonConnected": false
                }))?
            );
        }
    }
    Ok(())
}

/// Fail explicitly when local user IPC transport is not connected rather than fabricating
/// empty legitimate results (P0-5, P2-4).
pub async fn handle_board(action: BoardAction) -> Result<(), Box<dyn std::error::Error>> {
    let config = DaemonConfig::default();
    match action {
        BoardAction::Read { project_id } => {
            let err = CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                format!(
                    "cannot read [Guild] board for project `{project_id}`: local IPC endpoint `{}` is not connected",
                    config.ipc_endpoint.display_path()
                ),
            );
            eprintln!("{}", serde_json::to_string_pretty(&err.to_wire_rejection())?);
            Err(Box::new(err))
        }
    }
}

pub async fn handle_stats(action: StatsAction) -> Result<(), Box<dyn std::error::Error>> {
    let config = DaemonConfig::default();
    match action {
        StatsAction::Summary => {
            let err = CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                format!(
                    "cannot read model career stats: local IPC endpoint `{}` is not connected",
                    config.ipc_endpoint.display_path()
                ),
            );
            eprintln!("{}", serde_json::to_string_pretty(&err.to_wire_rejection())?);
            Err(Box::new(err))
        }
    }
}
