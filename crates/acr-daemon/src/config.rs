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
            let pipe_name = if is_legacy_default_data_dir(data_dir) {
                r"\\.\pipe\agent-connect-daemon-v1".to_string()
            } else {
                use sha2::{Digest, Sha256};
                let normalized = normalize_data_dir_key(data_dir);
                let mut hasher = Sha256::new();
                hasher.update(normalized.as_bytes());
                let digest = hasher.finalize();
                let suffix = hex::encode(&digest[..6]);
                format!(r"\\.\pipe\agent-connect-daemon-v1-{suffix}")
            };
            Self::WindowsNamedPipe { pipe_name }
        }
        #[cfg(not(windows))]
        {
            let preferred = data_dir.join("run").join("daemon.sock");
            // macOS sun_path limit is 104 bytes (Linux 108 bytes). Fall back to a deterministic
            // owner-scoped short socket path inside temp_dir if the preferred path would overflow.
            let socket_path = if preferred.as_os_str().len() <= 100 {
                preferred
            } else {
                use sha2::{Digest, Sha256};
                let normalized = normalize_data_dir_key(data_dir);
                let mut hasher = Sha256::new();
                hasher.update(normalized.as_bytes());
                let digest = hasher.finalize();
                let suffix = hex::encode(&digest[..8]);
                let uid = unsafe { libc::geteuid() };
                std::env::temp_dir()
                    .join(format!("acr-run-{uid}"))
                    .join(format!("{suffix}.sock"))
            };
            Self::UnixDomainSocket { socket_path }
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
    /// Optional asset pack static directory (`assets/pack-fantasy`) served at `/assets/pack-fantasy`.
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

    /// Creates a test configuration in its own OS temp folder with a memory vault. Parallel test
    /// daemons sharing a folder would delete each other's per-seat run files.
    pub fn for_testing() -> Self {
        let base = std::env::temp_dir()
            .join("agent-connect-test")
            .join(uuid::Uuid::new_v4().to_string());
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
        Self::for_data_dir(resolve_default_data_dir())
    }
}

pub(crate) fn normalize_data_dir_key(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut text = resolved.to_string_lossy().replace('/', "\\");
    if cfg!(windows) {
        if let Some(stripped) = text.strip_prefix(r"\\?\") {
            text = stripped.to_owned();
        }
        while text.len() > 3 && text.ends_with('\\') {
            text.pop();
        }
        text.to_ascii_lowercase()
    } else {
        let mut unix = resolved.to_string_lossy().into_owned();
        while unix.len() > 1 && unix.ends_with('/') {
            unix.pop();
        }
        unix
    }
}

/// Returns the fixed, environment-independent legacy compatibility directory (`~/.agent-connect`).
///
/// Deliberately ignores `ACR_DATA_DIR` so custom data directories chosen via either `--data-dir`
/// or `ACR_DATA_DIR` share the exact same deterministic hashing rule for IPC endpoints and OS
/// keychain accounts, and never collide with each other or with `~/.agent-connect`.
pub fn legacy_default_data_dir() -> PathBuf {
    #[cfg(windows)]
    {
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
    }
    #[cfg(not(windows))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let path = PathBuf::from(home).join(".agent-connect");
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
    }
    std::env::current_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join(".agent-connect")
}

/// True ONLY when `path` resolves to the fixed legacy compatibility directory (`~/.agent-connect`).
pub fn is_legacy_default_data_dir(path: &Path) -> bool {
    let legacy_dir = legacy_default_data_dir();
    normalize_data_dir_key(path) == normalize_data_dir_key(&legacy_dir)
}

/// Resolves the active default data directory (`$ACR_DATA_DIR` when non-empty, otherwise `~/.agent-connect`).
pub fn resolve_default_data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("ACR_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            // Preserve relative overrides verbatim so `DaemonConfig::validate()` rejects them
            // loudly rather than silently redirecting data into `~/.agent-connect`.
            return PathBuf::from(trimmed);
        }
    }
    legacy_default_data_dir()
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

    #[test]
    fn data_dir_normalization_ignores_trailing_separators() {
        let base = std::env::temp_dir().join("acr-norm-probe");
        let with_slash = std::path::PathBuf::from(format!("{}/", base.display()));
        assert_eq!(
            super::normalize_data_dir_key(&base),
            super::normalize_data_dir_key(&with_slash)
        );
    }

    #[test]
    fn acr_data_dir_env_matches_cli_flag_and_isolates_distinct_dirs() {
        static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = std::env::var_os("ACR_DATA_DIR");

        let dir_a = std::env::temp_dir().join("acr-env-cli-parity-a");
        let dir_b = std::env::temp_dir().join("acr-env-cli-parity-b");

        // 1. `--data-dir A` vs `ACR_DATA_DIR=A` must derive the exact same IPC endpoint and
        //    keychain account (critical for `acr mcp serve` connecting to a `--data-dir` daemon).
        std::env::set_var("ACR_DATA_DIR", &dir_a);
        let from_env_a = DaemonConfig::default();
        let from_cli_a = DaemonConfig::for_data_dir(dir_a.clone());
        assert_eq!(from_env_a.data_dir, from_cli_a.data_dir);
        assert_eq!(from_env_a.ipc_endpoint, from_cli_a.ipc_endpoint);
        assert!(!super::is_legacy_default_data_dir(&from_env_a.data_dir));
        let (acc_env_a, is_def_env_a) =
            crate::vault::scoped_keyring_account(Some(&from_env_a.data_dir), "companion_passphrase");
        let (acc_cli_a, is_def_cli_a) =
            crate::vault::scoped_keyring_account(Some(&from_cli_a.data_dir), "companion_passphrase");
        assert_eq!(acc_env_a, acc_cli_a);
        assert!(!is_def_env_a);
        assert!(!is_def_cli_a);

        // 2. Two different `ACR_DATA_DIR` values must never share an IPC endpoint or keychain account.
        std::env::set_var("ACR_DATA_DIR", &dir_b);
        let from_env_b = DaemonConfig::default();
        assert_ne!(from_env_a.ipc_endpoint, from_env_b.ipc_endpoint);
        let (acc_env_b, is_def_env_b) =
            crate::vault::scoped_keyring_account(Some(&from_env_b.data_dir), "companion_passphrase");
        assert!(!is_def_env_b);
        assert_ne!(acc_env_a, acc_env_b);

        // 3. The fixed `~/.agent-connect` legacy dir remains the sole unsuffixed compatibility scope.
        let legacy = super::legacy_default_data_dir();
        assert!(super::is_legacy_default_data_dir(&legacy));
        let (acc_legacy, is_def_legacy) =
            crate::vault::scoped_keyring_account(Some(&legacy), "companion_passphrase");
        assert!(is_def_legacy);
        assert_eq!(acc_legacy, "companion_passphrase");
        assert_ne!(acc_legacy, acc_env_a);
        #[cfg(windows)]
        {
            assert_eq!(
                super::IpcEndpoint::default_for_platform(&legacy).display_path(),
                r"\\.\pipe\agent-connect-daemon-v1"
            );
            assert_ne!(
                from_env_a.ipc_endpoint.display_path(),
                r"\\.\pipe\agent-connect-daemon-v1"
            );
        }

        match prev {
            Some(val) => std::env::set_var("ACR_DATA_DIR", val),
            None => std::env::remove_var("ACR_DATA_DIR"),
        }
    }
}
