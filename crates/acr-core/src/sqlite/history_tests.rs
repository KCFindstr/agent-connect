use std::path::Path;

use chrono::{Duration, Utc};
use sqlx::Row;

use crate::activity::ActivityKind;
use crate::error::RejectionCode;
use crate::history::*;
use crate::ledgers::{AccountQuotaRecord, QuotaConfidence};
use crate::policy::Principal;

use super::SqliteStore;

async fn seeded() -> SqliteStore {
    let store = SqliteStore::open(Path::new(":memory:"), true)
        .await
        .unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    store
}

#[tokio::test]
async fn usage_query_pages_all_rows_and_counts_unpriced_turns_per_group() {
    let store = seeded().await;
    let at = Utc::now();
    // Deliberately older than the 200-row snapshot, with one Claude turn spread across two samples.
    sqlx::query(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
         INSERT INTO usage_samples (id, seat_id, harness, model_slug, actual_model, harness_turn_id,
             source_frame_id, accounting_mode, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             estimated_cost_usd, observed_at, observed_at_ms)
         SELECT 'gpt-' || i, 'seat-gpt-lead', 'codex', 'requested', NULL,
             'turn-' || i, 'frame-' || i, 'delta', 10, 2, 5, 0, NULL, ?, ? FROM n",
    )
    .bind(at.to_rfc3339()).bind(at.timestamp_millis()).execute(store.pool()).await.unwrap();
    sqlx::query(
        "INSERT INTO usage_samples (id, seat_id, harness, model_slug, actual_model, harness_turn_id, source_frame_id,
            accounting_mode, input_tokens, estimated_cost_usd, observed_at, observed_at_ms)
         VALUES ('claude-1', 'seat-claude-lead', 'claude_code', 'request', 'actual', 'claude-turn', 'frame-1', 'delta', 5, 0.0, ?, ?),
                ('claude-2', 'seat-claude-lead', 'claude_code', 'request', 'actual', 'claude-turn', 'frame-2', 'delta', 7, NULL, ?, ?)",
    )
    .bind(at.to_rfc3339()).bind(at.timestamp_millis()).bind(at.to_rfc3339()).bind(at.timestamp_millis())
    .execute(store.pool()).await.unwrap();
    let mut query = UsageQuery {
        from: at - Duration::minutes(5),
        to: at + Duration::minutes(5),
        bucket: UsageBucket::Day,
        utc_offset_minutes: 330,
        group_by: vec![UsageGroup::Harness, UsageGroup::Model],
        project_id: None,
        seat_id: None,
        limit: Some(1),
        cursor: None,
    };
    let first = store.query_usage(&query).await.unwrap();
    query.cursor = first.next_cursor;
    assert!(query.cursor.is_some());
    let second = store.query_usage(&query).await.unwrap();
    assert!(second.next_cursor.is_none());
    let rows: Vec<_> = first.items.into_iter().chain(second.items).collect();
    let codex = rows
        .iter()
        .find(|row| row.keys["harness"].as_deref() == Some("codex"))
        .unwrap();
    assert_eq!(
        codex.tokens,
        TokenCounts {
            input: 2500,
            output: 500,
            cache_read: 1250,
            cache_write: 0
        }
    );
    assert_eq!(codex.turns, 250);
    assert_eq!(codex.unpriced_turns, 250);
    assert_eq!(codex.keys["model"].as_deref(), Some("requested"));
    assert_eq!(codex.cost_usd, None);
    let claude = rows.iter().find(|row| row.cost_usd == Some(0.0)).unwrap();
    assert_eq!(claude.keys["model"].as_deref(), Some("actual"));
    assert_eq!(
        (claude.turns, claude.unpriced_turns, claude.tokens.input),
        (1, 0, 12)
    );
    let bucket = claude.bucket_start.unwrap() + Duration::minutes(330);
    assert_eq!(bucket.time(), chrono::NaiveTime::MIN);
    let device = "usage-history-grant".to_owned();
    store
        .enroll_device(
            &device,
            "Fixture",
            &["companion:read".into(), "seat:seat-claude-lead".into()],
        )
        .await
        .unwrap();
    let principal = Principal::RemoteDevice {
        device_id: device,
        scopes: vec![],
    };
    query.cursor = None;
    let scoped = store
        .query_usage_for_principal(&principal, &query)
        .await
        .unwrap();
    assert_eq!(scoped.items.len(), 1);
    assert_eq!(
        scoped.items[0].keys["harness"].as_deref(),
        Some("claude_code")
    );
    let quota = QuotaHistoryQuery {
        provider: "openai".into(),
        account_id: "local".into(),
        bucket: "five_hour".into(),
        from: query.from,
        to: query.to,
        limit: None,
        cursor: None,
    };
    assert_eq!(
        store
            .list_quota_history_for_principal(&principal, &quota)
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::Forbidden
    );
    query.limit = Some(201);
    assert_eq!(
        store
            .query_usage(&query)
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::InvalidInput
    );
}

