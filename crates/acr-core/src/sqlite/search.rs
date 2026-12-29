use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

use chrono::DateTime;
use sqlx::Row;
use tokio::time::{timeout_at, Instant};

use crate::error::{CoreError, CoreResult};
use crate::history::{SearchHit, SearchKind, SearchPage, SearchQuery};
use crate::policy::Principal;
use crate::redaction::{redact_sensitive_text, strip_bidi_overrides};

use super::history::{decode_cursor, encode_cursor, history_scopes, invalid};
use super::{parse_enum, SqliteStore};

const BATCH: usize = 64;

struct SearchProgress(Arc<AtomicBool>);

impl Drop for SearchProgress {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Relaxed);
    }
}

fn search_sql(kinds: Option<&[SearchKind]>) -> String {
    let arms = [
        (
            SearchKind::Chat,
            r#"SELECT * FROM (
            SELECT * FROM (
                SELECT m.id AS id,
                       'chat' AS kind,
                       c.project_id AS project_id,
                       c.seat_id AS seat_id,
                       COALESCE(NULLIF(c.author_label, ''), s.display_name) AS title,
                       m.content_md AS body,
                       m.created_at_ms AS time,
                       c.thread_key AS thread_key,
                       c.id AS entry_id,
                       CASE WHEN m.role = 'user' THEN COALESCE(o.harness_turn_id, c.turn_id) ELSE c.turn_id END AS turn_id
    FROM messages m JOIN chat_entries c ON c.id = m.id
    JOIN seat_instances s ON s.seat_id = c.seat_id
    LEFT JOIN operations o ON o.op_id = c.operation_id
    WHERE m.role IN ('user', 'assistant')
      AND COALESCE(o.rewound_conversation, 0) = 0
      AND COALESCE(json_extract(c.metadata_json, '$.rewoundConversation'), 0) = 0
      AND (NOT ?1 OR EXISTS (SELECT 1 FROM visible_seats v WHERE v.seat_id = c.seat_id AND v.project_id = c.project_id))
      AND (?2 IS NULL OR c.project_id IN (SELECT value FROM json_each(?2)))
      AND (?4 IS NULL OR c.project_id = ?4)
      AND (?5 IS NULL OR c.seat_id = ?5)
      AND (m.created_at_ms, m.id) <= (?6, ?7)
      AND (m.created_at_ms, m.id, 'chat') < (?6, ?7, ?8)
            )
            WHERE ?9 IS NULL OR instr(lower(body), ?9) > 0 OR instr(lower(title), ?9) > 0
                OR length(CAST(body AS BLOB)) <> length(body)
                OR length(CAST(title AS BLOB)) <> length(title)
            ORDER BY time DESC, id DESC LIMIT 64
        )"#,
        ),
        (
            SearchKind::Turn,
            r#"SELECT * FROM (
            SELECT * FROM (
                SELECT a.id AS id,
                       'turn' AS kind,
                       COALESCE(o.project_id, a.project_id) AS project_id,
                       a.seat_id AS seat_id,
                       a.title AS title,
                       COALESCE(CASE WHEN o.op_id IS NULL THEN a.detail ELSE substr(a.detail, instr(a.detail, ': ') + 2) END, '') AS body,
                       a.created_at_ms AS time,
                       c.thread_key AS thread_key,
                       c.id AS entry_id,
                       COALESCE(o.harness_turn_id, c.turn_id) AS turn_id
    FROM activity_log a LEFT JOIN operations o ON o.op_id = substr(a.detail, 1, instr(a.detail, ': ') - 1)
    LEFT JOIN chat_entries c ON c.id = o.op_id
    WHERE a.kind = 'turn_completed' AND (NOT ?1 OR EXISTS (
        SELECT 1 FROM visible_seats v WHERE v.seat_id = a.seat_id AND v.project_id = COALESCE(o.project_id, a.project_id)))
      AND (?2 IS NULL OR COALESCE(o.project_id, a.project_id) IN (SELECT value FROM json_each(?2)))
      AND (?4 IS NULL OR COALESCE(o.project_id, a.project_id) = ?4)
      AND (?5 IS NULL OR a.seat_id = ?5)
      AND a.created_at_ms <= ?6
      AND (a.created_at_ms, a.id) <= (?6, ?7)
      AND (a.created_at_ms, a.id, 'turn') < (?6, ?7, ?8)
            )
            WHERE ?9 IS NULL OR instr(lower(body), ?9) > 0 OR instr(lower(title), ?9) > 0
                OR length(CAST(body AS BLOB)) <> length(body)
                OR length(CAST(title AS BLOB)) <> length(title)
            ORDER BY time DESC, id DESC LIMIT 64
        )"#,
        ),
        (
            SearchKind::Whiteboard,
            r#"SELECT * FROM (
            SELECT * FROM (
                SELECT w.post_id AS id,
                       'whiteboard' AS kind,
                       w.project_id AS project_id,
                       w.author_seat_id AS seat_id,
                       '' AS title,
                       w.content_md AS body,
                       w.created_at_ms AS time,
                       NULL AS thread_key,
                       NULL AS entry_id,
                       NULL AS turn_id
    FROM whiteboard_posts w
    WHERE 1
      AND (?2 IS NULL OR w.project_id IN (SELECT value FROM json_each(?2)))
      AND (?3 IS NULL OR EXISTS (SELECT 1 FROM visible_seats v WHERE v.project_id = w.project_id))
      -- A seat-scoped device sees only notices about its own seats (recipient or gift sender).
      AND (w.notice_kind IS NULL OR ?3 IS NULL OR EXISTS (SELECT 1 FROM visible_seats v
          WHERE v.seat_id IN (json_extract(w.notice_json, '$.recipientSeatId'),
                              json_extract(w.notice_json, '$.metadata.senderSeatId'))))
      AND (?4 IS NULL OR w.project_id = ?4)
      AND (?5 IS NULL OR w.author_seat_id = ?5)
      AND (w.created_at_ms, w.post_id) <= (?6, ?7)
      AND (w.created_at_ms, w.post_id, 'whiteboard') < (?6, ?7, ?8)
            )
            WHERE ?9 IS NULL OR instr(lower(body), ?9) > 0 OR instr(lower(title), ?9) > 0
                OR length(CAST(body AS BLOB)) <> length(body)
                OR length(CAST(title AS BLOB)) <> length(title)
            ORDER BY time DESC, id DESC LIMIT 64
        )"#,
        ),
        (
            SearchKind::Quest,
            r#"SELECT * FROM (
            SELECT * FROM (
                SELECT q.task_id AS id,
                       'quest' AS kind,
                       q.project_id AS project_id,
                       q.claimed_by_seat_id AS seat_id,
                       q.title AS title,
                       q.description_md AS body,
                       q.updated_at_ms AS time,
                       NULL AS thread_key,
                       NULL AS entry_id,
                       NULL AS turn_id
    FROM whiteboard_tasks q
    WHERE 1
      AND (?2 IS NULL OR q.project_id IN (SELECT value FROM json_each(?2)))
      AND (?3 IS NULL OR EXISTS (SELECT 1 FROM visible_seats v WHERE v.project_id = q.project_id))
      AND (?4 IS NULL OR q.project_id = ?4)
      AND (?5 IS NULL OR q.claimed_by_seat_id = ?5)
      AND (q.updated_at_ms, q.task_id) <= (?6, ?7)
      AND (q.updated_at_ms, q.task_id, 'quest') < (?6, ?7, ?8)
            )
            WHERE ?9 IS NULL OR instr(lower(body), ?9) > 0 OR instr(lower(title), ?9) > 0
                OR length(CAST(body AS BLOB)) <> length(body)
                OR length(CAST(title AS BLOB)) <> length(title)
            ORDER BY time DESC, id DESC LIMIT 64
        )"#,
        ),
        (
            SearchKind::Message,
            r#"SELECT * FROM (
            SELECT * FROM (
                SELECT i.id AS id,
                       'message' AS kind,
                       w.project_id AS project_id,
                       i.target_seat_id AS seat_id,
                       i.sender_name AS title,
                       i.text AS body,
                       i.created_at_ms AS time,
                       NULL AS thread_key,
                       NULL AS entry_id,
                       NULL AS turn_id
    FROM agent_inbox i JOIN whiteboard_posts w ON w.post_id = i.post_id
    WHERE i.kind <> 'mention' AND (NOT ?1 OR EXISTS (
        SELECT 1 FROM visible_seats v WHERE v.seat_id = i.target_seat_id AND v.project_id = w.project_id))
      AND (?2 IS NULL OR w.project_id IN (SELECT value FROM json_each(?2)))
      AND (?4 IS NULL OR w.project_id = ?4)
      AND (?5 IS NULL OR i.target_seat_id = ?5)
      AND (i.created_at_ms, i.id) <= (?6, ?7)
      AND (i.created_at_ms, i.id, 'message') < (?6, ?7, ?8)
            )
            WHERE ?9 IS NULL OR instr(lower(body), ?9) > 0 OR instr(lower(title), ?9) > 0
                OR length(CAST(body AS BLOB)) <> length(body)
                OR length(CAST(title AS BLOB)) <> length(title)
            ORDER BY time DESC, id DESC LIMIT 64
        )"#,
        ),
    ];
    let selected = arms
        .into_iter()
        .filter_map(|(kind, sql)| {
            kinds
                .is_none_or(|filter| filter.contains(&kind))
                .then_some(sql)
        })
        .collect::<Vec<_>>();
    format!(
        "WITH visible_seats AS (
            SELECT seat_id, project_id FROM seat_instances
            WHERE (?2 IS NULL OR project_id IN (SELECT value FROM json_each(?2)))
              AND (?3 IS NULL OR seat_id IN (SELECT value FROM json_each(?3)))
        )
        SELECT * FROM ({})
        ORDER BY time DESC, id DESC, kind DESC LIMIT 64",
        selected.join(" UNION ALL ")
    )
}

