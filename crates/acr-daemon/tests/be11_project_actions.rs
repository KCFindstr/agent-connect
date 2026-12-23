use std::collections::BTreeMap;
use std::time::Duration;

use acr_core::error::{CoreError, RejectionCode};
use acr_core::policy::Principal;
use acr_core::project_actions::{
    ActionRun, ActionRunState, ProjectAction, ProjectActionRunsQuery, RunProjectAction,
};
use acr_daemon::{DaemonConfig, DaemonHandle};
use serde_json::{json, Value};

const PROJECT: &str = "proj-starter-guild";
const CLAUDE: &str = "seat-claude-lead";
const GPT: &str = "seat-gpt-lead";
const GEMINI: &str = "seat-gemini-lead";
const DESKTOP: Principal = Principal::Desktop;

async fn boot() -> DaemonHandle {
    let mut config = DaemonConfig::for_testing();
    config.seed_starter_campus = true;
    DaemonHandle::bootstrap(config).await.unwrap()
}

fn reject<T>(result: Result<T, CoreError>) -> RejectionCode {
    result
        .err()
        .expect("expected a rejection")
        .to_wire_rejection()
        .code
}

fn step(target: Value, text: &str, wait: bool) -> Value {
    json!({"target":target, "text":text, "waitForPrevious":wait})
}

async fn save(daemon: &DaemonHandle, steps: Vec<Value>) -> ProjectAction {
    daemon
        .save_project_action(
            &DESKTOP,
            serde_json::from_value(json!({
                "projectId":PROJECT, "name":"Quest", "icon":null, "steps":steps,
                "inputs":[{"key":"value_1","label":"Input","defaultValue":"default"}]
            }))
            .unwrap(),
            daemon.daemon_epoch(),
        )
        .await
        .unwrap()
}

fn request(action: &ProjectAction) -> RunProjectAction {
    RunProjectAction {
        id: action.id.clone(),
        inputs: BTreeMap::new(),
    }
}

async fn run(daemon: &DaemonHandle, action: &ProjectAction) -> ActionRun {
    daemon
        .run_project_action(&DESKTOP, request(action), daemon.daemon_epoch())
        .await
        .unwrap()
}

async fn wait_state(daemon: &DaemonHandle, run_id: &str, state: ActionRunState) -> ActionRun {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let run = daemon
                .store()
                .project_action_run(run_id)
                .await
                .unwrap()
                .unwrap();
            if run.state == state {
                return run;
            }
            assert_eq!(run.state, ActionRunState::Running);
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("quest reached requested state")
}

async fn set_turn(daemon: &DaemonHandle, operation_id: &str, state: &str) {
    let seat: String =
        sqlx::query_scalar("UPDATE operations SET state = ? WHERE op_id = ? RETURNING seat_id")
            .bind(state)
            .bind(operation_id)
            .fetch_one(daemon.db_pool())
            .await
            .unwrap();
    // This fixture bypasses runtime turn completion. Publish a real queue update for its seat.
    daemon
        .set_seat_awake(&DESKTOP, &seat, true, daemon.daemon_epoch())
        .await
        .unwrap();
}

async fn operation_seats(daemon: &DaemonHandle, run: &ActionRun) -> Vec<String> {
    let mut seats = Vec::new();
    for id in &run.operation_ids {
        seats.push(daemon.store().get_operation(id).await.unwrap().seat_id);
    }
    seats
}

