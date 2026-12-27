//! Back-wall segment persistence: validation, undo, snapshot and layout export/import.

use std::path::Path;

use super::SqliteStore;
use crate::domain::{StationKind, TownObject, TownWall, WallSide};
use crate::settings::{BuildEditRequest, CampusLayoutExport};

fn wall(side: WallSide, slot: i32, style: &str) -> TownWall {
    TownWall {
        side,
        slot,
        style: style.into(),
    }
}

async fn walls(store: &SqliteStore) -> Vec<TownWall> {
    store.load_campus_snapshot(Vec::new()).await.unwrap().walls
}

#[tokio::test]
async fn set_wall_persists_validates_and_undoes_in_order() {
    let store = SqliteStore::open(Path::new(":memory:"), true).await.unwrap();
    assert!(walls(&store).await.is_empty(), "fresh rooms use side defaults");

    for style in ["wall_brick", "wall_garden"] {
        store
            .apply_build_edit(BuildEditRequest::SetWall {
                wall: wall(WallSide::Ne, -1, style),
            })
            .await
            .unwrap();
    }
    store
        .apply_build_edit(BuildEditRequest::SetWall {
            wall: wall(WallSide::Nw, 2, "wall_wood"),
        })
        .await
        .unwrap();
    assert_eq!(
        walls(&store).await,
        vec![
            wall(WallSide::Ne, -1, "wall_garden"),
            wall(WallSide::Nw, 2, "wall_wood")
        ]
    );

    for bad in [
        wall(WallSide::Nw, 0, "wall_lava"),
        wall(WallSide::Nw, 257, "wall_brick"),
    ] {
        let err = store
            .apply_build_edit(BuildEditRequest::SetWall { wall: bad })
            .await
            .unwrap_err();
        assert!(err.to_string().contains("wall"), "{err}");
    }

    store.undo_last_build_edit().await.unwrap().unwrap();
    store.undo_last_build_edit().await.unwrap().unwrap();
    assert_eq!(walls(&store).await, vec![wall(WallSide::Ne, -1, "wall_brick")]);
    store.undo_last_build_edit().await.unwrap().unwrap();
    assert!(walls(&store).await.is_empty());
}

#[tokio::test]
async fn an_undo_returns_the_entry_of_the_edit_with_the_coins_it_refunds() {
    let store = SqliteStore::open(Path::new(":memory:"), true).await.unwrap();
    let balance = || async { store.load_coin_ledgers().await.unwrap().balance };
    let start = balance().await;
    let paid = store
        .apply_build_edit(BuildEditRequest::SetWall {
            wall: wall(WallSide::Ne, 1, "wall_garden"),
        })
        .await
        .unwrap();
    let free = store
        .apply_build_edit(BuildEditRequest::SetWall {
            wall: wall(WallSide::Nw, 1, "wall_wood"),
        })
        .await
        .unwrap();
    assert_eq!((paid.coins_spent, free.coins_spent), (Some(150), None));
    assert_eq!(balance().await, start - 150);

    assert_eq!(store.undo_last_build_edit().await.unwrap(), Some(free));
    assert_eq!(balance().await, start - 150, "a free edit refunds nothing");
    assert_eq!(store.undo_last_build_edit().await.unwrap(), Some(paid));
    assert_eq!(balance().await, start);
}

#[tokio::test]
async fn layout_export_round_trips_walls_and_import_is_undoable() {
    let store = SqliteStore::open(Path::new(":memory:"), true).await.unwrap();
    let plain = store.export_campus_layout().await.unwrap();
    assert!(plain.walls.is_empty());
    assert!(
        !serde_json::to_string(&plain).unwrap().contains("walls"),
        "default walls stay out of the file so older apps can read it"
    );

    let mut styled = plain.clone();
    styled.walls = vec![
        wall(WallSide::Nw, 0, "wall_garden"),
        wall(WallSide::Ne, 1, "wall_brick"),
    ];
    store.import_campus_layout(&styled).await.unwrap();
    let exported = store.export_campus_layout().await.unwrap();
    assert_eq!(exported.walls, walls(&store).await);
    assert_eq!(exported.walls.len(), 2);
    let parsed: CampusLayoutExport =
        serde_json::from_slice(&exported.to_bounded_json_bytes().unwrap()).unwrap();
    assert_eq!(parsed.walls, exported.walls);

    store.undo_last_build_edit().await.unwrap().unwrap();
    assert!(walls(&store).await.is_empty(), "undo removes imported walls");

    let mut duplicate = styled.clone();
    duplicate.walls.push(wall(WallSide::Nw, 0, "wall_wood"));
    assert!(duplicate.validate().is_err(), "duplicate segments are rejected");
}