fn sql_needle(needle: &str) -> Option<&str> {
    // Unicode folding, bidi stripping, and redaction can create matches absent from raw SQLite text.
    (needle.is_ascii() && !needle.contains(char::is_whitespace) && !"[redacted]".contains(needle))
        .then_some(needle)
}

impl SqliteStore {
    pub async fn search_history(
        &self,
        principal: &Principal,
        query: &SearchQuery,
    ) -> CoreResult<SearchPage> {
        let secs = self
            .load_guild_settings()
            .await
            .ok()
            .map(|s| s.effective_f64("history.searchSeconds", None).clamp(0.25, 10.0))
            .unwrap_or(0.5);
        self.search_history_with_budget(principal, query, Duration::from_secs_f64(secs))
            .await
    }

    async fn search_history_with_budget(
        &self,
        principal: &Principal,
        query: &SearchQuery,
        budget: Duration,
    ) -> CoreResult<SearchPage> {
        let deadline = Instant::now() + budget;
        let limit = query.limit.unwrap_or(50).min(50) as usize;
        if !(1..=200).contains(&query.query.chars().count()) || limit == 0 {
            return Err(invalid("invalid history search query or page limit"));
        }
        let decoded = decode_cursor::<(i64, String, String)>(query.cursor.as_deref())?;
        let mut position = decoded.unwrap_or_else(|| (i64::MAX, String::new(), String::new()));
        let mut page = SearchPage::default();
        let needle = query
            .query
            .chars()
            .flat_map(char::to_lowercase)
            .collect::<String>();
        let scope = async {
            let mut tx = self.pool.begin().await.map_err(storage)?;
            let scopes = history_scopes(
                &mut tx,
                principal,
                query.project_id.as_deref(),
                query.seat_id.as_deref(),
            )
            .await?;
            Ok::<_, CoreError>((tx, scopes))
        };
        let (mut tx, (projects, seats)) = match timeout_at(deadline, scope).await {
            Ok(result) => result?,
            Err(_) => {
                return Ok(SearchPage {
                    incomplete: true,
                    next_cursor: query.cursor.clone(),
                    ..page
                })
            }
        };
        if query.kinds.as_ref().is_some_and(Vec::is_empty) {
            return Ok(page);
        }
        let sql = search_sql(query.kinds.as_deref());
        let projects = projects
            .map(|values| serde_json::to_string(&values))
            .transpose()?;
        let seats = seats
            .map(|values| serde_json::to_string(&values))
            .transpose()?;
        let progress = SearchProgress(Arc::new(AtomicBool::new(true)));
        let enabled = Arc::clone(&progress.0);
        tx.lock_handle()
            .await
            .map_err(storage)?
            .set_progress_handler(1024, move || {
                !enabled.load(Ordering::Relaxed) || Instant::now() < deadline
            });
        let result = async {
            'search: loop {
                if Instant::now() >= deadline {
                    page.incomplete = true;
                    break;
                }
                let rows = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(!principal.has_desktop_authority())
                    .bind(&projects)
                    .bind(&seats)
                    .bind(&query.project_id)
                    .bind(&query.seat_id)
                    .bind(position.0)
                    .bind(&position.1)
                    .bind(&position.2)
                    .bind(
                        query
                            .query
                            .is_ascii()
                            .then(|| sql_needle(&needle))
                            .flatten(),
                    )
                    .fetch_all(&mut *tx);
                let rows = match timeout_at(deadline, rows).await {
                    Ok(Ok(rows)) => rows,
                    Ok(Err(error)) if Instant::now() < deadline => return Err(storage(error)),
                    _ => {
                        page.incomplete = true;
                        break;
                    }
                };
                let exhausted = rows.len() < BATCH;
                let count = rows.len();
                for (index, row) in rows.into_iter().enumerate() {
                    if Instant::now() >= deadline {
                        page.incomplete = true;
                        break 'search;
                    }
                    let kind = parse_enum(row.get("kind"))?;
                    let body = safe(row.get("body"));
                    let title = if kind == SearchKind::Whiteboard {
                        body.lines()
                            .find(|line| !line.trim().is_empty())
                            .unwrap_or_default()
                            .trim()
                            .trim_start_matches('#')
                            .trim()
                            .chars()
                            .take(100)
                            .collect()
                    } else {
                        safe(row.get("title"))
                    };
                    let snippet = matched_snippet(&body, &needle, deadline)
                        .or_else(|| matched_snippet(&title, &needle, deadline));
                    if Instant::now() >= deadline {
                        page.incomplete = true;
                        break 'search;
                    }
                    if let Some((snippet, ranges)) = snippet {
                        page.items.push(SearchHit {
                            id: row.get("id"),
                            kind,
                            project_id: row.get("project_id"),
                            seat_id: row.get("seat_id"),
                            title,
                            snippet,
                            ranges,
                            at: DateTime::from_timestamp_millis(row.get("time")).ok_or_else(
                                || CoreError::Storage("invalid history timestamp".into()),
                            )?,
                            thread_key: row.get("thread_key"),
                            entry_id: row.get("entry_id"),
                            turn_id: row.get("turn_id"),
                        });
                    }
                    position = (row.get("time"), row.get("id"), row.get("kind"));
                    if page.items.len() == limit {
                        if !exhausted || index + 1 < count {
                            page.next_cursor = Some(encode_cursor(&position)?);
                        }
                        return Ok(page);
                    }
                }
                if exhausted {
                    break;
                }
            }
            if page.incomplete {
                page.next_cursor = if position.0 == i64::MAX {
                    query.cursor.clone()
                } else {
                    Some(encode_cursor(&position)?)
                };
            }
            Ok(page)
        }
        .await;
        tx.lock_handle()
            .await
            .map_err(storage)?
            .remove_progress_handler();
        result
    }
}

