//! Shared UTC and whiteboard queries.

use chrono::{DateTime, Utc};

use crate::error::{CoreError, CoreResult};
use crate::ids::ProjectId;

use super::SqliteStore;

/// Shared UTC start-of-day millisecond boundary used by workspace summaries.
pub(crate) fn start_of_utc_day_ms(now: DateTime<Utc>) -> i64 {
    now.date_naive()
        .and_hms_opt(0, 0, 0)
        .map(|naive| naive.and_utc().timestamp_millis())
        .unwrap_or_else(|| now.timestamp_millis() - 86_400_000)
}

impl SqliteStore {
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
