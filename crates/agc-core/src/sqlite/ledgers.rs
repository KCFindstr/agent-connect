//! Four Strictly Separated Measurement Ledgers (§5.3, §8.2, P1-11):
//! 1. Provider Account Quotas (`account_quotas`)
//! 2. Deduplicated Usage & Cost (`usage_samples`)
//! 3. Live Session Context Window Fill (`session_context_metrics`)
//! 4. Append-Only Model Career Rewards (`reward_events` + derived `model_career_view`)

use sqlx::Row;

use crate::error::{CoreError, CoreResult};
use crate::ledgers::{
    AccountQuotaRecord, ModelCareerView, RewardEvent, SessionContextMetrics, UsageAccountingMode,
    UsageSample,
};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

impl SqliteStore {
    /// Ledger 1: Upserts a provider account quota window (`five_hour`, `seven_day`, etc.).
    pub async fn upsert_account_quota(&self, record: &AccountQuotaRecord) -> CoreResult<()> {
        let resets_at = record.resets_at.map(|t| t.to_rfc3339());
        let resets_at_ms = record.resets_at.map(|t| t.timestamp_millis());
        sqlx::query(
            "INSERT INTO account_quotas (provider, account_id, limit_bucket, utilization, resets_at, resets_at_ms, source, observed_at, observed_at_ms, confidence)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(provider, account_id, limit_bucket) DO UPDATE SET
               utilization = excluded.utilization,
               resets_at = excluded.resets_at,
               resets_at_ms = excluded.resets_at_ms,
               source = excluded.source,
               observed_at = excluded.observed_at,
               observed_at_ms = excluded.observed_at_ms,
               confidence = excluded.confidence",
        )
        .bind(&record.provider)
        .bind(&record.account_id)
        .bind(&record.limit_bucket)
        .bind(record.utilization)
        .bind(&resets_at)
        .bind(resets_at_ms)
        .bind(&record.source)
        .bind(record.observed_at.to_rfc3339())
        .bind(record.observed_at.timestamp_millis())
        .bind(enum_str(&record.confidence)?)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    pub async fn list_account_quotas(&self) -> CoreResult<Vec<AccountQuotaRecord>> {
        let rows = sqlx::query(
            "SELECT provider, account_id, limit_bucket, utilization, resets_at, source, observed_at, confidence
             FROM account_quotas ORDER BY provider, account_id, limit_bucket",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let resets_raw: Option<String> = r.get("resets_at");
            let obs_raw: String = r.get("observed_at");
            let conf_raw: String = r.get("confidence");
            out.push(AccountQuotaRecord {
                provider: r.get("provider"),
                account_id: r.get("account_id"),
                limit_bucket: r.get("limit_bucket"),
                utilization: r.get("utilization"),
                resets_at: resets_raw.as_deref().map(parse_rfc3339).transpose()?,
                source: r.get("source"),
                observed_at: parse_rfc3339(&obs_raw)?,
                confidence: parse_enum(&conf_raw)?,
            });
        }
        Ok(out)
    }

    /// Ledger 2: Records a deduplicated usage sample respecting `Delta` vs `CumulativeWatermark` (P1-11).
    pub async fn record_usage_sample(&self, sample: &UsageSample) -> CoreResult<()> {
        let child_key = if sample.child_key.is_empty() {
            sample.child_id.clone().unwrap_or_default()
        } else {
            sample.child_key.clone()
        };
        let mode_str = enum_str(&sample.accounting_mode)?;

        match sample.accounting_mode {
            UsageAccountingMode::Delta => {
                // Exact idempotency on `(seat_id, harness_turn_id, child_key, source_frame_id)`.
                sqlx::query(
                    "INSERT OR IGNORE INTO usage_samples (id, seat_id, harness, model_slug, harness_turn_id, child_key, source_frame_id, accounting_mode, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, observed_at, observed_at_ms)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(&sample.id)
                .bind(&sample.seat_id)
                .bind(enum_str(&sample.harness)?)
                .bind(&sample.model_slug)
                .bind(&sample.harness_turn_id)
                .bind(&child_key)
                .bind(&sample.source_frame_id)
                .bind(&mode_str)
                .bind(sample.input_tokens)
                .bind(sample.output_tokens)
                .bind(sample.cache_read_tokens)
                .bind(sample.cache_write_tokens)
                .bind(sample.estimated_cost_usd)
                .bind(sample.observed_at.to_rfc3339())
                .bind(sample.observed_at.timestamp_millis())
                .execute(&self.pool)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            }
            UsageAccountingMode::CumulativeWatermark => {
                sqlx::query(
                    "INSERT INTO usage_samples (id, seat_id, harness, model_slug, harness_turn_id, child_key, source_frame_id, accounting_mode, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, observed_at, observed_at_ms)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(seat_id, harness_turn_id, child_key, source_frame_id) DO UPDATE SET
                       input_tokens = MAX(input_tokens, excluded.input_tokens),
                       output_tokens = MAX(output_tokens, excluded.output_tokens),
                       cache_read_tokens = MAX(cache_read_tokens, excluded.cache_read_tokens),
                       cache_write_tokens = MAX(cache_write_tokens, excluded.cache_write_tokens),
                       estimated_cost_usd = COALESCE(excluded.estimated_cost_usd, estimated_cost_usd),
                       observed_at = excluded.observed_at,
                       observed_at_ms = excluded.observed_at_ms",
                )
                .bind(&sample.id)
                .bind(&sample.seat_id)
                .bind(enum_str(&sample.harness)?)
                .bind(&sample.model_slug)
                .bind(&sample.harness_turn_id)
                .bind(&child_key)
                .bind(&sample.source_frame_id)
                .bind(&mode_str)
                .bind(sample.input_tokens)
                .bind(sample.output_tokens)
                .bind(sample.cache_read_tokens)
                .bind(sample.cache_write_tokens)
                .bind(sample.estimated_cost_usd)
                .bind(sample.observed_at.to_rfc3339())
                .bind(sample.observed_at.timestamp_millis())
                .execute(&self.pool)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            }
        }
        Ok(())
    }

    pub async fn list_usage_samples(&self, limit: u32) -> CoreResult<Vec<UsageSample>> {
        let rows = sqlx::query(
            "SELECT id, seat_id, harness, model_slug, harness_turn_id, child_key, source_frame_id, accounting_mode, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, observed_at
             FROM usage_samples ORDER BY observed_at_ms DESC LIMIT ?",
        )
        .bind(i64::from(limit.clamp(1, 500)))
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let h_raw: String = r.get("harness");
            let mode_raw: String = r.get("accounting_mode");
            let child_key: String = r.get("child_key");
            let obs_raw: String = r.get("observed_at");
            let mode: UsageAccountingMode = parse_enum(&mode_raw)?;
            out.push(UsageSample {
                id: r.get("id"),
                seat_id: r.get("seat_id"),
                harness: parse_enum(&h_raw)?,
                model_slug: r.get("model_slug"),
                harness_turn_id: r.get("harness_turn_id"),
                child_id: if child_key.is_empty() {
                    None
                } else {
                    Some(child_key.clone())
                },
                child_key,
                source_frame_id: r.get("source_frame_id"),
                accounting_mode: mode,
                input_tokens: r.get("input_tokens"),
                output_tokens: r.get("output_tokens"),
                cache_read_tokens: r.get("cache_read_tokens"),
                cache_write_tokens: r.get("cache_write_tokens"),
                estimated_cost_usd: r.get("estimated_cost_usd"),
                is_cumulative: mode == UsageAccountingMode::CumulativeWatermark,
                observed_at: parse_rfc3339(&obs_raw)?,
            });
        }
        Ok(out)
    }

    /// Ledger 3: Live Session Context Window Fill (fenced by `(daemon_epoch, conn_gen)`).
    pub async fn upsert_session_context(&self, metrics: &SessionContextMetrics) -> CoreResult<()> {
        let clamped_ratio = metrics.fill_ratio.clamp(0.0, 1.0);
        sqlx::query(
            "INSERT INTO session_context_metrics (seat_id, harness_session_id, daemon_epoch, conn_gen, context_tokens_used, context_window_limit, fill_ratio, updated_at, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(seat_id, harness_session_id) DO UPDATE SET
               daemon_epoch = excluded.daemon_epoch,
               conn_gen = excluded.conn_gen,
               context_tokens_used = excluded.context_tokens_used,
               context_window_limit = excluded.context_window_limit,
               fill_ratio = excluded.fill_ratio,
               updated_at = excluded.updated_at,
               updated_at_ms = excluded.updated_at_ms
             WHERE excluded.daemon_epoch > session_context_metrics.daemon_epoch
                OR (excluded.daemon_epoch = session_context_metrics.daemon_epoch AND excluded.conn_gen >= session_context_metrics.conn_gen)",
        )
        .bind(&metrics.seat_id)
        .bind(&metrics.harness_session_id)
        .bind(metrics.daemon_epoch)
        .bind(metrics.conn_gen)
        .bind(metrics.context_tokens_used)
        .bind(metrics.context_window_limit)
        .bind(clamped_ratio)
        .bind(metrics.updated_at.to_rfc3339())
        .bind(metrics.updated_at.timestamp_millis())
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    pub async fn list_session_contexts(&self) -> CoreResult<Vec<SessionContextMetrics>> {
        let rows = sqlx::query(
            "SELECT seat_id, harness_session_id, daemon_epoch, conn_gen, context_tokens_used, context_window_limit, fill_ratio, updated_at
             FROM session_context_metrics ORDER BY updated_at_ms DESC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let upd_raw: String = r.get("updated_at");
            out.push(SessionContextMetrics {
                seat_id: r.get("seat_id"),
                harness_session_id: r.get("harness_session_id"),
                daemon_epoch: r.get("daemon_epoch"),
                conn_gen: r.get("conn_gen"),
                context_tokens_used: r.get("context_tokens_used"),
                context_window_limit: r.get("context_window_limit"),
                fill_ratio: r.get("fill_ratio"),
                updated_at: parse_rfc3339(&upd_raw)?,
            });
        }
        Ok(out)
    }

    /// Ledger 4a: Appends an immutable reward event (`reward_events` triggers block UPDATE/DELETE).
    pub async fn append_reward_event(&self, reward: &RewardEvent) -> CoreResult<()> {
        self.append_reward_event_authorized(&crate::policy::Principal::Desktop, reward)
            .await
    }

    /// Ledger 4a (authorized): Verifies remote grant/scope INSIDE the reward write transaction (P0-07).
    pub async fn append_reward_event_authorized(
        &self,
        principal: &crate::policy::Principal,
        reward: &RewardEvent,
    ) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            None,
            Some(&reward.seat_id),
        )
        .await?;
        sqlx::query(
            "INSERT INTO reward_events (reward_id, harness, model_slug, canonical_model_family, seat_id, amount, snack_type, rating, note, created_at, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&reward.reward_id)
        .bind(enum_str(&reward.harness)?)
        .bind(&reward.model_slug)
        .bind(&reward.canonical_model_family)
        .bind(&reward.seat_id)
        .bind(reward.amount)
        .bind(enum_str(&reward.snack_type)?)
        .bind(reward.rating.map(i64::from))
        .bind(&reward.note)
        .bind(reward.created_at.to_rfc3339())
        .bind(reward.created_at.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Ledger 4b: Derived aggregate view (`coins_balance` is strictly `SUM(amount)`).
    pub async fn list_model_careers(&self) -> CoreResult<Vec<ModelCareerView>> {
        let rows = sqlx::query(
            "SELECT canonical_model_family, coins_balance, total_rewards_count, average_rating, last_rewarded_at
             FROM model_career_view ORDER BY coins_balance DESC, canonical_model_family ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let last_raw: Option<String> = r.get("last_rewarded_at");
            out.push(ModelCareerView {
                canonical_model_family: r.get("canonical_model_family"),
                coins_balance: r.get("coins_balance"),
                total_rewards_count: r.get("total_rewards_count"),
                average_rating: r.get("average_rating"),
                last_rewarded_at: last_raw.as_deref().map(parse_rfc3339).transpose()?,
            });
        }
        Ok(out)
    }
}
