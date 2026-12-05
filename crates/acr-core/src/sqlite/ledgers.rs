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

use crate::runtime::{SessionFence, ThreadScope};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

const QUOTA_HISTORY_INSERT: &str = "
    INSERT INTO quota_history (provider, account_id, limit_bucket, utilization, resets_at,
        observed_at, observed_at_ms, source, confidence)
    SELECT q.provider, q.account_id, q.limit_bucket, q.utilization, q.resets_at,
        q.observed_at, q.observed_at_ms, q.source, q.confidence
    FROM account_quotas q LEFT JOIN quota_history last ON last.history_id = (
        SELECT h.history_id FROM quota_history h WHERE h.provider = q.provider
            AND h.account_id = q.account_id AND h.limit_bucket = q.limit_bucket
        ORDER BY h.observed_at_ms DESC, h.history_id DESC LIMIT 1
    )
    WHERE q.provider = ? AND q.account_id = ? AND q.limit_bucket = ?
        AND (last.history_id IS NULL OR q.observed_at_ms - last.observed_at_ms >= 1800000
            OR (q.utilization IS NULL) != (last.utilization IS NULL)
            OR ABS(q.utilization - last.utilization) >= 0.004999999999)";

pub(super) fn check_deadline(deadline: Option<tokio::time::Instant>) -> CoreResult<()> {
    if deadline.is_some_and(|d| tokio::time::Instant::now() >= d) {
        return Err(CoreError::Storage("startup drain deadline elapsed".into()));
    }
    Ok(())
}

/// Runs a deadline-bounded SQLite transaction inside a cancellation-independent store-owned task
/// (`R15/R16 P1/P2`):
/// - Acquires a store-wide 1-permit `Semaphore` under `deadline` BEFORE spawning and holds the
///   permit inside the task through commit/rollback so concurrent seat drains can never queue
///   more than ONE detached write (`R16 P2 #2`).
/// - Never cancels `pool.begin()` mid-ping and never bypasses explicit `tx.rollback().await`.
/// - Invokes `on_committed` strictly after `tx.commit().await` succeeds, even if the commit
///   completes slightly after the caller's deadline (`R16 P2 #4`).
pub(super) async fn run_bounded_store_write<F, Fut>(
    gate: &std::sync::Arc<tokio::sync::Semaphore>,
    deadline: Option<tokio::time::Instant>,
    on_committed: Option<Box<dyn FnOnce() + Send + 'static>>,
    work: F,
) -> CoreResult<()>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: std::future::Future<Output = CoreResult<()>> + Send + 'static,
{
    check_deadline(deadline)?;
    let Some(d) = deadline else {
        let res = work().await;
        if res.is_ok() {
            if let Some(cb) = on_committed {
                cb();
            }
        }
        return res;
    };
    let permit = tokio::select! {
        biased;
        _ = tokio::time::sleep_until(d) => {
            return Err(CoreError::Storage("startup drain deadline elapsed".into()));
        }
        res = std::sync::Arc::clone(gate).acquire_owned() => {
            res.map_err(|_| CoreError::Storage("startup write gate closed".into()))?
        }
    };
    check_deadline(Some(d))?;
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let _permit = permit;
        let res = work().await;
        if res.is_ok() {
            if let Some(cb) = on_committed {
                cb();
            }
        }
        let _ = done_tx.send(res);
    });
    tokio::select! {
        biased;
        _ = tokio::time::sleep_until(d) => {
            Err(CoreError::Storage("startup drain deadline elapsed".into()))
        }
        res = done_rx => match res {
            Ok(inner) => inner,
            Err(_) => Err(CoreError::Storage("startup store write task aborted".into())),
        },
    }
}

/// Begins an explicit SQLite transaction inside a cancellation-independent store task (`R15 P1/P2`).
/// Never wraps `pool.begin()` in an external `select!`: completes checkout cleanly and rolls back
/// immediately if `deadline` elapsed during checkout so the connection returns intact to the pool!
pub(super) async fn begin_tx_owned(
    pool: &sqlx::SqlitePool,
    deadline: Option<tokio::time::Instant>,
) -> CoreResult<sqlx::Transaction<'static, sqlx::Sqlite>> {
    check_deadline(deadline)?;
    let tx = pool
        .begin()
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    if let Err(err) = check_deadline(deadline) {
        let _ = tx.rollback().await;
        return Err(err);
    }
    Ok(tx)
}

