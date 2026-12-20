//! End-to-end integration tests for Agent Auto Wakes (`docs/design/agent-auto-wakes.md`):
//! - Lasting ineligible states (`silent`, `work_focused_excluded`, `project_orphaned`, `wakes_off`,
//!   `project_untrusted`, `stopped`, `asleep`) pause the schedule without flooding activity
//! - Transient skips (`outside_active_hours`, `quiet`, `rate`, `busy`) log only when the reason changes
//! - Two-agent "Skip when quiet": another agent's scheduled wake, scheduled board post, and scheduled
//!   task edit never un-quiet the room; human chat, non-scheduled board updates, and file edits do
//! - Overdue (> 60s) wakes after PC sleep reschedule with per-seat stagger instead of firing in a burst
//! - Claim-time rejection does not trigger "Stay awake after work" or bump `last_scheduled_wake_ms`
//! - Headless daemon with no desktop connected: localized wake prompt + placeholders, pending inbox
//!   delivery, ChatContent::ScheduledWake system row, human prompt priority, and Companion HTTP API.

use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;

use acr_core::activity::ActivityKind;
use acr_core::auto_wake::{
    seat_stagger_ms, AutoWakeActiveHours, AutoWakeAudience, AutoWakeOverride, AutoWakePrompt,
    AutoWakeSettings, BuiltinWakePrompt,
};
use acr_core::commands::PromptInputEnvelope;
use acr_core::domain::{AutonomyMode, DispatchTarget, HarnessKind, UpdateProjectRequest};
use acr_core::ids::ProjectId;
use acr_core::management::UpdateSeatRequest;
use acr_core::policy::{
    CompanionTransportMode, OperationAdmissionRequest, Principal, COMPANION_DESKTOP_SCOPE,
};
use acr_core::runtime::{DerivedAnimationState, OperationKind};
use acr_core::sqlite::chat::{ChatContent, ChatHistoryRequest};
use acr_daemon::companion::build_companion_router;
use acr_daemon::{DaemonConfig, DaemonHandle};
use acr_drivers::fake::FakeDriver;
use axum::body::{to_bytes, Body};
use axum::http::{header, Method, Request, StatusCode};
use chrono::{Duration, FixedOffset, TimeZone, Utc};
use serde_json::{json, Value};
use tower::ServiceExt;
use uuid::Uuid;

const PROJECT_ID: &str = "proj-starter-guild";
const SEAT_CLAUDE: &str = "seat-claude-lead";
const SEAT_GPT: &str = "seat-gpt-lead";
const SEAT_GEMINI: &str = "seat-gemini-lead";
const TEST_TRUST_HASH: &str =
    "acr-be4:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn unique_temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("acr-be8-{tag}-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

async fn bootstrap_test_daemon(tag: &str) -> (DaemonHandle, PathBuf) {
    let root = unique_temp_dir(tag);
    let mut cfg = DaemonConfig::for_testing();
    cfg.data_dir = root.join("data");
    cfg.database_path = root.join("data").join("guild.sqlite");
    cfg.worktrees_dir = root.join("worktrees");
    cfg.blobs_dir = root.join("blobs");
    cfg.seed_starter_campus = true;
    cfg.companion.transport_mode = CompanionTransportMode::LanHttp;
    cfg.companion.allowed_origin = Some("http://192.168.1.20:41732".into());
    cfg.companion.bind_address = Some("127.0.0.1:41732".into());

    let daemon = DaemonHandle::bootstrap(cfg).await.unwrap();
    let claude = Arc::new(FakeDriver::new(HarnessKind::ClaudeCode));
    let codex = Arc::new(FakeDriver::new(HarnessKind::Codex));
    let acp = Arc::new(FakeDriver::new(HarnessKind::Acp));
    daemon.runtime().register_driver(claude.clone()).await.unwrap();
    daemon.runtime().register_driver(codex.clone()).await.unwrap();
    daemon.runtime().register_driver(acp.clone()).await.unwrap();
    for driver in [
        claude as Arc<dyn acr_drivers::AgentDriver>,
        codex as Arc<dyn acr_drivers::AgentDriver>,
        acp as Arc<dyn acr_drivers::AgentDriver>,
    ] {
        let health = driver.probe_health().await;
        daemon.runtime().update_inbox_readiness(&health).await;
    }
    (daemon, root)
}

