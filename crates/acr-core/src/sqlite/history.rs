use chrono::{DateTime, Utc};
use serde::{de::DeserializeOwned, Serialize};
use sqlx::sqlite::SqliteRow;
use sqlx::{QueryBuilder, Row, Sqlite};

use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::history::*;
use crate::ledgers::AccountQuotaRecord;
use crate::redaction::redact_sensitive_text;
use crate::runtime::{SessionFence, ThreadScope};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

const TURN_APPROVAL_MATCH: &str =
    "a.connection_id = o.connection_id AND a.turn_id = o.harness_turn_id
     AND COALESCE(a.child_id, '') = CASE WHEN o.target_thread_key = 'lead'
         THEN '' ELSE substr(o.target_thread_key, 7) END";

const TURN_USAGE_MATCH: &str =
    "u.seat_id = o.seat_id AND u.harness_turn_id = o.harness_turn_id
     AND u.harness_turn_id != '__watermark__'
     AND u.child_key = CASE WHEN o.target_thread_key = 'lead' THEN '' ELSE substr(o.target_thread_key, 7) END
     AND (u.connection_id = o.connection_id OR (u.connection_id IS NULL
         AND u.observed_at_ms >= o.created_at_ms
         AND u.observed_at_ms <= COALESCE(o.terminal_at_ms, u.observed_at_ms)
         AND EXISTS (SELECT 1 FROM harness_sessions hs
             WHERE hs.connection_id = o.connection_id AND u.observed_at_ms >= hs.created_at_ms
                 AND (hs.closed_at IS NULL OR u.observed_at_ms <= CAST(unixepoch(hs.closed_at, 'subsec') * 1000 AS INTEGER)))))";

pub(super) fn storage(error: sqlx::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

pub(super) fn invalid(reason: &str) -> CoreError {
    CoreError::rejected(RejectionCode::InvalidInput, reason)
}

pub(super) fn page_limit(limit: Option<u32>) -> CoreResult<usize> {
    match limit.unwrap_or(50) {
        limit @ 1..=200 => Ok(limit as usize),
        _ => Err(invalid("history limit must be between 1 and 200")),
    }
}

pub(super) fn encode_cursor<T: Serialize>(key: &T) -> CoreResult<String> {
    Ok(hex::encode(serde_json::to_vec(key)?))
}

pub(super) async fn history_scopes(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    principal: &crate::policy::Principal,
    project: Option<&str>,
    seat: Option<&str>,
) -> CoreResult<(Option<Vec<String>>, Option<Vec<String>>)> {
    use crate::policy::Principal;

    match principal {
        Principal::Desktop => Ok((None, None)),
        Principal::RemoteDevice { device_id, .. } => {
            super::devices::verify_remote_grant_and_scope_tx(
                tx,
                principal,
                "companion:read",
                project,
                seat,
            )
            .await?;
            let scopes: String = sqlx::query_scalar(
                "SELECT scopes_json FROM device_grants WHERE device_id = ? AND revoked_at IS NULL",
            )
            .bind(device_id)
            .fetch_one(&mut **tx)
            .await
            .map_err(storage)?;
            Ok(Principal::RemoteDevice {
                device_id: device_id.clone(),
                scopes: serde_json::from_str(&scopes)?,
            }
            .resource_scopes())
        }
        _ => Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "history requires an authenticated user",
        )),
    }
}

pub(super) fn decode_cursor<T: DeserializeOwned>(cursor: Option<&str>) -> CoreResult<Option<T>> {
    cursor
        .map(|value| {
            if value.len() > 4096 {
                return Err(invalid("history cursor is too large"));
            }
            let decoded = hex::decode(value).map_err(|_| invalid("invalid history cursor"))?;
            serde_json::from_slice(&decoded).map_err(|_| invalid("invalid history cursor"))
        })
        .transpose()
}

