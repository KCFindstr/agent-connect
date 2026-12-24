mod cli_commands;
mod mcp_shim;

use clap::{Parser, Subcommand};

#[derive(Debug, Parser)]
#[command(
    name = "acr",
    version,
    about = "Agent Connect! Re: Code - Stdio MCP Shim & Guild CLI"
)]
struct Cli {
    #[command(subcommand)]
    command: TopCommand,
}

#[derive(Debug, Subcommand)]
enum TopCommand {
    /// Inspect local data, database health, and CLI availability.
    Doctor {
        #[arg(long)]
        json: bool,
        /// Checkpoint and truncate the SQLite WAL with the daemon stopped.
        #[arg(long)]
        checkpoint: bool,
        #[arg(long)]
        data_dir: Option<std::path::PathBuf>,
        #[arg(long)]
        db: Option<std::path::PathBuf>,
    },
    /// Export or import campus floor tiles and unbound decor.
    Layout {
        #[command(subcommand)]
        action: cli_commands::LayoutAction,
    },
    /// Model Context Protocol stdio bridge to the local Rust daemon.
    Mcp {
        #[command(subcommand)]
        action: McpAction,
    },
    /// Inspect campus topology and seats (user/hooks CLI).
    World {
        #[command(subcommand)]
        action: cli_commands::WorldAction,
    },
    /// Inspect or post to a Project Pod Guild Whiteboard (user/hooks CLI).
    Board {
        #[command(subcommand)]
        action: cli_commands::BoardAction,
    },
    /// Display the Guild coin balance & ledger summaries (user/hooks CLI).
    Stats {
        #[command(subcommand)]
        action: cli_commands::StatsAction,
    },
    /// Run the Agent Connect core daemon in the foreground.
    Daemon {
        #[command(subcommand)]
        action: cli_commands::DaemonAction,
    },
    /// Configure and pair Remote PC / Companion access over local host IPC.
    Companion {
        #[command(subcommand)]
        action: cli_commands::CompanionAction,
    },
}

#[derive(Debug, Subcommand)]
enum McpAction {
    /// Run the uniform stdio MCP server shim over private local IPC.
    Serve {
        /// Optional expected seat ID verified against the daemon's authenticated MCP session (P0-08).
        #[arg(long)]
        seat_id: Option<String>,
    },
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Capture and scrub the single-use MCP bootstrap nonce BEFORE spawning Tokio's multi-threaded
    // runtime so `remove_var` executes strictly single-threaded (avoids Unix env mutation UB).
    let mcp_bootstrap_nonce = std::env::var("ACR_MCP_BOOTSTRAP_NONCE").ok();
    if mcp_bootstrap_nonce.is_some() {
        std::env::remove_var("ACR_MCP_BOOTSTRAP_NONCE");
    }

    let cli = Cli::parse();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let result: Result<(), Box<dyn std::error::Error>> = rt.block_on(async move {
        match cli.command {
            TopCommand::Doctor {
                json,
                checkpoint,
                data_dir,
                db,
            } => cli_commands::handle_doctor(json, checkpoint, data_dir, db).await?,
            TopCommand::Layout { action } => cli_commands::handle_layout(action).await?,
            TopCommand::Mcp {
                action: McpAction::Serve { seat_id },
            } => mcp_shim::run_stdio_mcp_shim(seat_id, mcp_bootstrap_nonce).await?,
            TopCommand::World { action } => cli_commands::handle_world(action).await?,
            TopCommand::Board { action } => cli_commands::handle_board(action).await?,
            TopCommand::Stats { action } => cli_commands::handle_stats(action).await?,
            TopCommand::Daemon { action } => cli_commands::handle_daemon(action).await?,
            TopCommand::Companion { action } => cli_commands::handle_companion(action).await?,
        }
        Ok(())
    });
    if let Err(err) = &result {
        if let Some(acr_core::error::CoreError::NewerDatabase(message)) = err.downcast_ref() {
            eprintln!("{message}");
            std::process::exit(1);
        }
    }
    result
}