#[tokio::test]
async fn activity_filter_is_literal_and_checks_live_device_scope_on_each_page() {
    let store = seeded().await;
    for (seat, title) in [
        ("seat-claude-lead", "report 25%_\\"),
        ("seat-claude-lead", "report 25Axx"),
        ("seat-claude-lead", "status 25%_\\"),
        ("seat-gpt-lead", "forbidden %_\\"),
    ] {
        store
            .append_activity(
                ActivityKind::TurnCompleted,
                Some("proj-starter-guild".into()),
                Some(seat.into()),
                title,
                None,
            )
            .await
            .unwrap();
    }
    let id = "device-history".to_owned();
    store
        .enroll_device(
            &id,
            "Device",
            &["companion:read".into(), "seat:seat-claude-lead".into()],
        )
        .await
        .unwrap();
    let principal = Principal::RemoteDevice {
        device_id: id.clone(),
        scopes: vec!["companion:read".into()],
    };
    let mut query = ActivityPageQuery {
        limit: Some(1),
        kinds: Some(vec![ActivityKind::TurnCompleted]),
        text: Some("%_\\".into()),
        ..Default::default()
    };
    let first = store.list_activity_page(&principal, &query).await.unwrap();
    assert_eq!(first.items[0].title, "status 25%_\\");
    query.cursor = first.next_cursor;
    let second = store.list_activity_page(&principal, &query).await.unwrap();
    assert_eq!(second.items[0].title, "report 25%_\\");
    assert!(second.next_cursor.is_none());
    query.seat_id = Some("seat-gpt-lead".into());
    assert_eq!(
        store
            .list_activity_page(&principal, &query)
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::Forbidden
    );
    store.revoke_device(&id).await.unwrap();
    assert_eq!(
        store
            .list_activity_page(&principal, &ActivityPageQuery::default())
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::Unauthorized
    );
}

#[tokio::test]
async fn quota_history_uses_the_last_kept_sample_and_rejects_stale_replacement() {
    let store = seeded().await;
    let at = Utc::now() - Duration::hours(1);
    for (minute, utilization) in [(0, 0.4), (1, 0.402), (2, 0.405), (32, 0.406), (3, 0.8)] {
        store
            .upsert_account_quota(&AccountQuotaRecord {
                provider: "openai".into(),
                account_id: "local".into(),
                limit_bucket: "five_hour".into(),
                utilization: Some(utilization),
                resets_at: None,
                source: "fixture".into(),
                observed_at: at + Duration::minutes(minute),
                confidence: QuotaConfidence::Authoritative,
            })
            .await
            .unwrap();
    }
    let query = QuotaHistoryQuery {
        provider: "openai".into(),
        account_id: "local".into(),
        bucket: "five_hour".into(),
        from: at - Duration::minutes(1),
        to: Utc::now(),
        limit: None,
        cursor: None,
    };
    let history = store.list_quota_history(&query).await.unwrap();
    assert_eq!(
        history
            .items
            .iter()
            .map(|row| row.utilization)
            .collect::<Vec<_>>(),
        [Some(0.406), Some(0.405), Some(0.4)]
    );
    assert_eq!(
        store.list_account_quotas().await.unwrap()[0].utilization,
        Some(0.406)
    );
}

