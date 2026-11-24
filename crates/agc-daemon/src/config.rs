use std::path::{Path, PathBuf};

use agc_core::causal::DebouncePolicy;
use agc_core::error::{CoreError, CoreResult, RejectionCode};
use agc_core::policy::CompanionAuthConfig;
use serde::{Deserialize, Serialize};

/// Private local IPC transport endpoint (zero loopback TCP for core MCP, §6.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum IpcEndpoint {
    /// Windows Named Pipe created with explicit current-user-SID DACL &
    /// `FILE_FLAG_FIRST_PIPE_INSTANCE | PIPE_REJECT_REMOTE_CLIENTS`.
    WindowsNamedPipe { pipe_name: String },
    /// Unix Domain Socket inside an owner-only `0700` directory (`0600` socket).
    UnixDomainSocket { socket_path: PathBuf },
}

impl IpcEndpoint {
    pub fn default_for_platform(data_dir: &Path) -> Self {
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
    /// Absolute base application directory (`~/.agent-connect/`).
    pub data_dir: PathBuf,
    /// Absolute path to single authoritative SQLite WAL database (or `:memory:` in tests).
    pub database_path: PathBuf,
    /// In-memory SQLite mode strictly for automated M0 tests.
    pub in_memory_db: bool,
    /// Absolute out-of-repo managed worktrees root (`~/.agent-connect/worktrees/`).
    pub worktrees_dir: PathBuf,
    /// Private local IPC endpoint for `agc mcp serve` and `agc` CLI.
    pub ipc_endpoint: IpcEndpoint,
    /// Wake coalescing policy for cross-seat `@mentions`.
    pub debounce: DebouncePolicy,
    /// Dedicated Remote Companion server configuration (disabled by default).
    pub companion: CompanionAuthConfig,
}

/// Explicit public projection of daemon config sent to Desktop UI (P2-2).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonConfigSummary {
    pub data_dir: String,
    pub database_path: String,
    pub worktrees_dir: String,
    pub ipc_endpoint: String,
    pub debounce: DebouncePolicy,
    pub companion: CompanionAuthConfig,
}

impl DaemonConfig {
    /// Validates that managed directories are absolute paths (never relative `.agent-connect`, P1-9).
    pub fn validate(&self) -> CoreResult<()> {
        if !self.data_dir.is_absolute() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "daemon data_dir must be an absolute path",
            ));
        }
        if !self.worktrees_dir.is_absolute() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "daemon worktrees_dir must be an absolute path",
            ));
        }
        if !self.in_memory_db && !self.database_path.is_absolute() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "daemon database_path must be an absolute path",
            ));
        }
        Ok(())
    }

    pub fn to_summary(&self) -> DaemonConfigSummary {
        DaemonConfigSummary {
            data_dir: self.data_dir.display().to_string(),
            database_path: self.database_path.display().to_string(),
            worktrees_dir: self.worktrees_dir.display().to_string(),
            ipc_endpoint: self.ipc_endpoint.display_path(),
            debounce: self.debounce,
            companion: self.companion.clone(),
        }
    }

    /// Creates a validated in-memory test configuration rooted in the OS temp directory.
    pub fn for_testing() -> Self {
        let base = std::env::temp_dir().join("agent-connect-test");
        Self {
            data_dir: base.clone(),
            database_path: base.join("guild.sqlite"),
            in_memory_db: true,
            worktrees_dir: base.join("worktrees"),
            ipc_endpoint: IpcEndpoint::default_for_platform(&base),
            debounce: DebouncePolicy::default(),
            companion: CompanionAuthConfig::default(),
        }
    }
}

impl Default for DaemonConfig {
    fn default() -> Self {
        let data_dir = default_absolute_data_dir();
        let database_path = data_dir.join("guild.sqlite");
        let worktrees_dir = data_dir.join("worktrees");
        let ipc_endpoint = IpcEndpoint::default_for_platform(&data_dir);
        Self {
            data_dir,
            database_path,
            in_memory_db: false,
            worktrees_dir,
            ipc_endpoint,
            debounce: DebouncePolicy::default(),
            companion: CompanionAuthConfig::default(),
        }
    }
}

fn default_absolute_data_dir() -> PathBuf {
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let path = PathBuf::from(profile).join(".agent-connect");
        if path.is_absolute() {
            return path;
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let path = PathBuf::from(home).join(".agent-connect");
        if path.is_absolute() {
            return path;
        }
    }
    std::env::current_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join(".agent-connect")
}
