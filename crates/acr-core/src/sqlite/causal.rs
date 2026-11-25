//! Durable Anti-Wake-Storm Causal Root Budgets, Branch Cycle Checks & Debounce Coalescing (§6.4, G6).

use chrono::{DateTime, Duration, Utc};
use sqlx::Row;

use crate::causal::{
    CausalBranchContext, DebouncePolicy, PodBudgetConfig, PodBudgetSnapshot, WakeDecision,
    WakeReservation,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ProjectId, RootCausalId, SeatId};

use super::SqliteStore;

/// Shared UTC start-of-day millisecond boundary used consistently by budget checks & workspace summaries.
pub(crate) fn start_of_utc_day_ms(now: DateTime<Utc>) -> i64 {
    now.date_naive()
        .and_hms_opt(0, 0, 0)
        .map(|naive| naive.and_utc().timestamp_millis())
        .unwrap_or_else(|| now.timestamp_millis() - 86_400_000)
}

/// Aggregates deduplicated token totals for a project since `since_ms` without SQLite `i64`
/// SUM overflow, taking `MAX` per cumulative watermark stream `(seat_id, child_key, source_frame_id)`
/// and summing `delta` samples cleanly.
pub(crate) async fn sum_project_tokens_since_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    project_id: &str,
    since_ms: i64,
) -> CoreResult<i64> {
    let rows = sqlx::query(
        "SELECT u.seat_id, u.child_key, u.source_frame_id, u.accounting_mode,
                u.input_tokens, u.output_tokens
         FROM usage_samples u
         JOIN seat_instances s ON u.seat_id = s.seat_id
         WHERE s.project_id = ?
           AND u.observed_at_ms >= ?
           AND u.harness_turn_id != '__watermark__'",
    )
    .bind(project_id)
    .bind(since_ms)
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;

    let mut delta_sum: i128 = 0;
    let mut watermarks: std::collections::HashMap<(String, String, String), i128> =
        std::collections::HashMap::new();
    for row in rows {
        let mode: String = row.get("accounting_mode");
        let input = i128::from(row.get::<i64, _>("input_tokens").max(0));
        let output = i128::from(row.get::<i64, _>("output_tokens").max(0));
        let total = input.saturating_add(output);
        if mode == "cumulative_watermark" {
            let key = (
                row.get::<String, _>("seat_id"),
                row.get::<String, _>("child_key"),
                row.get::<String, _>("source_frame_id"),
            );
            watermarks
                .entry(key)
                .and_modify(|cur| {
                    if total > *cur {
                        *cur = total;
                    }
                })
                .or_insert(total);
        } else {
            delta_sum = delta_sum.saturating_add(total);
        }
    }
    let total = watermarks
        .into_values()
        .fold(delta_sum, |acc, v| acc.saturating_add(v));
    Ok(i64::try_from(total.min(i128::from(i64::MAX))).unwrap_or(i64::MAX))
}

/// Aggregates deduplicated daily spend (USD) for a project since `since_ms`, taking `MAX` per
/// cumulative watermark stream `(seat_id, child_key, source_frame_id)` and summing `delta` rows.
pub(crate) async fn sum_project_spend_since_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    project_id: &str,
    since_ms: i64,
) -> CoreResult<f64> {
    let rows = sqlx::query(
        "SELECT u.seat_id, u.child_key, u.source_frame_id, u.accounting_mode,
                COALESCE(u.estimated_cost_usd, 0.0) AS cost_usd
         FROM usage_samples u
         JOIN seat_instances s ON u.seat_id = s.seat_id
         WHERE s.project_id = ?
           AND u.observed_at_ms >= ?
           AND u.harness_turn_id != '__watermark__'",
    )
    .bind(project_id)
    .bind(since_ms)
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;

    let mut delta_sum: f64 = 0.0;
    let mut watermarks: std::collections::HashMap<(String, String, String), f64> =
        std::collections::HashMap::new();
    for row in rows {
        let mode: String = row.get("accounting_mode");
        let cost = row.get::<f64, _>("cost_usd");
        let safe_cost = if cost.is_finite() && cost > 0.0 {
            cost
        } else {
            0.0
        };
        if mode == "cumulative_watermark" {
            let key = (
                row.get::<String, _>("seat_id"),
                row.get::<String, _>("child_key"),
                row.get::<String, _>("source_frame_id"),
            );
            watermarks
                .entry(key)
                .and_modify(|cur| {
                    if safe_cost > *cur {
                        *cur = safe_cost;
                    }
                })
                .or_insert(safe_cost);
        } else {
            delta_sum += safe_cost;
        }
    }
    Ok(watermarks.into_values().fold(delta_sum, |acc, v| acc + v))
}

