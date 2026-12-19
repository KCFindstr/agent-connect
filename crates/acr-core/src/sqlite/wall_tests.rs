//! Back-wall segment persistence: validation, undo, snapshot and layout export/import.

use std::path::Path;

use super::SqliteStore;
use crate::domain::{TownWall, WallSide};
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