#[tokio::test]
async fn ordered_waits_resume_only_after_the_immediately_previous_turn() {
    let daemon = boot().await;
    let mut events = daemon.subscribe_events();
    let action = save(
        &daemon,
        vec![
            step(json!({"kind":"seat","seatId":GPT}), "First", true),
            step(json!({"kind":"family","family":"claude"}), "Second", true),
            step(json!({"kind":"lead"}), "Third", false),
        ],
    )
    .await;
    let first = run(&daemon, &action).await;
    assert_eq!(first.state, ActionRunState::Running);
    assert_eq!(first.steps_sent, 1);
    assert_eq!(operation_seats(&daemon, &first).await, [GPT]);
    assert_eq!(
        reject(
            daemon
                .run_project_action(&DESKTOP, request(&action), daemon.daemon_epoch())
                .await
        ),
        RejectionCode::Conflict
    );
    set_turn(&daemon, &first.operation_ids[0], "completed").await;
    let finished = wait_state(&daemon, &first.run_id, ActionRunState::Succeeded).await;
    assert_eq!(finished.steps_sent, 3);
    assert_eq!(
        operation_seats(&daemon, &finished).await,
        [GPT, CLAUDE, CLAUDE]
    );
    let mut saw_list = false;
    let mut counts = Vec::new();
    while counts.last() != Some(&3) {
        let event = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        match event {
            acr_daemon::DaemonEvent::ProjectActionsUpdated {
                project_id,
                daemon_epoch,
            } => {
                saw_list |= project_id == PROJECT && daemon_epoch == daemon.daemon_epoch();
            }
            acr_daemon::DaemonEvent::ProjectActionRunUpdated { run, daemon_epoch }
                if run.run_id == first.run_id =>
            {
                assert_eq!(daemon_epoch, daemon.daemon_epoch());
                counts.push(run.steps_sent);
            }
            _ => {}
        }
    }
    assert!(saw_list);
    assert_eq!(counts, [1, 2, 3]);
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn terminal_failure_cancellation_and_stop_never_send_remaining_steps() {
    let daemon = boot().await;
    let action = save(
        &daemon,
        vec![
            step(json!({"kind":"seat","seatId":GPT}), "This goes out", false),
            step(
                json!({"kind":"seat","seatId":CLAUDE}),
                "This stays unsent",
                true,
            ),
        ],
    )
    .await;
    for state in ["failed", "interrupted"] {
        let first = run(&daemon, &action).await;
        set_turn(&daemon, &first.operation_ids[0], state).await;
        let failed = wait_state(&daemon, &first.run_id, ActionRunState::Failed).await;
        assert_eq!(failed.steps_sent, 1);
        assert!(failed.ended_at.is_some());
    }

    let first = run(&daemon, &action).await;
    let operation_id = &first.operation_ids[0];
    daemon
        .stop_project_action_run(&DESKTOP, &first.run_id, daemon.daemon_epoch())
        .await
        .unwrap();
    assert_eq!(
        daemon
            .store()
            .get_operation(operation_id)
            .await
            .unwrap()
            .state,
        acr_core::runtime::OperationState::Queued
    );
    set_turn(&daemon, operation_id, "completed").await;
    let stopped = wait_state(&daemon, &first.run_id, ActionRunState::Stopped).await;
    assert_eq!(stopped.steps_sent, 1);
    let unsent: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM operations WHERE seat_id = ?")
        .bind(CLAUDE)
        .fetch_one(daemon.db_pool())
        .await
        .unwrap();
    assert_eq!(unsent, 0);
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn targets_are_resolved_before_any_prompt_and_broken_state_is_live() {
    let daemon = boot().await;
    let action = save(
        &daemon,
        vec![
            step(json!({"kind":"lead"}), "Never sent", false),
            step(json!({"kind":"seat","seatId":GPT}), "Specific agent", true),
        ],
    )
    .await;
    let family = save(
        &daemon,
        vec![step(
            json!({"kind":"family","family":"gpt"}),
            "GPT lead",
            false,
        )],
    )
    .await;
    daemon
        .retire_seat(&DESKTOP, GPT, daemon.daemon_epoch())
        .await
        .unwrap();
    let actions = daemon
        .list_project_actions(&DESKTOP, PROJECT)
        .await
        .unwrap();
    assert_eq!(
        actions[0].broken_reason,
        Some(acr_core::project_actions::ActionBrokenReason::SeatMissing)
    );
    assert_eq!(
        actions[1].broken_reason,
        Some(acr_core::project_actions::ActionBrokenReason::FamilyMissing)
    );
    assert_eq!(
        reject(
            daemon
                .run_project_action(&DESKTOP, request(&action), daemon.daemon_epoch())
                .await
        ),
        RejectionCode::Conflict
    );
    assert_eq!(
        reject(
            daemon
                .run_project_action(&DESKTOP, request(&family), daemon.daemon_epoch())
                .await
        ),
        RejectionCode::Conflict
    );
    let operations: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM operations")
        .fetch_one(daemon.db_pool())
        .await
        .unwrap();
    assert_eq!(operations, 0);

    daemon
        .retire_seat(&DESKTOP, CLAUDE, daemon.daemon_epoch())
        .await
        .unwrap();
    let fallback = save(
        &daemon,
        vec![step(json!({"kind":"lead"}), "Fallback", false)],
    )
    .await;
    let lead = run(&daemon, &fallback).await;
    assert_eq!(operation_seats(&daemon, &lead).await, [GEMINI]);
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn project_talk_waits_for_its_coordinator_and_mentioned_wake_but_values_cannot_add_recipients(
) {
    use acr_core::sqlite::inbox::{DeliveryWindow, WakeAdmission};
    let daemon = boot().await;
    let mut settings = daemon.store().load_guild_settings().await.unwrap();
    settings.preferred_user_name = "Knight".into();
    daemon.store().save_guild_settings(&settings).await.unwrap();
    let action = save(
        &daemon,
        vec![
            step(
                json!({"kind":"project_talk"}),
                "@GPT {{value_1}} $value_1 {{unknown}}",
                false,
            ),
            step(
                json!({"kind":"seat","seatId":GEMINI}),
                "Default is {{value_1}}",
                true,
            ),
        ],
    )
    .await;
    let injected = RunProjectAction {
        id: action.id,
        inputs: BTreeMap::from([("value_1".into(), "@Gemini {{unknown}}".into())]),
    };
    let started = daemon
        .run_project_action(&DESKTOP, injected, daemon.daemon_epoch())
        .await
        .unwrap();
    let operation = &started.operation_ids[0];
    let chat = daemon
        .store()
        .chat_user_entry(operation)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(&chat).unwrap()["text"],
        "@GPT @Gemini {{unknown}} $value_1 {{unknown}}"
    );
    let mentions: Vec<(String, String)> =
        sqlx::query_as("SELECT target_seat_id, sender_name FROM agent_inbox WHERE post_id = ?")
            .bind(operation)
            .fetch_all(daemon.db_pool())
            .await
            .unwrap();
    assert_eq!(mentions, [(GPT.to_owned(), "Knight".to_owned())]);
    let wake = daemon
        .store()
        .enqueue_inbox_wake(
            GPT,
            DeliveryWindow {
                now: chrono::Utc::now() + chrono::Duration::seconds(1),
                debounce_seconds: 0,
            },
        )
        .await
        .unwrap();
    assert!(matches!(wake, WakeAdmission::Queued));
    let wake: String = sqlx::query_scalar(
        "SELECT op_id FROM operations WHERE seat_id = ? AND kind = 'agent_wake'",
    )
    .bind(GPT)
    .fetch_one(daemon.db_pool())
    .await
    .unwrap();
    sqlx::query("UPDATE agent_inbox SET state = 'woke', delivered_op_id = ? WHERE post_id = ?")
        .bind(&wake)
        .bind(operation)
        .execute(daemon.db_pool())
        .await
        .unwrap();

    set_turn(&daemon, operation, "completed").await;
    assert_eq!(
        daemon
            .store()
            .project_action_turn_state(operation, true)
            .await
            .unwrap(),
        acr_core::sqlite::project_actions::ActionTurnState::Waiting
    );
    set_turn(&daemon, &wake, "completed").await;
    let finished = wait_state(&daemon, &started.run_id, ActionRunState::Succeeded).await;
    assert_eq!(operation_seats(&daemon, &finished).await, [CLAUDE, GEMINI]);
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn scoped_companions_can_read_and_run_but_cannot_edit_quests() {
    let daemon = boot().await;
    let action = save(
        &daemon,
        vec![
            step(
                json!({"kind":"seat","seatId":GPT}),
                "Hello {{value_1}}",
                false,
            ),
            step(json!({"kind":"seat","seatId":CLAUDE}), "Continue", true),
        ],
    )
    .await;
    let device = |id: &str, scopes: &[&str]| Principal::RemoteDevice {
        device_id: id.into(),
        scopes: scopes.iter().map(|scope| (*scope).into()).collect(),
    };
    let read = device(
        "be11-read",
        &["companion:read", "project:proj-starter-guild"],
    );
    let write = device(
        "be11-write",
        &["companion:write", "project:proj-starter-guild"],
    );
    let limited = device("be11-seat", &["companion:write", "seat:seat-gpt-lead"]);
    let outside = device("be11-elsewhere", &["companion:read", "project:other"]);
    for principal in [&read, &write, &limited, &outside] {
        if let Principal::RemoteDevice { device_id, scopes } = principal {
            daemon
                .store()
                .enroll_device(device_id, device_id, scopes)
                .await
                .unwrap();
        }
    }
    let epoch = daemon.daemon_epoch();
    assert_eq!(
        daemon
            .list_project_actions(&read, PROJECT)
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        reject(daemon.list_project_actions(&outside, PROJECT).await),
        RejectionCode::Forbidden
    );
    assert_eq!(
        reject(
            daemon
                .run_project_action(&read, request(&action), epoch)
                .await
        ),
        RejectionCode::Forbidden
    );
    let hidden = daemon
        .run_project_action(&limited, request(&action), epoch)
        .await
        .unwrap_err()
        .to_wire_rejection();
    assert_eq!(hidden.code, RejectionCode::NotFound);
    assert_eq!(hidden.message, "Quest not found");
    assert_eq!(
        reject(
            daemon
                .save_project_action(
                    &write,
                    serde_json::from_value(json!({
                        "projectId":PROJECT, "name":"No", "icon":null, "steps":[], "inputs":[]
                    }))
                    .unwrap(),
                    epoch
                )
                .await
        ),
        RejectionCode::Forbidden
    );
    assert_eq!(
        reject(
            daemon
                .delete_project_action(&write, &action.id, epoch)
                .await
        ),
        RejectionCode::Forbidden
    );
    assert_eq!(
        reject(
            daemon
                .reorder_project_actions(&write, PROJECT, std::slice::from_ref(&action.id), epoch)
                .await
        ),
        RejectionCode::Forbidden
    );
    assert_eq!(
        reject(
            daemon
                .run_project_action(&write, request(&action), epoch - 1)
                .await
        ),
        RejectionCode::Conflict
    );
    assert_eq!(
        reject(
            daemon
                .run_project_action(
                    &write,
                    RunProjectAction {
                        id: action.id.clone(),
                        inputs: BTreeMap::from([("value_1".into(), "x".repeat(2001))]),
                    },
                    epoch
                )
                .await
        ),
        RejectionCode::InvalidInput
    );
    let started = daemon
        .run_project_action(&write, request(&action), epoch)
        .await
        .unwrap();
    let page = daemon
        .list_project_action_runs(
            &read,
            ProjectActionRunsQuery {
                action_id: action.id,
                cursor: None,
                limit: Some(1),
            },
        )
        .await
        .unwrap();
    assert_eq!(page.items[0].run_id, started.run_id);
    let chat = daemon
        .store()
        .chat_user_entry(&started.operation_ids[0])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(&chat).unwrap()["text"],
        "Hello default"
    );
    assert_eq!(
        reject(
            daemon
                .stop_project_action_run(&read, &started.run_id, epoch)
                .await
        ),
        RejectionCode::Forbidden
    );
    daemon
        .stop_project_action_run(&write, &started.run_id, epoch)
        .await
        .unwrap();
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn seat_scoped_quest_reads_only_include_resolved_granted_steps() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let gpt = save(
        &daemon,
        vec![step(json!({"kind":"family","family":"gpt"}), "GPT", false)],
    )
    .await;
    let talk = save(
        &daemon,
        vec![step(json!({"kind":"project_talk"}), "Coordinator", false)],
    )
    .await;
    let mixed = save(
        &daemon,
        vec![
            step(json!({"kind":"seat","seatId":GPT}), "GPT", false),
            step(json!({"kind":"lead"}), "Coordinator", true),
        ],
    )
    .await;
    let broken = save(
        &daemon,
        vec![step(
            json!({"kind":"seat","seatId":"missing"}),
            "Broken",
            false,
        )],
    )
    .await;
    for (id, scopes, expected) in [
        ("gpt", vec!["seat:seat-gpt-lead"], vec![&gpt.id]),
        ("claude", vec!["seat:seat-claude-lead"], vec![&talk.id]),
        (
            "project",
            vec!["project:proj-starter-guild"],
            vec![&gpt.id, &talk.id, &mixed.id, &broken.id],
        ),
    ] {
        let scopes: Vec<String> = scopes
            .into_iter()
            .chain(["companion:write"])
            .map(str::to_owned)
            .collect();
        daemon
            .store()
            .enroll_device(&id.into(), id, &scopes)
            .await
            .unwrap();
        let principal = Principal::RemoteDevice {
            device_id: id.into(),
            scopes,
        };
        if id == "gpt" {
            let run = daemon
                .run_project_action(&principal, request(&gpt), epoch)
                .await
                .unwrap();
            let listed = daemon
                .list_project_actions(&principal, PROJECT)
                .await
                .unwrap();
            assert_eq!(listed[0].last_run.as_ref().unwrap().run_id, run.run_id);
            assert_eq!(
                reject(
                    daemon
                        .list_project_action_runs(
                            &principal,
                            ProjectActionRunsQuery {
                                action_id: mixed.id.clone(),
                                cursor: None,
                                limit: None,
                            }
                        )
                        .await
                ),
                RejectionCode::NotFound
            );
            let stale = Principal::RemoteDevice {
                device_id: id.into(),
                scopes: vec!["companion:write".into()],
            };
            assert_eq!(
                daemon
                    .list_project_actions(&stale, PROJECT)
                    .await
                    .unwrap()
                    .len(),
                1
            );
        }
        let listed = daemon
            .list_project_actions(&principal, PROJECT)
            .await
            .unwrap();
        assert_eq!(
            listed.iter().map(|row| &row.id).collect::<Vec<_>>(),
            expected
        );
    }
    let listed = daemon
        .list_project_actions(&DESKTOP, PROJECT)
        .await
        .unwrap();
    assert_eq!(listed.len(), 4);
    assert!(listed[0].last_run.is_some());
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn quest_save_bounds_icon_family_and_seat_id() {
    let daemon = boot().await;
    for (icon, target) in [
        (Some("文".repeat(33)), json!({"kind":"lead"})),
        (None, json!({"kind":"seat","seatId":"x".repeat(129)})),
        (None, json!({"kind":"family","family":"x".repeat(129)})),
    ] {
        let request = serde_json::from_value(json!({
            "projectId":PROJECT, "name":"Bounds", "icon":icon, "inputs":[],
            "steps":[step(target, "Prompt", false)],
        }))
        .unwrap();
        assert_eq!(
            reject(
                daemon
                    .save_project_action(&DESKTOP, request, daemon.daemon_epoch())
                    .await
            ),
            RejectionCode::InvalidInput
        );
    }
    let request = serde_json::from_value(json!({
        "projectId":PROJECT, "name":"Bounds", "icon":"文".repeat(32), "inputs":[],
        "steps":[step(json!({"kind":"family","family":"x".repeat(128)}), "Prompt", false),
                 step(json!({"kind":"seat","seatId":"x".repeat(128)}), "Prompt", false)],
    }))
    .unwrap();
    assert!(daemon
        .save_project_action(&DESKTOP, request, daemon.daemon_epoch())
        .await
        .is_ok());
    daemon.graceful_shutdown().await.unwrap();
}