/// Evaluates stored Project Pod budget caps (`max_turns_per_hour`, `max_tokens_per_hour`,
/// `max_spend_usd_per_day`) atomically inside an active SQLite transaction.
/// Returns `Ok(Some(reason))` if any configured cap is reached, `Ok(None)` if within budget.
pub(crate) async fn check_project_budget_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    project_id: &str,
) -> CoreResult<Option<String>> {
    let row = sqlx::query(
        "SELECT max_turns_per_hour, max_tokens_per_hour, max_spend_usd_per_day
         FROM projects WHERE id = ?",
    )
    .bind(project_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    let Some(row) = row else {
        return Ok(None);
    };
    let max_turns: Option<i64> = row.get("max_turns_per_hour");
    let max_tokens: Option<i64> = row.get("max_tokens_per_hour");
    let max_spend: Option<f64> = row.get("max_spend_usd_per_day");
    if max_turns.is_none() && max_tokens.is_none() && max_spend.is_none() {
        return Ok(None);
    }

    let now = Utc::now();
    let one_hour_ago_ms = now.timestamp_millis() - 3_600_000;
    let day_start_ms = start_of_utc_day_ms(now);

    if let Some(limit) = max_turns {
        let turns_last_hour: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM operations o
             JOIN seat_instances s ON o.seat_id = s.seat_id
             WHERE s.project_id = ?
               AND o.created_at_ms >= ?
               AND (o.state != 'failed' OR o.connection_id IS NOT NULL)",
        )
        .bind(project_id)
        .bind(one_hour_ago_ms)
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if turns_last_hour >= limit {
            return Ok(Some(format!(
                "project `{project_id}` reached hourly turn budget ({turns_last_hour}/{limit})"
            )));
        }
    }

    if let Some(limit) = max_tokens {
        let tokens_last_hour = sum_project_tokens_since_tx(tx, project_id, one_hour_ago_ms).await?;
        if tokens_last_hour >= limit {
            return Ok(Some(format!(
                "project `{project_id}` reached hourly token budget ({tokens_last_hour}/{limit})"
            )));
        }
    }

    if let Some(limit) = max_spend {
        let spend_today = sum_project_spend_since_tx(tx, project_id, day_start_ms).await?;
        if spend_today >= limit {
            return Ok(Some(format!(
                "project `{project_id}` reached daily spend budget (${spend_today:.2}/${limit:.2})"
            )));
        }
    }

    Ok(None)
}

