//! OS Keychain and owner-only file secret vault abstraction for BYOK keys & Companion secrets (§2, §10.1, P1-13).
//!
//! NEVER stores vendor CLI OAuth/subscription tokens (Zero-Credential-Interception Rule §3.4).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use acr_core::error::{CoreError, CoreResult};
use acr_core::ids::RedactedSecret;

use crate::state::write_atomic_owner_file;

const KEYRING_SERVICE: &str = "dev.agentconnect.recode";
pub const FILE_VAULT_FILENAME: &str = "vault.json";

/// Secret persistence backend keeping credentials strictly out of SQLite & DTOs.
pub trait SecretVault: Send + Sync {
    fn set_secret(&self, key: &str, value: &RedactedSecret) -> CoreResult<()>;
    fn get_secret(&self, key: &str) -> CoreResult<Option<RedactedSecret>>;
    fn delete_secret(&self, key: &str) -> CoreResult<()>;
}

/// OS Keychain backed vault (`keyring` crate: Windows Credential Manager / macOS Keychain / Secret Service).
/// Fails closed if OS keychain persistence is unavailable instead of silently falling back to volatile memory (P1-12).
#[derive(Default)]
pub struct KeyringSecretVault;

impl KeyringSecretVault {
    pub fn new() -> Self {
        Self
    }
}

impl SecretVault for KeyringSecretVault {
    fn set_secret(&self, key: &str, value: &RedactedSecret) -> CoreResult<()> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, key)
            .map_err(|e| CoreError::Storage(format!("OS keychain entry init failed: {e}")))?;
        entry
            .set_password(value.expose_secret())
            .map_err(|e| CoreError::Storage(format!("OS keychain persistence failed: {e}")))
    }

    fn get_secret(&self, key: &str) -> CoreResult<Option<RedactedSecret>> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, key)
            .map_err(|e| CoreError::Storage(format!("OS keychain entry init failed: {e}")))?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(RedactedSecret::new(secret))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(CoreError::Storage(format!("OS keychain read failed: {e}"))),
        }
    }

    fn delete_secret(&self, key: &str) -> CoreResult<()> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, key)
            .map_err(|e| CoreError::Storage(format!("OS keychain entry init failed: {e}")))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(CoreError::Storage(format!(
                "OS keychain delete failed: {e}"
            ))),
        }
    }
}

/// Owner-only (`0600` on Unix / owner-SID ACL on Windows) file-backed secret vault for headless
/// servers without an OS keychain daemon (e.g. Linux SSH/server environments without D-Bus).
pub struct FileSecretVault {
    path: PathBuf,
    io_lock: Mutex<()>,
}

impl FileSecretVault {
    pub fn in_data_dir(data_dir: &Path) -> Self {
        Self::new(data_dir.join(FILE_VAULT_FILENAME))
    }

    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            io_lock: Mutex::new(()),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn load_map_locked(&self) -> CoreResult<HashMap<String, String>> {
        match std::fs::read_to_string(&self.path) {
            Ok(text) => serde_json::from_str(&text)
                .map_err(|e| CoreError::Storage(format!("file secret vault corrupt: {e}"))),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(err) => Err(CoreError::Storage(format!(
                "file secret vault read failed: {err}"
            ))),
        }
    }

    fn save_map_locked(&self, entries: &HashMap<String, String>) -> CoreResult<()> {
        let json = serde_json::to_string_pretty(entries)
            .map_err(|e| CoreError::Storage(format!("file secret vault encode failed: {e}")))?;
        write_atomic_owner_file(&self.path, &json)
    }
}

impl SecretVault for FileSecretVault {
    fn set_secret(&self, key: &str, value: &RedactedSecret) -> CoreResult<()> {
        let _guard = self
            .io_lock
            .lock()
            .map_err(|_| CoreError::Storage("file secret vault mutex poisoned".into()))?;
        let mut map = self.load_map_locked()?;
        map.insert(key.to_owned(), value.expose_secret().to_owned());
        self.save_map_locked(&map)
    }

    fn get_secret(&self, key: &str) -> CoreResult<Option<RedactedSecret>> {
        let _guard = self
            .io_lock
            .lock()
            .map_err(|_| CoreError::Storage("file secret vault mutex poisoned".into()))?;
        let map = self.load_map_locked()?;
        Ok(map.get(key).cloned().map(RedactedSecret::new))
    }

    fn delete_secret(&self, key: &str) -> CoreResult<()> {
        let _guard = self
            .io_lock
            .lock()
            .map_err(|_| CoreError::Storage("file secret vault mutex poisoned".into()))?;
        let mut map = self.load_map_locked()?;
        if map.remove(key).is_some() {
            self.save_map_locked(&map)?;
        }
        Ok(())
    }
}

/// Prefers OS Keychain, and falls back to an owner-only `<data_dir>/vault.json` ONLY when the OS
/// keychain service is unavailable (such as a headless Linux server without Secret Service).
pub struct KeyringOrFileSecretVault {
    file_vault: FileSecretVault,
    using_file_fallback: AtomicBool,
}

impl KeyringOrFileSecretVault {
    pub fn in_data_dir(data_dir: &Path) -> Self {
        let file_vault = FileSecretVault::in_data_dir(data_dir);
        let already_using_file = file_vault.path().is_file();
        Self {
            file_vault,
            using_file_fallback: AtomicBool::new(already_using_file),
        }
    }