fn storage(err: sqlx::Error) -> CoreError {
    CoreError::Storage(err.to_string())
}

fn safe(text: &str) -> String {
    redact_sensitive_text(&strip_bidi_overrides(text))
}

fn matched_snippet(
    text: &str,
    needle: &str,
    deadline: Instant,
) -> Option<(String, Vec<(usize, usize)>)> {
    let mut folded = String::new();
    let mut offsets = Vec::new();
    let mut utf16 = 0;
    for (index, ch) in text.chars().enumerate() {
        if index % 256 == 0 && Instant::now() >= deadline {
            return None;
        }
        offsets.push((folded.len(), utf16));
        folded.extend(ch.to_lowercase());
        utf16 += ch.len_utf16();
    }
    offsets.push((folded.len(), utf16));
    let (first, _) = folded.match_indices(needle).next()?;
    let index_for = |byte| offsets.partition_point(|(index, _)| *index < byte);
    let start = index_for(first).saturating_sub(48);
    let end = (index_for(first + needle.len()) + 80).min(offsets.len() - 1);
    let base = offsets[start].1;
    let snippet: String = text.chars().skip(start).take(end - start).collect();
    let ranges = folded[offsets[start].0..offsets[end].0]
        .match_indices(needle)
        .map(|(index, _)| {
            let byte = offsets[start].0 + index;
            let start = offsets.partition_point(|(index, _)| *index <= byte) - 1;
            let end = index_for(byte + needle.len());
            (offsets[start].1 - base, offsets[end].1 - base)
        })
        .collect();
    Some((snippet, ranges))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_literals_and_maps_unicode_to_utf16() {
        let text = r"🐈 中文 a%_\b İ also";
        let deadline = Instant::now() + Duration::from_secs(1);
        assert_eq!(
            matched_snippet(text, r"a%_\b", deadline).unwrap().1,
            vec![(6, 11)]
        );
        assert_eq!(
            matched_snippet(text, "中文", deadline).unwrap().1,
            vec![(3, 5)]
        );
        assert_eq!(
            matched_snippet(text, "i", deadline).unwrap().1,
            vec![(12, 13)]
        );
        assert!(matched_snippet(text, "aXXXXb", deadline).is_none());
    }
}

