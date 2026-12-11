use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use acr_core::causal::DebouncePolicy;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::policy::CompanionAuthConfig;
use serde::{Deserialize, Serialize};

/// Private local IPC transport endpoint (zero loopback TCP for core MCP, §6.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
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
            let default_dir = default_absolute_data_dir();
            let is_default = data_dir
                .to_string_lossy()
                .eq_ignore_ascii_case(&default_dir.to_string_lossy());
            let pipe_name = if is_default {
                r"\\.\pipe\agent-connect-daemon-v1".to_string()
            } else {
                use sha2::{Digest, Sha256};
                let mut hasher = Sha256::new();
                hasher.update(data_dir.to_string_lossy().to_ascii_lowercase().as_bytes());
                let digest = hasher.finalize();
                let suffix = hex::encode(&digest[..6]);
                format!(r"\\.\pipe\agent-connect-daemon-v1-{suffix}")
            };
            Self::WindowsNamedPipe { pipe_name }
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

/// Secret storage backend selected by the daemon's Rust constructors.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SecretVaultKind {
    /// Strict OS Keychain (default for Desktop app; surfaces keychain errors without silent fallback).
    #[default]
    OsKeychain,
    /// OS Keychain with owner-only `<data_dir>/vault.json` fallback strictly for headless `acr-daemon`.
    OsKeychainOrFile,
    /// Owner-only `<data_dir>/vault.json` for headless servers without an OS keychain daemon.
    File,
    Memory,
}

/// Top-level runtime configuration for the Rust Core Daemon.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonConfig {
    /// Absolute base application directory (`~/.agent-connect/`).
    pub data_dir: PathBuf,
    /// Absolute path to single authoritative SQLite WAL database.
    pub database_path: PathBuf,
    /// In-memory SQLite mode strictly for automated M0/unit tests.
    pub in_memory_db: bool,
    /// Programmatic secret storage selection. Serialized configs use the OS keychain default.
    #[serde(skip)]
    pub secret_vault: SecretVaultKind,
    /// Seed welcoming starter Guildhouse campus when database is empty.
    pub seed_starter_campus: bool,
    /// Absolute out-of-repo managed worktrees root (`~/.agent-connect/worktrees/`).
    pub worktrees_dir: PathBuf,
    /// Absolute content-addressed artifact blobs root (`~/.agent-connect/blobs/`).
    pub blobs_dir: PathBuf,
    /// Private local IPC endpoint for `acr mcp serve` and `acr` CLI.
    pub ipc_endpoint: IpcEndpoint,
    /// Wake coalescing policy for cross-seat `@mentions`.
    pub debounce: DebouncePolicy,
    /// Dedicated Remote Companion server configuration (disabled by default).
    pub companion: CompanionAuthConfig,
    /// Strictly opt-in loopback-only dev HTTP bind (`127.0.0.1:41731` for Vite dev testing).
    /// Non-loopback binds are REFUSED in code.
    pub dev_http_addr: Option<SocketAddr>,
    /// Optional built frontend static directory (`apps/web/dist`) served by Companion/dev server.
    pub static_web_dir: Option<PathBuf>,
    /// Optional asset pack static directory (`assets/pack-default`) served at `/assets/pack-default`.
    pub static_assets_dir: Option<PathBuf>,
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
    /// Validates that managed directories are absolute paths & dev HTTP is strictly loopback.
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
        if !self.blobs_dir.is_absolute() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "daemon blobs_dir must be an absolute path",
            ));
        }
        if !self.in_memory_db && !self.database_path.is_absolute() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "daemon database_path must be an absolute path",
            ));
        }
        if let Some(addr) = self.dev_http_addr {
            if !addr.ip().is_loopback() {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("--dev-http strictly requires a loopback address (got {addr})"),
                ));
            }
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

    pub(crate) fn effective_secret_vault(&self) -> SecretVaultKind {
        if self.in_memory_db {
            SecretVaultKind::Memory
        } else {
            self.secret_vault
        }
    }

    /// Creates a production configuration rooted at an explicit `data_dir` (e.g. `--data-dir`).
    pub fn for_data_dir(data_dir: PathBuf) -> Self {
        let database_path = data_dir.join("guild.sqlite");
        let worktrees_dir = data_dir.join("worktrees");
        let blobs_dir = data_dir.join("blobs");
        let ipc_endpoint = IpcEndpoint::default_for_platform(&data_dir);
        Self {
            data_dir,
            database_path,
            in_memory_db: false,
            secret_vault: SecretVaultKind::OsKeychain,
            seed_starter_campus: true,
            worktrees_dir,
            blobs_dir,
            ipc_endpoint,
            debounce: DebouncePolicy::default(),
            companion: CompanionAuthConfig::default(),
            dev_http_addr: None,
            static_web_dir: None,
            static_assets_dir: None,
        }
    }

    /// Creates a test configuration rooted in the OS temp directory with a memory vault.
    pub fn for_testing() -> Self {
        let base = std::env::temp_dir().join("agent-connect-test");
        Self {
            data_dir: base.clone(),
            database_path: base.join("guild.sqlite"),
            in_memory_db: true,
            secret_vault: SecretVaultKind::Memory,
            seed_starter_campus: false,
            worktrees_dir: base.join("worktrees"),
            blobs_dir: base.join("blobs"),
            ipc_endpoint: IpcEndpoint::default_for_platform(&base),
            debounce: DebouncePolicy::default(),
            companion: CompanionAuthConfig::default(),
            dev_http_addr: None,
            static_web_dir: None,
            static_assets_dir: None,
        }
    }
}

impl Default for DaemonConfig {
    fn default() -> Self {
        Self::for_data_dir(default_absolute_data_dir())
    }
}

fn default_absolute_data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("ACR_DATA_DIR") {
        let path = PathBuf::from(explicit);
        if path.is_absolute() {
            return path;
        }
    }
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

#[cfg(test)]
mod tests {
    use super::{DaemonConfig, SecretVaultKind};

    #[test]
    fn secret_vault_selection_is_independent_of_database_for_tests() {
        let mut production = DaemonConfig::default();
        assert_eq!(production.secret_vault, SecretVaultKind::OsKeychain);
        assert_eq!(
            production.effective_secret_vault(),
            SecretVaultKind::OsKeychain
        );
        production.in_memory_db = true;
        assert_eq!(production.effective_secret_vault(), SecretVaultKind::Memory);

        let mut testing = DaemonConfig::for_testing();
        assert_eq!(testing.secret_vault, SecretVaultKind::Memory);
        assert_eq!(testing.effective_secret_vault(), SecretVaultKind::Memory);
        testing.in_memory_db = false;
        assert_eq!(testing.secret_vault, SecretVaultKind::Memory);
        assert_eq!(testing.effective_secret_vault(), SecretVaultKind::Memory);
    }

    #[test]
    fn serialized_config_cannot_select_secret_vault() {
        let mut config = DaemonConfig::for_testing();
        config.in_memory_db = false;
        let mut serialized = serde_json::to_value(config).unwrap();
        assert!(serialized.get("secretVault").is_none());
        serialized["secretVault"] = serde_json::json!("Memory");

        let loaded: DaemonConfig = serde_json::from_value(serialized).unwrap();
        assert_eq!(loaded.secret_vault, SecretVaultKind::OsKeychain);
        assert_eq!(loaded.effective_secret_vault(), SecretVaultKind::OsKeychain);
    }
}
