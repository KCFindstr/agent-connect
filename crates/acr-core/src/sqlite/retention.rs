use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::Row;

use crate::error::CoreResult;
use crate::settings::GuildSettings;

use super::{history::storage, parse_rfc3339, SqliteStore};

pub(super) const RETENTION_BATCH: i64 = 500;
const MS_PER_DAY: i64 = 86_400_000;
pub const QUOTA_RETENTION_DAYS: u32 = 180;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionSettings {
    pub activity_retention: u32,
    pub usage_retention_days: u32,
    pub quota_retention_days: u32,
}

impl From<&GuildSettings> for RetentionSettings {
    fn from(settings: &GuildSettings) -> Self {
        let quota_retention_days = settings
            .effective_opt_u32("retention.quotaDays", None)
            .map(|days| days.clamp(7, 3650))
            .unwrap_or(0);
        Self {
            activity_retention: settings.activity_retention,
            usage_retention_days: settings.usage_retention_days,
            quota_retention_days,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrowingTable {
    pub table: &'static str,
    pub rows: i64,
    pub oldest_at: Option<DateTime<Utc>>,
}

impl SqliteStore {
    /// Deletes at most one batch from each ledger in short transactions. Codex's internal
    /// watermark survives aging of visible samples so resume cannot double-count them.
    pub async fn retain_history_batch(
        &self,
        settings: RetentionSettings,
        now: DateTime<Utc>,
    ) -> CoreResult<bool> {
        let activity = sqlx::query(
            "DELETE FROM activity_log WHERE rowid IN (
                SELECT rowid FROM activity_log WHERE rowid <= (
                    SELECT rowid FROM activity_log ORDER BY rowid DESC LIMIT 1 OFFSET ?
                ) ORDER BY rowid LIMIT ?
            )",
        )
        .bind(settings.activity_retention.max(1))
        .bind(RETENTION_BATCH)
        .execute(&self.pool)
        .await
        .map_err(storage)?
        .rows_affected();
        let (usage, coins) = if settings.usage_retention_days != 0 {
            let threshold = now
                .timestamp_millis()
                .saturating_sub(i64::from(settings.usage_retention_days) * MS_PER_DAY);
            let usage = sqlx::query(
                "DELETE FROM usage_samples WHERE id IN (
                    SELECT id FROM usage_samples WHERE harness_turn_id != '__watermark__' AND observed_at_ms < ?
                    ORDER BY observed_at_ms, id LIMIT ?
                )",
            )
            .bind(threshold).bind(RETENTION_BATCH)
            .execute(&self.pool).await.map_err(storage)?.rows_affected();
            // Balances live in `coin_accounts`, so old entries go without changing any balance.
            let coins = sqlx::query(
                "DELETE FROM coin_entries WHERE entry_id IN (
                    SELECT entry_id FROM coin_entries WHERE created_at < ?
                    ORDER BY created_at, entry_id LIMIT ?
                )",
            )
            .bind(super::coins::stamp(
                DateTime::from_timestamp_millis(threshold).unwrap_or(now),
            ))
            .bind(RETENTION_BATCH)
            .execute(&self.pool)
            .await
            .map_err(storage)?
            .rows_affected();
            (usage, coins)
        } else {
            (0, 0)
        };
        let quota = if settings.quota_retention_days != 0 {
            sqlx::query(
                "DELETE FROM quota_history WHERE history_id IN (
                    SELECT history_id FROM quota_history WHERE observed_at_ms < ?
                    ORDER BY observed_at_ms, history_id LIMIT ?
                )",
            )
            .bind(
                now.timestamp_millis()
                    .saturating_sub(i64::from(settings.quota_retention_days) * MS_PER_DAY),
            )
            .bind(RETENTION_BATCH)
            .execute(&self.pool)
            .await
            .map_err(storage)?
            .rows_affected()
        } else {
            0
        };
        Ok([activity, usage, coins, quota].contains(&(RETENTION_BATCH as u64)))
    }

    pub async fn growing_tables(&self) -> CoreResult<Vec<GrowingTable>> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let mut report = Vec::new();
        for (table, created) in [
            ("account_quotas", "observed_at"),
            (
                "agent_inbox",
                "strftime('%Y-%m-%dT%H:%M:%SZ', created_at_ms / 1000, 'unixepoch')",
            ),
            ("activity_log", "created_at"),
            ("approval_decisions", "decided_at"),
            ("approvals", "created_at"),
            ("build_undo_log", "created_at"),
            ("causal_roots", "created_at"),
            ("chat_entries", "created_at"),
            ("coin_entries", "created_at"),
            ("daemon_runs", "recorded_at"),
            ("device_grants", "created_at"),
            ("harness_sessions", "created_at"),
            ("managed_worktrees", "created_at"),
            ("messages", "created_at"),
            ("operations", "created_at"),
            ("persona_deliveries", "NULL"),
            ("project_founding_requests", "NULL"),
            ("project_wake_buckets", "NULL"),
            ("quota_history", "observed_at"),
            ("seat_creation_requests", "NULL"),
            ("tool_calls", "started_at"),
            ("town_wall_undo_log", "created_at"),
            ("turn_file_changes", "NULL"),
            ("turn_models", "hs.created_at"),
            ("usage_samples", "observed_at"),
            ("whiteboard_artifacts", "created_at"),
            ("whiteboard_posts", "created_at"),
            ("whiteboard_tasks", "created_at"),
        ] {
            let query = if table == "turn_models" {
                format!(
                    "SELECT COUNT(*) AS rows, MIN({created}) AS oldest FROM turn_models m
                         JOIN harness_sessions hs ON hs.connection_id = m.connection_id"
                )
            } else {
                format!("SELECT COUNT(*) AS rows, MIN({created}) AS oldest FROM {table}")
            };
            let row = sqlx::query(sqlx::AssertSqlSafe(query.as_str()))
                .fetch_one(&mut *tx)
                .await
                .map_err(storage)?;
            report.push(GrowingTable {
                table,
                rows: row.get("rows"),
                oldest_at: row
                    .try_get::<Option<&str>, _>("oldest")
                    .ok()
                    .flatten()
                    .and_then(|value| parse_rfc3339(value).ok()),
            });
        }
        tx.commit().await.map_err(storage)?;
        Ok(report)
    }
}