#[cfg(test)]
mod storage_tests {
    use super::*;
    use crate::commands::PromptInputEnvelope;
    use crate::domain::DispatchTarget;
    use crate::error::RejectionCode;
    use crate::history::ChatHistoryAroundQuery;
    use crate::policy::OperationAdmissionRequest;

    async fn seeded() -> SqliteStore {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        store
    }

    async fn prompt(store: &SqliteStore, seat: &str, id: &str, text: &str) -> String {
        store
            .admit_operation(
                &Principal::Desktop,
                &OperationAdmissionRequest {
                    client_request_id: id.into(),
                    target: DispatchTarget::Seat {
                        seat_id: seat.into(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: text.into(),
                        attributed_context: vec![],
                    },
                    expected_turn_id: None,
                    mentions: vec![],
                    btw_mentions: Vec::new(),
                    artifact_mentions: vec![],
                    attachment_ids: vec![],
                },
            )
            .await
            .unwrap()
            .ack
            .operation_id
    }

    #[tokio::test]
    async fn search_is_literal_redacted_and_paginated_with_live_scope() {
        let store = seeded().await;
        let seat = "seat-claude-lead";
        let first = prompt(&store, seat, "first", r"🐈 中文 a%_\b ghp_private").await;
        let middle = prompt(&store, seat, "middle", "A%xx").await;
        let newest = prompt(&store, seat, "newest", r"NEW A%_\B").await;
        let hidden = prompt(&store, "seat-gpt-lead", "hidden", r"hidden a%_\b").await;
        for (order, id) in [&first, &middle, &newest, &hidden].into_iter().enumerate() {
            sqlx::query("UPDATE messages SET created_at_ms = ? WHERE id = ?")
                .bind(order as i64 + 1)
                .bind(id)
                .execute(store.pool())
                .await
                .unwrap();
        }
        let device_id = "search-scope";
        store
            .enroll_device(
                &device_id.into(),
                "Search fixture",
                &["companion:read".into(), format!("seat:{seat}")],
            )
            .await
            .unwrap();
        let principal = Principal::RemoteDevice {
            device_id: device_id.into(),
            scopes: vec!["companion:read".into()],
        };
        let mut query = SearchQuery {
            query: r"a%_\b".into(),
            limit: Some(1),
            ..Default::default()
        };
        let page = store.search_history(&principal, &query).await.unwrap();
        assert_eq!(&page.items[0].id, &newest);
        query.cursor = page.next_cursor;
        let page = store.search_history(&principal, &query).await.unwrap();
        assert_eq!(&page.items[0].id, &first);
        assert!(page.items[0].snippet.contains("[REDACTED]"));
        assert!(page.next_cursor.is_none());
        let hidden = store
            .chat_history_around(
                &principal,
                store.daemon_epoch(),
                &ChatHistoryAroundQuery {
                    thread_key: "seat-gpt-lead".into(),
                    entry_id: hidden,
                    before: 50,
                    after: 50,
                },
            )
            .await
            .unwrap();
        assert!(hidden.entries.is_empty());
        let around = store
            .chat_history_around(
                &principal,
                store.daemon_epoch(),
                &ChatHistoryAroundQuery {
                    thread_key: seat.into(),
                    entry_id: middle.clone(),
                    before: 1,
                    after: 1,
                },
            )
            .await
            .unwrap();
        assert_eq!(
            around
                .entries
                .into_iter()
                .map(|entry| entry.id)
                .collect::<Vec<_>>(),
            [first, middle, newest]
        );
        query.cursor = None;
        query.query = "ghp_private".into();
        assert!(store
            .search_history(&principal, &query)
            .await
            .unwrap()
            .items
            .is_empty());
        query.query = "中文".into();
        assert_eq!(
            store
                .search_history(&principal, &query)
                .await
                .unwrap()
                .items[0]
                .ranges,
            [(3, 5)]
        );
        store.revoke_device(device_id).await.unwrap();
        assert_eq!(
            store
                .search_history(&principal, &query)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Unauthorized
        );
    }

    #[tokio::test]
    async fn indexed_arms_find_an_old_match_in_large_history() {
        let store = seeded().await;
        let seat = "seat-claude-lead";
        let oldest = prompt(&store, seat, "needle", "only-needle").await;
        sqlx::query("UPDATE messages SET created_at_ms = 0 WHERE id = ?")
            .bind(&oldest)
            .execute(store.pool())
            .await
            .unwrap();
        sqlx::query("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < 19999)
            INSERT INTO chat_entries
                (id, seat_id, project_id, thread_key, operation_id, turn_id, daemon_epoch, status, truncated, created_at, updated_at)
            SELECT 'search-bulk-' || x, seat_id, project_id, thread_key, operation_id, turn_id,
                daemon_epoch, status, truncated, created_at, updated_at
            FROM n CROSS JOIN chat_entries WHERE id = ?")
            .bind(&oldest).execute(store.pool()).await.unwrap();
        sqlx::query("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < 19999)
            INSERT INTO messages (id, seat_id, turn_id, seq, daemon_epoch, role, content_md, created_at, created_at_ms)
            SELECT id, seat_id, turn_id, seq, daemon_epoch, 'user', 'ordinary text', created_at, x
            FROM n JOIN chat_entries ON id = 'search-bulk-' || x").execute(store.pool()).await.unwrap();
        let mut query = SearchQuery {
            query: "only-needle".into(),
            ..Default::default()
        };
        let mut page = store
            .search_history(&Principal::Desktop, &query)
            .await
            .unwrap();
        if page.items.is_empty() && page.incomplete {
            query.cursor = page.next_cursor;
            page = store
                .search_history(&Principal::Desktop, &query)
                .await
                .unwrap();
        }
        assert_eq!(page.items.first().map(|hit| &hit.id), Some(&oldest));

        let explain = format!("EXPLAIN QUERY PLAN {}", search_sql(None));
        let rows = sqlx::query(sqlx::AssertSqlSafe(explain.as_str()))
            .bind(false)
            .bind(None::<String>)
            .bind(None::<String>)
            .bind(None::<String>)
            .bind(None::<String>)
            .bind(i64::MAX)
            .bind("")
            .bind("")
            .bind("only-needle")
            .fetch_all(store.pool())
            .await
            .unwrap();
        let details = rows
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>();
        for index in [
            "messages_search_order",
            "activity_kind_history",
            "whiteboard_search_order",
            "quests_search_order",
            "inbox_search_order",
        ] {
            assert!(
                details.iter().any(|detail| detail.contains(index)
                    || (index == "activity_kind_history"
                        && detail.contains("activity_turn_search_order"))),
                "{details:#?}"
            );
        }
    }

    #[tokio::test]
    async fn deadline_returns_an_incomplete_page_without_waiting_for_rows() {
        let store = seeded().await;
        let page = store
            .search_history_with_budget(
                &Principal::Desktop,
                &SearchQuery {
                    query: "abc".into(),
                    ..Default::default()
                },
                Duration::ZERO,
            )
            .await
            .unwrap();
        assert!(page.incomplete);
        assert!(page.items.is_empty());
    }
}
