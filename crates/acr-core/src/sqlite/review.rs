use std::collections::HashMap;

use chrono::{DateTime, Utc};
use sqlx::Row;

use super::SqliteStore;
use crate::commands::CommandCatalog;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::review::*;

fn storage(error: sqlx::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

fn timestamp(ms: i64) -> CoreResult<DateTime<Utc>> {
    DateTime::from_timestamp_millis(ms)
        .ok_or_else(|| CoreError::Storage("Invalid turn timestamp".into()))
}

impl SqliteStore {
    pub async fn store_turn_changes(
        &self,
        operation_id: &str,
        turn_id: &str,
        files: &[(TurnFileChange, String)],
    ) -> CoreResult<()> {
        self.store_turn_changes_reporting_prune_error(operation_id, turn_id, files)
            .await
            .map(|_| ())
    }

    /// Stores turn file changes and runs retention pruning when guild settings can be read.
    /// If reading guild settings fails, the write still commits and pruning is skipped so user
    /// history is never deleted under an assumed shorter default; the settings read error is
    /// returned so callers with logging can warn.
    pub async fn store_turn_changes_reporting_prune_error(
        &self,
        operation_id: &str,
        turn_id: &str,
        files: &[(TurnFileChange, String)],
    ) -> CoreResult<Option<CoreError>> {
        let mut tx = self.pool().begin().await.map_err(storage)?;
        sqlx::query("DELETE FROM turn_file_changes WHERE operation_id = ? AND turn_id = ?")
            .bind(operation_id)
            .bind(turn_id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        for (file, patch) in files {
            sqlx::query(
                "INSERT INTO turn_file_changes (operation_id, turn_id, path, metadata_json, patch)
                VALUES (?, ?, ?, ?, ?)",
            )
            .bind(operation_id)
            .bind(turn_id)
            .bind(&file.path)
            .bind(serde_json::to_string(file)?)
            .bind(patch)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        }
        let prune_error = match super::devices::load_guild_settings_from(&mut tx).await {
            Ok(settings) => {
                if let Some(keep) = settings.effective_opt_u32("retention.changeTurns", None) {
                    let offset = i64::from(keep.clamp(20, 5000).saturating_sub(1));
                    sqlx::query(
                        "WITH cutoff AS (
                            SELECT seat_id, started_at_ms, op_id FROM operations
                            WHERE seat_id = (SELECT seat_id FROM operations WHERE op_id = ?)
                                AND harness_turn_id IS NOT NULL AND started_at_ms IS NOT NULL
                            ORDER BY started_at_ms DESC, op_id DESC LIMIT 1 OFFSET ?
                        )
                        UPDATE turn_file_changes AS f
                        SET patch = '', metadata_json = json_set(metadata_json, '$.pruned', json('true'))
                        WHERE (operation_id, turn_id) IN (
                            SELECT o.op_id, o.harness_turn_id FROM cutoff c JOIN operations o
                                ON o.seat_id = c.seat_id
                            WHERE o.harness_turn_id IS NOT NULL AND (o.started_at_ms, o.op_id) < (c.started_at_ms, c.op_id)
                        ) AND json_extract(f.metadata_json, '$.pruned') IS NOT 1",
                    )
                    .bind(operation_id)
                    .bind(offset)
                    .execute(&mut *tx)
                    .await
                    .map_err(storage)?;
                }
                None
            }
            Err(err) => Some(err),
        };
        tx.commit().await.map_err(storage)?;
        Ok(prune_error)
    }

    pub async fn list_turn_changes(
        &self,
        query: &TurnChangesQuery,
    ) -> CoreResult<Vec<TurnChangeSet>> {
        let limit = query.limit.unwrap_or(30).min(50);
        let rows = sqlx::query(
            "WITH page AS (
                SELECT o.op_id, o.harness_turn_id, o.started_at_ms, o.terminal_at_ms, o.rewound_at
                FROM operations o
                WHERE o.seat_id = ?1 AND o.harness_turn_id IS NOT NULL AND o.started_at_ms IS NOT NULL
                    AND (?2 IS NULL OR (o.started_at_ms, o.op_id) < (
                        SELECT x.started_at_ms, x.op_id FROM operations x
                        WHERE x.seat_id = ?1 AND x.harness_turn_id = ?2
                        ORDER BY x.started_at_ms DESC, x.op_id DESC LIMIT 1
                    ))
                    AND EXISTS (SELECT 1 FROM turn_file_changes f WHERE f.operation_id = o.op_id
                        AND f.turn_id = o.harness_turn_id)
                ORDER BY o.started_at_ms DESC, o.op_id DESC LIMIT ?3
            )
            SELECT p.*, f.metadata_json FROM page p JOIN turn_file_changes f
                ON f.operation_id = p.op_id AND f.turn_id = p.harness_turn_id
            ORDER BY p.started_at_ms DESC, p.op_id DESC, f.path ASC")
            .bind(&query.seat_id).bind(&query.before_turn_id).bind(limit)
            .fetch_all(self.pool()).await.map_err(storage)?;
        let mut positions = HashMap::new();
        let mut result = Vec::<TurnChangeSet>::new();
        for row in rows {
            let operation: String = row.get("op_id");
            let index = if let Some(index) = positions.get(&operation) {
                *index
            } else {
                let index = result.len();
                result.push(TurnChangeSet {
                    turn_id: row.get("harness_turn_id"),
                    started_at: timestamp(row.get("started_at_ms"))?,
                    ended_at: row
                        .get::<Option<i64>, _>("terminal_at_ms")
                        .map(timestamp)
                        .transpose()?,
                    rewound_at: row
                        .get::<Option<String>, _>("rewound_at")
                        .map(|at| at.parse())
                        .transpose()
                        .map_err(|_| CoreError::Storage("Invalid rewind timestamp".into()))?,
                    files: Vec::new(),
                });
                positions.insert(operation, index);
                index
            };
            result[index]
                .files
                .push(serde_json::from_str(row.get("metadata_json"))?);
        }
        Ok(result)
    }

    pub async fn get_turn_file_diff(&self, query: &TurnFileDiffQuery) -> CoreResult<FileDiff> {
        let row = sqlx::query(
            "SELECT f.metadata_json, f.patch FROM turn_file_changes f
            JOIN operations o ON o.op_id = f.operation_id
            WHERE o.seat_id = ? AND f.turn_id = ? AND f.path = ?
            ORDER BY o.started_at_ms DESC, o.op_id DESC LIMIT 1",
        )
        .bind(&query.seat_id)
        .bind(&query.turn_id)
        .bind(&query.path)
        .fetch_optional(self.pool())
        .await
        .map_err(storage)?
        .ok_or_else(|| {
            CoreError::rejected(RejectionCode::NotFound, "No change for that turn and file")
        })?;
        let metadata: TurnFileChange = serde_json::from_str(row.get("metadata_json"))?;
        Ok(FileDiff {
            diff: row.get("patch"),
            truncated: metadata.truncated,
            pruned: metadata.pruned,
        })
    }

    pub async fn save_seat_cli_catalog(
        &self,
        catalog: &CommandCatalog,
        trust: &str,
        cwd: &str,
    ) -> CoreResult<()> {
        sqlx::query(
            "INSERT INTO seat_cli_catalogs (seat_id, trust, cwd, catalog_json)
            VALUES (?, ?, ?, ?) ON CONFLICT(seat_id) DO UPDATE SET
            trust = excluded.trust, cwd = excluded.cwd, catalog_json = excluded.catalog_json",
        )
        .bind(&catalog.seat_id)
        .bind(trust)
        .bind(cwd)
        .bind(serde_json::to_string(catalog)?)
        .execute(self.pool())
        .await
        .map_err(storage)?;
        Ok(())
    }

    pub async fn load_seat_cli_catalog(
        &self,
        seat_id: &str,
    ) -> CoreResult<Option<(CommandCatalog, String, String)>> {
        let row =
            sqlx::query("SELECT catalog_json, trust, cwd FROM seat_cli_catalogs WHERE seat_id = ?")
                .bind(seat_id)
                .fetch_optional(self.pool())
                .await
                .map_err(storage)?;
        row.map(|row| {
            Ok((
                serde_json::from_str(row.get("catalog_json"))?,
                row.get("trust"),
                row.get("cwd"),
            ))
        })
        .transpose()
    }
}

#[derive(Debug)]
pub struct RewindTarget {
    pub operation_id: String,
    pub turn_id: String,
    pub session_id: String,
    pub started_at: DateTime<Utc>,
    pub prompt: String,
    pub checkpoint: Option<String>,
    /// Upper operation-rowid boundary captured before starting native rewind,
    /// excluding any operations admitted while the rewind is running.
    pub cutoff_op_rowid: i64,
    /// Upper chat-entry sequence boundary captured before starting native rewind,
    /// excluding any chat entries written while the rewind is running.
    pub cutoff_chat_seq: i64,
}

pub struct ClaudeRewindResume {
    pub source_session: String,
    pub resume_at: Option<String>,
    pub fork_id: String,
}

impl SqliteStore {
    pub async fn seat_rewind_busy(&self, seat_id: &str) -> CoreResult<bool> {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM operations WHERE seat_id = ?
                AND (state = 'queued' OR (state IN ('dispatching','accepted','cancelling','indeterminate')
                    AND process_ended = 0)))",
        ).bind(seat_id).fetch_one(self.pool()).await.map_err(storage)
    }

    pub async fn rewind_targets(
        &self,
        seat_id: &str,
        session: &str,
        limit: u32,
    ) -> CoreResult<Vec<RewindTarget>> {
        let rows = sqlx::query(
            "SELECT o.op_id, o.harness_turn_id, o.harness_session_id, o.started_at_ms, o.checkpoint_uuid,
                 COALESCE(m.content_md, '') AS prompt
             FROM operations o LEFT JOIN messages m ON m.id = o.op_id AND m.role = 'user'
             WHERE o.seat_id = ? AND o.harness_session_id = ? AND o.target_thread_key = 'lead'
                 AND o.harness_turn_id IS NOT NULL AND o.started_at_ms IS NOT NULL AND o.rewound_conversation = 0
             ORDER BY o.started_at_ms DESC, o.rowid DESC LIMIT ?",
        ).bind(seat_id).bind(session).bind(limit).fetch_all(self.pool()).await.map_err(storage)?;
        rows.iter().map(rewind_target).collect()
    }

    pub async fn rewind_target(
        &self,
        seat_id: &str,
        session: &str,
        turn: &str,
    ) -> CoreResult<Option<RewindTarget>> {
        let row = sqlx::query(
            "SELECT o.op_id, o.harness_turn_id, o.harness_session_id, o.started_at_ms, o.checkpoint_uuid,
                 COALESCE(m.content_md, '') AS prompt, o.input_ref,
                 COALESCE((SELECT MAX(rowid) FROM operations WHERE seat_id = o.seat_id), 0) AS cutoff_op_rowid,
                 COALESCE((SELECT MAX(seq) FROM chat_entries WHERE seat_id = o.seat_id), 0) AS cutoff_chat_seq
             FROM operations o LEFT JOIN messages m ON m.id = o.op_id AND m.role = 'user'
             WHERE o.seat_id = ? AND o.harness_session_id = ? AND o.harness_turn_id = ?
                 AND o.target_thread_key = 'lead' AND o.started_at_ms IS NOT NULL AND o.rewound_conversation = 0
             ORDER BY o.started_at_ms DESC, o.rowid DESC LIMIT 1",
        ).bind(seat_id).bind(session).bind(turn).fetch_optional(self.pool()).await.map_err(storage)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let mut target = rewind_target(&row)?;
        if let Some(intent) = row.get::<Option<String>, _>("input_ref").and_then(|value| {
            serde_json::from_str::<super::operations::PersistedDispatchIntent>(&value).ok()
        }) {
            target.prompt = super::chat::bounded_chat_text(&intent.prompt_text(), 66 * 1024).0;
        }
        Ok(Some(target))
    }

    pub async fn record_checkpoint(
        &self,
        operation_id: &str,
        connection_id: &str,
        turn_id: &str,
    ) -> CoreResult<()> {
        sqlx::query(
            "UPDATE operations SET checkpoint_uuid = ? WHERE op_id = ?
            AND connection_id = ? AND harness_turn_id = ?",
        )
        .bind(turn_id)
        .bind(operation_id)
        .bind(connection_id)
        .bind(turn_id)
        .execute(self.pool())
        .await
        .map_err(storage)?;
        Ok(())
    }

    pub async fn record_rewind(
        &self,
        seat_id: &str,
        target: &RewindTarget,
        conversation: bool,
        resume: Option<&ClaudeRewindResume>,
    ) -> CoreResult<()> {
        let mut tx = self.pool().begin().await.map_err(storage)?;
        let now = Utc::now().to_rfc3339();
        if let Some(resume) = resume {
            sqlx::query("INSERT INTO seat_rewind_resume (seat_id, harness, source_session, resume_at, fork_id)
                VALUES (?, 'claude_code', ?, ?, ?) ON CONFLICT(seat_id) DO UPDATE SET
                harness = excluded.harness, source_session = excluded.source_session, resume_at = excluded.resume_at, fork_id = excluded.fork_id")
                .bind(seat_id).bind(&resume.source_session).bind(&resume.resume_at).bind(&resume.fork_id)
                .execute(&mut *tx).await.map_err(storage)?;
        }
        sqlx::query(
            "UPDATE operations
             SET rewound_at = ?1,
                 rewound_conversation = MAX(rewound_conversation, ?2)
             WHERE seat_id = ?3
               AND rewound_conversation = 0
               AND rowid <= ?6
               AND state NOT IN ('queued', 'dispatching', 'accepted', 'cancelling')
               AND (
                 (harness_session_id = ?4
                   AND (started_at_ms, rowid) >= (SELECT started_at_ms, rowid FROM operations WHERE op_id = ?5))
                 OR (?2 = 1
                   AND harness_session_id IS NULL
                   AND steered_into_operation_id IS NULL
                   AND (COALESCE(started_at_ms, created_at_ms), rowid) >= (SELECT started_at_ms, rowid FROM operations WHERE op_id = ?5))
               )",
        )
        .bind(&now)
        .bind(conversation)
        .bind(seat_id)
        .bind(&target.session_id)
        .bind(&target.operation_id)
        .bind(target.cutoff_op_rowid)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;

        if conversation {
            // Follow `steered_into_operation_id` so prompts queued before a rewound turn started
            // and later steered into that turn are rewound together with it.
            sqlx::query(
                "WITH RECURSIVE rewound_chain(op_id) AS (
                     SELECT op_id FROM operations
                     WHERE seat_id = ?2 AND rewound_conversation = 1
                     UNION
                     SELECT o.op_id FROM operations o
                     JOIN rewound_chain rc ON o.steered_into_operation_id = rc.op_id
                     WHERE o.seat_id = ?2
                       AND o.rowid <= ?3
                       AND o.state NOT IN ('queued', 'dispatching', 'accepted', 'cancelling')
                 )
                 UPDATE operations
                 SET rewound_at = COALESCE(rewound_at, ?1),
                     rewound_conversation = 1
                 WHERE op_id IN (SELECT op_id FROM rewound_chain)
                   AND rewound_conversation = 0",
            )
            .bind(&now)
            .bind(seat_id)
            .bind(target.cutoff_op_rowid)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;

            // Mark synthetic conversation entries (autonomous wakes and background subagent
            // output without matching `operations` rows) within this conversation's rewound
            // sequence window, without touching entries written after the rewind began.
            let start_chat_seq: Option<i64> = sqlx::query_scalar(
                "SELECT MIN(c.seq)
                 FROM chat_entries c
                 JOIN operations o ON o.op_id = c.operation_id
                 WHERE c.seat_id = ?1
                   AND o.seat_id = ?1
                   AND o.harness_session_id = ?2
                   AND o.rewound_conversation = 1
                   AND o.rowid <= ?3
                   AND (o.started_at_ms, o.rowid) >= (SELECT started_at_ms, rowid FROM operations WHERE op_id = ?4)",
            )
            .bind(seat_id)
            .bind(&target.session_id)
            .bind(target.cutoff_op_rowid)
            .bind(&target.operation_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(storage)?;

            if let Some(start_seq) = start_chat_seq {
                if start_seq <= target.cutoff_chat_seq {
                    sqlx::query(
                        "UPDATE chat_entries
                         SET metadata_json = json_set(metadata_json, '$.rewoundConversation', 1)
                         WHERE seat_id = ?1
                           AND seq >= ?2
                           AND seq <= ?3
                           AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.op_id = chat_entries.operation_id)
                           AND (
                             json_extract(metadata_json, '$.harnessSessionId') = ?4
                             OR (
                               json_extract(metadata_json, '$.harnessSessionId') IS NULL
                               AND (
                                 operation_id LIKE 'wake-%'
                                 OR operation_id LIKE 'pinned-child-%'
                               )
                             )
                           )",
                    )
                    .bind(seat_id)
                    .bind(start_seq)
                    .bind(target.cutoff_chat_seq)
                    .bind(&target.session_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(storage)?;
                }
            }
        }
        tx.commit().await.map_err(storage)
    }

    pub async fn pending_claude_rewind(
        &self,
        seat_id: &str,
    ) -> CoreResult<Option<ClaudeRewindResume>> {
        let row = sqlx::query(
            "SELECT source_session, resume_at, fork_id FROM seat_rewind_resume WHERE seat_id = ? AND harness = 'claude_code'",
        )
        .bind(seat_id)
        .fetch_optional(self.pool())
        .await
        .map_err(storage)?;
        Ok(row.map(|row| ClaudeRewindResume {
            source_session: row.get("source_session"),
            resume_at: row.get("resume_at"),
            fork_id: row.get("fork_id"),
        }))
    }

    pub async fn finish_claude_rewind(&self, seat_id: &str, session_id: &str) -> CoreResult<()> {
        sqlx::query(
            "DELETE FROM seat_rewind_resume WHERE seat_id = ? AND harness = 'claude_code' AND source_session <> ?
            AND (resume_at IS NULL OR fork_id = ?)",
        )
        .bind(seat_id)
        .bind(session_id)
        .bind(session_id)
        .execute(self.pool())
        .await
        .map_err(storage)?;
        Ok(())
    }
}

