#![cfg(feature = "sqlite")]

use std::path::Path;

use acr_core::domain::{SeatLifecycleState, SeatRole, StationKind, TownObject};
use acr_core::error::{CoreError, RejectionCode};
use acr_core::management::RestoreSeatRequest;
use acr_core::policy::Principal;
use acr_core::project_actions::{
    ActionRunState, ProjectActionRunsQuery, RunProjectAction, SaveProjectAction,
};
use acr_core::settings::{BuildEditRequest, StarterCampusSeed};
use acr_core::sqlite::SqliteStore;
use serde_json::{json, Value};
use uuid::Uuid;

const PROJECT: &str = "proj-starter-guild";
const RUG: &str = "obj-rug-starter-guild";
const BELL: &str = "obj-quest-bell-1";
const GPT: &str = "seat-gpt-lead";

async fn seeded() -> SqliteStore {
    let store = SqliteStore::open(Path::new(":memory:"), true)
        .await
        .unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    store
}

fn reject<T>(result: Result<T, CoreError>) -> RejectionCode {
    result
        .err()
        .expect("expected a rejection")
        .to_wire_rejection()
        .code
}

fn draft() -> Value {
    json!({
        "projectId": PROJECT, "name": "  Investigate  ", "icon": null,
        "steps": [{"target":{"kind":"lead"}, "text":"Read {{subject}} and {{unknown}}.", "waitForPrevious":true}],
        "inputs": [{"key":"subject", "label":"", "defaultValue":"notes"}]
    })
}

async fn save(
    store: &SqliteStore,
    body: Value,
) -> Result<acr_core::project_actions::ProjectAction, CoreError> {
    store
        .save_project_action(&Principal::Desktop, serde_json::from_value(body).unwrap())
        .await
}

