//! Guild coin economy storage: migration, purchases, treats, pocket money and arcade scores.

use std::path::{Path, PathBuf};

use chrono::{Duration, Utc};
use serde_json::{Map, Value};

use super::*;
use crate::coins::{
    ArcadePlayStyle, GiftKind, GiveTreatRequest, TreatKind, COIN_MINT_ASSET_ID, COIN_MINT_OBJECT_ID,
};
use crate::domain::{StationKind, TownObject, TownTile, TownWall, WallSide};
use crate::policy::Principal;
use crate::settings::{BuildEditRequest, GuildSettings};

async fn memory_store() -> SqliteStore {
    let store = SqliteStore::open(Path::new(":memory:"), true).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    store
}

fn decor(id: &str, asset_id: &str, gx: i32, gz: i32) -> TownObject {
    TownObject {
        id: id.into(),
        kind: StationKind::Decor,
        asset_id: asset_id.into(),
        gx,
        gz,
        rot: 0,
        project_id: None,
        metadata: Map::new(),
    }
}

fn place(id: &str, asset_id: &str, gx: i32, gz: i32) -> BuildEditRequest {
    BuildEditRequest::PlaceObject {
        object: decor(id, asset_id, gx, gz),
    }
}

fn remove(id: &str) -> BuildEditRequest {
    BuildEditRequest::RemoveObject {
        object_id: id.into(),
    }
}

async fn balance(store: &SqliteStore) -> i64 {
    store.load_coin_ledgers().await.unwrap().balance
}

async fn ownership(store: &SqliteStore, asset_id: &str) -> (i64, i64, i64) {
    let ledgers = store.load_coin_ledgers().await.unwrap();
    let row = ledgers
        .furniture
        .into_iter()
        .find(|row| row.asset_id == asset_id)
        .unwrap();
    (row.owned, row.placed_paid, row.spares)
}

async fn purse(store: &SqliteStore, seat_id: &str) -> i64 {
    store
        .load_coin_ledgers()
        .await
        .unwrap()
        .purses
        .into_iter()
        .find(|purse| purse.seat_id == seat_id)
        .map_or(0, |purse| purse.coins)
}

fn rejection_code(error: CoreError) -> RejectionCode {
    error.to_wire_rejection().code
}

struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn migration_v5_to_v6_replaces_rewards_with_coins_and_keeps_placed_furniture_free() {
    let dir = TempDir(std::env::temp_dir().join(format!("acr-coins-{}", Uuid::new_v4())));
    std::fs::create_dir_all(&dir.0).unwrap();
    let db = dir.0.join("guild.sqlite");
    let open_pool = || {
        SqlitePoolOptions::new().max_connections(1).connect_with(
            SqliteConnectOptions::new()
                .filename(&db)
                .create_if_missing(true)
                .foreign_keys(true),
        )
    };
    let pool = open_pool().await.unwrap();
    prepare_schema(&pool, Some(&db), &MIGRATIONS[..5], "0.1.2")
        .await
        .unwrap();
    sqlx::raw_sql(
        "INSERT INTO projects (id, name, accent_color, shape_glyph, collaboration_mode, created_at, created_at_ms)
         VALUES ('p1', 'Proj', '#fff', '*', 'guild_swarm', '2026-01-01T00:00:00Z', 1767225600000);
         INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug)
         VALUES ('seat-1', 'p1', 'preset-claude', 'Claude', 'claude_code', 'claude', '');
         INSERT INTO reward_events (reward_id, harness, model_slug, canonical_model_family, seat_id, amount, snack_type, created_at, created_at_ms)
         VALUES ('rw-1', 'claude_code', '', 'claude', 'seat-1', 50, 'guild_coin', '2026-01-01T00:00:00Z', 1767225600000);
         INSERT INTO activity_log (id, kind, created_at, created_at_ms, title)
         VALUES ('act-reward', 'reward_granted', '2026-01-01T00:00:00Z', 1767225600000, 'Reward granted'),
                ('act-turn', 'turn_completed', '2026-01-01T00:00:00Z', 1767225600000, 'Turn');
         INSERT INTO town_objects (id, kind, asset_id, gx, gz, rot, project_id, metadata_json) VALUES
             ('cafe-1', 'decor', 'prop_cafe', 1, 1, 0, NULL, '{}'),
             ('cafe-2', 'decor', 'prop_cafe', 2, 1, 0, NULL, '{}'),
             ('lantern-1', 'decor', 'prop_lantern', 3, 1, 0, NULL, '{}'),
             ('nook-1', 'research_nook', 'research_nook', 4, 1, 0, NULL, '{}'),
             ('plant-1', 'decor', 'prop_plant', 5, 1, 0, NULL, '{}');",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    // Step 1: upgrade v5 -> v6 directly and assert the exact v6 compatibility boundary (`0.1.3`),
    // pre-migration backup, and legacy reward cleanup independent of later migrations.
    let pool = open_pool().await.unwrap();
    prepare_schema(&pool, Some(&db), &MIGRATIONS[..6], "0.1.3")
        .await
        .unwrap();
    let backups: Vec<String> = std::fs::read_dir(&dir.0)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("guild.sqlite.bak-v5-"))
        .collect();
    assert_eq!(backups.len(), 1, "{backups:?}");
    let user_version: i64 = sqlx::query_scalar("PRAGMA user_version;")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(user_version, 6);
    assert_eq!(stored_meta(&pool, "schema_version").await.as_deref(), Some("6"));
    assert_eq!(
        stored_meta(&pool, MIN_APP_VERSION_KEY).await.as_deref(),
        Some("0.1.3")
    );
    for gone in ["reward_events", "model_career_view"] {
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE name = ?")
            .bind(gone)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 0, "{gone}");
    }
    let kinds: Vec<String> = sqlx::query_scalar("SELECT kind FROM activity_log ORDER BY id")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(kinds, ["turn_completed"]);
    // 0.1.2 cannot open a v6 database once rewards were replaced by coins.
    let err = prepare_schema(&pool, Some(&db), &MIGRATIONS[..5], "0.1.2")
        .await
        .unwrap_err();
    assert!(matches!(err, CoreError::NewerDatabase(_)), "{err:?}");
    pool.close().await;

    // Step 2: opening with the current store upgrades cleanly through all subsequent migrations
    // while keeping the migrated coin balance and grandfathered furniture ownership intact.
    let store = SqliteStore::open(&db, false).await.unwrap();
    assert_eq!(
        stored_meta(store.pool(), "schema_version").await.as_deref(),
        Some(crate::store::SCHEMA_VERSION.to_string().as_str())
    );
    assert_eq!(
        stored_meta(store.pool(), MIN_APP_VERSION_KEY).await.as_deref(),
        Some(MIGRATIONS.last().unwrap().min_app_version)
    );
    assert_eq!(balance(&store).await, 3600);
    assert_eq!(ownership(&store, "prop_cafe").await, (2, 2, 0));
    assert_eq!(ownership(&store, "prop_lantern").await, (1, 1, 0));
    assert_eq!(ownership(&store, "research_nook").await, (1, 1, 0));
    assert_eq!(ownership(&store, "prop_arcade").await, (0, 0, 0));
    // Placed before this release, so moving them around never charges.
    store.apply_build_edit(remove("cafe-1")).await.unwrap();
    store
        .apply_build_edit(place("cafe-3", "prop_cafe", 6, 6))
        .await
        .unwrap();
    assert_eq!(balance(&store).await, 3600);
    store.close().await;
}

