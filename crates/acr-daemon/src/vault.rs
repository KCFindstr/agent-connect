//! OS Keychain and owner-only file secret vault abstraction for BYOK keys & Companion secrets (§2, §10.1, P1-13).
//!
//! NEVER stores vendor CLI OAuth/subscription tokens (Zero-Credential-Interception Rule §3.4).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use acr_core::error::{CoreError, CoreResult};
use acr_core::ids::RedactedSecret;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::{is_legacy_default_data_dir, normalize_data_dir_key};
use crate::state::write_atomic_owner_file;

pub const KEYRING_SERVICE: &str = "com.rabimimi.acr";
const LEGACY_KEYRING_SERVICE: &str = "dev.agentconnect.recode";
pub const FILE_VAULT_FILENAME: &str = "vault.json";
pub const FILE_VAULT_SCHEMA_VERSION: u32 = 1;
const FILE_VAULT_ENCRYPTION_NONE: &str = "none";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileVaultEnvelope {
    schema_version: u32,
    encryption: String,
    #[serde(default)]
    entries: HashMap<String, String>,
}

/// Computes an OS keychain account key scoped to `data_dir` when it differs from the fixed legacy
/// compatibility directory (`~/.agent-connect`), so multiple `--data-dir` or `ACR_DATA_DIR`
/// instances never overwrite each other or share credentials with `~/.agent-connect`.
pub(crate) fn scoped_keyring_account(data_dir: Option<&Path>, key: &str) -> (String, bool) {
    match data_dir {
        Some(dir) if !is_legacy_default_data_dir(dir) => {
            let normalized = normalize_data_dir_key(dir);
            let mut hasher = Sha256::new();
            hasher.update(normalized.as_bytes());
            let digest = hasher.finalize();
            let prefix = hex::encode(&digest[..6]);
            (format!("dir-{prefix}:{key}"), false)
        }
        _ => (key.to_owned(), true),
    }
}

trait KeyringBackend {
    fn get_password(&self, service: &str, account: &str) -> Result<Option<String>, String>;
    fn set_password(&self, service: &str, account: &str, secret: &str) -> Result<(), String>;
    fn delete_credential(&self, service: &str, account: &str) -> Result<(), String>;
}

struct OsKeyringBackend;

impl KeyringBackend for OsKeyringBackend {
    fn get_password(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| format!("OS keychain entry init failed: {e}"))?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("OS keychain read failed: {e}")),
        }
    }

    fn set_password(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| format!("OS keychain entry init failed: {e}"))?;
        entry
            .set_password(secret)
            .map_err(|e| format!("OS keychain persistence failed: {e}"))
    }

    fn delete_credential(&self, service: &str, account: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| format!("OS keychain entry init failed: {e}"))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("OS keychain delete failed: {e}")),
        }
    }
}

/// Reads `(KEYRING_SERVICE, account)` with controlled one-time migration from
/// `(LEGACY_KEYRING_SERVICE, account)` strictly within the same directory scope (never crossing
/// from a custom `data_dir` into the unsuffixed legacy `~/.agent-connect` account).
fn get_secret_with_migration(
    backend: &dyn KeyringBackend,
    data_dir: Option<&Path>,
    key: &str,
) -> CoreResult<Option<RedactedSecret>> {
    let (account, _is_default_scope) = scoped_keyring_account(data_dir, key);
    if let Some(secret) = backend
        .get_password(KEYRING_SERVICE, &account)
        .map_err(CoreError::Storage)?
    {
        return Ok(Some(RedactedSecret::new(secret)));
    }
    if let Ok(Some(secret)) = backend.get_password(LEGACY_KEYRING_SERVICE, &account) {
        let _ = backend.set_password(KEYRING_SERVICE, &account, &secret);
        return Ok(Some(RedactedSecret::new(secret)));
    }
    Ok(None)
}

fn delete_secret_with_legacy(
    backend: &dyn KeyringBackend,
    data_dir: Option<&Path>,
    key: &str,
) -> CoreResult<()> {
    let (account, _is_default_scope) = scoped_keyring_account(data_dir, key);
    let primary = backend
        .delete_credential(KEYRING_SERVICE, &account)
        .map_err(CoreError::Storage);
    let _ = backend.delete_credential(LEGACY_KEYRING_SERVICE, &account);
    primary
}

