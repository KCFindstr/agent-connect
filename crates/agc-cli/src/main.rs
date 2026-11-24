mod cli_commands;
mod mcp_shim;

use clap::{Parser, Subcommand};

#[derive(Debug, Parser)]
#[command(
    name = "agc",
    version,
    about = "Agent Connect: Re:Code — Stdio MCP Shim & Guild CLI"
)]
struct Cli {
    #[command(subcommand)]
    command: TopCommand,
}

#[derive(Debug, Subcommand)]
enum TopCommand {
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
    /// Display model career & ledger summaries (user/hooks CLI).
    Stats {
        #[command(subcommand)]
        action: cli_commands::StatsAction,
    },
}

#[derive(Debug, Subcommand)]
enum McpAction {
    /// Run the uniform stdio MCP server shim over private local IPC.
    Serve,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    match cli.command {
        TopCommand::Mcp {
            action: McpAction::Serve,
        } => mcp_shim::run_stdio_mcp_shim().await?,
        TopCommand::World { action } => cli_commands::handle_world(action).await?,
        TopCommand::Board { action } => cli_commands::handle_board(action).await?,
        TopCommand::Stats { action } => cli_commands::handle_stats(action).await?,
    }
    Ok(())
}
