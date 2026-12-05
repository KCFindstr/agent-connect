use chrono::Utc;
use sqlx::{sqlite::SqliteRow, QueryBuilder, Row, Sqlite};
use uuid::Uuid;

use crate::activity::{ActivityEntry, ActivityKind};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::history::{ActivityPageQuery, HistoryPage};
use crate::ids::{ProjectId, SeatId};
use crate::policy::Principal;
use crate::redaction::{redact_sensitive_text, strip_bidi_overrides};

use super::history::{decode_cursor, encode_cursor, enum_filter, invalid, page_limit, paged};
use super::retention::RETENTION_BATCH;
use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

pub const ACTIVITY_LOG_MAX_ENTRIES: i64 = crate::settings::DEFAULT_ACTIVITY_RETENTION as i64;
const LEGACY_MAX_OFFSET: u32 = 500;

fn activity_text(text: &str, max_chars: usize) -> String {
    redact_sensitive_text(&strip_bidi_overrides(text))
        .chars()
        .take(max_chars)
        .collect()
}

impl SqliteStore {
    pub async fn append_activity(
        &self,
        kind: ActivityKind,
        project_id: Option<ProjectId>,
        seat_id: Option<SeatId>,
        title: impl Into<String>,
        detail: Option<String>,
    ) -> CoreResult<ActivityEntry> {
        self.append_activity_inner(kind, project_id, seat_id, title.into(), detail, None)
            .await?
            .ok_or_else(|| CoreError::Storage("activity was not written".into()))
    }

    pub async fn append_seat_notice_once(
        &self,
        project_id: &str,
        seat_id: &str,
        code: &str,
        receipt: &str,
    ) -> CoreResult<Option<ActivityEntry>> {
        self.append_activity_inner(
            ActivityKind::SeatNotice,
            Some(project_id.to_owned()),
            Some(seat_id.to_owned()),
            code.to_owned(),
            Some(code.to_owned()),
            Some(receipt),
        )
        .await
    }

    async fn append_activity_inner(
        &self,
        kind: ActivityKind,
        project_id: Option<ProjectId>,
        seat_id: Option<SeatId>,
        title: String,
        detail: Option<String>,
        receipt: Option<&str>,
    ) -> CoreResult<Option<ActivityEntry>> {
        let mut tx = self.pool.begin().await.map_err(storage_error)?;
        if let Some(receipt) = receipt {
            let inserted = sqlx::query("INSERT INTO seat_notice_receipts (receipt_key, recorded_at_ms) VALUES (?, ?) ON CONFLICT DO NOTHING")
                .bind(receipt).bind(Utc::now().timestamp_millis()).execute(&mut *tx).await.map_err(storage_error)?;
            if inserted.rows_affected() == 0 {
                return Ok(None);
            }
        }
        let entry = ActivityEntry {
            id: Uuid::new_v4().to_string(),
            kind,
            created_at: Utc::now(),
            project_id,
            seat_id,
            title: activity_text(&title, 240),
            detail: detail.map(|text| activity_text(&text, 1000)),
        };
        sqlx::query(
            "INSERT INTO activity_log (id, kind, created_at, created_at_ms, project_id, seat_id, title, detail)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&entry.id)
        .bind(enum_str(&entry.kind)?)
        .bind(entry.created_at.to_rfc3339())
        .bind(entry.created_at.timestamp_millis())
        .bind(&entry.project_id)
        .bind(&entry.seat_id)
        .bind(&entry.title)
        .bind(&entry.detail)
        .execute(&mut *tx)
        .await
        .map_err(storage_error)?;
        sqlx::query(
            "DELETE FROM activity_log WHERE rowid IN (
                SELECT rowid FROM activity_log WHERE rowid <= (
                    SELECT rowid FROM activity_log ORDER BY rowid DESC LIMIT 1 OFFSET MAX(1, COALESCE(
                        (SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$.activityRetention') END
                         FROM daemon_meta WHERE key = 'guild_settings'), ?))
                ) ORDER BY rowid LIMIT ?
             )",
        )
        .bind(ACTIVITY_LOG_MAX_ENTRIES)
        .bind(RETENTION_BATCH)
        .execute(&mut *tx)
        .await
        .map_err(storage_error)?;
        tx.commit().await.map_err(storage_error)?;
        Ok(Some(entry))
    }

    pub async fn list_activity(
        &self,
        limit: u32,
        project_id: Option<&str>,
        allowed_projects: Option<&[String]>,
    ) -> CoreResult<Vec<ActivityEntry>> {
        self.list_activity_scoped_with_offset(limit, 0, project_id, allowed_projects, None)
            .await
    }

    pub async fn list_activity_scoped(
        &self,
        limit: u32,
        project_id: Option<&str>,
        allowed_projects: Option<&[String]>,
        allowed_seats: Option<&[String]>,
    ) -> CoreResult<Vec<ActivityEntry>> {
        self.list_activity_scoped_with_offset(limit, 0, project_id, allowed_projects, allowed_seats)
            .await
    }