async fn stored_meta(pool: &SqlitePool, key: &str) -> Option<String> {
    sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = ?")
        .bind(key)
        .fetch_optional(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn buying_furniture_keeps_spares_and_undo_refunds() {
    let store = memory_store().await;
    let bought = store
        .apply_build_edit(place("cafe-a", "prop_cafe", 8, 8))
        .await
        .unwrap();
    assert_eq!(bought.coins_spent, Some(1800));
    assert_eq!(balance(&store).await, 1800);
    assert_eq!(ownership(&store, "prop_cafe").await, (1, 1, 0));

    let removed = store.apply_build_edit(remove("cafe-a")).await.unwrap();
    assert_eq!(removed.coins_spent, None);
    assert_eq!(ownership(&store, "prop_cafe").await, (1, 0, 1));
    store
        .apply_build_edit(place("cafe-b", "prop_cafe", 8, 9))
        .await
        .unwrap();
    assert_eq!(balance(&store).await, 1800, "a spare is free");

    for _ in 0..3 {
        store.undo_last_build_edit().await.unwrap().unwrap();
    }
    assert_eq!(balance(&store).await, 3600);
    assert_eq!(ownership(&store, "prop_cafe").await, (0, 0, 0));
}

#[tokio::test]
async fn a_batch_is_charged_once_or_not_at_all() {
    let store = memory_store().await;
    let error = store
        .apply_build_edit(BuildEditRequest::Batch {
            label: "Cafe corner".into(),
            edits: vec![
                place("cafe-a", "prop_cafe", 8, 7),
                place("cafe-b", "prop_cafe", 8, 8),
                place("cafe-c", "prop_cafe", 8, 9),
            ],
        })
        .await
        .unwrap_err();
    let wire = error.to_wire_rejection();
    assert_eq!(wire.code, RejectionCode::InsufficientCoins);
    assert!(wire.message.contains("1800"), "{}", wire.message);
    assert_eq!(balance(&store).await, 3600);
    assert_eq!(ownership(&store, "prop_cafe").await, (0, 0, 0));

    let entry = store
        .apply_build_edit(BuildEditRequest::Batch {
            label: "Cafe pair".into(),
            edits: vec![
                place("cafe-a", "prop_cafe", 8, 7),
                place("cafe-b", "prop_cafe", 8, 8),
            ],
        })
        .await
        .unwrap();
    assert_eq!(entry.coins_spent, Some(3600));
    assert_eq!(balance(&store).await, 0);
}

#[tokio::test]
async fn a_purchase_collects_the_tray_when_that_covers_the_shortfall() {
    let store = memory_store().await;
    let now = Utc::now();
    store
        .flush_minted_coins(&[("seat-claude-lead".into(), 1500)], now)
        .await
        .unwrap();
    let error = store
        .apply_build_edit(place("aquarium", "prop_aquarium", 8, 8))
        .await
        .unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::InsufficientCoins);
    store
        .apply_build_edit(place("snack-bar", "prop_snack_bar", 8, 8))
        .await
        .unwrap();
    let ledgers = store.load_coin_ledgers().await.unwrap();
    assert_eq!(ledgers.balance, 3600 + 1500 - 4500);
    assert_eq!(ledgers.tray, [("seat-claude-lead".to_owned(), 0, 1500)]);
}

#[tokio::test]
async fn creative_copies_are_free_and_never_become_spares() {
    let store = memory_store().await;
    let creative = GuildSettings {
        creative_unlock_all: true,
        ..GuildSettings::default()
    };
    store.save_guild_settings(&creative).await.unwrap();
    let entry = store
        .apply_build_edit(place("arcade", "prop_arcade", 8, 8))
        .await
        .unwrap();
    assert_eq!(entry.coins_spent, None);
    let objects = store.list_objects().await.unwrap();
    let arcade = objects.iter().find(|object| object.id == "arcade").unwrap();
    assert_eq!(arcade.metadata.get("creative"), Some(&Value::Bool(true)));

    store
        .save_guild_settings(&GuildSettings {
            creative_unlock_all: false,
            revision: 1,
            ..GuildSettings::default()
        })
        .await
        .unwrap();
    // A copy keeps its flag when it moves; a client cannot claim one for free.
    store
        .apply_build_edit(BuildEditRequest::MoveObject {
            object_id: "arcade".into(),
            gx: 8,
            gz: 9,
            rot: 0,
            project_id: None,
            clear_project_id: false,
            rug_size: None,
        })
        .await
        .unwrap();
    assert_eq!(balance(&store).await, 3600);
    store.apply_build_edit(remove("arcade")).await.unwrap();
    assert_eq!(ownership(&store, "prop_arcade").await, (0, 0, 0));
    let mut claimed = decor("lantern", "prop_lantern", 8, 8);
    claimed.metadata.insert("creative".into(), Value::Bool(true));
    let entry = store
        .apply_build_edit(BuildEditRequest::PlaceObject { object: claimed })
        .await
        .unwrap();
    assert_eq!(entry.coins_spent, Some(900));
}

#[tokio::test]
async fn the_mint_stays_in_the_guildhouse() {
    let store = memory_store().await;
    let error = store
        .apply_build_edit(remove(COIN_MINT_OBJECT_ID))
        .await
        .unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::InvalidInput);
    let error = store
        .apply_build_edit(place("mint-2", COIN_MINT_ASSET_ID, 8, 8))
        .await
        .unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::InvalidInput);

    // An import without the Mint keeps it, and one that moves it moves it.
    let mut layout = store.export_campus_layout().await.unwrap();
    layout.decor.retain(|object| object.asset_id != COIN_MINT_ASSET_ID);
    store.import_campus_layout(&layout).await.unwrap();
    let mut layout = store.export_campus_layout().await.unwrap();
    let mint = layout
        .decor
        .iter_mut()
        .find(|object| object.asset_id == COIN_MINT_ASSET_ID)
        .unwrap();
    mint.gx = 7;
    mint.gz = 9;
    store.import_campus_layout(&layout).await.unwrap();
    let mints: Vec<_> = store
        .list_objects()
        .await
        .unwrap()
        .into_iter()
        .filter(|object| object.asset_id == COIN_MINT_ASSET_ID)
        .map(|object| (object.id, object.gx, object.gz))
        .collect();
    assert_eq!(mints, [(COIN_MINT_OBJECT_ID.to_owned(), 7, 9)]);
    assert_eq!(
        store.ensure_coin_mint().await.unwrap().as_deref(),
        Some(COIN_MINT_OBJECT_ID)
    );
}