pub(super) fn paged<T, F, K>(
    mut rows: Vec<SqliteRow>,
    limit: usize,
    key: K,
    convert: F,
) -> CoreResult<HistoryPage<T>>
where
    F: Fn(&SqliteRow) -> CoreResult<T>,
    K: Fn(&SqliteRow) -> CoreResult<String>,
{
    let cursor = if rows.len() > limit {
        rows.truncate(limit);
        rows.last().map(key).transpose()?
    } else {
        None
    };
    Ok(HistoryPage {
        items: rows.iter().map(convert).collect::<CoreResult<_>>()?,
        next_cursor: cursor,
    })
}

fn id_cursor(row: &SqliteRow, time: &str, id: &str) -> CoreResult<String> {
    encode_cursor(&(row.get::<i64, _>(time), row.get::<String, _>(id)))
}

fn timestamp(milliseconds: i64) -> CoreResult<DateTime<Utc>> {
    DateTime::from_timestamp_millis(milliseconds)
        .ok_or_else(|| CoreError::Storage("invalid history timestamp".into()))
}

fn interval(from: Option<DateTime<Utc>>, to: Option<DateTime<Utc>>) -> CoreResult<()> {
    if from.zip(to).is_some_and(|(from, to)| from >= to) {
        return Err(invalid("history from must be before to"));
    }
    Ok(())
}

fn optional_matches<'a>(
    sql: &mut QueryBuilder<'a, Sqlite>,
    column: &'static str,
    value: Option<&'a str>,
) {
    if let Some(value) = value {
        sql.push(" AND ").push(column).push(" = ").push_bind(value);
    }
}

pub(super) fn enum_filter<T: Serialize>(
    sql: &mut QueryBuilder<'_, Sqlite>,
    column: &'static str,
    values: Option<&[T]>,
) -> CoreResult<()> {
    if let Some(values) = values {
        if values.len() > 32 {
            return Err(invalid("too many history filter values"));
        }
        sql.push(" AND ")
            .push(column)
            .push(" IN (SELECT value FROM json_each(")
            .push_bind(serde_json::to_string(values)?)
            .push("))");
    }
    Ok(())
}

fn time_filter(
    sql: &mut QueryBuilder<'_, Sqlite>,
    column: &'static str,
    from: Option<DateTime<Utc>>,
    to: Option<DateTime<Utc>>,
) -> CoreResult<()> {
    interval(from, to)?;
    if let Some(from) = from {
        sql.push(" AND ")
            .push(column)
            .push(" >= ")
            .push_bind(from.timestamp_millis());
    }
    if let Some(to) = to {
        sql.push(" AND ")
            .push(column)
            .push(" < ")
            .push_bind(to.timestamp_millis());
    }
    Ok(())
}

fn time_cursor(
    sql: &mut QueryBuilder<'_, Sqlite>,
    time: &'static str,
    id: &'static str,
    cursor: Option<&str>,
) -> CoreResult<()> {
    if let Some((at, key)) = decode_cursor::<(i64, String)>(cursor)? {
        sql.push(" AND (")
            .push(time)
            .push(", ")
            .push(id)
            .push(") < (")
            .push_bind(at)
            .push(", ")
            .push_bind(key)
            .push(")");
    }
    Ok(())
}

fn decoded_enum<T: DeserializeOwned>(row: &SqliteRow, column: &str) -> CoreResult<Option<T>> {
    row.get::<Option<&str>, _>(column)
        .map(parse_enum)
        .transpose()
}

fn model_column(keys: UsageGroup) -> (&'static str, &'static str) {
    match keys {
        UsageGroup::Project => ("project", "u.project_id"),
        UsageGroup::Seat => ("seat", "u.seat_id"),
        UsageGroup::Harness => ("harness", "u.harness"),
        UsageGroup::Model => (
            "model",
            "COALESCE(u.actual_model, tm.actual_model, NULLIF(u.model_slug, ''))",
        ),
        UsageGroup::Child => ("child", "NULLIF(u.child_key, '')"),
    }
}

