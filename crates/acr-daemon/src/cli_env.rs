//! Per-CLI custom environment variables stored in `SecretVault`.
//!
//! Secret values are written strictly to `SecretVault` under `cli_env:{harness}:{name}` and are
//! NEVER persisted in SQLite, logged, or returned over any IPC/HTTP/diagnostic surface. Only the
//! sorted list of variable names (`Vec<CliEnvVar>`) is exposed to clients.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use acr_core::domain::HarnessKind;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::RedactedSecret;
use acr_core::setting_specs::{
    validate_cli_env_name, validate_cli_env_value, CliEnvVar, MAX_CLI_ENV_VARS_PER_HARNESS,
};

use crate::vault::SecretVault;

fn harness_slug(harness: HarnessKind) -> &'static str {
    match harness {
        HarnessKind::Codex => "codex",
        HarnessKind::ClaudeCode => "claude_code",
        HarnessKind::Acp => "acp",
        HarnessKind::Grok => "grok",
        HarnessKind::Byok => "byok",
    }
}

fn index_vault_key(harness: HarnessKind) -> String {
    format!("cli_env_index:{}", harness_slug(harness))
}

fn value_vault_key(harness: HarnessKind, name: &str) -> String {
    format!("cli_env:{}:{name}", harness_slug(harness))
}

/// Vault-backed per-CLI environment variable store.
pub struct CliEnvStore {
    vault: Arc<dyn SecretVault>,
    lock: Mutex<()>,
}

impl CliEnvStore {
    pub fn new(vault: Arc<dyn SecretVault>) -> Self {
        Self {
            vault,
            lock: Mutex::new(()),
        }
    }

    fn load_names_locked(&self, harness: HarnessKind) -> CoreResult<BTreeSet<String>> {
        let Some(raw) = self.vault.get_secret(&index_vault_key(harness))? else {
            return Ok(BTreeSet::new());
        };
        let parsed: Vec<String> = serde_json::from_str(raw.expose_secret()).map_err(|err| {
            CoreError::Storage(format!("corrupt cli env index in secret vault: {err}"))
        })?;
        Ok(parsed.into_iter().collect())
    }

    fn save_names_locked(
        &self,
        harness: HarnessKind,
        names: &BTreeSet<String>,
    ) -> CoreResult<()> {
        let key = index_vault_key(harness);
        if names.is_empty() {
            return self.vault.delete_secret(&key);
        }
        let ordered: Vec<&str> = names.iter().map(String::as_str).collect();
        let json = serde_json::to_string(&ordered)
            .map_err(|err| CoreError::Storage(format!("cli env index encode failed: {err}")))?;
        self.vault.set_secret(&key, &RedactedSecret::new(json))
    }