#[tokio::test]
async fn imports_keep_one_mint_outside_the_decor_cap() {
    let store = memory_store().await;
    // A full 256-piece room plus a Mint from another guildhouse: the local Mint moves there.
    let mut layout = store.export_campus_layout().await.unwrap();
    layout.decor = (0..crate::settings::MAX_LAYOUT_DECOR as i32)
        .map(|i| decor(&format!("plant-{i}"), "prop_plant", i % 32, 1 + i / 32))
        .chain([decor("obj-coin-mint-elsewhere", COIN_MINT_ASSET_ID, 6, 0)])
        .collect();
    store.import_campus_layout(&layout).await.unwrap();
    let mints: Vec<_> = store
        .list_objects()
        .await
        .unwrap()
        .into_iter()
        .filter(|object| object.asset_id == COIN_MINT_ASSET_ID)
        .map(|object| (object.id, object.gx, object.gz))
        .collect();
    assert_eq!(mints, [(COIN_MINT_OBJECT_ID.to_owned(), 6, 0)]);
    let exported = store.export_campus_layout().await.unwrap();
    assert_eq!(exported.decor.len(), crate::settings::MAX_LAYOUT_DECOR + 1);
    store.import_campus_layout(&exported).await.unwrap();

    layout.decor.truncate(10);
    layout.decor.push(decor("mint-a", COIN_MINT_ASSET_ID, 2, 0));
    layout.decor.push(decor("mint-b", COIN_MINT_ASSET_ID, 4, 0));
    let error = store.import_campus_layout(&layout).await.unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::InvalidInput);
}