/// Secret persistence backend keeping credentials strictly out of SQLite & DTOs.
pub trait SecretVault: Send + Sync {
    fn set_secret(&self, key: &str, value: &RedactedSecret) -> CoreResult<()>;
    fn get_secret(&self, key: &str) -> CoreResult<Option<RedactedSecret>>;
    fn delete_secret(&self, key: &str) -> CoreResult<()>;

    /// Whether keys differing only in ASCII letter case map to the same underlying entry
    /// (true for Windows Credential Manager; false for case-sensitive vaults such as
    /// `FileSecretVault` and `MemorySecretVault`).
    fn keys_are_case_insensitive(&self) -> bool {
        false
    }
}

/// OS Keychain backed vault (`keyring` crate: Windows Credential Manager / macOS Keychain / Secret Service).
/// Fails closed if OS keychain persistence is unavailable instead of silently falling back to volatile memory (P1-12).
#[derive(Default)]
pub struct KeyringSecretVault {
    data_dir: Option<PathBuf>,
}

impl KeyringSecretVault {
    pub fn new() -> Self {
        Self { data_dir: None }
    }

    pub fn for_data_dir(data_dir: &Path) -> Self {
        Self {
            data_dir: Some(data_dir.to_path_buf()),
        }
    }

    fn account_key(&self, key: &str) -> (String, bool) {
        scoped_keyring_account(self.data_dir.as_deref(), key)
    }
}

impl SecretVault for KeyringSecretVault {
    fn set_secret(&self, key: &str, value: &RedactedSecret) -> CoreResult<()> {
        let (account, _) = self.account_key(key);
        OsKeyringBackend
            .set_password(KEYRING_SERVICE, &account, value.expose_secret())
            .map_err(CoreError::Storage)
    }

    fn get_secret(&self, key: &str) -> CoreResult<Option<RedactedSecret>> {
        get_secret_with_migration(&OsKeyringBackend, self.data_dir.as_deref(), key)
    }

    fn delete_secret(&self, key: &str) -> CoreResult<()> {
        delete_secret_with_legacy(&OsKeyringBackend, self.data_dir.as_deref(), key)
    }

    fn keys_are_case_insensitive(&self) -> bool {
        cfg!(windows)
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
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(err) => {
                return Err(CoreError::Storage(format!(
                    "file secret vault read failed: {err}"
                )))
            }
        };
        let value: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| CoreError::Storage(format!("file secret vault corrupt: {e}")))?;
        let obj = value.as_object().ok_or_else(|| {
            CoreError::Storage("file secret vault root must be a JSON object".into())
        })?;
        // Versioned envelope `{ schemaVersion, encryption, entries }` (v0.1.0+).
        if obj.contains_key("schemaVersion") || obj.contains_key("entries") {
            let envelope: FileVaultEnvelope = serde_json::from_value(value).map_err(|e| {
                CoreError::Storage(format!("file secret vault envelope corrupt: {e}"))
            })?;
            if envelope.schema_version != FILE_VAULT_SCHEMA_VERSION {
                return Err(CoreError::Storage(format!(
                    "unsupported file secret vault schemaVersion {}",
                    envelope.schema_version
                )));
            }
            if envelope.encryption != FILE_VAULT_ENCRYPTION_NONE {
                return Err(CoreError::Storage(format!(
                    "unsupported file secret vault encryption `{}`",
                    envelope.encryption
                )));
            }
            return Ok(envelope.entries);
        }
        // Backward-compatible read of pre-0.1.0 flat `{ "<key>": "<secret>" }` map.
        serde_json::from_value(value)
            .map_err(|e| CoreError::Storage(format!("file secret vault corrupt: {e}")))
    }

    fn save_map_locked(&self, entries: &HashMap<String, String>) -> CoreResult<()> {
        let envelope = FileVaultEnvelope {
            schema_version: FILE_VAULT_SCHEMA_VERSION,
            encryption: FILE_VAULT_ENCRYPTION_NONE.to_owned(),
            entries: entries.clone(),
        };
        let json = serde_json::to_string_pretty(&envelope)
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
    data_dir: PathBuf,
    file_vault: FileSecretVault,
    using_file_fallback: AtomicBool,
}