pub(super) fn quota_account<'a>(provider: &str, account_id: &'a str) -> &'a str {
    match provider {
        "openai-codex" if account_id.starts_with("codex-seat-") => "local",
        "anthropic" if account_id.starts_with("claude-seat-") => "local",
        _ => account_id,
    }
}

impl SqliteStore {
    /// Ledger 1: Upserts a provider account quota window (`five_hour`, `seven_day`, etc.).
    pub async fn upsert_account_quota(&self, record: &AccountQuotaRecord) -> CoreResult<()> {
        self.upsert_account_quota_before_deadline(record, None, None)
            .await
    }

    /// Deadline-aware variant of `upsert_account_quota` (`R14/R15/R16 P1/P2`):
    /// Uses a semaphore-gated cancellation-independent store-owned task + explicit transaction,
    /// building and binding the SQL query BEFORE the final pre-execute and pre-commit checks, and
    /// firing `on_committed` strictly after confirmed `tx.commit().await`.
    pub async fn upsert_account_quota_before_deadline(
        &self,
        record: &AccountQuotaRecord,
        deadline: Option<tokio::time::Instant>,
        on_committed: Option<Box<dyn FnOnce() + Send + 'static>>,
    ) -> CoreResult<()> {
        let pool = self.pool.clone();
        let mut record = record.clone();
        record.account_id = quota_account(&record.provider, &record.account_id).to_owned();
        run_bounded_store_write(&self.startup_write_gate, deadline, on_committed, move || async move {
            let resets_at = record.resets_at.map(|t| t.to_rfc3339());
            let resets_at_ms = record.resets_at.map(|t| t.timestamp_millis());
            let observed_at_rfc = record.observed_at.to_rfc3339();
            let observed_at_ms = record.observed_at.timestamp_millis();
            let confidence_str = enum_str(&record.confidence)?;
            let mut tx = begin_tx_owned(&pool, deadline).await?;
            let q = sqlx::query(
                "INSERT INTO account_quotas (provider, account_id, limit_bucket, utilization, resets_at, resets_at_ms, source, observed_at, observed_at_ms, confidence)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(provider, account_id, limit_bucket) DO UPDATE SET
                   utilization = excluded.utilization,
                   resets_at = excluded.resets_at,
                   resets_at_ms = excluded.resets_at_ms,
                   source = excluded.source,
                   observed_at = excluded.observed_at,
                   observed_at_ms = excluded.observed_at_ms,
                   confidence = excluded.confidence
                 WHERE excluded.observed_at_ms >= account_quotas.observed_at_ms",
            )
            .bind(&record.provider)
            .bind(&record.account_id)
            .bind(&record.limit_bucket)
            .bind(record.utilization)
            .bind(&resets_at)
            .bind(resets_at_ms)
            .bind(&record.source)
            .bind(&observed_at_rfc)
            .bind(observed_at_ms)
            .bind(&confidence_str);
            if let Err(err) = check_deadline(deadline) {
                let _ = tx.rollback().await;
                return Err(err);
            }
            let affected = match q.execute(&mut *tx).await {
                Ok(result) => result.rows_affected(),
                Err(error) => {
                    let _ = tx.rollback().await;
                    return Err(CoreError::Storage(error.to_string()));
                }
            };
            if affected != 0 {
                let history = sqlx::query(QUOTA_HISTORY_INSERT)
                    .bind(&record.provider).bind(&record.account_id).bind(&record.limit_bucket);
                if let Err(err) = check_deadline(deadline) {
                    let _ = tx.rollback().await;
                    return Err(err);
                }
                if let Err(error) = history.execute(&mut *tx).await {
                    let _ = tx.rollback().await;
                    return Err(CoreError::Storage(error.to_string()));
                }
            }
            if let Err(err) = check_deadline(deadline) {
                let _ = tx.rollback().await;
                return Err(err);
            }
            tx.commit()
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            Ok(())
        })
        .await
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
        self.record_usage_sample_before_deadline(sample, None, None, None)
            .await
    }

