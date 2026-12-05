use super::*;
use crate::ledgers::UsageCostSource;
use sqlx::Connection;

#[tokio::test]
async fn migration_repairs_claude_prices_by_seat_and_generation_once() {
    let dir = std::env::temp_dir().join(format!("acr-usage-migration-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let database = dir.join("guild.sqlite");
    let options = SqliteConnectOptions::new()
        .filename(&database)
        .create_if_missing(true)
        .foreign_keys(false);
    let mut connection = SqliteConnection::connect_with(&options).await.unwrap();
    for migration in crate::store::MIGRATIONS
        .iter()
        .filter(|migration| migration.version <= 11)
    {
        sqlx::raw_sql(migration.sql)
            .execute(&mut connection)
            .await
            .unwrap();
    }
    sqlx::query(
        "INSERT INTO daemon_meta VALUES ('schema_version', '11', '2026-12-03T00:00:00Z', 1)",
    )
    .execute(&mut connection)
    .await
    .unwrap();

    sqlx::raw_sql(
        "INSERT INTO projects (id, name, repo_path, accent_color, shape_glyph, collaboration_mode,
             allow_multiple_seats_per_family, policy_revision, created_at, created_at_ms)
         VALUES ('legacy', 'Legacy', '/legacy', '#004488', 'circle', 'guild_swarm', 1, 1, '2026-12-03T00:00:00Z', 1);
         INSERT INTO agent_presets (id, name, harness, canonical_model_family, model_slug,
             default_approval_mode, default_autonomy_mode, character_skin_id)
         VALUES ('preset-a', 'Claude', 'claude_code', 'anthropic:claude', 'legacy-model', 'manual', 'work_focused', 'avatar-claude');
         INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family,
             model_slug, seat_role, lifecycle_state, approval_mode, autonomy_mode, trust_profile)
         VALUES ('seat-a', 'legacy', 'preset-a', 'Claude A', 'claude_code', 'anthropic:claude', 'legacy-model',
             'lead', 'active', 'manual', 'work_focused', 'user_trusted'),
                ('seat-b', 'legacy', 'preset-a', 'Claude B', 'claude_code', 'anthropic:claude', 'legacy-model',
             'worker', 'active', 'manual', 'work_focused', 'user_trusted');",
    )
    .execute(&mut connection)
    .await
    .unwrap();

    let records = [
        (
            "3",
            "seat-a",
            "claude-res-g1-3",
            3,
            Some(0.00100936),
            Some(0.00005764),
        ),
        (
            "1",
            "seat-a",
            "claude-res-g1-1",
            1,
            Some(0.00074149),
            Some(0.00074149),
        ),
        (
            "2",
            "seat-a",
            "claude-res-g1-2",
            2,
            Some(0.00095172),
            Some(0.00021023),
        ),
        (
            "4",
            "seat-a",
            "claude-res-g1-4",
            4,
            Some(0.0004),
            Some(0.0004),
        ),
        ("5", "seat-a", "claude-res-g1-5", 5, None, None),
        (
            "6",
            "seat-a",
            "claude-res-g1-6",
            6,
            Some(0.0007),
            Some(0.0003),
        ),
        ("7", "seat-a", "unknown", 7, Some(0.5), None),
        ("8", "seat-a", "claude-res-g1x-8", 8, Some(0.6), None),
        (
            "9",
            "seat-a",
            "claude-res-g1-wrong-turn",
            9,
            Some(0.7),
            None,
        ),
        (
            "10",
            "seat-a",
            "claude-res-g2-10",
            10,
            Some(0.001),
            Some(0.001),
        ),
        (
            "11",
            "seat-b",
            "claude-res-g1-11",
            11,
            Some(0.002),
            Some(0.002),
        ),
    ];
    for (id, seat, source, when, price, _) in records {
        sqlx::query(
            "INSERT INTO usage_samples (id, seat_id, harness, model_slug, harness_turn_id, source_frame_id,
                accounting_mode, input_tokens, estimated_cost_usd, observed_at, observed_at_ms)
             VALUES (?, ?, 'claude_code', 'legacy-model', ?, ?, 'delta', 11, ?, '2026-12-03T00:00:00Z', ?)",
        )
        .bind(id).bind(seat).bind(id).bind(source).bind(price).bind(when)
        .execute(&mut connection).await.unwrap();
    }
    connection.close().await.unwrap();
    for _ in 0..2 {
        let store = SqliteStore::open_for_maintenance(&database).await.unwrap();
        let samples = store.list_usage_samples(20).await.unwrap();
        assert_eq!(samples.len(), records.len());
        for (id, _, _, _, _, expected) in records {
            let sample = samples.iter().find(|sample| sample.id == id).unwrap();
            match (sample.estimated_cost_usd, expected) {
                (Some(actual), Some(expected)) => {
                    assert!((actual - expected).abs() < 1e-10, "{id}: {actual}")
                }
                (None, None) => {}
                (actual, expected) => panic!("{id}: expected {expected:?}, got {actual:?}"),
            }
            assert_eq!(sample.actual_model, None);
            assert_eq!(sample.cost_source, UsageCostSource::from_cost(expected));
            assert_eq!(sample.input_tokens, 11);
        }
        store.pool().close().await;
    }
    std::fs::remove_dir_all(dir).unwrap();
}