impl KeyringOrFileSecretVault {
    pub fn in_data_dir(data_dir: &Path) -> Self {
        let file_vault = FileSecretVault::in_data_dir(data_dir);
        let already_using_file = file_vault.path().is_file();
        Self {
            data_dir: data_dir.to_path_buf(),
            file_vault,
            using_file_fallback: AtomicBool::new(already_using_file),
        }
    }

    fn account_key(&self, key: &str) -> (String, bool) {
        scoped_keyring_account(Some(&self.data_dir), key)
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
        let (account, _) = self.account_key(key);
        let entry = match keyring::Entry::new(KEYRING_SERVICE, &account) {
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
        let (account, is_default_scope) = self.account_key(key);
        let entry = match keyring::Entry::new(KEYRING_SERVICE, &account) {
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
            Err(keyring::Error::NoEntry) => {
                if is_default_scope {
                    if let Ok(legacy) = keyring::Entry::new(LEGACY_KEYRING_SERVICE, key) {
                        if let Ok(secret) = legacy.get_password() {
                            let _ = entry.set_password(&secret);
                            return Ok(Some(RedactedSecret::new(secret)));
                        }
                    }
                }
                Ok(None)
            }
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
        let (account, is_default_scope) = self.account_key(key);
        let entry = match keyring::Entry::new(KEYRING_SERVICE, &account) {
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
        let res = match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) if Self::should_fallback(&err) => {
                self.activate_file_fallback(&err);
                self.file_vault.delete_secret(key)
            }
            Err(err) => Err(CoreError::Storage(format!(
                "OS keychain delete failed: {err}"
            ))),
        };
        if is_default_scope {
            if let Ok(legacy) = keyring::Entry::new(LEGACY_KEYRING_SERVICE, key) {
                let _ = legacy.delete_credential();
            }
        }
        res
    }

    fn keys_are_case_insensitive(&self) -> bool {
        cfg!(windows) && !self.using_file_fallback.load(Ordering::SeqCst)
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

        // Stored file uses the versioned envelope format.
        let raw = std::fs::read_to_string(reloaded.path()).unwrap();
        let envelope: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(envelope["schemaVersion"], FILE_VAULT_SCHEMA_VERSION);
        assert_eq!(envelope["encryption"], "none");
        assert!(envelope["entries"].is_object());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn file_secret_vault_reads_legacy_flat_format_and_rejects_unknown_envelope() {
        let root = std::env::temp_dir().join(format!("acr-file-vault-env-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join(FILE_VAULT_FILENAME);
        std::fs::write(&path, r#"{"legacy_key":"legacy_secret"}"#).unwrap();

        let vault = FileSecretVault::in_data_dir(&root);
        assert_eq!(
            vault
                .get_secret("legacy_key")
                .unwrap()
                .unwrap()
                .expose_secret(),
            "legacy_secret"
        );
        // Updating upgrades the file to the versioned envelope cleanly.
        vault
            .set_secret("new_key", &RedactedSecret::new("new_secret"))
            .unwrap();
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(raw["schemaVersion"], 1);
        assert_eq!(raw["entries"]["legacy_key"], "legacy_secret");
        assert_eq!(raw["entries"]["new_key"], "new_secret");

        // Future schema versions and unknown encryption modes fail closed.
        std::fs::write(
            &path,
            r#"{"schemaVersion":2,"encryption":"none","entries":{}}"#,
        )
        .unwrap();
        assert!(vault.get_secret("new_key").is_err());

        std::fs::write(
            &path,
            r#"{"schemaVersion":1,"encryption":"aes-256-gcm","entries":{}}"#,
        )
        .unwrap();
        assert!(vault.get_secret("new_key").is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn keyring_account_scopes_non_default_data_dirs_distinctly() {
        let dir_a = std::env::temp_dir().join("acr-vault-scope-a");
        let dir_b = std::env::temp_dir().join("acr-vault-scope-b");
        let (acc_a, is_default_a) = scoped_keyring_account(Some(&dir_a), "companion_passphrase");
        let (acc_b, is_default_b) = scoped_keyring_account(Some(&dir_b), "companion_passphrase");
        assert!(!is_default_a);
        assert!(!is_default_b);
        assert_ne!(acc_a, acc_b);
        assert!(acc_a.starts_with("dir-"));
        assert!(acc_a.ends_with(":companion_passphrase"));
    }

    #[test]
    fn keyring_migration_stays_strictly_within_data_dir_scope() {
        #[derive(Default)]
        struct MockKeyring(Mutex<HashMap<(String, String), String>>);

        impl KeyringBackend for MockKeyring {
            fn get_password(&self, service: &str, account: &str) -> Result<Option<String>, String> {
                Ok(self
                    .0
                    .lock()
                    .unwrap()
                    .get(&(service.to_owned(), account.to_owned()))
                    .cloned())
            }
            fn set_password(
                &self,
                service: &str,
                account: &str,
                secret: &str,
            ) -> Result<(), String> {
                self.0
                    .lock()
                    .unwrap()
                    .insert((service.to_owned(), account.to_owned()), secret.to_owned());
                Ok(())
            }
            fn delete_credential(&self, service: &str, account: &str) -> Result<(), String> {
                self.0
                    .lock()
                    .unwrap()
                    .remove(&(service.to_owned(), account.to_owned()));
                Ok(())
            }
        }

        let mock = MockKeyring::default();
        let legacy_dir = crate::config::legacy_default_data_dir();
        let custom_a = std::env::temp_dir().join("acr-keyring-mig-a");
        let custom_b = std::env::temp_dir().join("acr-keyring-mig-b");
        let (acc_a, _) = scoped_keyring_account(Some(&custom_a), "companion_passphrase");

        // Seed pre-0.1.0 entries under LEGACY_KEYRING_SERVICE for default dir and custom_a.
        mock.set_password(
            LEGACY_KEYRING_SERVICE,
            "companion_passphrase",
            "default-legacy-hash",
        )
        .unwrap();
        mock.set_password(LEGACY_KEYRING_SERVICE, &acc_a, "custom-a-legacy-hash")
            .unwrap();

        // Custom dir B must NEVER read default dir's or custom_a's legacy entry.
        assert!(
            get_secret_with_migration(&mock, Some(&custom_b), "companion_passphrase")
                .unwrap()
                .is_none()
        );

        // Custom dir A migrates its own dir-scoped legacy entry into KEYRING_SERVICE.
        let got_a = get_secret_with_migration(&mock, Some(&custom_a), "companion_passphrase")
            .unwrap()
            .unwrap();
        assert_eq!(got_a.expose_secret(), "custom-a-legacy-hash");
        assert_eq!(
            mock.get_password(KEYRING_SERVICE, &acc_a)
                .unwrap()
                .as_deref(),
            Some("custom-a-legacy-hash")
        );

        // Deleting custom_a must NOT touch the legacy default `~/.agent-connect` entry.
        delete_secret_with_legacy(&mock, Some(&custom_a), "companion_passphrase").unwrap();
        assert!(mock.get_password(KEYRING_SERVICE, &acc_a).unwrap().is_none());
        assert!(mock
            .get_password(LEGACY_KEYRING_SERVICE, &acc_a)
            .unwrap()
            .is_none());

        // Default `~/.agent-connect` still migrates cleanly from its own unsuffixed legacy entry.
        let got_default =
            get_secret_with_migration(&mock, Some(&legacy_dir), "companion_passphrase")
                .unwrap()
                .unwrap();
        assert_eq!(got_default.expose_secret(), "default-legacy-hash");
        assert_eq!(
            mock.get_password(KEYRING_SERVICE, "companion_passphrase")
                .unwrap()
                .as_deref(),
            Some("default-legacy-hash")
        );
    }
}
