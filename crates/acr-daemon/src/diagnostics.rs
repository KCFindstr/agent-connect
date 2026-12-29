use std::sync::Arc;
use std::time::Duration;

use acr_core::error::CoreResult;
use acr_core::policy::Principal;
use acr_core::sqlite::{
    retention::{GrowingTable, RetentionSettings},
    SqliteStore,
};
use chrono::Utc;
use serde::Serialize;
use tokio::sync::{broadcast, Notify};

use crate::{doctor, DaemonHandle};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDiagnostics {
    pub app_version: String,
    pub daemon_version: String,
    pub daemon_epoch: i64,
    pub data_dir: String,
    pub database_path: String,
    pub database_bytes: Option<u64>,
    pub wal_bytes: Option<u64>,
    pub growing_tables: Vec<GrowingTable>,
    pub retention: RetentionSettings,
    pub log_paths: Vec<String>,
    pub checks: Vec<doctor::DoctorCheck>,
    pub codex_trust_mismatch: CodexTrustMismatch,
}

/// Discloses only app folder names and their count.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexTrustMismatch {
    pub count: usize,
    pub folders: Vec<String>,
}

fn codex_trust_mismatches(
    config: &toml::Table,
    projects: &[acr_core::domain::ProjectPod],
) -> CodexTrustMismatch {
    let Some(configured) = config.get("projects").and_then(toml::Value::as_table) else {
        return CodexTrustMismatch::default();
    };
    let trusted: Vec<_> = configured
        .iter()
        .filter_map(|(path, settings)| {
            (settings.get("trust_level").and_then(toml::Value::as_str) == Some("trusted"))
                .then_some(std::path::Path::new(path))
        })
        .collect();
    let mut folders: Vec<_> = projects
        .iter()
        .filter(|project| project.repo_trust_hash.is_none())
        .filter_map(|project| project.repo_path.as_ref())
        .filter(|path| {
            trusted.iter().any(|trusted_path| {
                acr_core::sqlite::world::repo_paths_equal(std::path::Path::new(path), trusted_path)
            })
        })
        .cloned()
        .collect();
    folders.sort();
    folders.dedup();
    CodexTrustMismatch {
        count: folders.len(),
        folders,
    }
}

fn read_user_codex_config() -> Option<toml::Table> {
    use std::io::Read;
    const LIMIT: u64 = 1024 * 1024;
    let path = acr_drivers::home::os_home_dir()?
        .join(".codex")
        .join("config.toml");
    acr_core::artifact_fs::reject_symlink_or_reparse_ancestors(&path).ok()?;
    let file = std::fs::File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut content = String::new();
    file.take(LIMIT + 1).read_to_string(&mut content).ok()?;
    if content.len() as u64 > LIMIT {
        return None;
    }
    toml::from_str(&content).ok()
}

const CONTINUE_AFTER: Duration = Duration::from_secs(5);
const MAX_BATCHES_PER_PASS: usize = 20;

pub(crate) async fn retain_pass(store: &SqliteStore) -> CoreResult<bool> {
    let settings = store.load_guild_settings().await?;
    let retention = RetentionSettings::from(&settings);
    let now = Utc::now();
    for _ in 0..MAX_BATCHES_PER_PASS {
        if !store.retain_history_batch(retention, now).await? {
            return Ok(false);
        }
        tokio::task::yield_now().await;
    }
    Ok(true)
}

pub(crate) async fn retention_worker(
    store: SqliteStore,
    mut shutdown: broadcast::Receiver<()>,
    mut pending: bool,
    wake: Arc<Notify>,
    attachment_store: Arc<crate::prompt_attachments::AttachmentStore>,
) {
    loop {
        let sweep_delay = if pending {
            CONTINUE_AFTER
        } else {
            let hours = store
                .load_guild_settings()
                .await
                .ok()
                .map(|s| s.effective_u64("retention.sweepHours", None).clamp(1, 168))
                .unwrap_or(24);
            Duration::from_secs(hours.saturating_mul(3600))
        };
        tokio::select! {
            _ = shutdown.recv() => return,
            _ = tokio::time::sleep(sweep_delay) => {}
            _ = wake.notified() => {}
        }
        if let Err(error) = attachment_store.retain(&store).await {
            tracing::warn!(%error, "attachment retention failed");
        }
        pending = tokio::select! {
            _ = shutdown.recv() => return,
            result = retain_pass(&store) => match result {
                Ok(pending) => pending,
                Err(error) => {
                    tracing::warn!(%error, "history retention pass failed");
                    false
                }
            },
        };
    }
}