    fn should_fallback(err: &keyring::Error) -> bool {
        matches!(
            err,
            keyring::Error::NoStorageAccess(_) | keyring::Error::PlatformFailure(_)
        )
    }

    fn activate_file_fallback(&self, reason: &keyring::Error) {
        if !self.using_file_fallback.swap(true, Ordering::SeqCst) {
            tracing::warn!(
                vault_path = %self.file_vault.path().display(),
                error = %reason,
                "OS keychain unavailable; falling back to owner-only file secret vault"
            );
        }
    }
}

impl SecretVault for KeyringOrFileSecretVault {
    fn set_secret(&self, key: &str, value: &RedactedSecret) -> CoreResult<()> {
        if self.using_file_fallback.load(Ordering::SeqCst) {
            return self.file_vault.set_secret(key, value);
        }
        let entry = match keyring::Entry::new(KEYRING_SERVICE, key) {
            Ok(entry) => entry,
            Err(err) if Self::should_fallback(&err) => {
                self.activate_file_fallback(&err);
                return self.file_vault.set_secret(key, value);
            }
            Err(err) => {
                return Err(CoreError::Storage(format!(
                    "OS keychain entry init failed: {err}"
                )))
            }
        };
        match entry.set_password(value.expose_secret()) {
            Ok(()) => Ok(()),
            Err(err) if Self::should_fallback(&err) => {
                self.activate_file_fallback(&err);
                self.file_vault.set_secret(key, value)
            }
            Err(err) => Err(CoreError::Storage(format!(
                "OS keychain persistence failed: {err}"
            ))),
        }
    }

    fn get_secret(&self, key: &str) -> CoreResult<Option<RedactedSecret>> {
        if self.using_file_fallback.load(Ordering::SeqCst) {
            return self.file_vault.get_secret(key);
        }
        let entry = match keyring::Entry::new(KEYRING_SERVICE, key) {
            Ok(entry) => entry,
            Err(err) if Self::should_fallback(&err) => {
                self.activate_file_fallback(&err);
                return self.file_vault.get_secret(key);
            }
            Err(err) => {
                return Err(CoreError::Storage(format!(
                    "OS keychain entry init failed: {err}"
                )))
            }
        };
        match entry.get_password() {
            Ok(secret) => Ok(Some(RedactedSecret::new(secret))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) if Self::should_fallback(&err) => {
                self.activate_file_fallback(&err);
                self.file_vault.get_secret(key)
            }
            Err(err) => Err(CoreError::Storage(format!(
                "OS keychain read failed: {err}"
            ))),
        }
    }

    fn delete_secret(&self, key: &str) -> CoreResult<()> {
        if self.using_file_fallback.load(Ordering::SeqCst) {
            return self.file_vault.delete_secret(key);
        }
        let entry = match keyring::Entry::new(KEYRING_SERVICE, key) {
            Ok(entry) => entry,
            Err(err) if Self::should_fallback(&err) => {
                self.activate_file_fallback(&err);
                return self.file_vault.delete_secret(key);
            }
            Err(err) => {
                return Err(CoreError::Storage(format!(
                    "OS keychain entry init failed: {err}"
                )))
            }
        };
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) if Self::should_fallback(&err) => {
                self.activate_file_fallback(&err);
                self.file_vault.delete_secret(key)
            }
            Err(err) => Err(CoreError::Storage(format!(
                "OS keychain delete failed: {err}"
            ))),
        }
    }
}

/// Isolated in-memory secret vault strictly for automated tests & headless CI.
#[derive(Default)]
pub struct MemorySecretVault {
    entries: Mutex<HashMap<String, RedactedSecret>>,
}

impl MemorySecretVault {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SecretVault for MemorySecretVault {
    fn set_secret(&self, key: &str, value: &RedactedSecret) -> CoreResult<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| CoreError::Storage("secret vault mutex poisoned".into()))?;
        guard.insert(key.to_string(), value.clone());
        Ok(())
    }

    fn get_secret(&self, key: &str) -> CoreResult<Option<RedactedSecret>> {
        let guard = self
            .entries
            .lock()
            .map_err(|_| CoreError::Storage("secret vault mutex poisoned".into()))?;
        Ok(guard.get(key).cloned())
    }

    fn delete_secret(&self, key: &str) -> CoreResult<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| CoreError::Storage("secret vault mutex poisoned".into()))?;
        guard.remove(key);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_secret_vault_round_trips_and_deletes_secrets() {
        let root = std::env::temp_dir().join(format!("acr-file-vault-{}", uuid::Uuid::new_v4()));
        let vault = FileSecretVault::in_data_dir(&root);
        assert!(vault.get_secret("missing").unwrap().is_none());

        vault
            .set_secret("companion_passphrase", &RedactedSecret::new("argon2-hash"))
            .unwrap();
        assert_eq!(
            vault
                .get_secret("companion_passphrase")
                .unwrap()
                .unwrap()
                .expose_secret(),
            "argon2-hash"
        );

        // Fresh instance pointing at the same file sees persisted secret across restarts.
        let reloaded = FileSecretVault::in_data_dir(&root);
        assert_eq!(
            reloaded
                .get_secret("companion_passphrase")
                .unwrap()
                .unwrap()
                .expose_secret(),
            "argon2-hash"
        );

        reloaded.delete_secret("companion_passphrase").unwrap();
        assert!(reloaded.get_secret("companion_passphrase").unwrap().is_none());

        let _ = std::fs::remove_dir_all(&root);
    }
}