#[tokio::test]
async fn an_import_never_charges_more_than_the_confirmed_total() {
    let store = memory_store().await;
    let mut layout = store.export_campus_layout().await.unwrap();
    layout.decor.push(decor("cafe-import", "prop_cafe", 8, 8));
    let before = store.export_campus_layout().await.unwrap();
    let error = store
        .import_campus_layout_authorized(&Principal::Desktop, &layout, 1799)
        .await
        .unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::PriceChanged);
    assert_eq!(
        serde_json::to_value(RejectionCode::PriceChanged).unwrap(),
        "PRICE_CHANGED"
    );
    assert_eq!(balance(&store).await, 3600, "nothing is charged");
    assert_eq!(ownership(&store, "prop_cafe").await, (0, 0, 0));
    assert_eq!(
        serde_json::to_value(&store.export_campus_layout().await.unwrap().decor).unwrap(),
        serde_json::to_value(&before.decor).unwrap(),
        "nothing is placed"
    );
    let entry = store
        .import_campus_layout_authorized(&Principal::Desktop, &layout, 1800)
        .await
        .unwrap();
    assert_eq!(entry.coins_spent, Some(1800));
    assert_eq!(balance(&store).await, 1800);
}

#[tokio::test]
async fn a_reused_id_with_another_asset_is_a_new_copy() {
    let store = memory_store().await;
    store
        .save_guild_settings(&GuildSettings {
            creative_unlock_all: true,
            ..GuildSettings::default()
        })
        .await
        .unwrap();
    store
        .apply_build_edit(place("decor-import-1", "prop_lantern", 8, 8))
        .await
        .unwrap();
    store
        .save_guild_settings(&GuildSettings {
            creative_unlock_all: false,
            revision: 1,
            ..GuildSettings::default()
        })
        .await
        .unwrap();
    let mut layout = store.export_campus_layout().await.unwrap();
    let reused = layout
        .decor
        .iter_mut()
        .find(|object| object.id == "decor-import-1")
        .unwrap();
    reused.asset_id = "prop_cafe".into();
    reused.metadata.remove("creative");
    let entry = store.import_campus_layout(&layout).await.unwrap();
    assert_eq!(entry.coins_spent, Some(1800));
    assert_eq!(ownership(&store, "prop_cafe").await, (1, 1, 0));
    let cafe = store
        .list_objects()
        .await
        .unwrap()
        .into_iter()
        .find(|object| object.id == "decor-import-1")
        .unwrap();
    assert_eq!(cafe.metadata.get("creative"), None);
}

#[tokio::test]
async fn spending_rechecks_the_device_grant_inside_the_write() {
    let store = memory_store().await;
    let now = Utc::now();
    let device = |id: &str, scopes: &[&str]| {
        let scopes: Vec<String> = scopes.iter().map(|scope| (*scope).to_owned()).collect();
        let principal = Principal::RemoteDevice {
            device_id: id.into(),
            scopes: scopes.clone(),
        };
        (principal, scopes)
    };
    let (full, full_scopes) = device("full", &["companion:read", "companion:write"]);
    let (writer, writer_scopes) = device("writer", &["companion:write"]);
    let (limited, limited_scopes) = device(
        "limited",
        &["companion:read", "companion:write", "project:proj-starter-guild"],
    );
    for (id, scopes) in [
        ("full", &full_scopes),
        ("writer", &writer_scopes),
        ("limited", &limited_scopes),
    ] {
        store.enroll_device(&id.into(), id, scopes).await.unwrap();
    }
    let scone = treat("seat-claude-lead", TreatKind::HoneyScone, None);
    let record = store
        .give_treat_authorized(&writer, &scone, now)
        .await
        .unwrap();
    // A write-only grant may give but not read the state that collect and undo answer with.
    for error in [
        store
            .collect_mint_tray_authorized(&writer, now)
            .await
            .unwrap_err(),
        store
            .undo_treat_authorized(&writer, &record.treat_id, now)
            .await
            .unwrap_err(),
        store
            .give_treat_authorized(&limited, &scone, now)
            .await
            .unwrap_err(),
        store
            .apply_build_edit_authorized(&limited, place("cafe-a", "prop_cafe", 8, 8))
            .await
            .unwrap_err(),
    ] {
        assert_eq!(rejection_code(error), RejectionCode::Forbidden);
    }
    store.collect_mint_tray_authorized(&full, now).await.unwrap();
    // A build undo refunds coins too, so it needs the same unrestricted grant.
    store
        .apply_build_edit_authorized(&full, place("cafe-a", "prop_cafe", 8, 8))
        .await
        .unwrap();
    let error = store
        .undo_last_build_edit_authorized(&limited)
        .await
        .unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::Forbidden);
    store.revoke_device("full").await.unwrap();
    let error = store
        .undo_treat_authorized(&full, &record.treat_id, now)
        .await
        .unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::Unauthorized);
    let error = store
        .undo_last_build_edit_authorized(&full)
        .await
        .unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::Unauthorized);
    assert_eq!(balance(&store).await, 1500, "a refused undo refunds nothing");
    assert_eq!(ownership(&store, "prop_cafe").await, (1, 1, 0));
    assert!(store.undo_last_build_edit().await.unwrap().is_some());
    assert_eq!(balance(&store).await, 3300);
}