    /// Deadline-aware variant of `record_usage_sample` (`R14/R15/R16 P1/P2`):
    /// Uses a semaphore-gated cancellation-independent store-owned task + explicit transaction,
    /// building/binding every SQL statement AND generating UUIDs BEFORE each final deadline check,
    /// backfilling baselines from legacy v4 cumulative rows if no `__watermark__` row exists yet,
    /// and firing `on_committed` strictly after confirmed `tx.commit().await`.
    pub async fn record_usage_sample_before_deadline(
        &self,
        sample: &UsageSample,
        connection_id: Option<&str>,
        deadline: Option<tokio::time::Instant>,
        on_committed: Option<Box<dyn FnOnce() + Send + 'static>>,
    ) -> CoreResult<()> {
        let pool = self.pool.clone();
        let sample = sample.clone();
        let connection_id = connection_id.map(str::to_owned);
        run_bounded_store_write(&self.startup_write_gate, deadline, on_committed, move || async move {
            let child_key = if sample.child_key.is_empty() {
                sample.child_id.clone().unwrap_or_default()
            } else {
                sample.child_key.clone()
            };
            let mode_str = enum_str(&sample.accounting_mode)?;
            let harness_str = enum_str(&sample.harness)?;
            let obs_rfc = sample.observed_at.to_rfc3339();
            let obs_ms = sample.observed_at.timestamp_millis();

            match sample.accounting_mode {
                UsageAccountingMode::Delta => {
                    // Exact idempotency on `(seat_id, harness_turn_id, child_key, source_frame_id)`.
                    let safe_turn = if sample.harness_turn_id == "__watermark__" {
                        "delta-turn"
                    } else {
                        sample.harness_turn_id.as_str()
                    };
                    let mut tx = begin_tx_owned(&pool, deadline).await?;
                    let q = sqlx::query(
                        "INSERT OR IGNORE INTO usage_samples (id, seat_id, harness, model_slug, actual_model, connection_id, harness_turn_id, child_key, source_frame_id, accounting_mode, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, observed_at, observed_at_ms)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    )
                    .bind(&sample.id)
                    .bind(&sample.seat_id)
                    .bind(&harness_str)
                    .bind(&sample.model_slug)
                    .bind(&sample.actual_model)
                    .bind(&connection_id)
                    .bind(safe_turn)
                    .bind(&child_key)
                    .bind(&sample.source_frame_id)
                    .bind(&mode_str)
                    .bind(sample.input_tokens)
                    .bind(sample.output_tokens)
                    .bind(sample.cache_read_tokens)
                    .bind(sample.cache_write_tokens)
                    .bind(sample.estimated_cost_usd)
                    .bind(&obs_rfc)
                    .bind(obs_ms);
                    if let Err(err) = check_deadline(deadline) {
                        let _ = tx.rollback().await;
                        return Err(err);
                    }
                    if let Err(e) = q.execute(&mut *tx).await {
                        let _ = tx.rollback().await;
                        return Err(CoreError::Storage(e.to_string()));
                    }
                    if let Err(err) = check_deadline(deadline) {
                        let _ = tx.rollback().await;
                        return Err(err);
                    }
                    tx.commit()
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                }
                UsageAccountingMode::CumulativeWatermark => {
                    let mut tx = begin_tx_owned(&pool, deadline).await?;
                    let q_prev = sqlx::query(
                        "SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd
                         FROM usage_samples
                         WHERE seat_id = ?
                           AND harness_turn_id = '__watermark__'
                           AND child_key = ?
                           AND source_frame_id = ?",
                    )
                    .bind(&sample.seat_id)
                    .bind(&child_key)
                    .bind(&sample.source_frame_id);
                    if let Err(err) = check_deadline(deadline) {
                        let _ = tx.rollback().await;
                        return Err(err);
                    }
                    let prev = match q_prev.fetch_optional(&mut *tx).await {
                        Ok(row) => row,
                        Err(e) => {
                            let _ = tx.rollback().await;
                            return Err(CoreError::Storage(e.to_string()));
                        }
                    };

                    let (prev_in, prev_out, prev_cr, prev_cw, prev_cost) = match prev {
                        Some(row) => (
                            row.get::<i64, _>("input_tokens").max(0),
                            row.get::<i64, _>("output_tokens").max(0),
                            row.get::<i64, _>("cache_read_tokens").max(0),
                            row.get::<i64, _>("cache_write_tokens").max(0),
                            row.get::<Option<f64>, _>("estimated_cost_usd")
                                .filter(|v| v.is_finite() && *v > 0.0)
                                .unwrap_or(0.0),
                        ),
                        None => {
                            // R16 P1: If no `__watermark__` row exists yet for this durable stream
                            // (e.g. legacy v4 DB rows stored under `codex-tu-g<conn_gen>-*` or
                            // legacy cumulative rows with `harness_turn_id != '__watermark__'`),
                            // derive the initial baseline from matching legacy rows so resuming an
                            // upgraded Codex thread NEVER double-counts prior tokens!
                            let durable_codex_tid = sample
                                .source_frame_id
                                .strip_prefix("codex-thread-")
                                .and_then(|s| s.strip_suffix("-cum"))
                                .filter(|s| !s.is_empty());
                            let legacy_row = if let Some(tid) = durable_codex_tid {
                                let is_child_tid = !child_key.is_empty() && child_key == tid;
                                let q_legacy = sqlx::query(
                                    "WITH matched AS (
                                         SELECT
                                             u.input_tokens,
                                             u.output_tokens,
                                             u.cache_read_tokens,
                                             u.cache_write_tokens,
                                             u.estimated_cost_usd,
                                             u.source_frame_id,
                                             u.observed_at,
                                             (
                                                 SELECT hs2.connection_id
                                                 FROM harness_sessions hs2
                                                 WHERE hs2.seat_id = u.seat_id
                                                   AND u.source_frame_id LIKE ('codex-tu-g' || hs2.conn_gen || '-%')
                                                   AND hs2.created_at_ms <= u.observed_at_ms
                                                 ORDER BY hs2.created_at_ms DESC, hs2.daemon_epoch DESC, hs2.connection_id DESC
                                                 LIMIT 1
                                             ) AS matched_conn_id
                                         FROM usage_samples u
                                         WHERE u.seat_id = ?
                                           AND u.child_key = ?
                                           AND u.accounting_mode = 'cumulative_watermark'
                                           AND u.harness_turn_id != '__watermark__'
                                     )
                                     SELECT
                                         MAX(m.input_tokens) AS input_tokens,
                                         MAX(m.output_tokens) AS output_tokens,
                                         MAX(m.cache_read_tokens) AS cache_read_tokens,
                                         MAX(m.cache_write_tokens) AS cache_write_tokens,
                                         MAX(m.estimated_cost_usd) AS estimated_cost_usd
                                     FROM matched m
                                     LEFT JOIN harness_sessions hs
                                       ON hs.connection_id = m.matched_conn_id
                                     WHERE m.source_frame_id = ?
                                        OR (? AND m.source_frame_id LIKE 'codex-tu-g%')
                                        OR (
                                            m.source_frame_id LIKE 'codex-tu-g%'
                                            AND hs.harness_session_id = ?
                                            AND (hs.closed_at IS NULL OR julianday(m.observed_at) <= julianday(hs.closed_at))
                                        )",
                                )
                                .bind(&sample.seat_id)
                                .bind(&child_key)
                                .bind(&sample.source_frame_id)
                                .bind(is_child_tid)
                                .bind(tid);
                                if let Err(err) = check_deadline(deadline) {
                                    let _ = tx.rollback().await;
                                    return Err(err);
                                }
                                match q_legacy.fetch_optional(&mut *tx).await {
                                    Ok(row) => row,
                                    Err(e) => {
                                        let _ = tx.rollback().await;
                                        return Err(CoreError::Storage(e.to_string()));
                                    }
                                }
                            } else {
                                let q_legacy = sqlx::query(
                                    "SELECT
                                        MAX(input_tokens) AS input_tokens,
                                        MAX(output_tokens) AS output_tokens,
                                        MAX(cache_read_tokens) AS cache_read_tokens,
                                        MAX(cache_write_tokens) AS cache_write_tokens,
                                        MAX(estimated_cost_usd) AS estimated_cost_usd
                                     FROM usage_samples
                                     WHERE seat_id = ?
                                       AND child_key = ?
                                       AND source_frame_id = ?
                                       AND accounting_mode = 'cumulative_watermark'
                                       AND harness_turn_id != '__watermark__'",
                                )
                                .bind(&sample.seat_id)
                                .bind(&child_key)
                                .bind(&sample.source_frame_id);
                                if let Err(err) = check_deadline(deadline) {
                                    let _ = tx.rollback().await;
                                    return Err(err);
                                }
                                match q_legacy.fetch_optional(&mut *tx).await {
                                    Ok(row) => row,
                                    Err(e) => {
                                        let _ = tx.rollback().await;
                                        return Err(CoreError::Storage(e.to_string()));
                                    }
                                }
                            };
                            match legacy_row {
                                Some(row) => (
                                    row.get::<Option<i64>, _>("input_tokens")
                                        .unwrap_or(0)
                                        .max(0),
                                    row.get::<Option<i64>, _>("output_tokens")
                                        .unwrap_or(0)
                                        .max(0),
                                    row.get::<Option<i64>, _>("cache_read_tokens")
                                        .unwrap_or(0)
                                        .max(0),
                                    row.get::<Option<i64>, _>("cache_write_tokens")
                                        .unwrap_or(0)
                                        .max(0),
                                    row.get::<Option<f64>, _>("estimated_cost_usd")
                                        .filter(|v| v.is_finite() && *v > 0.0)
                                        .unwrap_or(0.0),
                                ),
                                None => (0, 0, 0, 0, 0.0),
                            }
                        }
                    };

                    let new_in = sample.input_tokens.max(0);
                    let new_out = sample.output_tokens.max(0);
                    let new_cr = sample.cache_read_tokens.max(0);
                    let new_cw = sample.cache_write_tokens.max(0);
                    let new_cost_opt = sample
                        .estimated_cost_usd
                        .filter(|v| v.is_finite() && *v >= 0.0);

                    let delta_in = new_in.saturating_sub(prev_in).max(0);
                    let delta_out = new_out.saturating_sub(prev_out).max(0);
                    let delta_cr = new_cr.saturating_sub(prev_cr).max(0);
                    let delta_cw = new_cw.saturating_sub(prev_cw).max(0);
                    let delta_cost_opt = new_cost_opt.and_then(|c| {
                        let d = c - prev_cost;
                        if d > 0.0 {
                            Some(d)
                        } else {
                            None
                        }
                    });

                    let wm_in = new_in.max(prev_in);
                    let wm_out = new_out.max(prev_out);
                    let wm_cr = new_cr.max(prev_cr);
                    let wm_cw = new_cw.max(prev_cw);
                    let wm_cost_opt = match (new_cost_opt, prev_cost > 0.0) {
                        (Some(c), true) => Some(c.max(prev_cost)),
                        (Some(c), false) => Some(c),
                        (None, true) => Some(prev_cost),
                        (None, false) => None,
                    };

                    let wm_id = format!(
                        "wm:{}:{}:{}",
                        sample.seat_id, child_key, sample.source_frame_id
                    );
                    let q_wm = sqlx::query(
                        "INSERT INTO usage_samples (id, seat_id, harness, model_slug, actual_model, connection_id, harness_turn_id, child_key, source_frame_id, accounting_mode, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, observed_at, observed_at_ms)
                         VALUES (?, ?, ?, ?, ?, ?, '__watermark__', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(seat_id, harness_turn_id, child_key, source_frame_id) DO UPDATE SET
                           input_tokens = MAX(input_tokens, excluded.input_tokens),
                           output_tokens = MAX(output_tokens, excluded.output_tokens),
                           cache_read_tokens = MAX(cache_read_tokens, excluded.cache_read_tokens),
                           cache_write_tokens = MAX(cache_write_tokens, excluded.cache_write_tokens),
                           estimated_cost_usd = CASE
                             WHEN excluded.estimated_cost_usd IS NULL THEN estimated_cost_usd
                             WHEN estimated_cost_usd IS NULL THEN excluded.estimated_cost_usd
                             ELSE MAX(estimated_cost_usd, excluded.estimated_cost_usd)
                           END,
                           observed_at = excluded.observed_at,
                           observed_at_ms = excluded.observed_at_ms",
                    )
                    .bind(&wm_id)
                    .bind(&sample.seat_id)
                    .bind(&harness_str)
                    .bind(&sample.model_slug)
                    .bind(&sample.actual_model)
                    .bind(&connection_id)
                    .bind(&child_key)
                    .bind(&sample.source_frame_id)
                    .bind(&mode_str)
                    .bind(wm_in)
                    .bind(wm_out)
                    .bind(wm_cr)
                    .bind(wm_cw)
                    .bind(wm_cost_opt)
                    .bind(&obs_rfc)
                    .bind(obs_ms);
                    if let Err(err) = check_deadline(deadline) {
                        let _ = tx.rollback().await;
                        return Err(err);
                    }
                    if let Err(e) = q_wm.execute(&mut *tx).await {
                        let _ = tx.rollback().await;
                        return Err(CoreError::Storage(e.to_string()));
                    }

                    if delta_in > 0
                        || delta_out > 0
                        || delta_cr > 0
                        || delta_cw > 0
                        || delta_cost_opt.is_some()
                    {
                        // Generate UUID + build & bind query BEFORE the final pre-execute clock check!
                        let nonce = uuid::Uuid::new_v4().simple().to_string();
                        let inc_id = format!("wm-inc-{nonce}");
                        let inc_frame = format!("{}#inc#{nonce}", sample.source_frame_id);
                        let inc_turn = if sample.harness_turn_id == "__watermark__" {
                            "watermark-inc".to_string()
                        } else {
                            sample.harness_turn_id.clone()
                        };
                        let q_inc = sqlx::query(
                            "INSERT INTO usage_samples (id, seat_id, harness, model_slug, actual_model, connection_id, harness_turn_id, child_key, source_frame_id, accounting_mode, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, observed_at, observed_at_ms)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'delta', ?, ?, ?, ?, ?, ?, ?)",
                        )
                        .bind(&inc_id)
                        .bind(&sample.seat_id)
                        .bind(&harness_str)
                        .bind(&sample.model_slug)
                    .bind(&sample.actual_model)
                    .bind(&connection_id)
                        .bind(&inc_turn)
                        .bind(&child_key)
                        .bind(&inc_frame)
                        .bind(delta_in)
                        .bind(delta_out)
                        .bind(delta_cr)
                        .bind(delta_cw)
                        .bind(delta_cost_opt)
                        .bind(&obs_rfc)
                        .bind(obs_ms);
                        if let Err(err) = check_deadline(deadline) {
                            let _ = tx.rollback().await;
                            return Err(err);
                        }
                        if let Err(e) = q_inc.execute(&mut *tx).await {
                            let _ = tx.rollback().await;
                            return Err(CoreError::Storage(e.to_string()));
                        }
                    }

                    if let Err(err) = check_deadline(deadline) {
                        let _ = tx.rollback().await;
                        return Err(err);
                    }
                    tx.commit()
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                }
            }
            Ok(())
        })
        .await
    }

    pub async fn record_turn_model(
        &self,
        fence: &SessionFence,
        scope: &ThreadScope,
        turn_id: &str,
        actual_model: &str,
        deadline: Option<tokio::time::Instant>,
    ) -> CoreResult<()> {
        let pool = self.pool.clone();
        let fence = fence.clone();
        let thread_key = scope.storage_key();
        let turn_id = turn_id.to_owned();
        let actual_model = actual_model.to_owned();
        run_bounded_store_write(&self.startup_write_gate, deadline, None, move || async move {
            let mut tx = begin_tx_owned(&pool, deadline).await?;
            let query = sqlx::query(
                "INSERT INTO turn_models (connection_id, target_thread_key, harness_turn_id, actual_model)
                 SELECT connection_id, ?, ?, ? FROM harness_sessions
                 WHERE connection_id = ? AND seat_id = ? AND daemon_epoch = ?
                   AND conn_gen = ? AND closed_at IS NULL
                 ON CONFLICT(connection_id, target_thread_key, harness_turn_id)
                 DO UPDATE SET actual_model = excluded.actual_model",
            )
            .bind(thread_key)
            .bind(turn_id)
            .bind(actual_model)
            .bind(&fence.connection_id)
            .bind(&fence.seat_id)
            .bind(fence.daemon_epoch)
            .bind(fence.conn_gen);
            if let Err(err) = check_deadline(deadline) {
                let _ = tx.rollback().await;
                return Err(err);
            }
            if let Err(err) = query.execute(&mut *tx).await {
                let _ = tx.rollback().await;
                return Err(CoreError::Storage(err.to_string()));
            }
            if let Err(err) = check_deadline(deadline) {
                let _ = tx.rollback().await;
                return Err(err);
            }
            tx.commit().await.map_err(|err| CoreError::Storage(err.to_string()))
        })
        .await
    }

    pub async fn list_usage_samples(&self, limit: u32) -> CoreResult<Vec<UsageSample>> {
        let rows = sqlx::query(
            "SELECT u.*, COALESCE(u.actual_model, m.actual_model) AS reported_model
             FROM usage_samples u
             LEFT JOIN turn_models m ON m.connection_id = u.connection_id
               AND m.harness_turn_id = u.harness_turn_id
               AND m.target_thread_key = CASE WHEN u.child_key = '' THEN 'lead' ELSE 'child:' || u.child_key END
             WHERE u.harness_turn_id != '__watermark__'
             ORDER BY u.observed_at_ms DESC LIMIT ?",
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
                actual_model: r.get("reported_model"),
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
                cost_source: parse_enum(r.get("cost_source"))?,
                is_cumulative: mode == UsageAccountingMode::CumulativeWatermark,
                observed_at: parse_rfc3339(&obs_raw)?,
            });
        }
        Ok(out)
    }

    /// Ledger 3: Live Session Context Window Fill (fenced by `(daemon_epoch, conn_gen)`).
    pub async fn upsert_session_context(&self, metrics: &SessionContextMetrics) -> CoreResult<()> {
        self.upsert_session_context_before_deadline(metrics, None, None)
            .await
    }

    /// Deadline-aware variant of `upsert_session_context` (`R14/R15/R16 P1/P2`).
    pub async fn upsert_session_context_before_deadline(
        &self,
        metrics: &SessionContextMetrics,
        deadline: Option<tokio::time::Instant>,
        on_committed: Option<Box<dyn FnOnce() + Send + 'static>>,
    ) -> CoreResult<()> {
        let pool = self.pool.clone();
        let metrics = metrics.clone();
        run_bounded_store_write(&self.startup_write_gate, deadline, on_committed, move || async move {
            let clamped_ratio = metrics.fill_ratio.clamp(0.0, 1.0);
            let updated_rfc = metrics.updated_at.to_rfc3339();
            let updated_ms = metrics.updated_at.timestamp_millis();
            let mut tx = begin_tx_owned(&pool, deadline).await?;
            let q = sqlx::query(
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
            .bind(&updated_rfc)
            .bind(updated_ms);
            if let Err(err) = check_deadline(deadline) {
                let _ = tx.rollback().await;
                return Err(err);
            }
            if let Err(e) = q.execute(&mut *tx).await {
                let _ = tx.rollback().await;
                return Err(CoreError::Storage(e.to_string()));
            }
            if let Err(err) = check_deadline(deadline) {
                let _ = tx.rollback().await;
                return Err(err);
            }
            tx.commit()
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            Ok(())
        })
        .await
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