fn rewind_target(row: &sqlx::sqlite::SqliteRow) -> CoreResult<RewindTarget> {
    Ok(RewindTarget {
        operation_id: row.get("op_id"),
        turn_id: row.get("harness_turn_id"),
        session_id: row.get("harness_session_id"),
        started_at: timestamp(row.get("started_at_ms"))?,
        prompt: row.get("prompt"),
        checkpoint: row.get("checkpoint_uuid"),
        cutoff_op_rowid: row.try_get("cutoff_op_rowid").unwrap_or(0),
        cutoff_chat_seq: row.try_get("cutoff_chat_seq").unwrap_or(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_the_oldest_turn_patch_is_pruned_on_its_seat() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO causal_roots (root_id, created_at, created_at_ms) VALUES ('review-root', '', 0);
             INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest,
                root_causal_id, kind, state, harness_turn_id, daemon_epoch, created_at, created_at_ms, started_at_ms)
             VALUES ('other', 'seat-claude-lead', 'desktop', 'other', 'digest', 'review-root',
                'user_prompt', 'completed', 'other-turn', 1, '', 0, 0);",
        ).execute(store.pool()).await.unwrap();
        let file = TurnFileChange {
            path: "src/file.txt".into(),
            old_path: None,
            kind: FileChangeKind::Modified,
            additions: 7,
            deletions: 2,
            truncated: true,
            binary: false,
            pruned: false,
        };
        let files = [(file.clone(), "retained patch".into())];
        store
            .store_turn_changes("other", "other-turn", &files)
            .await
            .unwrap();
        for i in 1..=201 {
            let op = format!("op-{i:03}");
            let turn = format!("turn-{i:03}");
            sqlx::query("INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest,
                root_causal_id, kind, state, harness_turn_id, daemon_epoch, created_at, created_at_ms, started_at_ms)
                VALUES (?1, 'seat-gpt-lead', 'desktop', ?1, 'digest', 'review-root',
                'user_prompt', 'completed', ?2, 1, '', ?3, ?3)")
                .bind(&op).bind(&turn).bind(i).execute(store.pool()).await.unwrap();
            store.store_turn_changes(&op, &turn, &files).await.unwrap();
        }
        // A late retry cannot restore expired text.
        store
            .store_turn_changes("op-001", "turn-001", &files)
            .await
            .unwrap();
        let (rows, patches): (i64, i64) = sqlx::query_as(
            "SELECT COUNT(*), SUM(patch != '') FROM turn_file_changes
            WHERE operation_id != 'other'",
        )
        .fetch_one(store.pool())
        .await
        .unwrap();
        assert_eq!((rows, patches), (201, 200));
        let oldest = store
            .list_turn_changes(&TurnChangesQuery {
                seat_id: "seat-gpt-lead".into(),
                limit: Some(1),
                before_turn_id: Some("turn-002".into()),
            })
            .await
            .unwrap();
        assert_eq!(
            oldest[0].files,
            [TurnFileChange {
                pruned: true,
                ..file.clone()
            }]
        );
        let diff = store
            .get_turn_file_diff(&TurnFileDiffQuery {
                seat_id: "seat-gpt-lead".into(),
                turn_id: "turn-001".into(),
                path: file.path.clone(),
            })
            .await
            .unwrap();
        assert_eq!(
            diff,
            FileDiff {
                diff: String::new(),
                truncated: true,
                pruned: true
            }
        );
        let other = store
            .get_turn_file_diff(&TurnFileDiffQuery {
                seat_id: "seat-claude-lead".into(),
                turn_id: "other-turn".into(),
                path: file.path,
            })
            .await
            .unwrap();
        assert_eq!(
            other,
            FileDiff {
                diff: "retained patch".into(),
                truncated: true,
                pruned: false
            }
        );
    }

    #[tokio::test]
    async fn corrupt_settings_skips_turn_change_pruning_and_missing_row_uses_default() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO causal_roots (root_id, created_at, created_at_ms) VALUES ('review-root-err', '', 0);
             INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms)
             VALUES ('guild_settings', '{corrupt', '', 0)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value;",
        )
        .execute(store.pool())
        .await
        .unwrap();
        let file = TurnFileChange {
            path: "src/file.txt".into(),
            old_path: None,
            kind: FileChangeKind::Modified,
            additions: 1,
            deletions: 0,
            truncated: false,
            binary: false,
            pruned: false,
        };
        let files = [(file.clone(), "kept patch".into())];
        for i in 1..=205 {
            let op = format!("op-err-{i:03}");
            let turn = format!("turn-err-{i:03}");
            sqlx::query("INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest,
                root_causal_id, kind, state, harness_turn_id, daemon_epoch, created_at, created_at_ms, started_at_ms)
                VALUES (?1, 'seat-gpt-lead', 'desktop', ?1, 'digest', 'review-root-err',
                'user_prompt', 'completed', ?2, 1, '', ?3, ?3)")
                .bind(&op).bind(&turn).bind(i).execute(store.pool()).await.unwrap();
            let warn = store
                .store_turn_changes_reporting_prune_error(&op, &turn, &files)
                .await
                .unwrap();
            assert!(warn.is_some(), "corrupt settings must report a prune warning");
        }
        let (rows, patches): (i64, i64) =
            sqlx::query_as("SELECT COUNT(*), SUM(patch != '') FROM turn_file_changes")
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(
            (rows, patches),
            (205, 205),
            "corrupt settings must commit writes and skip pruning"
        );

        // Removing the settings row falls back to the default (200 turns).
        sqlx::query("DELETE FROM daemon_meta WHERE key = 'guild_settings'")
            .execute(store.pool())
            .await
            .unwrap();
        sqlx::query("INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest,
            root_causal_id, kind, state, harness_turn_id, daemon_epoch, created_at, created_at_ms, started_at_ms)
            VALUES ('op-err-206', 'seat-gpt-lead', 'desktop', 'op-err-206', 'digest', 'review-root-err',
            'user_prompt', 'completed', 'turn-err-206', 1, '', 206, 206)")
            .execute(store.pool())
            .await
            .unwrap();
        let warn = store
            .store_turn_changes_reporting_prune_error("op-err-206", "turn-err-206", &files)
            .await
            .unwrap();
        assert!(warn.is_none(), "missing settings row is normal and uses default");
        let (rows_after, patches_after): (i64, i64) =
            sqlx::query_as("SELECT COUNT(*), SUM(patch != '') FROM turn_file_changes")
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!((rows_after, patches_after), (206, 200));
    }
}