#[tokio::test]
async fn a_missing_mint_returns_to_a_free_spot_by_the_back_wall() {
    let store = memory_store().await;
    sqlx::query("DELETE FROM town_objects WHERE asset_id = ?")
        .bind(COIN_MINT_ASSET_ID)
        .execute(store.pool())
        .await
        .unwrap();
    // Block the middle of the back row so the Mint takes the next free spot.
    store
        .apply_build_edit(place("plant-back", "prop_plant", 5, 0))
        .await
        .unwrap();
    let id = store.ensure_coin_mint().await.unwrap().unwrap();
    let mint = store
        .list_objects()
        .await
        .unwrap()
        .into_iter()
        .find(|object| object.id == id)
        .unwrap();
    assert_eq!((mint.gx, mint.gz), (3, 0));
    assert_eq!(store.load_coin_ledgers().await.unwrap().mint_object_id, Some(id));
}

fn treat(seat_id: &str, treat: TreatKind, note: Option<&str>) -> GiveTreatRequest {
    GiveTreatRequest {
        seat_id: seat_id.into(),
        treat,
        note: note.map(str::to_owned),
    }
}

#[tokio::test]
async fn treats_move_coins_and_undo_only_while_the_purse_holds_them() {
    let store = memory_store().await;
    let now = Utc::now();
    let seat = "seat-claude-lead";
    let scone = store
        .give_treat(&treat(seat, TreatKind::HoneyScone, Some("  nice fix  ")), now)
        .await
        .unwrap();
    assert_eq!(scone.coins, 300);
    assert_eq!(scone.note.as_deref(), Some("nice fix"));
    assert_eq!(scone.undo_until_ms, Some(now.timestamp_millis() + 60_000));
    assert_eq!(balance(&store).await, 3300);
    assert_eq!(purse(&store, seat).await, 300);

    store
        .undo_treat(&scone.treat_id, now + Duration::seconds(10))
        .await
        .unwrap();
    assert_eq!(balance(&store).await, 3600);
    assert_eq!(purse(&store, seat).await, 0);
    let error = store
        .undo_treat(&scone.treat_id, now + Duration::seconds(11))
        .await
        .unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::Conflict);

    let parfait = store
        .give_treat(&treat(seat, TreatKind::ManaParfait, None), now)
        .await
        .unwrap();
    assert!(store.spend_purse(seat, 50, "outing-1", now).await.unwrap());
    let error = store.undo_treat(&parfait.treat_id, now).await.unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::Conflict);
    let error = store
        .give_treat(&treat(seat, TreatKind::MvpTrophy, None), now)
        .await
        .unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::InsufficientCoins);

    let later = now + Duration::seconds(61);
    let listed = store.list_treats(seat, 50, later).await.unwrap();
    assert_eq!(listed.len(), 1, "undone treats are not listed");
    assert_eq!(listed[0].treat_id, parfait.treat_id);
    assert!(listed.iter().all(|record| record.undo_until_ms.is_none()));
    let careers = store.load_coin_ledgers().await.unwrap().careers;
    let career = careers.iter().find(|career| career.seat_id == seat).unwrap();
    assert_eq!(career.treats[&TreatKind::ManaParfait], 1);
    assert_eq!(career.treats[&TreatKind::HoneyScone], 0, "undone treats do not count");
}