#[tokio::test]
async fn activity_append_trims_one_batch_and_bad_timestamp_only_affects_its_table() {
    let store = seeded().await;
    let at = Utc::now();
    sqlx::query(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1002)
         INSERT INTO activity_log (id, kind, created_at, created_at_ms, title)
         SELECT 'fixture-' || i, 'turn_completed', '!bad timestamp', ?, 'fixtures' FROM n",
    )
    .bind(at.timestamp_millis())
    .execute(store.pool())
    .await
    .unwrap();
    let mut settings = store.load_guild_settings().await.unwrap();
    settings.activity_retention = 2;
    store.save_guild_settings(&settings).await.unwrap();
    store
        .append_activity(ActivityKind::TurnCompleted, None, None, "recent", None)
        .await
        .unwrap();

    let tables = store.growing_tables().await.unwrap();
    let activity = tables
        .iter()
        .find(|table| table.table == "activity_log")
        .unwrap();
    assert_eq!(activity.rows, 503);
    assert_eq!(activity.oldest_at, None);
    assert!(tables.iter().any(|table| table.table == "operations"));
}

#[tokio::test]
async fn turn_history_and_stats_share_filters_and_use_exact_operation_tool_ids() {
    use crate::commands::PromptInputEnvelope;
    use crate::domain::DispatchTarget;
    use crate::policy::OperationAdmissionRequest;
    use crate::runtime::{OperationState, SessionFence, ThreadScope};
    let store = seeded().await;
    let now = Utc::now();
    let op = store
        .admit_operation(
            &Principal::Desktop,
            &OperationAdmissionRequest {
                attachment_ids: Vec::new(),
                client_request_id: "history-case".into(),
                target: DispatchTarget::Seat {
                    seat_id: "seat-gpt-lead".into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "example".into(),
                    attributed_context: Vec::new(),
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                btw_mentions: Vec::new(),
                artifact_mentions: Vec::new(),
            },
        )
        .await
        .unwrap();
    let op = op.ack.operation_id;
    store.claim_next_queued_operation().await.unwrap().unwrap();
    let fence = SessionFence {
        connection_id: "history-conn".into(),
        seat_id: "seat-gpt-lead".into(),
        daemon_epoch: store.daemon_epoch(),
        conn_gen: 1,
        harness_session_id: Some("native".into()),
    };
    sqlx::query("INSERT INTO harness_sessions (connection_id, seat_id, harness, cli_version, schema_hash, harness_session_id,
        canonical_cwd, trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms)
        VALUES (?, ?, 'codex', 'fixture', 'fixture', 'native', '/fixture', 'untrusted', ?, 1, ?, ?)")
        .bind(&fence.connection_id).bind(&fence.seat_id).bind(fence.daemon_epoch)
        .bind(now.to_rfc3339()).bind(now.timestamp_millis()).execute(store.pool()).await.unwrap();
    store
        .note_turn_options(&op, "requested", Some("medium"))
        .await
        .unwrap();
    store
        .transition_operation(
            &op,
            Some(OperationState::Dispatching),
            OperationState::Accepted,
            Some(&fence.connection_id),
            Some(1),
            Some("native"),
            Some("native-turn"),
        )
        .await
        .unwrap();
    store
        .note_turn_started(&op, &fence, &ThreadScope::Lead, "native-turn", now)
        .await
        .unwrap();
    store
        .record_turn_model(&fence, &ThreadScope::Lead, "native-turn", "actual", None)
        .await
        .unwrap();
    store
        .transition_operation(
            &op,
            Some(OperationState::Accepted),
            OperationState::Completed,
            Some(&fence.connection_id),
            Some(1),
            Some("native"),
            Some("native-turn"),
        )
        .await
        .unwrap();
    let quoted = sqlx::query("SELECT project_id FROM operations WHERE op_id = ?")
        .bind(&op)
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(quoted.get::<&str, _>("project_id"), "proj-starter-guild");
    let q = TurnQuery {
        states: Some(vec![OperationState::Completed]),
        limit: Some(1),
        ..Default::default()
    };
    let rows = store.list_turns(&q).await.unwrap();
    assert_eq!(rows.items[0].actual_model.as_deref(), Some("actual"));
    assert_eq!(rows.items[0].requested_model.as_deref(), Some("requested"));
    assert!(rows.items[0].duration_ms.is_some());
    assert!(rows.items[0].tokens.is_none());
    let stats = store.turn_stats(&q).await.unwrap();
    assert_eq!(stats.counts_by_state["completed"], 1);
    assert_eq!(stats.p50_duration_ms, rows.items[0].duration_ms);
    assert_eq!(stats.p90_duration_ms, rows.items[0].duration_ms);
    assert!(store
        .list_approval_history(&ApprovalHistoryQuery::default())
        .await
        .unwrap()
        .items
        .is_empty());
}
