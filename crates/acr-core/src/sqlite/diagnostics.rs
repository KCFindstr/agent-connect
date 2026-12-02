use std::collections::BTreeMap;
use std::path::Path;

use serde::Serialize;
use sqlx::Connection;

use crate::error::{CoreError, CoreResult};

use super::{connect_read_only, SqliteStore};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseDiagnostics {
    pub journal_mode: String,
    pub quick_check: Vec<String>,
    pub schema_version: Option<u32>,
    pub daemon_epoch: Option<u64>,
    pub counts: BTreeMap<&'static str, Option<i64>>,
}

impl SqliteStore {
    pub async fn inspect_database(path: &Path) -> CoreResult<DatabaseDiagnostics> {
        let storage_error = |err: sqlx::Error| CoreError::Storage(err.to_string());
        let mut conn = connect_read_only(path).await?;
        let mut tx = conn.begin().await.map_err(storage_error)?;
        let journal_mode = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&mut *tx)
            .await
            .map_err(storage_error)?;
        let quick_check = sqlx::query_scalar("PRAGMA quick_check")
            .fetch_all(&mut *tx)
            .await
            .map_err(storage_error)?;
        let tables: Vec<String> =
            sqlx::query_scalar("SELECT name FROM sqlite_schema WHERE type = 'table'")
                .fetch_all(&mut *tx)
                .await
                .map_err(storage_error)?;
        let mut schema_version = None;
        let mut daemon_epoch = None;
        if tables.iter().any(|table| table == "daemon_meta") {
            let meta: Vec<(String, String)> = sqlx::query_as(
                "SELECT key, value FROM daemon_meta WHERE key IN ('schema_version', 'daemon_epoch')",
            )
            .fetch_all(&mut *tx).await.map_err(storage_error)?;
            for (key, value) in meta {
                let bad_value = || CoreError::Storage(format!("invalid {key} in daemon_meta"));
                match key.as_str() {
                    "schema_version" => {
                        schema_version = Some(value.parse().map_err(|_| bad_value())?)
                    }
                    "daemon_epoch" => daemon_epoch = Some(value.parse().map_err(|_| bad_value())?),
                    _ => {}
                }
            }
        }
        let mut counts = BTreeMap::new();
        for (name, table) in [
            ("projects", "projects"),
            ("seats", "seat_instances"),
            ("town_tiles", "town_tiles"),
            ("town_objects", "town_objects"),
            ("activity_log", "activity_log"),
        ] {
            let count = if tables.iter().any(|present| present == table) {
                Some(
                    sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(storage_error)?,
                )
            } else {
                None
            };
            counts.insert(name, count);
        }

        tx.commit().await.map_err(storage_error)?;
        Ok(DatabaseDiagnostics {
            journal_mode,
            quick_check,
            schema_version,
            daemon_epoch,
            counts,
        })
    }
}