#[tokio::test]
async fn agents_pay_for_gifts_and_a_failed_gift_costs_nothing() {
    let store = memory_store().await;
    let now = Utc::now();
    let (claude, gpt) = ("seat-claude-lead", "seat-gpt-lead");
    let purses = || async {
        (
            store.purse_coins(claude).await.unwrap(),
            store.purse_coins(gpt).await.unwrap(),
        )
    };
    store
        .give_treat(&treat(claude, TreatKind::ManaParfait, None), now)
        .await
        .unwrap();

    // A coffee is spent at the café; a scone's coins go to the teammate.
    let coffee = store
        .give_peer_gift(claude, gpt, GiftKind::Coffee, None, now)
        .await
        .unwrap();
    assert_eq!((coffee.coins_left, purses().await), (1150, (1150, 0)));
    let scone = store
        .give_peer_gift(claude, gpt, GiftKind::HoneyScone, Some(" great review "), now)
        .await
        .unwrap();
    assert_eq!((scone.coins_left, purses().await), (850, (850, 300)));
    assert_eq!(scone.notice.item.metadata["giftKind"], "honey_scone");
    assert_eq!(scone.notice.item.metadata["coins"], 300);
    assert_eq!(scone.notice.item.metadata["note"], "great review");
    let pat = store
        .give_peer_gift(gpt, claude, GiftKind::Headpat, None, now)
        .await
        .unwrap();
    assert_eq!((pat.coins_left, purses().await), (300, (850, 300)));

    // Too expensive, a teammate that is gone, and a note that is too long: nothing is charged.
    let long = "x".repeat(281);
    for (to, gift, note, code) in [
        (gpt, GiftKind::MvpTrophy, None, RejectionCode::InsufficientCoins),
        ("seat-gone", GiftKind::HoneyScone, None, RejectionCode::SeatNotFound),
        (gpt, GiftKind::Snack, Some(long.as_str()), RejectionCode::InvalidInput),
    ] {
        let error = store.give_peer_gift(claude, to, gift, note, now).await.unwrap_err();
        assert_eq!(rejection_code(error), code);
    }
    assert_eq!(purses().await, (850, 300));
    assert_eq!(store.purse_coins("seat-gone").await.unwrap(), 0);
    // The user's treats alone make a career.
    let careers = store.load_coin_ledgers().await.unwrap().careers;
    assert!(careers
        .iter()
        .all(|career| career.seat_id != gpt || career.treats[&TreatKind::HoneyScone] == 0));
}

#[tokio::test]
async fn headpats_are_free_and_rate_limited_per_agent() {
    let store = memory_store().await;
    let now = Utc::now();
    let seat = "seat-claude-lead";
    let first = store
        .give_treat(&treat(seat, TreatKind::Headpat, Some("private")), now)
        .await
        .unwrap();
    // The cooldown refuses without handing back the earlier record or its note.
    let error = store
        .give_treat(
            &treat(seat, TreatKind::Headpat, None),
            now + Duration::milliseconds(1500),
        )
        .await
        .unwrap_err();
    let wire = error.to_wire_rejection();
    assert_eq!(wire.code, RejectionCode::Conflict);
    assert_eq!(wire.message, "headpat cooldown");
    let other = store
        .give_treat(&treat("seat-gpt-lead", TreatKind::Headpat, None), now)
        .await
        .unwrap();
    assert_ne!(other.treat_id, first.treat_id);
    let later = store
        .give_treat(
            &treat(seat, TreatKind::Headpat, None),
            now + Duration::seconds(3),
        )
        .await
        .unwrap();
    assert_ne!(later.treat_id, first.treat_id);
    assert_eq!(balance(&store).await, 3600);
    let error = store
        .give_treat(&treat("seat-nobody", TreatKind::Headpat, None), now)
        .await
        .unwrap_err();
    assert_eq!(rejection_code(error), RejectionCode::SeatNotFound);
}

#[tokio::test]
async fn pocket_money_pays_once_per_interval() {
    let store = memory_store().await;
    let now = Utc::now();
    let seat = "seat-claude-lead";
    assert_eq!(store.pay_pocket_money(seat, now).await.unwrap(), Some(200));
    assert_eq!(
        store
            .pay_pocket_money(seat, now + Duration::hours(4))
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        store
            .pay_pocket_money(seat, now + Duration::hours(5))
            .await
            .unwrap(),
        Some(200)
    );
    assert_eq!(purse(&store, seat).await, 400);
    assert_eq!(store.pay_pocket_money("seat-gone", now).await.unwrap(), None);
}

#[tokio::test]
async fn a_deleted_agent_returns_its_purse_to_the_total() {
    let store = memory_store().await;
    let now = Utc::now();
    store
        .give_treat(&treat("seat-gemini-lead", TreatKind::HoneyScone, None), now)
        .await
        .unwrap();
    store.pay_pocket_money("seat-gemini-lead", now).await.unwrap();
    assert_eq!(balance(&store).await, 3300);
    sqlx::query("DELETE FROM seat_instances WHERE seat_id = 'seat-gemini-lead'")
        .execute(store.pool())
        .await
        .unwrap();
    assert_eq!(balance(&store).await, 3300 + 500);
    assert_eq!(purse(&store, "seat-gemini-lead").await, 0);
    let entries: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM coin_entries WHERE reason = 'purse_returned'",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(entries, 2);
}