#[tokio::test]
async fn quest_crud_validates_limits_keys_and_revision() {
    let store = seeded().await;
    assert!(store
        .list_project_actions(&Principal::Desktop, PROJECT)
        .await
        .unwrap()
        .is_empty());
    let first = save(&store, draft()).await.unwrap();
    assert_eq!(first.name, "Investigate");
    assert!(!first.steps[0].wait_for_previous);
    let second = save(&store, draft()).await.unwrap();
    let reordered = [second.id.clone(), first.id.clone()];
    store
        .reorder_project_actions(&Principal::Desktop, PROJECT, &reordered)
        .await
        .unwrap();
    let rows = store
        .list_project_actions(&Principal::Desktop, PROJECT)
        .await
        .unwrap();
    assert_eq!(
        rows.into_iter().map(|row| row.id).collect::<Vec<_>>(),
        reordered
    );
    assert_eq!(
        reject(
            store
                .reorder_project_actions(
                    &Principal::Desktop,
                    PROJECT,
                    &[first.id.clone(), first.id.clone()]
                )
                .await
        ),
        RejectionCode::InvalidInput
    );

    let mut update = draft();
    update["id"] = json!(first.id);
    update["expectedRevision"] = json!(first.revision);
    update["name"] = json!("é".repeat(60));
    assert_eq!(save(&store, update.clone()).await.unwrap().revision, 2);
    assert_eq!(
        reject(save(&store, update).await),
        RejectionCode::RevisionConflict
    );

    for (key, value) in [
        ("name", json!(" ")),
        ("name", json!("é".repeat(61))),
        ("steps", json!([])),
        ("steps", json!(vec![draft()["steps"][0].clone(); 13])),
        ("inputs", json!(vec![draft()["inputs"][0].clone(); 7])),
        (
            "inputs",
            json!([{"key":"alpha","label":"","defaultValue":""},{"key":"Alpha","label":"","defaultValue":""}]),
        ),
    ] {
        let mut invalid = draft();
        invalid[key] = value;
        assert_eq!(
            reject(save(&store, invalid).await),
            RejectionCode::InvalidInput
        );
    }
    for key in ["", "1a", "a-b", "a_b!", &"a".repeat(33)] {
        let mut invalid = draft();
        invalid["inputs"][0]["key"] = json!(key);
        assert_eq!(
            reject(save(&store, invalid).await),
            RejectionCode::InvalidInput
        );
    }
    for (key, size) in [("label", 41), ("defaultValue", 2001)] {
        let mut invalid = draft();
        invalid["inputs"][0][key] = json!("x".repeat(size));
        assert_eq!(
            reject(save(&store, invalid).await),
            RejectionCode::InvalidInput
        );
    }
    for size in [0, 8001] {
        let mut invalid = draft();
        invalid["steps"][0]["text"] = json!("x".repeat(size));
        assert_eq!(
            reject(save(&store, invalid).await),
            RejectionCode::InvalidInput
        );
    }
    let mut unknown_target_field = draft();
    unknown_target_field["steps"][0]["target"]["seatId"] = json!(GPT);
    assert!(serde_json::from_value::<SaveProjectAction>(unknown_target_field).is_err());
    store
        .delete_project_action(&Principal::Desktop, &first.id)
        .await
        .unwrap();
    assert_eq!(
        store
            .list_project_actions(&Principal::Desktop, PROJECT)
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn restart_interrupts_waiting_runs_and_layout_export_excludes_quests() {
    let dir = std::env::temp_dir().join(format!("acr-be11-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let path = dir.join("guild.sqlite");
    let store = SqliteStore::open(&path, false).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    let action = save(&store, draft()).await.unwrap();
    let started = store
        .start_project_action(
            &Principal::Desktop,
            RunProjectAction {
                id: action.id.clone(),
                inputs: Default::default(),
            },
        )
        .await
        .unwrap();
    let layout = store.export_campus_layout().await.unwrap();
    assert!(!serde_json::to_string(&layout).unwrap().contains(&action.id));
    let other = seeded().await;
    other.import_campus_layout(&layout).await.unwrap();
    assert!(other
        .list_project_actions(&Principal::Desktop, PROJECT)
        .await
        .unwrap()
        .is_empty());
    let previous_epoch = store.daemon_epoch();
    store.pool().close().await;
    drop(store);

    let store = SqliteStore::open(&path, false).await.unwrap();
    assert!(store.daemon_epoch() > previous_epoch);
    let recovered = store
        .project_action_run(&started.run.run_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.state, ActionRunState::Interrupted);
    assert_eq!(recovered.steps_sent, 0);
    assert!(recovered.ended_at.is_some());

    store
        .start_project_action(
            &Principal::Desktop,
            RunProjectAction {
                id: action.id.clone(),
                inputs: Default::default(),
            },
        )
        .await
        .unwrap();
    let page = store
        .list_project_action_runs(
            &Principal::Desktop,
            ProjectActionRunsQuery {
                action_id: action.id.clone(),
                cursor: None,
                limit: Some(1),
            },
        )
        .await
        .unwrap();
    assert_eq!(page.items[0].state, ActionRunState::Running);
    let prior = store
        .list_project_action_runs(
            &Principal::Desktop,
            ProjectActionRunsQuery {
                action_id: action.id,
                cursor: page.next_cursor,
                limit: Some(1),
            },
        )
        .await
        .unwrap();
    assert_eq!(prior.items[0].run_id, recovered.run_id);
    assert!(prior.next_cursor.is_none());
    sqlx::query(
        "UPDATE projects SET coordinator_seat_id = NULL, whiteboard_object_id = NULL WHERE id = ?",
    )
    .bind(PROJECT)
    .execute(store.pool())
    .await
    .unwrap();
    // Project deletion already requires its seats to be gone.
    sqlx::query("DELETE FROM seat_instances WHERE project_id = ?")
        .bind(PROJECT)
        .execute(store.pool())
        .await
        .unwrap();
    sqlx::query("DELETE FROM projects WHERE id = ?")
        .bind(PROJECT)
        .execute(store.pool())
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar("SELECT (SELECT COUNT(*) FROM project_actions) + (SELECT COUNT(*) FROM project_action_runs)")
        .fetch_one(store.pool()).await.unwrap();
    assert_eq!(count, 0);
    store.pool().close().await;
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

fn move_edit(id: &str, gx: i32, gz: i32, rot: u8, size: Value) -> BuildEditRequest {
    serde_json::from_value(json!({
        "kind": "move_object", "objectId": id, "gx": gx, "gz": gz, "rot": rot, "rugSize": size,
    }))
    .unwrap()
}

fn carpet(id: &str, gx: i32, gz: i32, metadata: Value) -> BuildEditRequest {
    BuildEditRequest::PlaceObject {
        object: TownObject {
            id: id.into(),
            kind: StationKind::RugPod,
            asset_id: "rug_pod".into(),
            gx,
            gz,
            rot: 0,
            project_id: None,
            metadata: serde_json::from_value(metadata).unwrap(),
        },
    }
}

async fn metadata(store: &SqliteStore, id: &str) -> Value {
    let raw: String = sqlx::query_scalar("SELECT metadata_json FROM town_objects WHERE id = ?")
        .bind(id)
        .fetch_one(store.pool())
        .await
        .unwrap();
    serde_json::from_str(&raw).unwrap()
}

#[tokio::test]
async fn carpet_rotation_extent_overlap_and_sizes_are_checked() {
    let store = seeded().await;
    let size = json!({"w":32,"h":1});
    store
        .apply_build_edit(move_edit(RUG, 64, 33, 1, size.clone()))
        .await
        .unwrap();
    assert_eq!(metadata(&store, RUG).await["w"], 32);
    assert_eq!(metadata(&store, RUG).await["h"], 1);
    assert_eq!(
        reject(
            store
                .apply_build_edit(move_edit(RUG, 64, 34, 1, size.clone()))
                .await
        ),
        RejectionCode::InvalidInput
    );
    assert_eq!(
        reject(store.apply_build_edit(move_edit(BELL, 5, 2, 0, size)).await),
        RejectionCode::InvalidInput
    );
    for value in [json!(0), json!(33)] {
        assert_eq!(
            reject(
                store
                    .apply_build_edit(move_edit(RUG, 2, 2, 0, json!({"w":value,"h":4})))
                    .await
            ),
            RejectionCode::InvalidInput
        );
    }
    for value in [json!(null), json!(1.5), json!("2"), json!(0), json!(33)] {
        assert_eq!(
            reject(
                store
                    .apply_build_edit(carpet("invalid", 8, 8, json!({"w":value})))
                    .await
            ),
            RejectionCode::InvalidInput
        );
    }
    assert!(serde_json::from_value::<BuildEditRequest>(json!({
        "kind":"move_object", "objectId":RUG, "gx":2, "gz":2, "rot":0, "rugSize":{"w":1.5,"h":4}
    }))
    .is_err());
    assert_eq!(
        reject(
            store
                .apply_build_edit(carpet("overlap", 63, 62, json!({})))
                .await
        ),
        RejectionCode::InvalidInput
    );
    store
        .apply_build_edit(carpet("next", 8, 8, json!({})))
        .await
        .unwrap();
    assert_eq!(
        reject(
            store
                .apply_build_edit(carpet("overlap", 11, 11, json!({"w":1, "h":1})))
                .await
        ),
        RejectionCode::Conflict
    );
    assert_eq!(
        reject(
            store
                .apply_build_edit(move_edit(RUG, 7, 7, 0, json!({"w":2,"h":2})))
                .await
        ),
        RejectionCode::Conflict
    );
    store
        .apply_build_edit(move_edit(RUG, 7, 8, 0, json!({"w":1,"h":4})))
        .await
        .unwrap();
    assert_eq!(
        reject(
            store
                .apply_build_edit(move_edit(RUG, 7, 8, 0, json!({"w":2,"h":4})))
                .await
        ),
        RejectionCode::Conflict
    );
}

#[tokio::test]
async fn carpet_undo_restores_exact_dimensions_including_legacy_aliases_and_absence() {
    let store = seeded().await;
    for previous in [
        json!({"width":3,"height":2,"label":"Old"}),
        json!({"label":"Default"}),
        json!({"w":1,"h":4}),
    ] {
        sqlx::query("UPDATE town_objects SET metadata_json = ? WHERE id = ?")
            .bind(previous.to_string())
            .bind(RUG)
            .execute(store.pool())
            .await
            .unwrap();
        store
            .apply_build_edit(move_edit(RUG, 2, 2, 0, json!({"w":2,"h":3})))
            .await
            .unwrap();
        let current = metadata(&store, RUG).await;
        assert_eq!(current["w"], 2);
        assert!(!current.as_object().unwrap().contains_key("width"));
        assert!(!current.as_object().unwrap().contains_key("height"));
        store.undo_last_build_edit().await.unwrap().unwrap();
        assert_eq!(metadata(&store, RUG).await, previous);
    }
}

#[test]
fn starter_bell_is_on_the_carpet_and_has_a_free_footprint() {
    let seed = StarterCampusSeed::build();
    let bell = seed
        .objects
        .iter()
        .find(|object| object.id == BELL)
        .unwrap();
    let rug = seed.objects.iter().find(|object| object.id == RUG).unwrap();
    assert!(bell.project_id.is_none());
    let contains = |object: &TownObject, w: i32, h: i32| {
        (object.gx..object.gx + w).contains(&bell.gx)
            && (object.gz..object.gz + h).contains(&bell.gz)
    };
    assert!(contains(
        rug,
        rug.metadata["w"].as_i64().unwrap() as i32,
        rug.metadata["h"].as_i64().unwrap() as i32
    ));
    let furniture: Value =
        serde_json::from_str(include_str!("../../../assets/pack-default/furniture.json")).unwrap();
    for object in seed
        .objects
        .iter()
        .filter(|object| object.id != BELL && object.id != RUG)
    {
        let item = &furniture["items"][&object.asset_id];
        let rotated = &item["footprintsByRotation"][object.rot.to_string()];
        let footprint = if rotated.is_null() {
            &item["footprint"]
        } else {
            rotated
        };
        let w = footprint["w"].as_i64().expect(&object.asset_id) as i32;
        let h = footprint["h"].as_i64().expect(&object.asset_id) as i32;
        assert!(!contains(object, w, h), "bell collides with {}", object.id);
    }
}

#[tokio::test]
async fn restoration_keeps_identity_model_persona_and_resume_and_adjusts_role() {
    let store = seeded().await;
    let mut original = store.get_seat(GPT).await.unwrap();
    sqlx::query("UPDATE seat_instances SET model_slug = 'previous-model' WHERE seat_id = ?")
        .bind(GPT)
        .execute(store.pool())
        .await
        .unwrap();
    original.model_slug = "previous-model".into();
    let script = |value: &str| json!({"en":value,"zh":value});
    let persona = serde_json::from_value(json!({
        "personaId":"reviewer","strength":"subtle","name":script("Reviewer"),"selfName":script("Agent"),
        "userTitle":script("Friend"),"voice":script("Plain"),"examples":{"en": [], "zh":[]}
    })).unwrap();
    let worn = store
        .set_seat_persona(GPT, 0, Some(&persona))
        .await
        .unwrap();
    sqlx::query("INSERT INTO harness_sessions (connection_id, seat_id, harness, cli_version, schema_hash,
         canonical_cwd, trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms, harness_session_id, closed_at)
         VALUES ('be11', ?, 'codex', 'fixture', 'fixture', 'workspace', 'untrusted', ?, 1, 'now', 1, 'native-be11', 'now')")
        .bind(GPT).bind(store.daemon_epoch()).execute(store.pool()).await.unwrap();
    store.finish_managed_seat_retirement(GPT).await.unwrap();
    assert_eq!(
        store.list_retired_seats(PROJECT).await.unwrap()[0].seat_id,
        GPT
    );

    let restore = |seat_object_id| RestoreSeatRequest {
        seat_id: GPT.into(),
        seat_object_id,
    };
    let occupied = store
        .get_seat("seat-claude-lead")
        .await
        .unwrap()
        .seat_object_id;
    assert_eq!(
        reject(store.restore_managed_seat(restore(occupied)).await),
        RejectionCode::Conflict
    );
    let mut replacement = original.clone();
    replacement.seat_id = "replacement".into();
    replacement.seat_object_id = None;
    store.create_seat(&replacement).await.unwrap();
    let worker = store.restore_managed_seat(restore(None)).await.unwrap();
    assert_eq!(worker.seat_role, SeatRole::Worker);
    store.retire_seat(&original.seat_id).await.unwrap();
    store.retire_seat(&replacement.seat_id).await.unwrap();
    // A restored worker keeps its role when the lead slot is free.

    let restored = store
        .restore_managed_seat(restore(original.seat_object_id.clone()))
        .await
        .unwrap();
    assert_eq!(restored.lifecycle_state, SeatLifecycleState::Active);
    assert_eq!(restored.seat_role, SeatRole::Worker);
    assert_eq!(restored.display_name, original.display_name);
    assert_eq!(restored.model_slug, original.model_slug);
    assert_eq!(restored.seat_object_id, original.seat_object_id);
    assert_eq!(store.seat_persona(GPT).await.unwrap().unwrap(), worn);
    assert_eq!(
        store
            .load_latest_resume_tuple(&restored.seat_id)
            .await
            .unwrap()
            .unwrap()
            .0,
        "native-be11"
    );
    assert_eq!(
        reject(store.restore_managed_seat(restore(None)).await),
        RejectionCode::Conflict
    );
}

#[tokio::test]
async fn family_quest_selects_lead_then_promoted_or_oldest_worker() {
    let store = seeded().await;
    let lead = store.get_seat(GPT).await.unwrap();
    for id in ["oldest-worker", "younger-worker"] {
        let mut worker = lead.clone();
        worker.seat_id = id.into();
        worker.seat_role = SeatRole::Worker;
        worker.seat_object_id = None;
        store.create_seat(&worker).await.unwrap();
    }
    let mut body = draft();
    body["steps"][0]["target"] = json!({"kind":"family","family":"gpt"});
    let action = save(&store, body).await.unwrap();
    let request = || RunProjectAction {
        id: action.id.clone(),
        inputs: Default::default(),
    };
    let started = store
        .start_project_action(&Principal::Desktop, request())
        .await
        .unwrap();
    assert_eq!(started.steps[0].seat_id, GPT);
    store
        .finish_project_action_run(&started.run.run_id, Some(&Principal::Desktop))
        .await
        .unwrap();

    let (_, promoted) = store.finish_managed_seat_retirement(GPT).await.unwrap();
    assert_eq!(promoted.unwrap().seat_id, "oldest-worker");
    let started = store
        .start_project_action(&Principal::Desktop, request())
        .await
        .unwrap();
    assert_eq!(started.steps[0].seat_id, "oldest-worker");
    store
        .finish_project_action_run(&started.run.run_id, Some(&Principal::Desktop))
        .await
        .unwrap();

    sqlx::query("UPDATE seat_instances SET seat_role = 'worker' WHERE seat_id = 'oldest-worker'")
        .execute(store.pool())
        .await
        .unwrap();
    let started = store
        .start_project_action(&Principal::Desktop, request())
        .await
        .unwrap();
    assert_eq!(started.steps[0].seat_id, "oldest-worker");
}

#[tokio::test]
async fn starting_a_quest_checks_live_seat_visibility_before_reporting_input_or_step_errors() {
    let store = seeded().await;
    let seat_scope = format!("seat:{GPT}");
    let live = vec!["companion:write".into(), seat_scope];
    store
        .enroll_device(&"scoped".into(), "Scoped", &live, None)
        .await
        .unwrap();
    // The authenticated request predates the live grant narrowing.
    let scoped = Principal::RemoteDevice {
        device_id: "scoped".into(),
        scopes: vec!["companion:write".into()],
    };
    let mut body = draft();
    body["inputs"] = json!([{"key":"secret_input", "label":"Secret", "defaultValue":"default"}]);
    body["steps"] = json!([{
        "target": {"kind":"seat", "seatId":"seat-claude-lead"},
        "text": "Use {{secret_input}}.", "waitForPrevious":false,
    }]);
    let hidden = save(&store, body.clone()).await.unwrap();
    let request = |id: &str, inputs: Value| RunProjectAction {
        id: id.to_owned(),
        inputs: serde_json::from_value(inputs).unwrap(),
    };
    let check_hidden = |error: CoreError| {
        let rejection = error.to_wire_rejection();
        assert_eq!(rejection.code, RejectionCode::NotFound);
        assert_eq!(rejection.message, "Quest not found");
    };
    for inputs in [
        json!({}),
        json!({"secret_input":"ok"}),
        json!({"probe":"test"}),
    ] {
        check_hidden(
            store
                .start_project_action(&scoped, request(&hidden.id, inputs))
                .await
                .err()
                .unwrap(),
        );
    }
    let desktop = store
        .start_project_action(
            &Principal::Desktop,
            request(&hidden.id, json!({"secret_input":"ok"})),
        )
        .await
        .unwrap();
    assert_eq!(desktop.steps[0].seat_id, "seat-claude-lead");
    assert_eq!(desktop.steps[0].text, "Use ok.");

    body["steps"][0]["target"]["seatId"] = json!(GPT);
    let visible = save(&store, body).await.unwrap();
    let started = store
        .start_project_action(&scoped, request(&visible.id, json!({})))
        .await
        .unwrap();
    assert_eq!(started.steps[0].seat_id, GPT);

    store.retire_seat(&"seat-claude-lead".into()).await.unwrap();
    check_hidden(
        store
            .start_project_action(&scoped, request(&hidden.id, json!({})))
            .await
            .err()
            .unwrap(),
    );
    let broken = store
        .start_project_action(&Principal::Desktop, request(&hidden.id, json!({})))
        .await
        .err()
        .unwrap()
        .to_wire_rejection();
    assert_eq!(broken.code, RejectionCode::Conflict);
    assert_eq!(
        broken.message,
        "Quest step 1 requires an active project agent"
    );
}
