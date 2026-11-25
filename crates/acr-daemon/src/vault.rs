//! OS Keychain secret vault abstraction for BYOK keys & Companion Argon2id hashes (§2, §10.1, P1-13).
//!
//! NEVER stores vendor CLI OAuth/subscription tokens (Zero-Credential-Interception Rule §3.4).

use std::collections::HashMap;
use std::sync::Mutex;

use acr_core::error::{CoreError, CoreResult};
use acr_core::ids::RedactedSecret;

const KEYRING_SERVICE: &str = "dev.agentconnect.recode";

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
