use chrono::Utc;

use crate::domain::HarnessKind;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::harness_health::{SetupState, SetupStatePatch};

use super::SqliteStore;

const SELECT_SETUP: &str = "SELECT value FROM daemon_meta WHERE key = 'setup_state'";

fn executable_key(harness: HarnessKind) -> CoreResult<&'static str> {
    match harness {
        HarnessKind::Codex => Ok("codex_executable"),
        HarnessKind::ClaudeCode => Ok("claude_executable"),
        HarnessKind::Acp => Ok("acp_executable"),
        HarnessKind::Grok => Ok("grok_executable"),
        HarnessKind::Byok => Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "this harness does not use a CLI executable",
        )),
    }
}

fn decode(saved: Option<String>) -> CoreResult<SetupState> {
    saved
        .map(|json| serde_json::from_str(&json))
        .transpose()
        .map(|saved| saved.unwrap_or_default())
        .map_err(|_| CoreError::Storage("invalid persisted setup state".into()))
}

impl SqliteStore {
    pub async fn harness_executable(&self, harness: HarnessKind) -> CoreResult<Option<String>> {
        let key = executable_key(harness)?;
        let current: Option<String> =
            sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = ?")
                .bind(key)
                .fetch_optional(&self.pool)
                .await
                .map_err(|err| CoreError::Storage(err.to_string()))?;
        if current.is_some() || harness != HarnessKind::Acp {
            return Ok(current);
        }
        // Fallback for pre-0.1.0 databases before `agy_executable` was renamed to `acp_executable`.
        sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = 'agy_executable'")
            .fetch_optional(&self.pool)
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))
    }

    pub async fn set_harness_executable(
        &self,
        harness: HarnessKind,
        path: Option<&str>,
    ) -> CoreResult<()> {
        let key = executable_key(harness)?;
        let result = if let Some(path) = path {
            let now = Utc::now();
            sqlx::query("INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms)
                VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET
                value = excluded.value, updated_at = excluded.updated_at, updated_at_ms = excluded.updated_at_ms")
                .bind(key).bind(path).bind(now.to_rfc3339()).bind(now.timestamp_millis())
                .execute(&self.pool).await
        } else {
            sqlx::query("DELETE FROM daemon_meta WHERE key = ?")
                .bind(key)
                .execute(&self.pool)
                .await
        };
        result.map_err(|err| CoreError::Storage(err.to_string()))?;
        if harness == HarnessKind::Acp {
            let _ = sqlx::query("DELETE FROM daemon_meta WHERE key = 'agy_executable'")
                .execute(&self.pool)
                .await;
        }
        Ok(())
    }

    pub async fn load_setup_state(&self) -> CoreResult<SetupState> {
        let saved = sqlx::query_scalar(SELECT_SETUP)
            .fetch_optional(&self.pool)
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        decode(saved)
    }

    pub async fn patch_setup_state(&self, patch: SetupStatePatch) -> CoreResult<SetupState> {
        if patch
            .last_step
            .as_ref()
            .and_then(Option::as_ref)
            .is_some_and(|step| {
                step.is_empty()
                    || step.len() > 32
                    || !step
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            })
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "lastStep must be a slug of at most 32 characters",
            ));
        }
        let storage = |err: sqlx::Error| CoreError::Storage(err.to_string());
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let saved = sqlx::query_scalar(SELECT_SETUP)
            .fetch_optional(&mut *tx)
            .await
            .map_err(storage)?;
        let mut state = decode(saved)?;
        if let Some(completed_at) = patch.completed_at {
            state.completed_at = completed_at;
        }
        if let Some(last_step) = patch.last_step {
            state.last_step = last_step;
        }
        let now = Utc::now();
        sqlx::query("INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms)
            VALUES ('setup_state', ?, ?, ?) ON CONFLICT (key) DO UPDATE SET
            value = excluded.value, updated_at = excluded.updated_at, updated_at_ms = excluded.updated_at_ms")
            .bind(serde_json::to_string(&state)?).bind(now.to_rfc3339()).bind(now.timestamp_millis())
            .execute(&mut *tx).await.map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(state)
    }
}