impl DaemonHandle {
    pub async fn get_diagnostics(
        &self,
        principal: &Principal,
        app_version: &str,
    ) -> CoreResult<AppDiagnostics> {
        self.require_desktop(principal, None)?;
        let config = self.config();
        let path = self
            .store()
            .canonical_database_path()
            .unwrap_or(&config.database_path);
        let settings = self.get_settings().await?;
        let health = async {
            if config.in_memory_db {
                Vec::new()
            } else {
                self.probe_harnesses(&Principal::Desktop, false, self.daemon_epoch())
                    .await
                    .unwrap_or_default()
            }
        };
        let (report, growing_tables) = tokio::join!(
            doctor::inspect(config.data_dir.clone(), path.to_owned(), false, health),
            self.store().growing_tables(),
        );
        let codex_trust_mismatch = if config.in_memory_db {
            CodexTrustMismatch::default()
        } else {
            let projects = self.store().list_projects().await?;
            tokio::task::spawn_blocking(move || {
                read_user_codex_config().map_or_else(CodexTrustMismatch::default, |settings| {
                    codex_trust_mismatches(&settings, &projects)
                })
            })
            .await
            .unwrap_or_default()
        };
        Ok(AppDiagnostics {
            app_version: app_version.to_owned(),
            daemon_version: env!("CARGO_PKG_VERSION").to_owned(),
            daemon_epoch: self.daemon_epoch(),
            data_dir: config.data_dir.display().to_string(),
            database_path: path.display().to_string(),
            database_bytes: report
                .database
                .as_ref()
                .map(|database| database.db_file_bytes),
            wal_bytes: report
                .database
                .as_ref()
                .and_then(|database| database.wal_file_bytes),
            growing_tables: growing_tables?,
            retention: RetentionSettings::from(&settings),
            log_paths: Vec::new(),
            checks: report.checks(),
            codex_trust_mismatch,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonConfig;
    use acr_core::activity::ActivityKind;
    use acr_core::ledgers::{AccountQuotaRecord, QuotaConfidence};

    #[tokio::test]
    async fn codex_trust_diagnostic_reports_only_our_untrusted_folders() {
        let mut config = DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let mut project = daemon.store().list_projects().await.unwrap().remove(0);
        project.repo_path = Some("C:/fixture".into());
        let settings: toml::Table = toml::from_str("[projects.\"C:/fixture\"]\ntrust_level = \"trusted\"\n[projects.\"C:/unrelated\"]\ntrust_level = \"trusted\"\n[mcp_servers.private]\ncommand = \"hidden\"").unwrap();
        let found = codex_trust_mismatches(&settings, &[project.clone()]);
        assert_eq!(
            serde_json::to_value(found).unwrap(),
            serde_json::json!({"count": 1, "folders": ["C:/fixture"]})
        );
        project.repo_trust_hash = Some("accepted".into());
        assert_eq!(codex_trust_mismatches(&settings, &[project]).count, 0);
        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn diagnostic_retention_reports_and_keeps_watermarks() {
        let mut config = DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        daemon
            .store()
            .record_daemon_run(1, "fixture-process")
            .await
            .unwrap();
        let at = Utc::now() - chrono::Duration::days(181);
        for (id, turn) in [("old-visible", "turn"), ("old-watermark", "__watermark__")] {
            sqlx::query("INSERT INTO usage_samples (id, seat_id, harness, model_slug, harness_turn_id, source_frame_id,
                accounting_mode, observed_at, observed_at_ms) VALUES (?, 'seat-gpt-lead', 'codex', '', ?, ?, 'delta', ?, ?)")
                .bind(id).bind(turn).bind(id).bind(at.to_rfc3339()).bind(at.timestamp_millis())
                .execute(daemon.store().pool()).await.unwrap();
        }
        daemon
            .store()
            .upsert_account_quota(&AccountQuotaRecord {
                provider: "openai".into(),
                account_id: "local".into(),
                limit_bucket: "old".into(),
                utilization: Some(0.5),
                resets_at: None,
                source: "fixture".into(),
                observed_at: at,
                confidence: QuotaConfidence::Authoritative,
            })
            .await
            .unwrap();
        for _ in 0..5 {
            daemon
                .store()
                .append_activity(ActivityKind::TurnCompleted, None, None, "fixture", None)
                .await
                .unwrap();
        }
        retain_pass(daemon.store()).await.unwrap();
        assert_eq!(
            daemon.store().list_usage_samples(10).await.unwrap().len(),
            1
        );
        let mut settings = daemon.get_settings().await.unwrap();
        settings.activity_retention = 2;
        settings.usage_retention_days = 7;
        daemon.update_settings(&settings).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while daemon
                .store()
                .list_activity(10, None, None)
                .await
                .unwrap()
                .len()
                != 2
                || !daemon
                    .store()
                    .list_usage_samples(10)
                    .await
                    .unwrap()
                    .is_empty()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("lowering retention wakes the worker");
        let report = daemon
            .get_diagnostics(&Principal::Desktop, "test-app")
            .await
            .unwrap();
        assert_eq!(report.app_version, "test-app");
        assert_eq!(report.retention.activity_retention, 2);
        assert_eq!(report.retention.usage_retention_days, 7);
        let count = |name| {
            report
                .growing_tables
                .iter()
                .find(|table| table.table == name)
                .unwrap()
                .rows
        };
        assert_eq!(count("activity_log"), 2);
        assert_eq!(count("quota_history"), 0);
        assert_eq!(count("usage_samples"), 1);
        assert_eq!(count("daemon_runs"), 1);
        assert_eq!(count("build_undo_log"), 0);
        assert_eq!(count("managed_worktrees"), 0);
        assert_eq!(count("persona_deliveries"), 0);
        assert!(daemon
            .store()
            .list_usage_samples(10)
            .await
            .unwrap()
            .is_empty());
        assert!(report.checks.iter().any(|check| check.id == "database"));
        assert!(daemon
            .get_diagnostics(
                &Principal::SeatMcp {
                    seat_id: "seat-gpt-lead".into(),
                    connection_id: "test".into()
                },
                "test"
            )
            .await
            .is_err());
    }
}