#[tokio::test]
async fn collecting_moves_the_tray_into_the_total() {
    let store = memory_store().await;
    let now = Utc::now();
    assert_eq!(store.collect_mint_tray(now).await.unwrap(), (0, Vec::new()));
    store
        .flush_minted_coins(
            &[("seat-claude-lead".into(), 40), ("seat-gpt-lead".into(), 90)],
            now,
        )
        .await
        .unwrap();
    store
        .flush_minted_coins(&[("seat-claude-lead".into(), 60)], now)
        .await
        .unwrap();
    let (collected, shares) = store.collect_mint_tray(now).await.unwrap();
    assert_eq!(collected, 190);
    assert_eq!(
        shares
            .iter()
            .map(|share| (share.seat_id.as_str(), share.coins))
            .collect::<Vec<_>>(),
        [("seat-claude-lead", 100), ("seat-gpt-lead", 90)]
    );
    let ledgers = store.load_coin_ledgers().await.unwrap();
    assert_eq!(ledgers.balance, 3790);
    let career = ledgers
        .careers
        .iter()
        .find(|career| career.seat_id == "seat-claude-lead")
        .unwrap();
    assert_eq!(career.coins_minted, 100);
}

#[tokio::test]
async fn arcade_scores_keep_each_machines_top_five_and_each_agents_best() {
    let store = memory_store().await;
    sqlx::query(
        "INSERT INTO town_objects (id, kind, asset_id, gx, gz, rot, metadata_json)
         VALUES ('arcade', 'decor', 'prop_arcade', 8, 8, 0, '{}')",
    )
    .execute(store.pool())
    .await
    .unwrap();
    let now = Utc::now();
    for (i, score) in [9000, 8000, 7000, 6000, 5000, 4000].into_iter().enumerate() {
        store
            .record_arcade_score(
                "arcade",
                "seat-claude-lead",
                score,
                ArcadePlayStyle::Steady,
                true,
                now + Duration::seconds(i as i64),
            )
            .await
            .unwrap();
    }
    store
        .record_arcade_score("arcade", "seat-gpt-lead", 100, ArcadePlayStyle::Daring, false, now)
        .await
        .unwrap();
    assert_eq!(store.arcade_best("arcade").await.unwrap(), 9000);
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM arcade_scores")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(count, 6, "top five plus the GPT agent's only score");
    let ledgers = store.load_coin_ledgers().await.unwrap();
    let board = &ledgers.arcade_boards[0];
    assert_eq!(
        board.best.iter().map(|score| score.score).collect::<Vec<_>>(),
        [9000, 8000, 7000, 6000, 5000]
    );
    let gpt = ledgers
        .careers
        .iter()
        .find(|career| career.seat_id == "seat-gpt-lead")
        .unwrap();
    assert_eq!(gpt.arcade_best, Some(100));
}