    pub async fn list_activity_page(
        &self,
        principal: &Principal,
        filter: &ActivityPageQuery,
    ) -> CoreResult<HistoryPage<ActivityEntry>> {
        let limit = page_limit(filter.limit)?;
        let mut tx = self.pool.begin().await.map_err(storage_error)?;
        let (projects, seats) = super::history::history_scopes(
            &mut tx,
            principal,
            filter.project_id.as_deref(),
            filter.seat_id.as_deref(),
        )
        .await?;
        let mut query = QueryBuilder::<Sqlite>::new(
            "SELECT rowid AS storage_order, id, kind, created_at, project_id, seat_id, title, detail FROM activity_log WHERE 1 = 1",
        );
        push_activity_scope(
            &mut query,
            filter.project_id.as_deref(),
            projects.as_deref(),
            seats.as_deref(),
        )?;
        if let Some(seat_id) = &filter.seat_id {
            query.push(" AND seat_id = ").push_bind(seat_id);
        }
        enum_filter(&mut query, "kind", filter.kinds.as_deref())?;
        if let Some(text) = &filter.text {
            if text.len() > 1024 || text.contains('\0') {
                return Err(invalid(
                    "activity text filter must be at most 1024 bytes and contain no NUL",
                ));
            }
            if !text.is_empty() {
                let literal = text
                    .replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_");
                let pattern = format!("%{literal}%");
                query
                    .push(" AND (title LIKE ")
                    .push_bind(pattern.clone())
                    .push(" ESCAPE '\\' OR detail LIKE ")
                    .push_bind(pattern)
                    .push(" ESCAPE '\\')");
            }
        }
        if let Some(rowid) = decode_cursor::<i64>(filter.cursor.as_deref())? {
            query.push(" AND rowid < ").push_bind(rowid);
        }
        query
            .push(" ORDER BY rowid DESC LIMIT ")
            .push_bind((limit + 1) as i64);
        let rows = query
            .build()
            .fetch_all(&mut *tx)
            .await
            .map_err(storage_error)?;
        tx.commit().await.map_err(storage_error)?;
        paged(
            rows,
            limit,
            |row| encode_cursor(&row.get::<i64, _>("storage_order")),
            decode_activity,
        )
    }

    pub async fn list_activity_scoped_with_offset(
        &self,
        limit: u32,
        offset: u32,
        project_id: Option<&str>,
        allowed_projects: Option<&[String]>,
        allowed_seats: Option<&[String]>,
    ) -> CoreResult<Vec<ActivityEntry>> {
        if offset > LEGACY_MAX_OFFSET {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("activity offset must be between 0 and {LEGACY_MAX_OFFSET}"),
            ));
        }
        if let (Some(pid), Some(allowed)) = (project_id, allowed_projects) {
            if !allowed.iter().any(|p| p == pid) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "Companion device grant does not include the requested project",
                ));
            }
        }
        if allowed_projects.is_some_and(<[String]>::is_empty)
            || allowed_seats.is_some_and(<[String]>::is_empty)
        {
            return Ok(Vec::new());
        }

        let mut query = QueryBuilder::<Sqlite>::new(
            "SELECT id, kind, created_at, project_id, seat_id, title, detail FROM activity_log WHERE 1 = 1",
        );
        push_activity_scope(&mut query, project_id, allowed_projects, allowed_seats)?;
        query
            .push(" ORDER BY rowid DESC LIMIT ")
            .push_bind(limit.clamp(1, 200))
            .push(" OFFSET ")
            .push_bind(offset);
        let rows = query
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(storage_error)?;
        rows.iter().map(decode_activity).collect()
    }
}

fn push_activity_scope<'a>(
    query: &mut QueryBuilder<'a, Sqlite>,
    project_id: Option<&'a str>,
    allowed_projects: Option<&[String]>,
    allowed_seats: Option<&[String]>,
) -> CoreResult<()> {
    let is_scoped = allowed_projects.is_some() || allowed_seats.is_some();
    // Strict null-scope exclusion: any resource-scoped remote grant (project: and/or seat:)
    // must ONLY receive activity rows attributed to BOTH a non-null project and non-null seat.
    if is_scoped {
        query.push(" AND project_id IS NOT NULL AND seat_id IS NOT NULL");
    }
    if let Some(pid) = project_id {
        query.push(" AND project_id = ").push_bind(pid);
    } else if let Some(allowed) = allowed_projects {
        query
            .push(" AND project_id IN (SELECT value FROM json_each(")
            .push_bind(serde_json::to_string(allowed)?)
            .push("))");
    }
    if let Some(allowed) = allowed_seats {
        query
            .push(" AND seat_id IN (SELECT value FROM json_each(")
            .push_bind(serde_json::to_string(allowed)?)
            .push("))");
    }
    Ok(())
}

fn decode_activity(row: &SqliteRow) -> CoreResult<ActivityEntry> {
    Ok(ActivityEntry {
        id: row.get("id"),
        kind: parse_enum(row.get("kind"))?,
        created_at: parse_rfc3339(row.get("created_at"))?,
        project_id: row.get("project_id"),
        seat_id: row.get("seat_id"),
        title: row.get("title"),
        detail: row.get("detail"),
    })
}

fn storage_error(err: sqlx::Error) -> CoreError {
    CoreError::Storage(err.to_string())
}
