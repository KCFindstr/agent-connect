use std::path::PathBuf;

use agc_core::causal::DebouncePolicy;
use agc_core::policy::CompanionAuthConfig;
use serde::{Deserialize, Serialize};

/// Private local IPC transport endpoint (zero loopback TCP for core MCP, §6.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum IpcEndpoint {
    /// Windows Named Pipe created with explicit current-user-SID DACL &
    /// `FILE_FLAG_FIRST_PIPE_INSTANCE | PIPE_REJECT_REMOTE_CLIENTS`.
    WindowsNamedPipe { pipe_name: String },
    /// Unix Domain Socket inside an owner-only `0700` directory (`0600` socket).
    UnixDomainSocket { socket_path: PathBuf },
}

impl IpcEndpoint {
    pub fn default_for_platform(data_dir: &std::path::Path) -> Self {
        #[cfg(windows)]
        {
            let _ = data_dir;
            Self::WindowsNamedPipe {
                pipe_name: r"\\.\pipe\agent-connect-daemon-v1".to_string(),
            }
        }
        #[cfg(not(windows))]
        {
            Self::UnixDomainSocket {
                socket_path: data_dir.join("run").join("daemon.sock"),
            }
        }
    }

    pub fn display_path(&self) -> String {
        match self {
            Self::WindowsNamedPipe { pipe_name } => pipe_name.clone(),
            Self::UnixDomainSocket { socket_path } => socket_path.display().to_string(),
        }
    }
}

/// Top-level runtime configuration for the Rust Core Daemon.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonConfig {
    /// Base application directory (`~/.agent-connect/`).
    pub data_dir: PathBuf,
    /// Path to single authoritative SQLite WAL database.
    pub database_path: PathBuf,
    /// Out-of-repo managed worktrees root (`~/.agent-connect/worktrees/`).
    pub worktrees_dir: PathBuf,
    /// Private local IPC endpoint for `agc mcp serve` and `agc` CLI.
    pub ipc_endpoint: IpcEndpoint,
    /// Wake coalescing policy for cross-seat `@mentions`.
    pub debounce: DebouncePolicy,
    /// Dedicated Remote Companion server configuration (disabled by default).
    pub companion: CompanionAuthConfig,
}

impl Default for DaemonConfig {
    fn default() -> Self {
        let data_dir = default_data_dir();
        let database_path = data_dir.join("guild.sqlite");
        let worktrees_dir = data_dir.join("worktrees");
        let ipc_endpoint = IpcEndpoint::default_for_platform(&data_dir);
        Self {
            data_dir,
            database_path,
            worktrees_dir,
            ipc_endpoint,
            debounce: DebouncePolicy::default(),
            companion: CompanionAuthConfig::default(),
        }
    }
}

fn default_data_dir() -> PathBuf {
    if let Ok(profile) = std::env::var("USERPROFILE") {
        return PathBuf::from(profile).join(".agent-connect");
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home).join(".agent-connect");
    }
    PathBuf::from(".agent-connect")
}