impl SqliteStore {
    pub async fn query_usage(&self, filter: &UsageQuery) -> CoreResult<HistoryPage<UsageRow>> {
        self.query_usage_for_principal(&crate::policy::Principal::Desktop, filter)
            .await
    }

    pub async fn query_usage_for_principal(
        &self,
        principal: &crate::policy::Principal,
        filter: &UsageQuery,
    ) -> CoreResult<HistoryPage<UsageRow>> {
        interval(Some(filter.from), Some(filter.to))?;
        if !(-840..=840).contains(&filter.utc_offset_minutes) {
            return Err(invalid("UTC offset must be between -840 and 840 minutes"));
        }
        if filter.group_by.len() > 5
            || filter
                .group_by
                .iter()
                .enumerate()
                .any(|(index, value)| filter.group_by[..index].contains(value))
        {
            return Err(invalid("usage grouping dimensions must be unique"));
        }
        let limit = page_limit(filter.limit)?;
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let (projects, seats) = history_scopes(
            &mut tx,
            principal,
            filter.project_id.as_deref(),
            filter.seat_id.as_deref(),
        )
        .await?;
        let offset = i64::from(filter.utc_offset_minutes) * 60_000;
        let width = match filter.bucket {
            UsageBucket::None => None,
            UsageBucket::Hour => Some(3_600_000i64),
            UsageBucket::Day => Some(86_400_000i64),
        };
        let mut sql = QueryBuilder::<Sqlite>::new("WITH selected AS (SELECT u.*, json_object(");
        let mut columns = sql.separated(", ");
        for group in &filter.group_by {
            let (key, column) = model_column(*group);
            columns
                .push_bind(key)
                .push_unseparated(", ")
                .push_unseparated(column);
        }
        sql.push(") AS group_keys, ");
        if let Some(width) = width {
            // Normalize the SQLite remainder for offsets on either side of the Unix epoch.
            sql.push("u.observed_at_ms - (((u.observed_at_ms + ")
                .push_bind(offset)
                .push(") % ")
                .push_bind(width)
                .push(" + ")
                .push_bind(width)
                .push(") % ")
                .push_bind(width)
                .push(")");
        } else {
            sql.push("0");
        }
        sql.push(" AS bucket_start
            FROM usage_samples u LEFT JOIN turn_models tm
            ON tm.connection_id = u.connection_id AND tm.harness_turn_id = u.harness_turn_id
                AND tm.target_thread_key = CASE WHEN u.child_key = '' THEN 'lead' ELSE 'child:' || u.child_key END
            WHERE u.harness_turn_id != '__watermark__' AND u.observed_at_ms < ")
            .push_bind(filter.to.timestamp_millis())
            .push(" AND (u.observed_at_ms >= ").push_bind(filter.from.timestamp_millis())
            .push(" OR u.accounting_mode = 'cumulative_watermark')");
        optional_matches(&mut sql, "u.project_id", filter.project_id.as_deref());
        optional_matches(&mut sql, "u.seat_id", filter.seat_id.as_deref());
        if let Some(projects) = projects {
            let allow = serde_json::to_string(&projects)?;
            sql.push(" AND u.project_id IN (SELECT value FROM json_each(")
                .push_bind(allow.clone())
                .push(
                    "))
                AND EXISTS (SELECT 1 FROM seat_instances s WHERE s.seat_id = u.seat_id
                    AND s.project_id IN (SELECT value FROM json_each(",
                )
                .push_bind(allow)
                .push(")))");
        }
        if let Some(seats) = seats {
            sql.push(" AND u.seat_id IN (SELECT value FROM json_each(")
                .push_bind(serde_json::to_string(&seats)?)
                .push("))");
        }
        sql.push("), measured AS (
            SELECT selected.*, input_tokens AS used_input, output_tokens AS used_output,
                cache_read_tokens AS used_read, cache_write_tokens AS used_write, estimated_cost_usd AS used_cost
            FROM selected WHERE accounting_mode = 'delta'
            UNION ALL
            SELECT selected.*,
                MAX(0, input_tokens - COALESCE(MAX(input_tokens) OVER prior, 0)),
                MAX(0, output_tokens - COALESCE(MAX(output_tokens) OVER prior, 0)),
                MAX(0, cache_read_tokens - COALESCE(MAX(cache_read_tokens) OVER prior, 0)),
                MAX(0, cache_write_tokens - COALESCE(MAX(cache_write_tokens) OVER prior, 0)),
                CASE WHEN estimated_cost_usd IS NULL THEN NULL
                    ELSE MAX(0.0, estimated_cost_usd - COALESCE(MAX(estimated_cost_usd) OVER prior, 0.0)) END
            FROM selected WHERE accounting_mode = 'cumulative_watermark'
            WINDOW prior AS (PARTITION BY seat_id, child_key, source_frame_id
                ORDER BY observed_at_ms, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
        ), per_turn AS (
            SELECT bucket_start, group_keys, TOTAL(used_input) AS input, TOTAL(used_output) AS output,
                TOTAL(used_read) AS cache_read, TOTAL(used_write) AS cache_write, SUM(used_cost) AS cost_usd
            FROM measured
            WHERE observed_at_ms >= ").push_bind(filter.from.timestamp_millis()).push("
            GROUP BY bucket_start, group_keys, seat_id, connection_id, harness_turn_id
        ), grouped AS (
            SELECT bucket_start, group_keys, COUNT(*) AS turns,
                CAST(TOTAL(input) AS INTEGER) AS input, CAST(TOTAL(output) AS INTEGER) AS output,
                CAST(TOTAL(cache_read) AS INTEGER) AS cache_read, CAST(TOTAL(cache_write) AS INTEGER) AS cache_write,
                SUM(cost_usd) AS cost_usd, SUM(cost_usd IS NULL) AS unpriced_turns
            FROM per_turn GROUP BY bucket_start, group_keys
        ) SELECT * FROM grouped WHERE 1 = 1");
        time_cursor(
            &mut sql,
            "bucket_start",
            "group_keys",
            filter.cursor.as_deref(),
        )?;
        sql.push(" ORDER BY bucket_start DESC, group_keys DESC LIMIT ")
            .push_bind((limit + 1) as i64);
        let rows = sql.build().fetch_all(&mut *tx).await.map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        paged(
            rows,
            limit,
            |row| id_cursor(row, "bucket_start", "group_keys"),
            |row| {
                Ok(UsageRow {
                    keys: serde_json::from_str(row.get("group_keys"))?,
                    bucket_start: width
                        .map(|_| timestamp(row.get("bucket_start")))
                        .transpose()?,
                    turns: row.get("turns"),
                    tokens: TokenCounts {
                        input: row.get("input"),
                        output: row.get("output"),
                        cache_read: row.get("cache_read"),
                        cache_write: row.get("cache_write"),
                    },
                    cost_usd: row.get("cost_usd"),
                    unpriced_turns: row.get("unpriced_turns"),
                })
            },
        )
    }

    pub async fn list_turns(&self, filter: &TurnQuery) -> CoreResult<HistoryPage<TurnRow>> {
        let limit = page_limit(filter.limit)?;
        let mut sql = QueryBuilder::<Sqlite>::new(
            "WITH filtered AS (SELECT o.* FROM operations o WHERE 1 = 1",
        );
        turn_conditions(&mut sql, filter)?;
        time_cursor(
            &mut sql,
            "o.created_at_ms",
            "o.op_id",
            filter.cursor.as_deref(),
        )?;
        sql.push(" ORDER BY o.created_at_ms DESC, o.op_id DESC LIMIT ")
            .push_bind((limit + 1) as i64);
        sql.push(") SELECT o.*, ").push(super::prompt_attachments::ATTACHMENTS_JSON_SQL).push(" AS attachments, d.label AS device_label, COALESCE(m.actual_model,
                (SELECT CASE WHEN COUNT(DISTINCT u.actual_model) = 1 THEN MAX(u.actual_model) END
                 FROM usage_samples u WHERE ").push(TURN_USAGE_MATCH).push(")) AS actual_model,
                (SELECT CASE WHEN COUNT(*) > 0 THEN json_object(
                    'input', CAST(TOTAL(input_tokens) AS INTEGER), 'output', CAST(TOTAL(output_tokens) AS INTEGER),
                    'cacheRead', CAST(TOTAL(cache_read_tokens) AS INTEGER), 'cacheWrite', CAST(TOTAL(cache_write_tokens) AS INTEGER))
                END FROM usage_samples u WHERE ").push(TURN_USAGE_MATCH).push(") AS tokens,
                (SELECT SUM(u.estimated_cost_usd) FROM usage_samples u WHERE ").push(TURN_USAGE_MATCH).push(") AS cost_usd,
                (SELECT COUNT(*) FROM approvals a WHERE ").push(TURN_APPROVAL_MATCH).push(") AS approval_count,
                (SELECT COUNT(*) FROM approvals a WHERE ").push(TURN_APPROVAL_MATCH)
            .push(" AND a.chosen IN ('reject_once', 'reject_always')) AS denied_count,
                (SELECT json_group_object(name, count) FROM (
                    SELECT t.tool_name AS name, COUNT(*) AS count FROM chat_entries c
                    JOIN tool_calls t ON t.tool_call_id = c.id WHERE c.operation_id = o.op_id
                    GROUP BY t.tool_name ORDER BY count DESC, name LIMIT 20)) AS tools
            FROM filtered o LEFT JOIN turn_models m ON m.connection_id = o.connection_id
                AND m.harness_turn_id = o.harness_turn_id AND m.target_thread_key = o.target_thread_key
            LEFT JOIN device_grants d ON o.principal_id = 'device:' || d.device_id
            ORDER BY o.created_at_ms DESC, o.op_id DESC");
        let rows = sql.build().fetch_all(&self.pool).await.map_err(storage)?;
        paged(
            rows,
            limit,
            |row| id_cursor(row, "created_at_ms", "op_id"),
            decode_turn,
        )
    }

    pub async fn turn_stats(&self, filter: &TurnQuery) -> CoreResult<TurnStats> {
        let mut sql = QueryBuilder::<Sqlite>::new(
            "WITH filtered AS (SELECT o.* FROM operations o WHERE 1 = 1",
        );
        turn_conditions(&mut sql, filter)?;
        sql.push("), durations AS (
            SELECT terminal_at_ms - started_at_ms AS duration,
                ROW_NUMBER() OVER (ORDER BY terminal_at_ms - started_at_ms) AS rank,
                COUNT(*) OVER () AS population
            FROM filtered WHERE started_at_ms IS NOT NULL AND terminal_at_ms >= started_at_ms
        ), tools AS (
            SELECT t.tool_name AS name, COUNT(*) AS count FROM filtered o JOIN chat_entries c ON c.operation_id = o.op_id
            JOIN tool_calls t ON t.tool_call_id = c.id GROUP BY t.tool_name
        ), top_tools AS (SELECT * FROM tools ORDER BY count DESC, name LIMIT 200),
        decisions AS (
            SELECT DISTINCT a.approval_id, a.risk_class, COALESCE(a.chosen, a.decision_state) AS decision
            FROM filtered o JOIN approvals a ON ").push(TURN_APPROVAL_MATCH).push("
        ) SELECT
            (SELECT json_group_object(state, count) FROM (SELECT state, COUNT(*) AS count FROM filtered GROUP BY state)) AS states,
            (SELECT duration FROM durations WHERE rank = (population * 50 + 99) / 100) AS p50,
            (SELECT duration FROM durations WHERE rank = (population * 90 + 99) / 100) AS p90,
            (SELECT json_group_object(name, count) FROM top_tools) AS tools,
            (SELECT COALESCE(SUM(count), 0) FROM tools) - (SELECT COALESCE(SUM(count), 0) FROM top_tools) AS other_tools,
            (SELECT json_group_object(risk_class, count) FROM (
                SELECT risk_class, COUNT(*) AS count FROM decisions GROUP BY risk_class)) AS risks,
            (SELECT json_group_object(decision, count) FROM (
                SELECT decision, COUNT(*) AS count FROM decisions GROUP BY decision)) AS decisions");
        let row = sql.build().fetch_one(&self.pool).await.map_err(storage)?;
        Ok(TurnStats {
            counts_by_state: serde_json::from_str(row.get("states"))?,
            p50_duration_ms: row.get("p50"),
            p90_duration_ms: row.get("p90"),
            tool_totals: serde_json::from_str(row.get("tools"))?,
            other_tool_calls: row.get("other_tools"),
            approvals_by_risk: serde_json::from_str(row.get("risks"))?,
            approvals_by_decision: serde_json::from_str(row.get("decisions"))?,
        })
    }

    pub async fn list_approval_history(
        &self,
        filter: &ApprovalHistoryQuery,
    ) -> CoreResult<HistoryPage<ApprovalHistoryRow>> {
        let limit = page_limit(filter.limit)?;
        let mut sql = QueryBuilder::<Sqlite>::new(
            "SELECT a.approval_id, a.seat_id, a.title, a.risk_class, a.chosen, a.decision_state,
                a.delivery_state, a.decided_by, a.created_at, a.created_at_ms, d.label AS device_label,
                CASE WHEN a.decided_by = 'cli_reviewer' THEN a.created_at_ms ELSE
                 (SELECT MIN(ad.decided_at_ms) FROM approval_decisions ad WHERE ad.approval_id = a.approval_id) END AS decided_at_ms
            FROM approvals a LEFT JOIN device_grants d ON a.decided_by = 'device:' || d.device_id WHERE 1 = 1",
        );
        optional_matches(&mut sql, "a.project_id", filter.project_id.as_deref());
        optional_matches(&mut sql, "a.seat_id", filter.seat_id.as_deref());
        if let Some(risk) = filter.risk {
            sql.push(" AND a.risk_class = ").push_bind(enum_str(&risk)?);
        }
        if let Some(choice) = filter.decision {
            sql.push(" AND a.chosen = ").push_bind(enum_str(&choice)?);
        }
        time_filter(&mut sql, "a.created_at_ms", filter.from, filter.to)?;
        time_cursor(
            &mut sql,
            "a.created_at_ms",
            "a.approval_id",
            filter.cursor.as_deref(),
        )?;
        sql.push(" ORDER BY a.created_at_ms DESC, a.approval_id DESC LIMIT ")
            .push_bind((limit + 1) as i64);
        let rows = sql.build().fetch_all(&self.pool).await.map_err(storage)?;
        paged(
            rows,
            limit,
            |row| id_cursor(row, "created_at_ms", "approval_id"),
            |row| {
                let decided_at = row.get::<Option<i64>, _>("decided_at_ms");
                Ok(ApprovalHistoryRow {
                    approval_id: row.get("approval_id"),
                    seat_id: row.get("seat_id"),
                    title: redact_sensitive_text(row.get("title")),
                    risk: parse_enum(row.get("risk_class"))?,
                    chosen: decoded_enum(row, "chosen")?,
                    decision_state: parse_enum(row.get("decision_state"))?,
                    delivery_state: parse_enum(row.get("delivery_state"))?,
                    decided_by: row.get::<Option<&str>, _>("decided_by").and_then(|id| {
                        use crate::history::{ApprovalHistoryDecider, CliReviewer};
                        if id == "cli_reviewer" {
                            Some(ApprovalHistoryDecider::CliReviewer(
                                CliReviewer::CliReviewer,
                            ))
                        } else {
                            history_principal(id, row.get("device_label"), None)
                                .map(ApprovalHistoryDecider::Principal)
                        }
                    }),
                    created_at: parse_rfc3339(row.get("created_at"))?,
                    decided_at: decided_at.map(timestamp).transpose()?,
                    wait_ms: decided_at
                        .map(|at| at.saturating_sub(row.get("created_at_ms")).max(0)),
                })
            },
        )
    }

    pub async fn list_quota_history(
        &self,
        filter: &QuotaHistoryQuery,
    ) -> CoreResult<HistoryPage<AccountQuotaRecord>> {
        self.list_quota_history_for_principal(&crate::policy::Principal::Desktop, filter)
            .await
    }

    pub async fn list_quota_history_for_principal(
        &self,
        principal: &crate::policy::Principal,
        filter: &QuotaHistoryQuery,
    ) -> CoreResult<HistoryPage<AccountQuotaRecord>> {
        let limit = page_limit(filter.limit)?;
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let (projects, seats) = history_scopes(&mut tx, principal, None, None).await?;
        if projects.is_some() || seats.is_some() {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "resource-scoped device grants cannot read account quotas",
            ));
        }
        let mut sql = QueryBuilder::<Sqlite>::new("SELECT * FROM quota_history WHERE provider = ");
        sql.push_bind(&filter.provider)
            .push(" AND account_id = ")
            .push_bind(super::ledgers::quota_account(
                &filter.provider,
                &filter.account_id,
            ))
            .push(" AND limit_bucket = ")
            .push_bind(&filter.bucket)
            .push(" AND observed_at_ms >= (unixepoch('now') - 180 * 86400) * 1000");
        time_filter(
            &mut sql,
            "observed_at_ms",
            Some(filter.from),
            Some(filter.to),
        )?;
        if let Some((at, key)) = decode_cursor::<(i64, i64)>(filter.cursor.as_deref())? {
            sql.push(" AND (observed_at_ms, history_id) < (")
                .push_bind(at)
                .push(", ")
                .push_bind(key)
                .push(")");
        }
        sql.push(" ORDER BY observed_at_ms DESC, history_id DESC LIMIT ")
            .push_bind((limit + 1) as i64);
        let rows = sql.build().fetch_all(&mut *tx).await.map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        paged(
            rows,
            limit,
            |row| {
                encode_cursor(&(
                    row.get::<i64, _>("observed_at_ms"),
                    row.get::<i64, _>("history_id"),
                ))
            },
            |row| {
                Ok(AccountQuotaRecord {
                    provider: row.get("provider"),
                    account_id: row.get("account_id"),
                    limit_bucket: row.get("limit_bucket"),
                    utilization: row.get("utilization"),
                    resets_at: row
                        .get::<Option<&str>, _>("resets_at")
                        .map(parse_rfc3339)
                        .transpose()?,
                    observed_at: parse_rfc3339(row.get("observed_at"))?,
                    source: row.get("source"),
                    confidence: parse_enum(row.get("confidence"))?,
                })
            },
        )
    }

    /// Records the first confirmed start and checks the operation and session fence in the same write.
    pub async fn note_turn_started(
        &self,
        op_id: &str,
        fence: &SessionFence,
        scope: &ThreadScope,
        native_turn_id: &str,
        started_at: DateTime<Utc>,
    ) -> CoreResult<()> {
        sqlx::query(
            "UPDATE operations SET started_at = ?, started_at_ms = ?
             WHERE op_id = ? AND seat_id = ? AND daemon_epoch = ? AND target_thread_key = ?
               AND connection_id = ? AND conn_gen = ? AND harness_turn_id = ?
               AND state IN ('accepted', 'cancelling') AND started_at_ms IS NULL
               AND EXISTS (SELECT 1 FROM harness_sessions hs
                   WHERE hs.connection_id = operations.connection_id AND hs.closed_at IS NULL)",
        )
        .bind(started_at.to_rfc3339())
        .bind(started_at.timestamp_millis())
        .bind(op_id)
        .bind(&fence.seat_id)
        .bind(fence.daemon_epoch)
        .bind(scope.storage_key())
        .bind(&fence.connection_id)
        .bind(fence.conn_gen)
        .bind(native_turn_id)
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(())
    }

    pub async fn note_turn_options(
        &self,
        op_id: &str,
        requested_model: &str,
        effort: Option<&str>,
    ) -> CoreResult<()> {
        sqlx::query(
            "UPDATE operations SET requested_model = NULLIF(?, ''), effort = ?
             WHERE op_id = ? AND daemon_epoch = ? AND state = 'dispatching' AND connection_id IS NULL",
        )
        .bind(requested_model).bind(effort).bind(op_id).bind(self.daemon_epoch())
        .execute(&self.pool).await.map_err(storage)?;
        Ok(())
    }
}

fn turn_conditions<'a>(
    sql: &mut QueryBuilder<'a, Sqlite>,
    filter: &'a TurnQuery,
) -> CoreResult<()> {
    optional_matches(sql, "o.project_id", filter.project_id.as_deref());
    optional_matches(sql, "o.seat_id", filter.seat_id.as_deref());
    enum_filter(sql, "o.kind", filter.kinds.as_deref())?;
    enum_filter(sql, "o.state", filter.states.as_deref())?;
    time_filter(sql, "o.created_at_ms", filter.from, filter.to)
}

fn history_principal(
    id: &str,
    device_label: Option<&str>,
    root_id: Option<String>,
) -> Option<HistoryPrincipal> {
    if id == "desktop" || id.starts_with("local-user:") {
        return Some(HistoryPrincipal::Desktop);
    }
    if id.starts_with("device:") {
        return Some(HistoryPrincipal::Device {
            device_label: device_label.map(redact_sensitive_text),
        });
    }
    id.strip_prefix("seat:")
        .map(|seat_id| HistoryPrincipal::Agent {
            seat_id: seat_id.to_owned(),
            root_id,
        })
}

fn decode_turn(row: &SqliteRow) -> CoreResult<TurnRow> {
    let started_at = row.get::<Option<i64>, _>("started_at_ms");
    let terminal_at = row.get::<Option<i64>, _>("terminal_at_ms");
    let tokens: Option<TokenCounts> = row
        .get::<Option<&str>, _>("tokens")
        .map(serde_json::from_str)
        .transpose()?;
    Ok(TurnRow {
        op_id: row.get("op_id"),
        seat_id: row.get("seat_id"),
        project_id: row.get("project_id"),
        kind: parse_enum(row.get("kind"))?,
        state: parse_enum(row.get("state"))?,
        created_at: parse_rfc3339(row.get("created_at"))?,
        started_at: started_at.map(timestamp).transpose()?,
        terminal_at: row
            .get::<Option<&str>, _>("terminal_at")
            .map(parse_rfc3339)
            .transpose()?,
        queued_ms: started_at.map(|start| start.saturating_sub(row.get("created_at_ms")).max(0)),
        duration_ms: started_at
            .zip(terminal_at)
            .map(|(start, end)| end.saturating_sub(start).max(0)),
        requested_model: row.get("requested_model"),
        actual_model: row.get("actual_model"),
        effort: row.get("effort"),
        tokens,
        cost_usd: row.get("cost_usd"),
        tool_counts: serde_json::from_str(row.get("tools"))?,
        approvals: ApprovalCounts {
            count: row.get("approval_count"),
            denied: row.get("denied_count"),
        },
        error_code: decoded_enum(row, "error_code")?,
        attachments: super::prompt_attachments::decode_attachment_json(row)?,
        started_by: history_principal(
            row.get("principal_id"),
            row.get("device_label"),
            Some(row.get("root_causal_id")),
        ),
    })
}