impl SqliteStore {
    /// Creates a durable `causal_roots` row with the specified root-wide wake cap (default 6).
    pub async fn create_causal_root(
        &self,
        root_id: &RootCausalId,
        max_wakes: u32,
    ) -> CoreResult<()> {
        let now = Utc::now();
        sqlx::query(
            "INSERT OR IGNORE INTO causal_roots (root_id, max_wakes, wakes_used, created_at, created_at_ms)
             VALUES (?, ?, 0, ?, ?)",
        )
        .bind(root_id)
        .bind(i64::from(max_wakes.min(100)))
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Atomically evaluates per-branch cycle detection (`A -> B -> C -> A`), reserves 1 wake
    /// against the SQLite `causal_roots` row (`wakes_used < max_wakes`), and updates the
    /// durable `wake_debounce_slots` coalescing window (P1-7, G6).
    pub async fn reserve_causal_wake(
        &self,
        branch: &CausalBranchContext,
        target_seat_id: &SeatId,
        debounce: DebouncePolicy,
    ) -> CoreResult<(WakeDecision, Option<WakeReservation>)> {
        if branch.branch_ancestors.iter().any(|s| s == target_seat_id) {
            return Ok((
                WakeDecision::DegradeToPassive {
                    code: RejectionCode::CycleDetected,
                    reason: format!("seat `{target_seat_id}` already visited on causal branch"),
                },
                None,
            ));
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        // Enforce target seat's Project Pod budget caps BEFORE consuming causal wake budget (#4).
        let target_project_id: Option<String> =
            sqlx::query_scalar("SELECT project_id FROM seat_instances WHERE seat_id = ?")
                .bind(target_seat_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        if let Some(ref pid) = target_project_id {
            if let Some(reason) = check_project_budget_tx(&mut tx, pid).await? {
                return Ok((
                    WakeDecision::DegradeToPassive {
                        code: RejectionCode::BudgetExhausted,
                        reason,
                    },
                    None,
                ));
            }
        }

        let updated = sqlx::query(
            "UPDATE causal_roots
             SET wakes_used = wakes_used + 1
             WHERE root_id = ? AND wakes_used < max_wakes",
        )
        .bind(&branch.root_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        if updated.rows_affected() != 1 {
            let exists: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM causal_roots WHERE root_id = ?")
                    .bind(&branch.root_id)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
            if exists == 0 {
                return Err(CoreError::NotFound(format!(
                    "causal root `{}`",
                    branch.root_id
                )));
            }
            return Ok((
                WakeDecision::DegradeToPassive {
                    code: RejectionCode::BudgetExhausted,
                    reason: format!("causal root `{}` exhausted wake budget", branch.root_id),
                },
                None,
            ));
        }

        let wakes_used: i64 =
            sqlx::query_scalar("SELECT wakes_used FROM causal_roots WHERE root_id = ?")
                .bind(&branch.root_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;

        let now = Utc::now();
        let coalesce_until =
            now + Duration::seconds(i64::from(debounce.window_seconds.clamp(1, 300)));
        let coalesce_until_ms = coalesce_until.timestamp_millis();

        sqlx::query(
            "INSERT INTO wake_debounce_slots (target_seat_id, root_id, coalesce_until_ms, pending_count)
             VALUES (?, ?, ?, 1)
             ON CONFLICT(target_seat_id) DO UPDATE SET
               root_id = excluded.root_id,
               coalesce_until_ms = excluded.coalesce_until_ms,
               pending_count = pending_count + 1",
        )
        .bind(target_seat_id)
        .bind(&branch.root_id)
        .bind(coalesce_until_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok((
            WakeDecision::AllowWake,
            Some(WakeReservation {
                root_id: branch.root_id.clone(),
                target_seat_id: target_seat_id.clone(),
                wake_sequence: u32::try_from(wakes_used).unwrap_or(u32::MAX),
                coalesce_until,
            }),
        ))
    }

    /// Evaluates a Project Pod's hourly turns/tokens and daily spend against `PodBudgetConfig` (§6.4, G6).
    pub async fn evaluate_pod_budget(
        &self,
        config: PodBudgetConfig,
    ) -> CoreResult<PodBudgetSnapshot> {
        let now = Utc::now();
        let one_hour_ago_ms = now.timestamp_millis() - 3_600_000;
        let day_start_ms = start_of_utc_day_ms(now);

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let turns_last_hour: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM operations o
             JOIN seat_instances s ON o.seat_id = s.seat_id
             WHERE s.project_id = ?
               AND o.created_at_ms >= ?
               AND (o.state != 'failed' OR o.connection_id IS NOT NULL)",
        )
        .bind(&config.project_id)
        .bind(one_hour_ago_ms)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let tokens_last_hour =
            sum_project_tokens_since_tx(&mut tx, &config.project_id, one_hour_ago_ms).await?;
        let spend_usd_today =
            sum_project_spend_since_tx(&mut tx, &config.project_id, day_start_ms).await?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let turns_u32 = u32::try_from(turns_last_hour.max(0)).unwrap_or(u32::MAX);
        let paused_by_budget = config
            .max_turns_per_hour
            .map(|limit| turns_u32 >= limit)
            .unwrap_or(false)
            || config
                .max_tokens_per_hour
                .map(|limit| tokens_last_hour >= limit)
                .unwrap_or(false)
            || config
                .max_spend_usd_per_day
                .map(|limit| spend_usd_today >= limit)
                .unwrap_or(false);

        Ok(PodBudgetSnapshot {
            project_id: config.project_id.clone(),
            turns_last_hour: turns_u32,
            tokens_last_hour,
            spend_usd_today,
            paused_by_budget,
            config,
        })
    }

    pub async fn count_causal_wakes_used(&self, root_id: &RootCausalId) -> CoreResult<u32> {
        let used: i64 = sqlx::query_scalar("SELECT wakes_used FROM causal_roots WHERE root_id = ?")
            .bind(root_id)
            .fetch_one(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(u32::try_from(used.max(0)).unwrap_or(0))
    }

    pub async fn project_has_physical_whiteboard(
        &self,
        project_id: &ProjectId,
    ) -> CoreResult<bool> {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM town_objects WHERE project_id = ? AND kind = 'guild_whiteboard'",
        )
        .bind(project_id)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(count > 0)
    }
}