async fn admit_human_prompt(daemon: &DaemonHandle, seat_id: &str, client_id: &str, text: &str) {
    daemon
        .admit_operation(
            &Principal::Desktop,
            OperationAdmissionRequest {
                client_request_id: client_id.into(),
                target: DispatchTarget::Seat {
                    seat_id: seat_id.into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: text.into(),
                    attributed_context: Vec::new(),
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                attachment_ids: Vec::new(),
                artifact_mentions: Vec::new(),
            },
        )
        .await
        .unwrap();
}

async fn skip_reasons(daemon: &DaemonHandle, seat_id: &str) -> Vec<String> {
    daemon
        .store()
        .list_activity(100, Some(PROJECT_ID), None)
        .await
        .unwrap()
        .into_iter()
        .filter(|e| {
            e.kind == ActivityKind::ScheduledWakeSkipped && e.seat_id.as_deref() == Some(seat_id)
        })
        .filter_map(|e| e.detail)
        .collect()
}

fn init_git_repo(dir: &PathBuf) {
    let run = |args: &[&str]| {
        let status = Command::new("git")
            .args(args)
            .current_dir(dir)
            .status()
            .expect("git should be installed");
        assert!(status.success(), "git {args:?} failed");
    };
    run(&["init", "-q"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "user.name", "Test"]);
    std::fs::write(dir.join("README.md"), "hello\n").unwrap();
    run(&["add", "README.md"]);
    run(&["commit", "-q", "-m", "initial"]);
}

#[tokio::test]
async fn lasting_states_pause_schedule_and_transient_skips_deduplicate_by_reason() {
    let (daemon, root) = bootstrap_test_daemon("gates").await;
    let utc = FixedOffset::east_opt(0).unwrap();
    let base_now = utc
        .with_ymd_and_hms(2026, 12, 14, 12, 0, 0)
        .unwrap()
        .to_utc();

    let mut settings = daemon.get_settings().await.unwrap();
    settings.auto_wake = AutoWakeSettings {
        interval_minutes: Some(15),
        prompt: AutoWakePrompt::Builtin {
            key: BuiltinWakePrompt::LookAround,
        },
        audience: AutoWakeAudience::Living,
        active_hours: None,
        skip_when_quiet: false,
    };
    daemon.update_settings(&settings).await.unwrap();

    for other in [SEAT_GPT, SEAT_GEMINI] {
        daemon
            .update_seat(
                &Principal::Desktop,
                UpdateSeatRequest {
                    expected_daemon_epoch: daemon.daemon_epoch(),
                    seat_id: other.into(),
                    display_name: None,
                    model_id: None,
                    effort: None,
                    approval_mode: None,
                    autonomy_mode: None,
                    auto_wake: Some(Some(AutoWakeOverride {
                        interval_minutes: Some(None),
                        ..Default::default()
                    })),
                    avatar_family: None,
                },
            )
            .await
            .unwrap();
    }

    let force_due = |ms: i64| {
        let store = daemon.store().clone();
        async move {
            store
                .set_seat_scheduled_wake(SEAT_CLAUDE, Some(ms), None, false)
                .await
                .unwrap();
        }
    };

    // Lasting states must pause the schedule (clear next_scheduled_wake_ms) and write ZERO skip rows.
    // 1. Silent
    daemon
        .set_seat_autonomy_mode(
            &Principal::Desktop,
            SEAT_CLAUDE,
            AutonomyMode::Silent,
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();
    assert_eq!(
        daemon
            .store()
            .get_scheduled_wake_record(SEAT_CLAUDE)
            .await
            .unwrap()
            .unwrap()
            .next_scheduled_wake_ms,
        None
    );
    force_due(base_now.timestamp_millis() - 1_000).await;
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(base_now, &utc)
        .await
        .unwrap();
    assert_eq!(
        daemon
            .store()
            .get_scheduled_wake_record(SEAT_CLAUDE)
            .await
            .unwrap()
            .unwrap()
            .next_scheduled_wake_ms,
        None
    );

    // 2. WorkFocused excluded by Living-only audience
    daemon
        .set_seat_autonomy_mode(
            &Principal::Desktop,
            SEAT_CLAUDE,
            AutonomyMode::WorkFocused,
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();
    assert_eq!(
        daemon
            .runtime()
            .get_snapshot(SEAT_CLAUDE)
            .await
            .unwrap()
            .next_scheduled_wake_at,
        None
    );
    daemon
        .set_seat_autonomy_mode(
            &Principal::Desktop,
            SEAT_CLAUDE,
            AutonomyMode::Living,
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();

    // 3. Project wakes off
    daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: PROJECT_ID.into(),
                agent_wakes: Some(false),
                expected_daemon_epoch: Some(daemon.daemon_epoch()),
                ..default_project_update()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        daemon
            .store()
            .get_scheduled_wake_record(SEAT_CLAUDE)
            .await
            .unwrap()
            .unwrap()
            .next_scheduled_wake_ms,
        None
    );
    daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: PROJECT_ID.into(),
                agent_wakes: Some(true),
                expected_daemon_epoch: Some(daemon.daemon_epoch()),
                ..default_project_update()
            },
        )
        .await
        .unwrap();

    // 4. Untrusted project folder
    let repo_dir = root.join("untrusted-repo");
    std::fs::create_dir_all(&repo_dir).unwrap();
    sqlx::query("UPDATE projects SET repo_path = ?, repo_trust_hash = NULL WHERE id = ?")
        .bind(repo_dir.to_string_lossy().to_string())
        .bind(PROJECT_ID)
        .execute(daemon.store().pool())
        .await
        .unwrap();
    force_due(base_now.timestamp_millis() - 1_000).await;
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(base_now + Duration::seconds(1), &utc)
        .await
        .unwrap();
    assert_eq!(
        daemon
            .store()
            .get_scheduled_wake_record(SEAT_CLAUDE)
            .await
            .unwrap()
            .unwrap()
            .next_scheduled_wake_ms,
        None
    );
    sqlx::query("UPDATE projects SET repo_trust_hash = ? WHERE id = ?")
        .bind(TEST_TRUST_HASH)
        .bind(PROJECT_ID)
        .execute(daemon.store().pool())
        .await
        .unwrap();

    // 5. Project Storage (orphaned)
    sqlx::query("UPDATE projects SET orphaned_at = ? WHERE id = ?")
        .bind(base_now.to_rfc3339())
        .bind(PROJECT_ID)
        .execute(daemon.store().pool())
        .await
        .unwrap();
    force_due(base_now.timestamp_millis() - 1_000).await;
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(base_now + Duration::seconds(2), &utc)
        .await
        .unwrap();
    assert_eq!(
        daemon
            .store()
            .get_scheduled_wake_record(SEAT_CLAUDE)
            .await
            .unwrap()
            .unwrap()
            .next_scheduled_wake_ms,
        None
    );
    sqlx::query("UPDATE projects SET orphaned_at = NULL WHERE id = ?")
        .bind(PROJECT_ID)
        .execute(daemon.store().pool())
        .await
        .unwrap();

    // 6. Asleep & 7. Paused
    daemon
        .set_seat_awake(
            &Principal::Desktop,
            SEAT_CLAUDE,
            false,
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();
    assert_eq!(
        daemon
            .store()
            .get_scheduled_wake_record(SEAT_CLAUDE)
            .await
            .unwrap()
            .unwrap()
            .next_scheduled_wake_ms,
        None
    );
    daemon
        .set_seat_awake(
            &Principal::Desktop,
            SEAT_CLAUDE,
            true,
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();
    sqlx::query("UPDATE seat_instances SET user_paused = 1 WHERE seat_id = ?")
        .bind(SEAT_CLAUDE)
        .execute(daemon.store().pool())
        .await
        .unwrap();
    force_due(base_now.timestamp_millis() - 1_000).await;
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(base_now + Duration::seconds(3), &utc)
        .await
        .unwrap();
    assert_eq!(
        daemon
            .store()
            .get_scheduled_wake_record(SEAT_CLAUDE)
            .await
            .unwrap()
            .unwrap()
            .next_scheduled_wake_ms,
        None
    );
    sqlx::query("UPDATE seat_instances SET user_paused = 0 WHERE seat_id = ?")
        .bind(SEAT_CLAUDE)
        .execute(daemon.store().pool())
        .await
        .unwrap();

    // Confirm ZERO skip activity rows were emitted for any of the lasting states!
    assert!(
        skip_reasons(&daemon, SEAT_CLAUDE).await.is_empty(),
        "lasting states must pause the schedule without writing skip rows"
    );

    // Transient skips log ONCE per reason, and suppress repeats until the reason changes.
    // A. Outside active hours (twice in a row -> only 1 row logged)
    settings.auto_wake.active_hours = Some(AutoWakeActiveHours {
        start_minute: 9 * 60,
        end_minute: 11 * 60,
        weekdays: vec![1],
    });
    daemon.update_settings(&settings).await.unwrap();
    force_due(base_now.timestamp_millis() - 1_000).await;
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(base_now + Duration::seconds(4), &utc)
        .await
        .unwrap();
    force_due(base_now.timestamp_millis() - 1_000).await;
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(base_now + Duration::seconds(5), &utc)
        .await
        .unwrap();
    assert_eq!(
        skip_reasons(&daemon, SEAT_CLAUDE).await,
        vec!["outside_active_hours".to_string()],
        "repeated same-reason skip must not flood activity log"
    );
    settings.auto_wake.active_hours = None;
    daemon.update_settings(&settings).await.unwrap();

    // B. Rate limit exhausted (reason changed -> logs 1 row)
    daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: PROJECT_ID.into(),
                agent_turns_per_minute: Some(Some(1)),
                expected_daemon_epoch: Some(daemon.daemon_epoch()),
                ..default_project_update()
            },
        )
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO project_wake_buckets (project_id, credit, updated_ms) VALUES (?, 0, ?)
         ON CONFLICT(project_id) DO UPDATE SET credit = 0, updated_ms = excluded.updated_ms",
    )
    .bind(PROJECT_ID)
    .bind((base_now + Duration::seconds(8)).timestamp_millis())
    .execute(daemon.store().pool())
    .await
    .unwrap();
    force_due((base_now + Duration::seconds(7)).timestamp_millis()).await;
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(base_now + Duration::seconds(8), &utc)
        .await
        .unwrap();
    assert_eq!(
        skip_reasons(&daemon, SEAT_CLAUDE)
            .await
            .first()
            .map(String::as_str),
        Some("rate")
    );

    // C. Busy (reason changed -> logs 1 row)
    admit_human_prompt(&daemon, SEAT_CLAUDE, "busy-req-1", "hello").await;
    force_due((base_now + Duration::seconds(8)).timestamp_millis()).await;
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(base_now + Duration::seconds(9), &utc)
        .await
        .unwrap();
    assert_eq!(
        skip_reasons(&daemon, SEAT_CLAUDE)
            .await
            .first()
            .map(String::as_str),
        Some("busy")
    );

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn skip_when_quiet_ignores_peer_scheduled_wakes_and_counts_real_changes() {
    let (daemon, root) = bootstrap_test_daemon("quiet-two-agents").await;
    let utc = FixedOffset::east_opt(0).unwrap();
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);

    sqlx::query("UPDATE projects SET repo_path = ?, repo_trust_hash = ? WHERE id = ?")
        .bind(repo.to_string_lossy().to_string())
        .bind(TEST_TRUST_HASH)
        .bind(PROJECT_ID)
        .execute(daemon.store().pool())
        .await
        .unwrap();

    // Enable auto wake on BOTH Claude and GPT with skip_when_quiet = true.
    let mut settings = daemon.get_settings().await.unwrap();
    settings.stay_awake_minutes = Some(15);
    settings.auto_wake = AutoWakeSettings {
        interval_minutes: Some(15),
        prompt: AutoWakePrompt::Builtin {
            key: BuiltinWakePrompt::StatusNote,
        },
        audience: AutoWakeAudience::Living,
        active_hours: None,
        skip_when_quiet: true,
    };
    daemon.update_settings(&settings).await.unwrap();

    let now = Utc::now() + Duration::minutes(20);
    // Simulate GPT running a scheduled wake turn, posting a Status note to the board, AND
    // updating a board task — all under GPT's `system` scheduled-wake causal root!
    let gpt_root = Uuid::new_v4().to_string();
    let gpt_time = now - Duration::minutes(5);
    sqlx::query(
        "INSERT INTO causal_roots (root_id, created_at, created_at_ms, project_id, starter_kind, starter_seat_id)
         VALUES (?, ?, ?, ?, 'system', ?)",
    )
    .bind(&gpt_root)
    .bind(gpt_time.to_rfc3339())
    .bind(gpt_time.timestamp_millis())
    .bind(PROJECT_ID)
    .bind(SEAT_GPT)
    .execute(daemon.store().pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id,
             target_thread_key, kind, state, daemon_epoch, created_at, created_at_ms, started_at, started_at_ms, terminal_at, terminal_at_ms, project_id)
         VALUES ('op-gpt-wake', ?, 'system:scheduled_wake', 'op-gpt-wake', 'scheduled_wake', ?, 'lead', 'scheduled_wake', 'completed', ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(SEAT_GPT)
    .bind(&gpt_root)
    .bind(daemon.daemon_epoch())
    .bind(gpt_time.to_rfc3339())
    .bind(gpt_time.timestamp_millis())
    .bind(gpt_time.to_rfc3339())
    .bind(gpt_time.timestamp_millis())
    .bind(gpt_time.to_rfc3339())
    .bind(gpt_time.timestamp_millis())
    .bind(PROJECT_ID)
    .execute(daemon.store().pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO whiteboard_posts (post_id, project_id, channel, seq, author_seat_id, author_label, content_md, root_causal_id, created_at, created_at_ms)
         VALUES ('post-gpt-wake', ?, 'guild', 1, ?, 'GPT', 'Status: all quiet', ?, ?, ?)",
    )
    .bind(PROJECT_ID)
    .bind(SEAT_GPT)
    .bind(&gpt_root)
    .bind(gpt_time.to_rfc3339())
    .bind(gpt_time.timestamp_millis())
    .execute(daemon.store().pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO whiteboard_tasks (task_id, project_id, title, description_md, status, version, claimed_by_seat_id, last_root_causal_id, created_at, created_at_ms, updated_at, updated_at_ms)
         VALUES ('task-gpt-wake', ?, 'Scheduled triage', '', 'todo', 1, ?, ?, ?, ?, ?, ?)",
    )
    .bind(PROJECT_ID)
    .bind(SEAT_GPT)
    .bind(&gpt_root)
    .bind(gpt_time.to_rfc3339())
    .bind(gpt_time.timestamp_millis())
    .bind(gpt_time.to_rfc3339())
    .bind(gpt_time.timestamp_millis())
    .execute(daemon.store().pool())
    .await
    .unwrap();

    // Put Claude due (and keep GPT & Gemini in the future).
    daemon
        .store()
        .set_seat_scheduled_wake(
            SEAT_CLAUDE,
            Some(now.timestamp_millis() - 1_000),
            None,
            false,
        )
        .await
        .unwrap();
    for other in [SEAT_GPT, SEAT_GEMINI] {
        daemon
            .store()
            .set_seat_scheduled_wake(
                other,
                Some(now.timestamp_millis() + 60 * 60_000),
                None,
                false,
            )
            .await
            .unwrap();
    }

    // 1. Even after GPT's scheduled wake + scheduled board post + scheduled task edit,
    // Claude MUST still see the room as quiet and skip!
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(now, &utc)
        .await
        .unwrap();
    assert_eq!(skip_reasons(&daemon, SEAT_CLAUDE).await, vec!["quiet"]);
    let rec = daemon
        .store()
        .get_scheduled_wake_record(SEAT_CLAUDE)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        rec.next_scheduled_wake_ms,
        Some(now.timestamp_millis() + 15 * 60_000)
    );
    let snap = daemon.runtime().get_snapshot(SEAT_CLAUDE).await.unwrap();
    assert_eq!(
        snap.derived_animation,
        DerivedAnimationState::IdleSleeping,
        "quiet skip ran no turn so Stay awake after work must not activate"
    );

    // Second consecutive quiet skip does NOT add a duplicate activity row!
    let next_due = now + Duration::minutes(15);
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(next_due + Duration::seconds(1), &utc)
        .await
        .unwrap();
    assert_eq!(
        skip_reasons(&daemon, SEAT_CLAUDE).await.len(),
        1,
        "consecutive quiet skips must not spam the activity feed"
    );

    // 2. Working tree changes -> un-quiets and enqueues scheduled_wake!
    std::fs::write(repo.join("README.md"), "updated content\n").unwrap();
    daemon
        .store()
        .set_seat_scheduled_wake(
            SEAT_CLAUDE,
            Some(next_due.timestamp_millis() + 4_000),
            None,
            false,
        )
        .await
        .unwrap();
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(next_due + Duration::seconds(5), &utc)
        .await
        .unwrap();
    let claimed = daemon.store().claim_next_ready_operation(&[]).await.unwrap();
    let (op, _intent) = claimed.expect("working tree change should wake seat");
    assert_eq!(op.kind, OperationKind::ScheduledWake);

    // Mark op completed at `done_at` and verify a human (non-scheduled) board post un-quiets.
    let done_at = next_due + Duration::seconds(10);
    sqlx::query(
        "UPDATE operations SET state = 'completed', terminal_at = ?, terminal_at_ms = ? WHERE op_id = ?",
    )
    .bind(done_at.to_rfc3339())
    .bind(done_at.timestamp_millis())
    .bind(&op.op_id)
    .execute(daemon.store().pool())
    .await
    .unwrap();
    assert!(
        !daemon
            .store()
            .project_has_activity_since(PROJECT_ID, SEAT_CLAUDE, done_at.timestamp_millis())
            .await
            .unwrap()
    );
    sqlx::query(
        "INSERT INTO whiteboard_posts (post_id, project_id, channel, seq, author_seat_id, author_label, content_md, created_at, created_at_ms)
         VALUES ('post-human', ?, 'guild', 2, NULL, 'User', 'Real human update', ?, ?)",
    )
    .bind(PROJECT_ID)
    .bind((done_at + Duration::seconds(1)).to_rfc3339())
    .bind((done_at + Duration::seconds(1)).timestamp_millis())
    .execute(daemon.store().pool())
    .await
    .unwrap();
    assert!(
        daemon
            .store()
            .project_has_activity_since(PROJECT_ID, SEAT_CLAUDE, done_at.timestamp_millis())
            .await
            .unwrap(),
        "non-scheduled board post must un-quiet the project"
    );

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn overdue_wakes_after_pc_sleep_reschedule_with_stagger_instead_of_bursting() {
    let (daemon, root) = bootstrap_test_daemon("sleep-stagger").await;
    let utc = FixedOffset::east_opt(0).unwrap();

    let mut settings = daemon.get_settings().await.unwrap();
    settings.auto_wake = AutoWakeSettings {
        interval_minutes: Some(30),
        prompt: AutoWakePrompt::Builtin {
            key: BuiltinWakePrompt::LookAround,
        },
        audience: AutoWakeAudience::Living,
        active_hours: None,
        skip_when_quiet: false,
    };
    daemon.update_settings(&settings).await.unwrap();

    // Simulate PC sleeping for 2 hours: all three seats are 90 minutes overdue (> 60s threshold).
    let wake_now = utc
        .with_ymd_and_hms(2026, 12, 14, 14, 0, 0)
        .unwrap()
        .to_utc();
    let overdue_ms = (wake_now - Duration::minutes(90)).timestamp_millis();
    for seat in [SEAT_CLAUDE, SEAT_GPT, SEAT_GEMINI] {
        daemon
            .store()
            .set_seat_scheduled_wake(seat, Some(overdue_ms), None, false)
            .await
            .unwrap();
    }

    daemon
        .runtime()
        .sweep_scheduled_wakes_at(wake_now, &utc)
        .await
        .unwrap();

    // None of the three overdue seats should have fired as a burst!
    assert!(
        daemon
            .store()
            .claim_next_ready_operation(&[])
            .await
            .unwrap()
            .is_none(),
        "overdue wakes after PC sleep must not fire in a burst"
    );
    // Each seat is rescheduled to `wake_now + seat_stagger_ms(seat, 30)`.
    for seat in [SEAT_CLAUDE, SEAT_GPT, SEAT_GEMINI] {
        let rec = daemon
            .store()
            .get_scheduled_wake_record(seat)
            .await
            .unwrap()
            .unwrap();
        let expected = wake_now.timestamp_millis() + seat_stagger_ms(seat, 30);
        assert_eq!(rec.next_scheduled_wake_ms, Some(expected));
    }

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn claim_time_rejection_does_not_trigger_stay_awake_or_bump_last_wake() {
    let (daemon, root) = bootstrap_test_daemon("claim-fail").await;
    let now = Utc::now();

    let mut settings = daemon.get_settings().await.unwrap();
    settings.stay_awake_minutes = Some(15);
    daemon.update_settings(&settings).await.unwrap();

    // Enqueue a scheduled wake while rate limit allows it.
    let admitted = daemon
        .store()
        .enqueue_scheduled_wake(
            SEAT_CLAUDE,
            "[Scheduled check-in]\n\nLook around.".into(),
            Some(BuiltinWakePrompt::LookAround),
            "Check-in · Look around".into(),
            now,
            now.timestamp_millis() + 30 * 60_000,
        )
        .await
        .unwrap();
    assert!(matches!(
        admitted,
        acr_core::sqlite::inbox::WakeAdmission::Queued
    ));

    // Exhaust the project rate bucket before dispatch claims the turn so `claim_scheduled_wake_turn` returns `None`.
    sqlx::query(
        "INSERT INTO project_wake_buckets (project_id, credit, updated_ms) VALUES (?, 0, ?)
         ON CONFLICT(project_id) DO UPDATE SET credit = 0, updated_ms = excluded.updated_ms",
    )
    .bind(PROJECT_ID)
    .bind((Utc::now() + Duration::seconds(30)).timestamp_millis())
    .execute(daemon.store().pool())
    .await
    .unwrap();

    let _worker = daemon.start_dispatch_worker().await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let state: String = sqlx::query_scalar(
            "SELECT state FROM operations WHERE seat_id = ? AND kind = 'scheduled_wake' LIMIT 1",
        )
        .bind(SEAT_CLAUDE)
        .fetch_one(daemon.store().pool())
        .await
        .unwrap();
        let snap = daemon.runtime().get_snapshot(SEAT_CLAUDE).await.unwrap();
        if state == "interrupted" && snap.transport == acr_core::runtime::TransportState::Stopped {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for claim-rejected scheduled_wake to settle; state={state}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    }

    // Must NOT have triggered Stay awake after work, and must NOT have set `last_scheduled_wake_ms`!
    let snap = daemon.runtime().get_snapshot(SEAT_CLAUDE).await.unwrap();
    assert_eq!(
        snap.derived_animation,
        DerivedAnimationState::IdleSleeping,
        "claim-time failure ran no turn and must not activate stay-awake"
    );
    let rec = daemon
        .store()
        .get_scheduled_wake_record(SEAT_CLAUDE)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        rec.last_scheduled_wake_ms, None,
        "claim-time failure must not record last_scheduled_wake_ms"
    );

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn headless_daemon_runs_scheduled_wake_with_placeholders_inbox_system_row_and_companion_api()
{
    let (daemon, root) = bootstrap_test_daemon("headless-e2e").await;
    let utc = FixedOffset::east_opt(0).unwrap();

    let mut settings = daemon.get_settings().await.unwrap();
    settings.locale = "zh-CN".into();
    settings.preferred_user_name = "Knight".into();
    settings.stay_awake_minutes = Some(15);
    settings.auto_wake = AutoWakeSettings {
        interval_minutes: None,
        prompt: AutoWakePrompt::Custom {
            text: "Hello {agent_name} on {project_name} for {user_name} ({minutes_since_last_turn}m at {local_time}) {keep_me}".into(),
        },
        audience: AutoWakeAudience::Living,
        active_hours: None,
        skip_when_quiet: false,
    };
    daemon.update_settings(&settings).await.unwrap();

    daemon
        .update_seat(
            &Principal::Desktop,
            UpdateSeatRequest {
                expected_daemon_epoch: daemon.daemon_epoch(),
                seat_id: SEAT_CLAUDE.into(),
                display_name: None,
                model_id: None,
                effort: None,
                approval_mode: None,
                autonomy_mode: None,
                auto_wake: Some(Some(AutoWakeOverride {
                    interval_minutes: Some(Some(30)),
                    ..Default::default()
                })),
                avatar_family: None,
            },
        )
        .await
        .unwrap();

    // Verify no-backlog after simulated restart (`hydrate_from_store`).
    let four_hours_ago = Utc::now() - Duration::hours(4);
    sqlx::query(
        "INSERT INTO agent_delivery_seats (seat_id, next_scheduled_wake_ms, last_scheduled_wake_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(seat_id) DO UPDATE SET next_scheduled_wake_ms = excluded.next_scheduled_wake_ms, last_scheduled_wake_ms = excluded.last_scheduled_wake_ms",
    )
    .bind(SEAT_CLAUDE)
    .bind(four_hours_ago.timestamp_millis())
    .bind(four_hours_ago.timestamp_millis())
    .execute(daemon.store().pool())
    .await
    .unwrap();
    let before_hydrate = Utc::now().timestamp_millis();
    daemon.runtime().hydrate_from_store().await.unwrap();
    let rec = daemon
        .store()
        .get_scheduled_wake_record(SEAT_CLAUDE)
        .await
        .unwrap()
        .unwrap();
    let stagger = seat_stagger_ms(SEAT_CLAUDE, 30);
    assert!(
        rec.next_scheduled_wake_ms.unwrap() >= before_hydrate + stagger - 1_000,
        "after restart, missed wakes must schedule at >= now + stagger (no backlog burst)"
    );

    // Queue a pending inbox item from GPT to Claude so it is delivered alongside the scheduled wake.
    let inbox_now = Utc::now();
    let root_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO causal_roots (root_id, created_at, created_at_ms, project_id, starter_kind, starter_seat_id)
         VALUES (?, ?, ?, ?, 'agent', ?)",
    )
    .bind(&root_id)
    .bind(inbox_now.to_rfc3339())
    .bind(inbox_now.timestamp_millis())
    .bind(PROJECT_ID)
    .bind(SEAT_GPT)
    .execute(daemon.store().pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent_inbox (id, target_seat_id, from_seat_id, sender_name, kind, text, post_id, root_id, depth, created_at_ms, state, wait_reason)
         VALUES ('inbox-1', ?, ?, 'GPT', 'notify', 'Please double-check the release notes.', 'post-inbox-1', ?, 1, ?, 'pending', 'next_turn')",
    )
    .bind(SEAT_CLAUDE)
    .bind(SEAT_GPT)
    .bind(&root_id)
    .bind(inbox_now.timestamp_millis())
    .execute(daemon.store().pool())
    .await
    .unwrap();

    // Start the headless dispatch worker (no desktop attached) and trigger Claude's scheduled wake!
    let _worker = daemon.start_dispatch_worker().await;
    let trigger_time = Utc::now();
    daemon
        .store()
        .set_seat_scheduled_wake(
            SEAT_CLAUDE,
            Some(trigger_time.timestamp_millis() - 500),
            None,
            false,
        )
        .await
        .unwrap();
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(trigger_time, &utc)
        .await
        .unwrap();

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        let activities = daemon
            .store()
            .list_activity(30, Some(PROJECT_ID), None)
            .await
            .unwrap();
        let started = activities.iter().any(|a| {
            a.kind == ActivityKind::ScheduledWakeStarted && a.seat_id.as_deref() == Some(SEAT_CLAUDE)
        });
        let completed = activities.iter().any(|a| {
            a.kind == ActivityKind::TurnCompleted && a.seat_id.as_deref() == Some(SEAT_CLAUDE)
        });
        if started && completed {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for scheduled wake turn to complete"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    let input_ref: String = sqlx::query_scalar(
        "SELECT input_ref FROM operations WHERE seat_id = ? AND kind = 'scheduled_wake' ORDER BY created_at_ms DESC LIMIT 1",
    )
    .bind(SEAT_CLAUDE)
    .fetch_one(daemon.store().pool())
    .await
    .unwrap();
    assert!(input_ref.contains("[定时巡检，并非用户此刻发来的消息]"));
    assert!(input_ref.contains("Hello Claude on Guild Starter Atelier for Knight"));
    assert!(input_ref.contains("{keep_me}"));

    let inbox_state: String =
        sqlx::query_scalar("SELECT state FROM agent_inbox WHERE id = 'inbox-1'")
            .fetch_one(daemon.store().pool())
            .await
            .unwrap();
    assert_eq!(inbox_state, "in_next_turn");

    let chat = daemon
        .store()
        .chat_history(
            &Principal::Desktop,
            ChatHistoryRequest {
                expected_daemon_epoch: daemon.daemon_epoch(),
                thread_key: Some(SEAT_CLAUDE.into()),
                before_seq: None,
                limit: Some(20),
            },
        )
        .await
        .unwrap();
    let entries = &chat.threads[0].entries;
    assert!(entries
        .iter()
        .any(|e| matches!(e.content, ChatContent::ScheduledWake { prompt_key: None })));
    assert!(!entries
        .iter()
        .any(|e| matches!(e.content, ChatContent::User { .. })));
    assert!(entries
        .iter()
        .any(|e| matches!(e.content, ChatContent::Assistant { .. })));

    // The daemon records `TurnCompleted` before it settles the seat's runtime snapshot (animation
    // and next wake time), so wait for the snapshot rather than reading it straight away.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        let runtime = daemon.runtime().get_snapshot(SEAT_CLAUDE).await.unwrap();
        if runtime.derived_animation == DerivedAnimationState::ReadyHot
            && runtime.next_scheduled_wake_at.is_some()
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "seat runtime did not settle after the scheduled wake: animation {:?}, next wake {:?}",
            runtime.derived_animation,
            runtime.next_scheduled_wake_at
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    daemon.set_companion_passphrase("remote-secret-99").unwrap();
    let router = build_companion_router(
        daemon.clone(),
        daemon.companion_auth().clone(),
        daemon.ws_registry().clone(),
    )
    .unwrap();
    let (challenge, _) = daemon
        .create_companion_pairing_challenge(
            vec!["companion:read".into(), COMPANION_DESKTOP_SCOPE.into()],
            Some(300),
        )
        .unwrap();
    let enroll_resp = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/v1/auth/enroll")
                .header(header::HOST, "192.168.1.20:41732")
                .header(header::ORIGIN, "http://192.168.1.20:41732")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "challengeId": challenge.challenge_id,
                        "passphrase": "remote-secret-99",
                        "deviceLabel": "Headless Client",
                        "scopes": []
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(enroll_resp.status(), StatusCode::CREATED);
    let cookie = enroll_resp
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();

    let prompts_resp = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/v1/wake-prompts?locale=zh-CN")
                .header(header::HOST, "192.168.1.20:41732")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(prompts_resp.status(), StatusCode::OK);
    let prompts_json: Value =
        serde_json::from_slice(&to_bytes(prompts_resp.into_body(), 1024 * 1024).await.unwrap())
            .unwrap();
    assert_eq!(prompts_json.as_array().unwrap().len(), 4);
    assert_eq!(prompts_json[0]["key"], "look_around");
    assert_eq!(prompts_json[0]["label"], "四处看看");

    let snap_resp = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/v1/snapshot")
                .header(header::HOST, "192.168.1.20:41732")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(snap_resp.status(), StatusCode::OK);
    let snap_json: Value =
        serde_json::from_slice(&to_bytes(snap_resp.into_body(), 4 * 1024 * 1024).await.unwrap())
            .unwrap();
    let claude_seat = snap_json["seats"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["seatId"] == SEAT_CLAUDE)
        .unwrap();
    assert!(claude_seat["nextScheduledWakeAt"].is_string());

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn human_prompt_runs_ahead_of_queued_scheduled_wake() {
    let (daemon, root) = bootstrap_test_daemon("priority").await;
    let now = Utc::now();

    let admitted = daemon
        .store()
        .enqueue_scheduled_wake(
            SEAT_CLAUDE,
            "[Scheduled check-in]\n\nLook around.".into(),
            Some(BuiltinWakePrompt::LookAround),
            "Check-in · Look around".into(),
            now,
            now.timestamp_millis() + 30 * 60_000,
        )
        .await
        .unwrap();
    assert!(matches!(
        admitted,
        acr_core::sqlite::inbox::WakeAdmission::Queued
    ));

    daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: PROJECT_ID.into(),
                max_concurrent_turns: Some(Some(1)),
                expected_daemon_epoch: Some(daemon.daemon_epoch()),
                ..default_project_update()
            },
        )
        .await
        .unwrap();
    admit_human_prompt(&daemon, SEAT_GPT, "human-first", "Urgent human prompt").await;

    let (first, _) = daemon
        .store()
        .claim_next_ready_operation(&[])
        .await
        .unwrap()
        .expect("an operation should be claimed");
    assert_eq!(first.kind, OperationKind::UserPrompt);
    assert_eq!(first.seat_id, SEAT_GPT);

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn restoring_project_from_storage_via_build_undo_restarts_scheduled_wakes() {
    let (daemon, root) = bootstrap_test_daemon("build-undo-restore").await;

    let mut settings = daemon.get_settings().await.unwrap();
    settings.auto_wake = AutoWakeSettings {
        interval_minutes: Some(30),
        prompt: AutoWakePrompt::Builtin {
            key: BuiltinWakePrompt::LookAround,
        },
        audience: AutoWakeAudience::Living,
        active_hours: None,
        skip_when_quiet: false,
    };
    daemon.update_settings(&settings).await.unwrap();

    assert!(
        daemon
            .runtime()
            .get_snapshot(SEAT_CLAUDE)
            .await
            .unwrap()
            .next_scheduled_wake_at
            .is_some(),
        "schedule should start active before shelving"
    );

    // Shelving moves the project into Project Storage and pauses its schedule.
    daemon
        .shelve_project_pod(
            &Principal::Desktop,
            &PROJECT_ID.into(),
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();
    assert_eq!(
        daemon
            .store()
            .get_scheduled_wake_record(SEAT_CLAUDE)
            .await
            .unwrap()
            .unwrap()
            .next_scheduled_wake_ms,
        None
    );
    assert_eq!(
        daemon
            .runtime()
            .get_snapshot(SEAT_CLAUDE)
            .await
            .unwrap()
            .next_scheduled_wake_at,
        None
    );

    // Undoing the shelve build edit restores the project from storage and must immediately
    // restart its scheduled check-ins (updating both SQLite and the runtime snapshot/gate).
    let undone = daemon.undo_last_build_edit().await.unwrap();
    assert!(undone.is_some(), "shelve build edit should be undoable");
    assert!(
        daemon
            .store()
            .get_scheduled_wake_record(SEAT_CLAUDE)
            .await
            .unwrap()
            .unwrap()
            .next_scheduled_wake_ms
            .is_some(),
        "undoing shelve must recompute next_scheduled_wake_ms"
    );
    assert!(
        daemon
            .runtime()
            .get_snapshot(SEAT_CLAUDE)
            .await
            .unwrap()
            .next_scheduled_wake_at
            .is_some(),
        "undoing shelve must restore next_scheduled_wake_at on runtime snapshot"
    );

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

fn default_project_update() -> UpdateProjectRequest {
    UpdateProjectRequest {
        project_id: ProjectId::new(),
        name: None,
        repo_path: None,
        accent_color: None,
        shape_glyph: None,
        collaboration_mode: None,
        coordinator_seat_id: None,
        agent_wakes: None,
        agent_turns_per_minute: None,
        use_worktrees: None,
        default_models: None,
        custom_instructions_md: None,
        worktree_base_branch: None,
        worktree_branch_prefix: None,
        auto_cleanup_worktrees_on_retire: None,
        default_autonomy_mode: None,
        wake_debounce_seconds: None,
        max_concurrent_turns: None,
        auto_wake: None,
        expected_daemon_epoch: None,
    }
}
