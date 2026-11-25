//! Durable Anti-Wake-Storm Causal Root Budgets, Branch Cycle Checks & Debounce Coalescing (§6.4, G6).

use chrono::{Duration, Utc};
use sqlx::Row;

use crate::causal::{
    CausalBranchContext, DebouncePolicy, PodBudgetConfig, PodBudgetSnapshot, WakeDecision,
    WakeReservation,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ProjectId, RootCausalId, SeatId};

use super::SqliteStore;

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
        let now_ms = Utc::now().timestamp_millis();
        let one_hour_ago_ms = now_ms - 3_600_000;
        let one_day_ago_ms = now_ms - 86_400_000;

        let turns_last_hour: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM operations o
             JOIN seat_instances s ON o.seat_id = s.seat_id
             WHERE s.project_id = ? AND o.created_at_ms >= ?",
        )
        .bind(&config.project_id)
        .bind(one_hour_ago_ms)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let usage_hour = sqlx::query(
            "SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0) AS total_tokens
             FROM usage_samples u
             JOIN seat_instances s ON u.seat_id = s.seat_id
             WHERE s.project_id = ? AND u.observed_at_ms >= ?",
        )
        .bind(&config.project_id)
        .bind(one_hour_ago_ms)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let tokens_last_hour: i64 = usage_hour.get("total_tokens");

        let spend_day = sqlx::query(
            "SELECT COALESCE(SUM(COALESCE(u.estimated_cost_usd, 0.0)), 0.0) AS spend_usd
             FROM usage_samples u
             JOIN seat_instances s ON u.seat_id = s.seat_id
             WHERE s.project_id = ? AND u.observed_at_ms >= ?",
        )
        .bind(&config.project_id)
        .bind(one_day_ago_ms)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let spend_usd_today: f64 = spend_day.get("spend_usd");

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