#[tokio::test]
async fn priced_floor_and_wall_charge_per_copy_use_spares_refund_on_undo_and_stay_free_in_creative()
{
    let store = memory_store().await;
    assert_eq!(balance(&store).await, 3600);
    assert_eq!(ownership(&store, "tile_accent").await, (0, 0, 0));
    assert_eq!(ownership(&store, "wall_brick").await, (0, 0, 0));
    assert_eq!(ownership(&store, "wall_garden").await, (0, 0, 0));

    let paint_tile = |gx: i32, gz: i32, kind: &str| BuildEditRequest::SetTile {
        tile: TownTile {
            gx,
            gz,
            tile_kind: kind.into(),
            variant: None,
        },
    };
    let paint_wall = |side: WallSide, slot: i32, style: &str| BuildEditRequest::SetWall {
        wall: TownWall {
            side,
            slot,
            style: style.into(),
        },
    };

    // Default floors and walls stay free.
    for edit in [
        paint_tile(0, 0, "tile_stone"),
        paint_tile(0, 0, "tile_wood"),
        paint_wall(WallSide::Nw, 0, "wall_wood"),
        paint_wall(WallSide::Ne, 0, "wall_window"),
    ] {
        let entry = store.apply_build_edit(edit).await.unwrap();
        assert_eq!(entry.coins_spent, None);
    }
    assert_eq!(balance(&store).await, 3600);

    // Batch-painting 2 `tile_accent` tiles charges 2 * 20 = 40.
    let first_accent = store
        .apply_build_edit(BuildEditRequest::Batch {
            label: "Accent strip".into(),
            edits: vec![
                paint_tile(1, 1, "tile_accent"),
                paint_tile(2, 1, "tile_accent"),
            ],
        })
        .await
        .unwrap();
    assert_eq!(first_accent.coins_spent, Some(40));
    assert_eq!(balance(&store).await, 3560);
    assert_eq!(ownership(&store, "tile_accent").await, (2, 2, 0));

    // Painting 1 tile back to wood does not refund; it becomes 1 spare.
    store
        .apply_build_edit(paint_tile(2, 1, "tile_wood"))
        .await
        .unwrap();
    assert_eq!(balance(&store).await, 3560);
    assert_eq!(ownership(&store, "tile_accent").await, (2, 1, 1));

    // Painting 2 new accent tiles consumes the 1 spare free and buys 1 more (20).
    let more_accent = store
        .apply_build_edit(BuildEditRequest::Batch {
            label: "More accent".into(),
            edits: vec![
                paint_tile(2, 1, "tile_accent"),
                paint_tile(3, 1, "tile_accent"),
            ],
        })
        .await
        .unwrap();
    assert_eq!(more_accent.coins_spent, Some(20));
    assert_eq!(balance(&store).await, 3540);
    assert_eq!(ownership(&store, "tile_accent").await, (3, 3, 0));

    // Undoing that edit refunds 20 and returns to 2 owned / 1 placed / 1 spare.
    store.undo_last_build_edit().await.unwrap().unwrap();
    assert_eq!(balance(&store).await, 3560);
    assert_eq!(ownership(&store, "tile_accent").await, (2, 1, 1));

    // Painting 2 `wall_brick` segments charges 2 * 100 = 200; painting 1 `wall_garden` charges 150.
    let brick_1 = store
        .apply_build_edit(paint_wall(WallSide::Ne, 1, "wall_brick"))
        .await
        .unwrap();
    assert_eq!(brick_1.coins_spent, Some(100));
    let brick_2 = store
        .apply_build_edit(paint_wall(WallSide::Nw, 2, "wall_brick"))
        .await
        .unwrap();
    assert_eq!(brick_2.coins_spent, Some(100));
    assert_eq!(ownership(&store, "wall_brick").await, (2, 2, 0));
    let garden_1 = store
        .apply_build_edit(paint_wall(WallSide::Ne, 3, "wall_garden"))
        .await
        .unwrap();
    assert_eq!(garden_1.coins_spent, Some(150));
    assert_eq!(balance(&store).await, 3210);
    assert_eq!(ownership(&store, "wall_garden").await, (1, 1, 0));

    // Undoing `wall_garden` refunds 150 and drops owned back to 0.
    store.undo_last_build_edit().await.unwrap().unwrap();
    assert_eq!(balance(&store).await, 3360);
    assert_eq!(ownership(&store, "wall_garden").await, (0, 0, 0));

    // Creative Mode paints `wall_garden` free without granting ownership; turning Creative off
    // does not retroactively charge on unrelated edits.
    store
        .save_guild_settings(&GuildSettings {
            creative_unlock_all: true,
            ..GuildSettings::default()
        })
        .await
        .unwrap();
    let creative_garden = store
        .apply_build_edit(paint_wall(WallSide::Ne, 3, "wall_garden"))
        .await
        .unwrap();
    assert_eq!(creative_garden.coins_spent, None);
    assert_eq!(ownership(&store, "wall_garden").await, (0, 1, 0));
    store
        .save_guild_settings(&GuildSettings {
            creative_unlock_all: false,
            ..GuildSettings::default()
        })
        .await
        .unwrap();
    let unrelated = store
        .apply_build_edit(paint_tile(0, 1, "tile_stone"))
        .await
        .unwrap();
    assert_eq!(unrelated.coins_spent, None);
    assert_eq!(balance(&store).await, 3360);

    // Layout import adds 1 new `wall_brick` (100) and 2 new `tile_accent` (1 spare + 1 bought = 20),
    // totalling 120, and enforces `max_coins`.
    let mut layout = store.export_campus_layout().await.unwrap();
    for tile in &mut layout.tiles {
        if (tile.gx, tile.gz) == (2, 1) || (tile.gx, tile.gz) == (3, 1) {
            tile.tile_kind = "tile_accent".into();
        }
    }
    layout.walls.push(TownWall {
        side: WallSide::Nw,
        slot: 1,
        style: "wall_brick".into(),
    });
    let repriced = store
        .import_campus_layout_authorized(&Principal::Desktop, &layout, 119)
        .await
        .unwrap_err();
    assert_eq!(rejection_code(repriced), RejectionCode::PriceChanged);
    assert_eq!(balance(&store).await, 3360);

    let imported = store
        .import_campus_layout_authorized(&Principal::Desktop, &layout, 120)
        .await
        .unwrap();
    assert_eq!(imported.coins_spent, Some(120));
    assert_eq!(balance(&store).await, 3240);
    assert_eq!(ownership(&store, "tile_accent").await, (3, 3, 0));
    assert_eq!(ownership(&store, "wall_brick").await, (3, 3, 0));

    // Insufficient coins on a priced wall leaves room and balance intact.
    sqlx::query("UPDATE coin_accounts SET balance = 50 WHERE account_id = 'guild'")
        .execute(&store.pool)
        .await
        .unwrap();
    let err = store
        .apply_build_edit(paint_wall(WallSide::Nw, 4, "wall_garden"))
        .await
        .unwrap_err();
    assert_eq!(rejection_code(err), RejectionCode::InsufficientCoins);
    assert_eq!(balance(&store).await, 50);
}