#[tokio::test]
async fn interleaved_furniture_and_wall_edits_undo_lifo_without_polluting_build_undo_log() {
    let store = SqliteStore::open(Path::new(":memory:"), true).await.unwrap();
    let plant = |id: &str, gx: i32| TownObject {
        id: id.into(),
        kind: StationKind::Decor,
        asset_id: "plant_potted".into(),
        gx,
        gz: 4,
        rot: 0,
        project_id: None,
        metadata: serde_json::Map::new(),
    };

    store
        .apply_build_edit(BuildEditRequest::PlaceObject {
            object: plant("decor-1", 3),
        })
        .await
        .unwrap();
    store
        .apply_build_edit(BuildEditRequest::SetWall {
            wall: wall(WallSide::Nw, 1, "wall_brick"),
        })
        .await
        .unwrap();
    store
        .apply_build_edit(BuildEditRequest::PlaceObject {
            object: plant("decor-2", 5),
        })
        .await
        .unwrap();
    store
        .apply_build_edit(BuildEditRequest::SetWall {
            wall: wall(WallSide::Ne, 0, "wall_garden"),
        })
        .await
        .unwrap();

    // `build_undo_log` must stay 100% deserializable by released v0.1.1 (zero wall variants).
    let base_rows: Vec<String> =
        sqlx::query_scalar("SELECT inverse_request_json FROM build_undo_log")
            .fetch_all(&store.pool)
            .await
            .unwrap();
    assert_eq!(base_rows.len(), 2);
    assert!(
        base_rows
            .iter()
            .all(|json| !json.contains("set_wall") && !json.contains("remove_wall")),
        "build_undo_log must not contain wall variants: {base_rows:?}"
    );
    let wall_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM town_wall_undo_log")
        .fetch_one(&store.pool)
        .await
        .unwrap();
    assert_eq!(wall_rows, 2);

    let has_obj = |snap: &crate::store::CampusSnapshot, id: &str| {
        snap.objects.iter().any(|o| o.id == id)
    };

    // Undo #1 removes NE wall only.
    store.undo_last_build_edit().await.unwrap().unwrap();
    let s1 = store.load_campus_snapshot(Vec::new()).await.unwrap();
    assert_eq!(s1.walls, vec![wall(WallSide::Nw, 1, "wall_brick")]);
    assert!(has_obj(&s1, "decor-1") && has_obj(&s1, "decor-2"));

    // Undo #2 removes decor-2 only.
    store.undo_last_build_edit().await.unwrap().unwrap();
    let s2 = store.load_campus_snapshot(Vec::new()).await.unwrap();
    assert_eq!(s2.walls, vec![wall(WallSide::Nw, 1, "wall_brick")]);
    assert!(has_obj(&s2, "decor-1") && !has_obj(&s2, "decor-2"));

    // Undo #3 removes NW wall only.
    store.undo_last_build_edit().await.unwrap().unwrap();
    let s3 = store.load_campus_snapshot(Vec::new()).await.unwrap();
    assert!(s3.walls.is_empty());
    assert!(has_obj(&s3, "decor-1"));

    // Undo #4 removes decor-1.
    store.undo_last_build_edit().await.unwrap().unwrap();
    let s4 = store.load_campus_snapshot(Vec::new()).await.unwrap();
    assert!(s4.walls.is_empty() && !has_obj(&s4, "decor-1"));
}
