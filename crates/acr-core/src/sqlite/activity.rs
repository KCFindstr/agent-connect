use chrono::Utc;
use sqlx::{QueryBuilder, Row, Sqlite};
use uuid::Uuid;

use crate::activity::{ActivityEntry, ActivityKind};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ProjectId, SeatId};
use crate::redaction::{redact_sensitive_text, strip_bidi_overrides};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

pub const ACTIVITY_LOG_MAX_ENTRIES: i64 = 500;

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
        let mut tx = self.pool.begin().await.map_err(storage_error)?;
        let entry = ActivityEntry {
            id: Uuid::new_v4().to_string(),
            kind,
            created_at: Utc::now(),
            project_id,
            seat_id,
            title: activity_text(&title.into(), 240),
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
            "DELETE FROM activity_log WHERE rowid NOT IN (
                SELECT rowid FROM activity_log ORDER BY rowid DESC LIMIT ?
             )",
        )
        .bind(ACTIVITY_LOG_MAX_ENTRIES)
        .execute(&mut *tx)
        .await
        .map_err(storage_error)?;
        tx.commit().await.map_err(storage_error)?;
        Ok(entry)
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

    pub async fn list_activity_scoped_with_offset(
        &self,
        limit: u32,
        offset: u32,
        project_id: Option<&str>,
        allowed_projects: Option<&[String]>,
        allowed_seats: Option<&[String]>,
    ) -> CoreResult<Vec<ActivityEntry>> {
        if i64::from(offset) > ACTIVITY_LOG_MAX_ENTRIES {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("activity offset must be between 0 and {ACTIVITY_LOG_MAX_ENTRIES}"),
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

        let is_scoped = allowed_projects.is_some() || allowed_seats.is_some();
        let mut query = QueryBuilder::<Sqlite>::new(
            "SELECT id, kind, created_at, project_id, seat_id, title, detail FROM activity_log WHERE 1 = 1",
        );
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
        rows.iter()
            .map(|row| {
                Ok(ActivityEntry {
                    id: row.get("id"),
                    kind: parse_enum(row.get("kind"))?,
                    created_at: parse_rfc3339(row.get("created_at"))?,
                    project_id: row.get("project_id"),
                    seat_id: row.get("seat_id"),
                    title: row.get("title"),
                    detail: row.get("detail"),
                })
            })
            .collect()
    }
}

fn storage_error(err: sqlx::Error) -> CoreError {
    CoreError::Storage(err.to_string())
}