    /// Returns only the sorted names of stored environment variables for `harness`.
    pub fn list_vars(&self, harness: HarnessKind) -> CoreResult<Vec<CliEnvVar>> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CoreError::Storage("cli env mutex poisoned".into()))?;
        let names = self.load_names_locked(harness)?;
        let mut out = Vec::with_capacity(names.len());
        for name in names {
            if self
                .vault
                .get_secret(&value_vault_key(harness, &name))?
                .is_some()
            {
                out.push(CliEnvVar { name });
            }
        }
        Ok(out)
    }

    /// Validates and persists one environment variable in `SecretVault`, returning the updated
    /// name list (never values).
    pub fn set_var(
        &self,
        harness: HarnessKind,
        name: &str,
        value: &str,
    ) -> CoreResult<Vec<CliEnvVar>> {
        let validated_name = validate_cli_env_name(name)?;
        validate_cli_env_value(value)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CoreError::Storage("cli env mutex poisoned".into()))?;
        let names = self.load_names_locked(harness)?;
        // On Windows environment names are case-insensitive; collect differing-case spellings
        // so we can write the new value + updated index BEFORE cleaning up any superseded key.
        #[cfg(windows)]
        let stale: Vec<String> = names
            .iter()
            .filter(|existing| {
                existing.eq_ignore_ascii_case(&validated_name) && *existing != &validated_name
            })
            .cloned()
            .collect();
        #[cfg(not(windows))]
        let stale: Vec<String> = Vec::new();

        let replacing = names.contains(&validated_name) || !stale.is_empty();
        if !replacing && names.len() >= MAX_CLI_ENV_VARS_PER_HARNESS {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "at most {MAX_CLI_ENV_VARS_PER_HARNESS} environment variables may be saved per CLI"
                ),
            ));
        }

        // Snapshot prior secret before overwriting on a case-insensitive vault (Windows Credential
        // Manager) so a subsequent index-write error can restore it.
        let previous_same_slot = if !stale.is_empty() && self.vault.keys_are_case_insensitive() {
            self.vault
                .get_secret(&value_vault_key(harness, &stale[0]))
                .ok()
                .flatten()
        } else {
            None
        };

        // 1. Write the new secret FIRST so a write error never erases an existing entry.
        let new_vault_key = value_vault_key(harness, &validated_name);
        self.vault
            .set_secret(&new_vault_key, &RedactedSecret::new(value.to_owned()))?;

        // 2. Persist the updated index SECOND. If saving the index fails, roll back best-effort so
        //    the previous index & secret stay intact.
        let mut next_names = names.clone();
        for old in &stale {
            next_names.remove(old);
        }
        next_names.insert(validated_name.clone());
        if let Err(err) = self.save_names_locked(harness, &next_names) {
            if let Some(prev) = previous_same_slot {
                let _ = self
                    .vault
                    .set_secret(&value_vault_key(harness, &stale[0]), &prev);
            } else if !names.contains(&validated_name) && !self.vault.keys_are_case_insensitive() {
                let _ = self.vault.delete_secret(&new_vault_key);
            }
            return Err(err);
        }

        // 3. Delete superseded differing-case keys ONLY AFTER both writes succeeded, and ONLY when
        //    the vault stores differing-case keys separately. On Windows Credential Manager
        //    (`keys_are_case_insensitive() == true`), old and new names address the same entry, so
        //    deleting the old key would erase the secret just written.
        if !stale.is_empty() && !self.vault.keys_are_case_insensitive() {
            for old in stale {
                if let Err(error) = self.vault.delete_secret(&value_vault_key(harness, &old)) {
                    tracing::warn!(
                        ?harness,
                        old_name = %old,
                        %error,
                        "failed to clean up superseded differing-case CLI env key"
                    );
                }
            }
        }

        Ok(next_names
            .into_iter()
            .map(|name| CliEnvVar { name })
            .collect())
    }

    /// Removes one stored environment variable from `SecretVault`, returning the remaining names.
    pub fn remove_var(&self, harness: HarnessKind, name: &str) -> CoreResult<Vec<CliEnvVar>> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "environment variable name must not be empty",
            ));
        }
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CoreError::Storage("cli env mutex poisoned".into()))?;
        let mut names = self.load_names_locked(harness)?;
        let matching: Vec<String> = names
            .iter()
            .filter(|existing| {
                #[cfg(windows)]
                {
                    existing.eq_ignore_ascii_case(trimmed)
                }
                #[cfg(not(windows))]
                {
                    existing.as_str() == trimmed
                }
            })
            .cloned()
            .collect();
        for key in matching {
            names.remove(&key);
            self.vault.delete_secret(&value_vault_key(harness, &key))?;
        }
        // Also delete the literal name defensively in case index and secret ever drifted.
        let _ = self.vault.delete_secret(&value_vault_key(harness, trimmed));
        self.save_names_locked(harness, &names)?;
        Ok(names.into_iter().map(|name| CliEnvVar { name }).collect())
    }

    /// Internal runtime helper for launching a CLI child process. Re-validates stored names before
    /// returning redacted secret values so blocked names can never reach a child process.
    pub fn load_secrets_for_launch(
        &self,
        harness: HarnessKind,
    ) -> CoreResult<BTreeMap<String, RedactedSecret>> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CoreError::Storage("cli env mutex poisoned".into()))?;
        let names = self.load_names_locked(harness)?;
        let mut out = BTreeMap::new();
        for name in names {
            if validate_cli_env_name(&name).is_err() {
                continue;
            }
            if let Some(secret) = self.vault.get_secret(&value_vault_key(harness, &name))? {
                if validate_cli_env_value(secret.expose_secret()).is_ok() {
                    out.insert(name, secret);
                }
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::MemorySecretVault;

    #[test]
    fn set_list_load_and_remove_cli_env_never_exposes_values() {
        let vault: Arc<dyn SecretVault> = Arc::new(MemorySecretVault::new());
        let store = CliEnvStore::new(vault);

        assert!(store.list_vars(HarnessKind::ClaudeCode).unwrap().is_empty());

        let vars = store
            .set_var(
                HarnessKind::ClaudeCode,
                "ANTHROPIC_BASE_URL",
                "https://proxy.example.test",
            )
            .unwrap();
        assert_eq!(
            vars,
            vec![CliEnvVar {
                name: "ANTHROPIC_BASE_URL".into()
            }]
        );
        let serialized = serde_json::to_string(&vars).unwrap();
        assert!(!serialized.contains("proxy.example.test"));

        let secrets = store
            .load_secrets_for_launch(HarnessKind::ClaudeCode)
            .unwrap();
        assert_eq!(
            secrets.get("ANTHROPIC_BASE_URL").map(|s| s.expose_secret()),
            Some("https://proxy.example.test")
        );
        assert!(store
            .load_secrets_for_launch(HarnessKind::Codex)
            .unwrap()
            .is_empty());

        let remaining = store
            .remove_var(HarnessKind::ClaudeCode, "ANTHROPIC_BASE_URL")
            .unwrap();
        assert!(remaining.is_empty());
        assert!(store
            .load_secrets_for_launch(HarnessKind::ClaudeCode)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn rejects_blocked_env_names() {
        let vault: Arc<dyn SecretVault> = Arc::new(MemorySecretVault::new());
        let store = CliEnvStore::new(vault);
        for forbidden in ["PATH", "LD_PRELOAD", "NODE_OPTIONS", "ACR_TOKEN", "CODEX_HOME"] {
            assert!(store.set_var(HarnessKind::Codex, forbidden, "1").is_err());
        }
    }

    #[cfg(windows)]
    mod windows_case_rename_tests {
        use super::*;
        use crate::vault::{FileSecretVault, KeyringSecretVault};
        use std::collections::HashMap;
        use std::sync::atomic::{AtomicBool, Ordering};

        struct FaultyMockVault {
            case_insensitive: bool,
            entries: Mutex<HashMap<String, RedactedSecret>>,
            fail_set_prefix: Mutex<Option<String>>,
            delete_calls: Mutex<Vec<String>>,
            fail_index_write: AtomicBool,
        }

        impl FaultyMockVault {
            fn new(case_insensitive: bool) -> Self {
                Self {
                    case_insensitive,
                    entries: Mutex::new(HashMap::new()),
                    fail_set_prefix: Mutex::new(None),
                    delete_calls: Mutex::new(Vec::new()),
                    fail_index_write: AtomicBool::new(false),
                }
            }

            fn normalize_key(&self, key: &str) -> String {
                if self.case_insensitive {
                    key.to_ascii_lowercase()
                } else {
                    key.to_owned()
                }
            }
        }

        impl SecretVault for FaultyMockVault {
            fn set_secret(&self, key: &str, value: &RedactedSecret) -> CoreResult<()> {
                if self.fail_index_write.load(Ordering::SeqCst)
                    && key.starts_with("cli_env_index:")
                {
                    return Err(CoreError::Storage("simulated index write failure".into()));
                }
                if let Some(prefix) = self.fail_set_prefix.lock().unwrap().as_deref() {
                    if key.starts_with(prefix) {
                        return Err(CoreError::Storage("simulated secret write failure".into()));
                    }
                }
                self.entries
                    .lock()
                    .unwrap()
                    .insert(self.normalize_key(key), value.clone());
                Ok(())
            }

            fn get_secret(&self, key: &str) -> CoreResult<Option<RedactedSecret>> {
                Ok(self
                    .entries
                    .lock()
                    .unwrap()
                    .get(&self.normalize_key(key))
                    .cloned())
            }

            fn delete_secret(&self, key: &str) -> CoreResult<()> {
                self.delete_calls.lock().unwrap().push(key.to_owned());
                self.entries
                    .lock()
                    .unwrap()
                    .remove(&self.normalize_key(key));
                Ok(())
            }

            fn keys_are_case_insensitive(&self) -> bool {
                self.case_insensitive
            }
        }

        #[test]
        fn case_rename_preserves_old_secret_when_secret_or_index_write_fails() {
            // 1. Secret write failure on case-sensitive vault preserves old key + value + index.
            let vault = Arc::new(FaultyMockVault::new(false));
            let store = CliEnvStore::new(vault.clone());
            store
                .set_var(HarnessKind::Codex, "MY_API_KEY", "original-secret")
                .unwrap();
            *vault.fail_set_prefix.lock().unwrap() = Some("cli_env:codex:my_api_key".into());

            assert!(store
                .set_var(HarnessKind::Codex, "my_api_key", "new-secret")
                .is_err());
            assert!(
                vault.delete_calls.lock().unwrap().is_empty(),
                "must not delete old key before new secret write succeeds"
            );
            let secrets = store.load_secrets_for_launch(HarnessKind::Codex).unwrap();
            assert_eq!(
                secrets.get("MY_API_KEY").map(|s| s.expose_secret()),
                Some("original-secret")
            );

            // 2. Index write failure on case-sensitive vault preserves old key + value + index.
            *vault.fail_set_prefix.lock().unwrap() = None;
            vault.fail_index_write.store(true, Ordering::SeqCst);
            assert!(store
                .set_var(HarnessKind::Codex, "my_api_key", "new-secret")
                .is_err());
            let secrets = store.load_secrets_for_launch(HarnessKind::Codex).unwrap();
            assert_eq!(
                secrets.get("MY_API_KEY").map(|s| s.expose_secret()),
                Some("original-secret")
            );
            assert!(!secrets.contains_key("my_api_key"));

            // 3. Index write failure on case-insensitive vault (Windows Credential Manager)
            //    restores the original secret instead of losing or leaving half-written state.
            let ci_vault = Arc::new(FaultyMockVault::new(true));
            let ci_store = CliEnvStore::new(ci_vault.clone());
            ci_store
                .set_var(HarnessKind::Codex, "MY_API_KEY", "original-secret")
                .unwrap();
            ci_vault.fail_index_write.store(true, Ordering::SeqCst);
            assert!(ci_store
                .set_var(HarnessKind::Codex, "my_api_key", "new-secret")
                .is_err());
            let ci_secrets = ci_store
                .load_secrets_for_launch(HarnessKind::Codex)
                .unwrap();
            assert_eq!(
                ci_secrets.get("MY_API_KEY").map(|s| s.expose_secret()),
                Some("original-secret")
            );
        }

        #[test]
        fn case_rename_handles_case_insensitive_and_case_sensitive_vaults_safely() {
            // Confirm production vault trait flags on Windows.
            assert!(KeyringSecretVault::new().keys_are_case_insensitive());
            let tmp = std::env::temp_dir().join(format!("acr-vault-ci-{}", uuid::Uuid::new_v4()));
            assert!(!FileSecretVault::in_data_dir(&tmp).keys_are_case_insensitive());

            // 1. Case-insensitive vault (Windows Credential Manager semantics):
            //    old and new case keys alias the same slot, so rename MUST NOT delete the old key
            //    after writing the new value.
            let ci_vault = Arc::new(FaultyMockVault::new(true));
            let ci_store = CliEnvStore::new(ci_vault.clone());
            ci_store
                .set_var(HarnessKind::ClaudeCode, "MY_TOKEN", "v1")
                .unwrap();
            let vars = ci_store
                .set_var(HarnessKind::ClaudeCode, "my_token", "v2")
                .unwrap();
            assert_eq!(
                vars,
                vec![CliEnvVar {
                    name: "my_token".into()
                }]
            );
            assert!(
                ci_vault.delete_calls.lock().unwrap().is_empty(),
                "case-insensitive vault must not delete old-case key after writing new value"
            );
            let loaded = ci_store
                .load_secrets_for_launch(HarnessKind::ClaudeCode)
                .unwrap();
            assert_eq!(loaded.get("my_token").map(|s| s.expose_secret()), Some("v2"));

            // 2. Case-sensitive vault (FileSecretVault / MemorySecretVault):
            //    old differing-case key IS cleaned up after both writes succeed.
            let cs_vault = Arc::new(FaultyMockVault::new(false));
            let cs_store = CliEnvStore::new(cs_vault.clone());
            cs_store
                .set_var(HarnessKind::ClaudeCode, "MY_TOKEN", "v1")
                .unwrap();
            let vars = cs_store
                .set_var(HarnessKind::ClaudeCode, "my_token", "v2")
                .unwrap();
            assert_eq!(
                vars,
                vec![CliEnvVar {
                    name: "my_token".into()
                }]
            );
            assert!(
                cs_vault
                    .get_secret("cli_env:claude_code:MY_TOKEN")
                    .unwrap()
                    .is_none(),
                "case-sensitive vault must delete old differing-case key after rename"
            );
            let loaded = cs_store
                .load_secrets_for_launch(HarnessKind::ClaudeCode)
                .unwrap();
            assert_eq!(loaded.get("my_token").map(|s| s.expose_secret()), Some("v2"));
        }
    }
}
