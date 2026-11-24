use agc_daemon::DaemonConfig;
use clap::Subcommand;

#[derive(Debug, Subcommand)]
pub enum WorldAction {
    /// Print configured local IPC endpoint and daemon paths.
    Status,
}

#[derive(Debug, Subcommand)]
pub enum BoardAction {
    /// Show recent [Guild] Whiteboard posts for a Project Pod.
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

pub async fn handle_world(action: WorldAction) -> Result<(), Box<dyn std::error::Error>> {
    let config = DaemonConfig::default();
    match action {
        WorldAction::Status => {
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "dataDir": config.data_dir,
                    "databasePath": config.database_path,
                    "ipcEndpoint": config.ipc_endpoint.display_path(),
                }))?
            );
        }
    }
    Ok(())
}

pub async fn handle_board(action: BoardAction) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        BoardAction::Read { project_id } => {
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "projectId": project_id,
                    "channel": "guild",
                    "posts": []
                }))?
            );
        }
    }
    Ok(())
}

pub async fn handle_stats(action: StatsAction) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        StatsAction::Summary => {
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "modelCareers": [],
                    "accountQuotas": []
                }))?
            );
        }
    }
    Ok(())
}
