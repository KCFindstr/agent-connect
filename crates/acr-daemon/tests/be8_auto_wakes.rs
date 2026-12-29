//! End-to-end integration tests for per-agent Auto Wakes (`docs/design/agent-auto-wakes.md`):
//! - Lasting ineligible states (`disabled`, `silent`, `project_orphaned`, `wakes_off`,
//!   `project_untrusted`, `stopped`, `asleep`) pause the schedule without flooding activity;
//!   WorkFocused agents with their own schedule do wake
//! - Cron schedules fire at local wall-clock occurrences inside active hours, also when a DST gap
//!   moves the occurrence's instant past the window; rate retries stay within 10 minutes
//! - Turning a config off cancels its queued wake, and dispatch revalidates the stored config
//! - A stored config that breaks the rules reads as Off without touching healthy agents, and an
//!   update that leaves auto-wake out keeps the stored config as is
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
    compute_next_scheduled_wake_ms, cron_stagger_ms, seat_stagger_ms, AutoWakeActiveHours,
    AutoWakePrompt, AutoWakeSchedule, BuiltinWakePrompt, SeatAutoWake, WakeHistory,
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
use acr_core::sqlite::inbox::{ScheduleAdvance, WakeAdmission};
use acr_daemon::companion::build_companion_router;
use acr_daemon::{DaemonConfig, DaemonHandle};
use acr_drivers::fake::FakeDriver;
use axum::body::{to_bytes, Body};
use axum::http::{header, Method, Request, StatusCode};
use chrono::{
    DateTime, Duration, FixedOffset, Local, LocalResult, NaiveDate, NaiveDateTime, TimeZone,
    Timelike, Utc,
};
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
        daemon.runtime().apply_probe(&health).await;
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
                btw_mentions: Vec::new(),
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

fn interval_wake(minutes: u32, skip_when_quiet: bool) -> SeatAutoWake {
    SeatAutoWake {
        enabled: true,
        schedule: AutoWakeSchedule::Interval { minutes },
        prompt: AutoWakePrompt::Builtin {
            key: BuiltinWakePrompt::LookAround,
        },
        active_hours: None,
        skip_when_quiet,
    }
}

async fn set_seat_auto_wake(daemon: &DaemonHandle, seat_id: &str, auto_wake: Option<SeatAutoWake>) {
    daemon
        .update_seat(
            &Principal::Desktop,
            UpdateSeatRequest {
                expected_daemon_epoch: daemon.daemon_epoch(),
                seat_id: seat_id.into(),
                display_name: None,
                model_id: None,
                effort: None,
                approval_mode: None,
                autonomy_mode: None,
                auto_wake: Some(auto_wake),
                avatar_family: None,
            },
        )
        .await
        .unwrap();
}

async fn stored_skip_reason(daemon: &DaemonHandle, seat_id: &str) -> Option<String> {
    daemon
        .store()
        .get_scheduled_wake_record(seat_id)
        .await
        .unwrap()
        .unwrap()
        .last_skip_reason
}

async fn set_stored_skip_reason(daemon: &DaemonHandle, seat_id: &str, reason: Option<&str>) {
    sqlx::query("UPDATE agent_delivery_seats SET last_skip_reason = ? WHERE seat_id = ?")
        .bind(reason)
        .bind(seat_id)
        .execute(daemon.store().pool())
        .await
        .unwrap();
}

/// A scheduler write based on what the seat's schedule record holds right now.
async fn wake_advance(
    daemon: &DaemonHandle,
    seat_id: &str,
    next_ms: Option<i64>,
) -> ScheduleAdvance {
    let record = daemon
        .store()
        .get_scheduled_wake_record(seat_id)
        .await
        .unwrap()
        .unwrap();
    ScheduleAdvance::from_record(&record, next_ms, None)
}

async fn next_wake_ms(daemon: &DaemonHandle, seat_id: &str) -> Option<i64> {
    daemon
        .store()
        .get_scheduled_wake_record(seat_id)
        .await
        .unwrap()
        .unwrap()
        .next_scheduled_wake_ms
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

    // Only Claude has auto-wake; the other agents stay unconfigured (Off).
    let mut config = interval_wake(15, false);
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(config.clone())).await;
    assert!(next_wake_ms(&daemon, SEAT_CLAUDE).await.is_some());
    for other in [SEAT_GPT, SEAT_GEMINI] {
        assert_eq!(next_wake_ms(&daemon, other).await, None);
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
    // 0. Turned Off (config kept for one-click re-enable)
    set_seat_auto_wake(
        &daemon,
        SEAT_CLAUDE,
        Some(SeatAutoWake {
            enabled: false,
            ..config.clone()
        }),
    )
    .await;
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, None);
    assert_eq!(
        daemon
            .runtime()
            .get_snapshot(SEAT_CLAUDE)
            .await
            .unwrap()
            .next_scheduled_wake_at,
        None
    );
    assert!(!daemon.store().has_any_auto_wake_configured().await.unwrap());
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(config.clone())).await;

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

    // 2. WorkFocused agents wake on their own explicit schedule.
    daemon
        .set_seat_autonomy_mode(
            &Principal::Desktop,
            SEAT_CLAUDE,
            AutonomyMode::WorkFocused,
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();
    assert!(daemon
        .runtime()
        .get_snapshot(SEAT_CLAUDE)
        .await
        .unwrap()
        .next_scheduled_wake_at
        .is_some());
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
    config.active_hours = Some(AutoWakeActiveHours {
        start_minute: 9 * 60,
        end_minute: 11 * 60,
        weekdays: vec![1],
    });
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(config.clone())).await;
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
    config.active_hours = None;
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(config.clone())).await;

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
    daemon.update_settings(&settings).await.unwrap();
    let status_note = SeatAutoWake {
        prompt: AutoWakePrompt::Builtin {
            key: BuiltinWakePrompt::StatusNote,
        },
        ..interval_wake(15, true)
    };
    for seat in [SEAT_CLAUDE, SEAT_GPT] {
        set_seat_auto_wake(&daemon, seat, Some(status_note.clone())).await;
    }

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

    for seat in [SEAT_CLAUDE, SEAT_GPT, SEAT_GEMINI] {
        set_seat_auto_wake(&daemon, seat, Some(interval_wake(30, false))).await;
    }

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
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(interval_wake(30, false))).await;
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
            move || now,
            &wake_advance(
                &daemon,
                SEAT_CLAUDE,
                Some(now.timestamp_millis() + 30 * 60_000),
            )
            .await,
        )
        .await
        .unwrap();
    assert!(matches!(admitted, WakeAdmission::Queued));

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
    daemon.update_settings(&settings).await.unwrap();

    set_seat_auto_wake(
        &daemon,
        SEAT_CLAUDE,
        Some(SeatAutoWake {
            prompt: AutoWakePrompt::Custom {
                text: "Hello {agent_name} on {project_name} for {user_name} ({minutes_since_last_turn}m at {local_time}) {keep_me}".into(),
            },
            ..interval_wake(30, false)
        }),
    )
    .await;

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
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(interval_wake(30, false))).await;
    let now = Utc::now();

    let admitted = daemon
        .store()
        .enqueue_scheduled_wake(
            SEAT_CLAUDE,
            "[Scheduled check-in]\n\nLook around.".into(),
            Some(BuiltinWakePrompt::LookAround),
            "Check-in · Look around".into(),
            move || now,
            &wake_advance(
                &daemon,
                SEAT_CLAUDE,
                Some(now.timestamp_millis() + 30 * 60_000),
            )
            .await,
        )
        .await
        .unwrap();
    assert!(matches!(admitted, WakeAdmission::Queued));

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

    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(interval_wake(30, false))).await;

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

#[tokio::test]
async fn cron_schedules_fire_at_local_occurrences_inside_active_hours() {
    let (daemon, root) = bootstrap_test_daemon("cron").await;
    // Fixed UTC+09:00 zone: local 09:00 is 00:00 UTC.
    let tz = FixedOffset::east_opt(9 * 3600).unwrap();
    let local =
        |d: u32, h: u32, m: u32| tz.with_ymd_and_hms(2026, 12, d, h, m, 0).unwrap().to_utc();
    let stagger = cron_stagger_ms(SEAT_CLAUDE);
    assert!(stagger <= 60_000);

    let weekdays_nine = SeatAutoWake {
        schedule: AutoWakeSchedule::Cron {
            expression: "0 9 * * MON-FRI".into(),
        },
        ..interval_wake(30, false)
    };
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(weekdays_nine.clone())).await;
    assert!(next_wake_ms(&daemon, SEAT_CLAUDE).await.is_some());

    // Friday 2026-12-11 10:00 local: the next weekday 09:00 is Monday.
    daemon
        .store()
        .set_seat_scheduled_wake(SEAT_CLAUDE, None, None, false)
        .await
        .unwrap();
    let friday = local(11, 10, 0);
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(friday, &tz)
        .await
        .unwrap();
    let monday_nine = local(14, 9, 0).timestamp_millis() + stagger;
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, Some(monday_nine));

    // Due on Monday: the wake is queued and the next one is Tuesday 09:00 (wall clock, not idle).
    let fire_at = DateTime::<Utc>::from_timestamp_millis(monday_nine).unwrap();
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(fire_at, &tz)
        .await
        .unwrap();
    let (op, _) = daemon
        .store()
        .claim_next_ready_operation(&[])
        .await
        .unwrap()
        .expect("cron occurrence should queue a scheduled wake");
    assert_eq!(op.kind, OperationKind::ScheduledWake);
    assert_eq!(op.seat_id, SEAT_CLAUDE);
    assert_eq!(
        next_wake_ms(&daemon, SEAT_CLAUDE).await,
        Some(local(15, 9, 0).timestamp_millis() + stagger)
    );
    sqlx::query("UPDATE operations SET state = 'completed', terminal_at = ?, terminal_at_ms = ? WHERE op_id = ?")
        .bind(fire_at.to_rfc3339())
        .bind(monday_nine)
        .bind(&op.op_id)
        .execute(daemon.store().pool())
        .await
        .unwrap();

    // Occurrences outside active hours are skipped to the next one inside them.
    set_seat_auto_wake(
        &daemon,
        SEAT_CLAUDE,
        Some(SeatAutoWake {
            schedule: AutoWakeSchedule::Cron {
                expression: "30 * * * *".into(),
            },
            active_hours: Some(AutoWakeActiveHours {
                start_minute: 14 * 60,
                end_minute: 15 * 60,
                weekdays: vec![3],
            }),
            ..weekdays_nine.clone()
        }),
    )
    .await;
    daemon
        .store()
        .set_seat_scheduled_wake(SEAT_CLAUDE, None, None, false)
        .await
        .unwrap();
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(local(15, 16, 0), &tz)
        .await
        .unwrap();
    assert_eq!(
        next_wake_ms(&daemon, SEAT_CLAUDE).await,
        Some(local(16, 14, 30).timestamp_millis() + stagger)
    );

    // WorkFocused keeps its explicit schedule; Silent never wakes.
    for (mode, scheduled) in [
        (AutonomyMode::WorkFocused, true),
        (AutonomyMode::Silent, false),
    ] {
        daemon
            .set_seat_autonomy_mode(
                &Principal::Desktop,
                SEAT_CLAUDE,
                mode,
                daemon.daemon_epoch(),
            )
            .await
            .unwrap();
        assert_eq!(
            next_wake_ms(&daemon, SEAT_CLAUDE).await.is_some(),
            scheduled,
            "{mode:?}"
        );
    }

    // Clearing the config turns auto-wake off.
    daemon
        .set_seat_autonomy_mode(
            &Principal::Desktop,
            SEAT_CLAUDE,
            AutonomyMode::Living,
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, None).await;
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, None);
    assert_eq!(
        daemon
            .store()
            .get_seat(SEAT_CLAUDE)
            .await
            .unwrap()
            .auto_wake,
        None
    );

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

async fn enqueue_wake(daemon: &DaemonHandle, seat_id: &str) -> WakeAdmission {
    let now = Utc::now();
    daemon
        .store()
        .enqueue_scheduled_wake(
            seat_id,
            "[Scheduled check-in]\n\nLook around.".into(),
            Some(BuiltinWakePrompt::LookAround),
            "Check-in · Look around".into(),
            move || now,
            &wake_advance(daemon, seat_id, Some(now.timestamp_millis() + 30 * 60_000)).await,
        )
        .await
        .unwrap()
}

async fn scheduled_wake_states(daemon: &DaemonHandle, seat_id: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT state FROM operations WHERE seat_id = ? AND kind = 'scheduled_wake' ORDER BY created_at_ms, op_id",
    )
    .bind(seat_id)
    .fetch_all(daemon.store().pool())
    .await
    .unwrap()
}

#[tokio::test]
async fn turning_auto_wake_off_cancels_queued_wakes_and_dispatch_revalidates_the_config() {
    let (daemon, root) = bootstrap_test_daemon("cancel-queued").await;
    let config = interval_wake(30, false);
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(config.clone())).await;

    // Turning the config off cancels a queued wake before dispatch can claim it.
    assert!(matches!(
        enqueue_wake(&daemon, SEAT_CLAUDE).await,
        WakeAdmission::Queued
    ));
    set_seat_auto_wake(
        &daemon,
        SEAT_CLAUDE,
        Some(SeatAutoWake {
            enabled: false,
            ..config.clone()
        }),
    )
    .await;
    assert_eq!(
        scheduled_wake_states(&daemon, SEAT_CLAUDE).await,
        vec!["interrupted"]
    );
    assert!(daemon
        .store()
        .claim_next_ready_operation(&[])
        .await
        .unwrap()
        .is_none());

    // Enqueueing checks the stored config too.
    assert!(matches!(
        enqueue_wake(&daemon, SEAT_CLAUDE).await,
        WakeAdmission::Unavailable
    ));

    // A config that changes underneath a queued wake is caught when dispatch claims the turn.
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(config.clone())).await;
    assert!(matches!(
        enqueue_wake(&daemon, SEAT_CLAUDE).await,
        WakeAdmission::Queued
    ));
    sqlx::query(
        "UPDATE seat_instances SET auto_wake_config_json = json_set(auto_wake_config_json, '$.enabled', json('false')) WHERE seat_id = ?",
    )
    .bind(SEAT_CLAUDE)
    .execute(daemon.store().pool())
    .await
    .unwrap();
    let _worker = daemon.start_dispatch_worker().await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let states = scheduled_wake_states(&daemon, SEAT_CLAUDE).await;
        if states == ["interrupted", "interrupted"] {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for the revalidated wake to settle; states={states:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    }
    let started = daemon
        .store()
        .list_activity(50, Some(PROJECT_ID), None)
        .await
        .unwrap()
        .into_iter()
        .any(|a| {
            a.kind == ActivityKind::ScheduledWakeStarted
                && a.seat_id.as_deref() == Some(SEAT_CLAUDE)
        });
    assert!(!started, "a wake whose config was turned off must not run");

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn rule_breaking_stored_configs_read_as_off_and_updates_without_auto_wake_keep_the_column() {
    let (daemon, root) = bootstrap_test_daemon("stored-configs").await;
    let utc = FixedOffset::east_opt(0).unwrap();
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(interval_wake(30, false))).await;

    let set_raw = |seat: &'static str, raw: &'static str| {
        let pool = daemon.store().pool().clone();
        async move {
            sqlx::query("UPDATE seat_instances SET auto_wake_config_json = ? WHERE seat_id = ?")
                .bind(raw)
                .bind(seat)
                .execute(&pool)
                .await
                .unwrap();
        }
    };
    let raw_config = |seat: &'static str| {
        let pool = daemon.store().pool().clone();
        async move {
            sqlx::query_scalar::<_, Option<String>>(
                "SELECT auto_wake_config_json FROM seat_instances WHERE seat_id = ?",
            )
            .bind(seat)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };

    // An out-of-range interval reads as not configured; the healthy agent keeps its schedule.
    set_raw(SEAT_GPT, r#"{"schedule":{"kind":"interval","minutes":0}}"#).await;
    assert_eq!(
        daemon.store().get_seat(SEAT_GPT).await.unwrap().auto_wake,
        None
    );
    let now = Utc::now();
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(now, &utc)
        .await
        .unwrap();
    daemon.runtime().hydrate_from_store().await.unwrap();
    assert_eq!(next_wake_ms(&daemon, SEAT_GPT).await, None);
    assert!(next_wake_ms(&daemon, SEAT_CLAUDE).await.is_some());
    assert!(daemon.store().has_any_auto_wake_configured().await.unwrap());

    // A config from a newer app (unknown schedule kind) survives an update that leaves
    // auto-wake out, such as a rename.
    let future = r#"{"enabled":true,"schedule":{"kind":"weekly","day":3},"prompt":{"kind":"builtin","key":"look_around"},"activeHours":null,"skipWhenQuiet":false}"#;
    set_raw(SEAT_GEMINI, future).await;
    assert_eq!(
        daemon
            .store()
            .get_seat(SEAT_GEMINI)
            .await
            .unwrap()
            .auto_wake,
        None
    );
    daemon
        .update_seat(
            &Principal::Desktop,
            UpdateSeatRequest {
                expected_daemon_epoch: daemon.daemon_epoch(),
                seat_id: SEAT_GEMINI.into(),
                display_name: Some("Gemini Renamed".into()),
                model_id: None,
                effort: None,
                approval_mode: None,
                autonomy_mode: None,
                auto_wake: None,
                avatar_family: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(raw_config(SEAT_GEMINI).await.as_deref(), Some(future));
    assert_eq!(
        daemon
            .store()
            .get_seat(SEAT_GEMINI)
            .await
            .unwrap()
            .display_name,
        "Gemini Renamed"
    );

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

/// Pacific-style zone for one year: PST (UTC-8), PDT (UTC-7) from 2026-03-08 10:00 UTC to
/// 2026-11-01 09:00 UTC. Local 02:00 to 03:00 on 2026-03-08 does not exist.
#[derive(Debug, Clone, Copy)]
struct ToyPacific;

impl ToyPacific {
    fn pst() -> FixedOffset {
        FixedOffset::west_opt(8 * 3600).unwrap()
    }
    fn pdt() -> FixedOffset {
        FixedOffset::west_opt(7 * 3600).unwrap()
    }
    fn in_dst(utc: NaiveDateTime) -> bool {
        let start = NaiveDate::from_ymd_opt(2026, 3, 8)
            .unwrap()
            .and_hms_opt(10, 0, 0)
            .unwrap();
        let end = NaiveDate::from_ymd_opt(2026, 11, 1)
            .unwrap()
            .and_hms_opt(9, 0, 0)
            .unwrap();
        utc >= start && utc < end
    }
}

impl TimeZone for ToyPacific {
    type Offset = FixedOffset;

    fn from_offset(_: &FixedOffset) -> Self {
        ToyPacific
    }

    fn offset_from_local_date(&self, local: &NaiveDate) -> LocalResult<FixedOffset> {
        self.offset_from_local_datetime(&local.and_hms_opt(0, 0, 0).unwrap())
    }

    fn offset_from_local_datetime(&self, local: &NaiveDateTime) -> LocalResult<FixedOffset> {
        let pdt_ok = Self::in_dst(*local + Duration::hours(7));
        let pst_ok = !Self::in_dst(*local + Duration::hours(8));
        match (pdt_ok, pst_ok) {
            (true, true) => LocalResult::Ambiguous(Self::pdt(), Self::pst()),
            (true, false) => LocalResult::Single(Self::pdt()),
            (false, true) => LocalResult::Single(Self::pst()),
            (false, false) => LocalResult::None,
        }
    }

    fn offset_from_utc_date(&self, utc: &NaiveDate) -> FixedOffset {
        self.offset_from_utc_datetime(&utc.and_hms_opt(0, 0, 0).unwrap())
    }

    fn offset_from_utc_datetime(&self, utc: &NaiveDateTime) -> FixedOffset {
        if Self::in_dst(*utc) {
            Self::pdt()
        } else {
            Self::pst()
        }
    }
}

#[tokio::test]
async fn cron_occurrence_in_a_dst_gap_fires_after_the_gap_even_past_active_hours() {
    let (daemon, root) = bootstrap_test_daemon("cron-dst").await;
    let tz = ToyPacific;
    let utc = |d: u32, h: u32, m: u32| Utc.with_ymd_and_hms(2026, 3, d, h, m, 0).unwrap();
    let stagger = cron_stagger_ms(SEAT_CLAUDE);

    // Sunday 02:30 local is inside active hours (02:00 to 03:00) but falls in the spring-forward
    // gap, so it fires at the first instant after the gap: 03:00 PDT, 10:00 UTC.
    set_seat_auto_wake(
        &daemon,
        SEAT_CLAUDE,
        Some(SeatAutoWake {
            schedule: AutoWakeSchedule::Cron {
                expression: "30 2 * * SUN".into(),
            },
            active_hours: Some(AutoWakeActiveHours {
                start_minute: 2 * 60,
                end_minute: 3 * 60,
                weekdays: vec![7],
            }),
            ..interval_wake(30, false)
        }),
    )
    .await;
    daemon
        .store()
        .set_seat_scheduled_wake(SEAT_CLAUDE, None, None, false)
        .await
        .unwrap();
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(utc(8, 9, 0), &tz)
        .await
        .unwrap();
    let fire_ms = utc(8, 10, 0).timestamp_millis() + stagger;
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, Some(fire_ms));

    // Local wall time at the fire instant is 03:00 and change, past the window. The daemon does
    // not check active hours again for cron, so the wake runs.
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(
            DateTime::<Utc>::from_timestamp_millis(fire_ms).unwrap(),
            &tz,
        )
        .await
        .unwrap();
    assert!(skip_reasons(&daemon, SEAT_CLAUDE).await.is_empty());
    let (op, _) = daemon
        .store()
        .claim_next_ready_operation(&[])
        .await
        .unwrap()
        .expect("the post-gap occurrence should queue a scheduled wake");
    assert_eq!(op.kind, OperationKind::ScheduledWake);
    assert_eq!(op.seat_id, SEAT_CLAUDE);
    // The next Sunday's 02:30 PDT (09:30 UTC).
    assert_eq!(
        next_wake_ms(&daemon, SEAT_CLAUDE).await,
        Some(utc(15, 9, 30).timestamp_millis() + stagger)
    );

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cron_rate_retries_stay_within_ten_minutes_of_the_fire_time() {
    let (daemon, root) = bootstrap_test_daemon("cron-retry").await;
    let utc = FixedOffset::east_opt(0).unwrap();
    let at = |d: u32, h: u32, m: u32| utc.with_ymd_and_hms(2026, 12, d, h, m, 0).unwrap().to_utc();
    let stagger = cron_stagger_ms(SEAT_CLAUDE);

    set_seat_auto_wake(
        &daemon,
        SEAT_CLAUDE,
        Some(SeatAutoWake {
            schedule: AutoWakeSchedule::Cron {
                expression: "0 9 * * *".into(),
            },
            ..interval_wake(30, false)
        }),
    )
    .await;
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
    daemon
        .store()
        .set_seat_scheduled_wake(SEAT_CLAUDE, None, None, false)
        .await
        .unwrap();
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(at(14, 8, 0), &utc)
        .await
        .unwrap();
    let fire_ms = at(14, 9, 0).timestamp_millis() + stagger;
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, Some(fire_ms));

    let drain_bucket = |saved_ms: i64| {
        let pool = daemon.store().pool().clone();
        async move {
            sqlx::query(
                "INSERT INTO project_wake_buckets (project_id, credit, updated_ms) VALUES (?, 0, ?)
                 ON CONFLICT(project_id) DO UPDATE SET credit = 0, updated_ms = excluded.updated_ms",
            )
            .bind(PROJECT_ID)
            .bind(saved_ms)
            .execute(&pool)
            .await
            .unwrap();
        }
    };

    // A retry one minute after the fire time stays with this occurrence.
    drain_bucket(fire_ms).await;
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(
            DateTime::<Utc>::from_timestamp_millis(fire_ms).unwrap(),
            &utc,
        )
        .await
        .unwrap();
    assert_eq!(skip_reasons(&daemon, SEAT_CLAUDE).await, vec!["rate"]);
    let retry_ms = fire_ms + 60_000;
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, Some(retry_ms));

    // A retry more than ten minutes after the fire time gives this occurrence up and moves to the
    // next day's occurrence.
    drain_bucket(fire_ms + 20 * 60_000).await;
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(
            DateTime::<Utc>::from_timestamp_millis(retry_ms).unwrap(),
            &utc,
        )
        .await
        .unwrap();
    assert_eq!(
        next_wake_ms(&daemon, SEAT_CLAUDE).await,
        Some(at(15, 9, 0).timestamp_millis() + stagger)
    );
    assert!(daemon
        .store()
        .claim_next_ready_operation(&[])
        .await
        .unwrap()
        .is_none());

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

fn custom_wake(text: &str) -> SeatAutoWake {
    SeatAutoWake {
        prompt: AutoWakePrompt::Custom { text: text.into() },
        ..interval_wake(30, false)
    }
}

async fn enqueue_with(
    daemon: &DaemonHandle,
    text: &str,
    advance: &ScheduleAdvance,
) -> WakeAdmission {
    daemon
        .store()
        .enqueue_scheduled_wake(
            SEAT_CLAUDE,
            text.into(),
            None,
            "Check-in · Custom".into(),
            Utc::now,
            advance,
        )
        .await
        .unwrap()
}

async fn move_to_dispatching(daemon: &DaemonHandle) -> String {
    let op_id: String = sqlx::query_scalar(
        "SELECT op_id FROM operations WHERE seat_id = ? AND kind = 'scheduled_wake' AND state = 'queued'",
    )
    .bind(SEAT_CLAUDE)
    .fetch_one(daemon.store().pool())
    .await
    .unwrap();
    sqlx::query("UPDATE operations SET state = 'dispatching' WHERE op_id = ?")
        .bind(&op_id)
        .execute(daemon.store().pool())
        .await
        .unwrap();
    op_id
}

#[tokio::test]
async fn a_wake_from_a_replaced_enabled_config_never_queues_or_runs() {
    let (daemon, root) = bootstrap_test_daemon("replaced-config").await;
    let next = Some(Utc::now().timestamp_millis() + 30 * 60_000);

    // (a) Prompt A is rendered, then the config is replaced with enabled B before the enqueue.
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(custom_wake("Prompt A"))).await;
    let rendered_from_a = wake_advance(&daemon, SEAT_CLAUDE, next).await;
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(custom_wake("Prompt B"))).await;
    assert!(matches!(
        enqueue_with(&daemon, "Prompt A", &rendered_from_a).await,
        WakeAdmission::Unavailable
    ));
    assert!(scheduled_wake_states(&daemon, SEAT_CLAUDE).await.is_empty());

    // Control: a wake from the current config queues and is claimed.
    let from_b = wake_advance(&daemon, SEAT_CLAUDE, next).await;
    assert!(matches!(
        enqueue_with(&daemon, "Prompt B", &from_b).await,
        WakeAdmission::Queued
    ));
    let op_b = move_to_dispatching(&daemon).await;
    assert!(daemon
        .store()
        .claim_scheduled_wake_turn(SEAT_CLAUDE, &op_b, Utc::now())
        .await
        .unwrap()
        .is_some());
    sqlx::query("UPDATE operations SET state = 'completed', terminal_at_ms = ? WHERE op_id = ?")
        .bind(Utc::now().timestamp_millis())
        .bind(&op_b)
        .execute(daemon.store().pool())
        .await
        .unwrap();

    // (b) A wake for prompt B is queued and moved to dispatching, then the config is replaced
    // with enabled C. The claim rejects it, so the old prompt never runs.
    let from_b = wake_advance(&daemon, SEAT_CLAUDE, next).await;
    assert!(matches!(
        enqueue_with(&daemon, "Prompt B again", &from_b).await,
        WakeAdmission::Queued
    ));
    let op = move_to_dispatching(&daemon).await;
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(custom_wake("Prompt C"))).await;
    assert!(daemon
        .store()
        .claim_scheduled_wake_turn(SEAT_CLAUDE, &op, Utc::now())
        .await
        .unwrap()
        .is_none());

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn a_stale_sweep_write_cannot_overwrite_the_replacement_schedule() {
    let (daemon, root) = bootstrap_test_daemon("stale-sweep").await;
    let daily = SeatAutoWake {
        schedule: AutoWakeSchedule::Cron {
            expression: "0 9 * * *".into(),
        },
        ..interval_wake(30, false)
    };
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(daily)).await;
    sqlx::query("UPDATE agent_delivery_seats SET last_cron_occurrence_ms = 1 WHERE seat_id = ?")
        .bind(SEAT_CLAUDE)
        .execute(daemon.store().pool())
        .await
        .unwrap();
    // The sweep reads daily cron A ...
    let stale = daemon
        .store()
        .get_scheduled_wake_record(SEAT_CLAUDE)
        .await
        .unwrap()
        .unwrap();
    let tomorrow = stale.next_scheduled_wake_ms.unwrap() + 24 * 3_600_000;

    // ... then the config is replaced with a 5-minute interval B and recomputed ...
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(interval_wake(5, false))).await;
    let replaced = daemon
        .store()
        .get_scheduled_wake_record(SEAT_CLAUDE)
        .await
        .unwrap()
        .unwrap();
    let b_due = replaced.next_scheduled_wake_ms;
    assert!(b_due.is_some());
    // The old cron anchor does not carry over to the new schedule.
    assert_eq!(replaced.last_cron_occurrence_ms, None);

    // ... and the stale sweep's skip write is dropped.
    let written = daemon
        .store()
        .apply_schedule_advance(
            SEAT_CLAUDE,
            &ScheduleAdvance::from_record(&stale, Some(tomorrow), stale.next_scheduled_wake_ms),
            Some(Utc::now().timestamp_millis()),
            Some(Some("quiet")),
        )
        .await
        .unwrap();
    assert!(!written);
    let after = daemon
        .store()
        .get_scheduled_wake_record(SEAT_CLAUDE)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after.next_scheduled_wake_ms, b_due);
    assert_eq!(after.last_skip_reason, None);
    assert_eq!(after.last_cron_occurrence_ms, None);

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn a_pending_cron_retry_survives_a_rename_and_a_restart_recompute() {
    let (daemon, root) = bootstrap_test_daemon("retry-survives").await;
    set_seat_auto_wake(
        &daemon,
        SEAT_CLAUDE,
        Some(SeatAutoWake {
            schedule: AutoWakeSchedule::Cron {
                expression: "* * * * *".into(),
            },
            ..interval_wake(30, false)
        }),
    )
    .await;
    let stagger = cron_stagger_ms(SEAT_CLAUDE);
    let set_retry = |last: i64, next: i64| {
        let pool = daemon.store().pool().clone();
        async move {
            sqlx::query(
                "UPDATE agent_delivery_seats SET last_cron_occurrence_ms = ?, next_scheduled_wake_ms = ?,
                     last_skip_reason = 'rate'
                 WHERE seat_id = ?",
            )
            .bind(last)
            .bind(next)
            .bind(SEAT_CLAUDE)
            .execute(&pool)
            .await
            .unwrap();
        }
    };
    // The occurrence one minute ago was rate-limited and retries 5 minutes after its fire time.
    let minute = Utc::now().timestamp_millis() / 60_000 * 60_000;
    let last = minute - 60_000;
    let retry = last + stagger + 5 * 60_000;
    set_retry(last, retry).await;

    daemon
        .update_seat(
            &Principal::Desktop,
            UpdateSeatRequest {
                expected_daemon_epoch: daemon.daemon_epoch(),
                seat_id: SEAT_CLAUDE.into(),
                display_name: Some("Claude Renamed".into()),
                model_id: None,
                effort: None,
                approval_mode: None,
                autonomy_mode: None,
                auto_wake: None,
                avatar_family: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, Some(retry));
    daemon.runtime().recompute_all_scheduled_wakes(true).await;
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, Some(retry));

    // A retry whose deadline (fire time + 10 min) has passed is not kept.
    let old_last = minute - 20 * 60_000;
    let old_retry = old_last + stagger + 5 * 60_000;
    set_retry(old_last, old_retry).await;
    daemon.runtime().recompute_all_scheduled_wakes(true).await;
    let recomputed = next_wake_ms(&daemon, SEAT_CLAUDE).await.unwrap();
    assert_ne!(recomputed, old_retry);
    assert!(recomputed > old_retry);

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn a_cron_retry_processed_past_its_deadline_advances_without_waking() {
    let (daemon, root) = bootstrap_test_daemon("retry-deadline").await;
    let utc = FixedOffset::east_opt(0).unwrap();
    let at = |d: u32, h: u32| utc.with_ymd_and_hms(2026, 12, d, h, 0, 0).unwrap().to_utc();
    let stagger = cron_stagger_ms(SEAT_CLAUDE);
    set_seat_auto_wake(
        &daemon,
        SEAT_CLAUDE,
        Some(SeatAutoWake {
            schedule: AutoWakeSchedule::Cron {
                expression: "0 9 * * *".into(),
            },
            ..interval_wake(30, false)
        }),
    )
    .await;
    // The 09:00 occurrence was retried for exactly its deadline, fire time + 10 minutes.
    let nine = at(14, 9).timestamp_millis();
    let retry = nine + stagger + 10 * 60_000;
    sqlx::query(
        "UPDATE agent_delivery_seats SET last_cron_occurrence_ms = ?, next_scheduled_wake_ms = ?,
             last_skip_reason = 'rate'
         WHERE seat_id = ?",
    )
    .bind(nine)
    .bind(retry)
    .bind(SEAT_CLAUDE)
    .execute(daemon.store().pool())
    .await
    .unwrap();

    // Processed 30 s late (inside the 60 s overdue threshold): no wake, no skip row, and the
    // schedule moves to the next day's occurrence.
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(
            DateTime::<Utc>::from_timestamp_millis(retry + 30_000).unwrap(),
            &utc,
        )
        .await
        .unwrap();
    assert!(daemon
        .store()
        .claim_next_ready_operation(&[])
        .await
        .unwrap()
        .is_none());
    assert!(skip_reasons(&daemon, SEAT_CLAUDE).await.is_empty());
    assert_eq!(
        next_wake_ms(&daemon, SEAT_CLAUDE).await,
        Some(at(15, 9).timestamp_millis() + stagger)
    );
    // The expired retry's `rate` marker is gone, so the next rate skip logs again.
    assert_eq!(stored_skip_reason(&daemon, SEAT_CLAUDE).await, None);

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn an_overdue_cron_retry_is_rescheduled_and_drops_its_retry_reason() {
    let (daemon, root) = bootstrap_test_daemon("retry-overdue").await;
    let utc = FixedOffset::east_opt(0).unwrap();
    let at = |d: u32, h: u32| utc.with_ymd_and_hms(2026, 12, d, h, 0, 0).unwrap().to_utc();
    let stagger = cron_stagger_ms(SEAT_CLAUDE);
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(cron_wake("0 9 * * *"))).await;
    let nine = at(14, 9).timestamp_millis();
    let retry = nine + stagger + 5 * 60_000;
    sqlx::query(
        "UPDATE agent_delivery_seats SET last_cron_occurrence_ms = ?, next_scheduled_wake_ms = ?,
             last_skip_reason = 'rate'
         WHERE seat_id = ?",
    )
    .bind(nine)
    .bind(retry)
    .bind(SEAT_CLAUDE)
    .execute(daemon.store().pool())
    .await
    .unwrap();

    // Processed 5 minutes late (past the 60 s overdue threshold, e.g. after PC sleep): the
    // overdue path reschedules to the next occurrence and drops the retry's `rate` marker.
    daemon
        .runtime()
        .sweep_scheduled_wakes_at(
            DateTime::<Utc>::from_timestamp_millis(retry + 5 * 60_000).unwrap(),
            &utc,
        )
        .await
        .unwrap();
    assert!(daemon
        .store()
        .claim_next_ready_operation(&[])
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        next_wake_ms(&daemon, SEAT_CLAUDE).await,
        Some(at(15, 9).timestamp_millis() + stagger)
    );
    assert_eq!(stored_skip_reason(&daemon, SEAT_CLAUDE).await, None);

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

fn cron_wake(expression: &str) -> SeatAutoWake {
    SeatAutoWake {
        schedule: AutoWakeSchedule::Cron {
            expression: expression.into(),
        },
        ..interval_wake(30, false)
    }
}

#[tokio::test]
async fn changing_active_hours_drops_an_upcoming_cron_wake_chosen_under_the_old_hours() {
    let (daemon, root) = bootstrap_test_daemon("hours-change").await;
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(cron_wake("*/5 * * * *"))).await;
    // The current 5-minute occurrence fired; the next one is 5 minutes later. It is an ordinary
    // occurrence, not a retry, even though it is within 10 minutes of the last fire time.
    let last = Utc::now().timestamp_millis() / 300_000 * 300_000;
    let upcoming = last + 300_000 + cron_stagger_ms(SEAT_CLAUDE);
    sqlx::query(
        "UPDATE agent_delivery_seats SET last_cron_occurrence_ms = ?, next_scheduled_wake_ms = ?,
             last_skip_reason = NULL
         WHERE seat_id = ?",
    )
    .bind(last)
    .bind(upcoming)
    .bind(SEAT_CLAUDE)
    .execute(daemon.store().pool())
    .await
    .unwrap();

    // Active hours become a one-hour window starting three hours from now, every day.
    let start = (Local::now().hour() + 3) % 24 * 60;
    set_seat_auto_wake(
        &daemon,
        SEAT_CLAUDE,
        Some(SeatAutoWake {
            active_hours: Some(AutoWakeActiveHours {
                start_minute: start as u16,
                end_minute: ((start + 60) % 1_440) as u16,
                weekdays: (1..=7).collect(),
            }),
            ..cron_wake("*/5 * * * *")
        }),
    )
    .await;
    let stored = daemon
        .store()
        .get_seat(SEAT_CLAUDE)
        .await
        .unwrap()
        .auto_wake
        .unwrap();
    let expected = compute_next_scheduled_wake_ms(
        SEAT_CLAUDE,
        &stored,
        WakeHistory {
            last_turn_end_ms: None,
            last_scheduled_wake_ms: None,
            last_cron_occurrence_ms: None,
            created_at_ms: 0,
        },
        Utc::now().timestamp_millis(),
        &Local,
    );
    let next = next_wake_ms(&daemon, SEAT_CLAUDE).await;
    assert_ne!(next, Some(upcoming));
    // The window start plus the cron stagger.
    assert_eq!(next, expected);
    assert!(next.unwrap() > Utc::now().timestamp_millis() + 2 * 3_600_000);

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn a_stale_ineligible_snapshot_cannot_clear_a_replaced_schedule() {
    let (daemon, root) = bootstrap_test_daemon("stale-silent").await;
    let set_mode = |mode: &'static str| {
        let pool = daemon.store().pool().clone();
        async move {
            sqlx::query("UPDATE seat_instances SET autonomy_mode = ? WHERE seat_id = ?")
                .bind(mode)
                .bind(SEAT_CLAUDE)
                .execute(&pool)
                .await
                .unwrap();
        }
    };
    // A sweep sees the seat Silent ...
    set_mode("silent").await;
    let silent = daemon
        .store()
        .get_scheduled_wake_record(SEAT_CLAUDE)
        .await
        .unwrap()
        .unwrap();
    assert!(!silent.may_wake());

    // ... then the user switches it to Living and installs an enabled schedule.
    set_mode("living").await;
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(interval_wake(30, false))).await;
    let living = daemon
        .store()
        .get_scheduled_wake_record(SEAT_CLAUDE)
        .await
        .unwrap()
        .unwrap();
    assert!(living.may_wake());
    let due = living.next_scheduled_wake_ms;
    assert!(due.is_some());
    set_stored_skip_reason(&daemon, SEAT_CLAUDE, Some("rate")).await;

    // A clear decided from the stale Silent view, even with the new config text and due time,
    // is refused because SQL sees an eligible seat.
    let cleared = daemon
        .store()
        .clear_ineligible_schedule(
            SEAT_CLAUDE,
            living.auto_wake_config_json.as_deref(),
            due,
            false,
            None,
        )
        .await
        .unwrap();
    assert!(!cleared);
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, due);
    assert_eq!(
        stored_skip_reason(&daemon, SEAT_CLAUDE).await.as_deref(),
        Some("rate")
    );

    // Control: once the seat really is Silent, the same clear goes through.
    set_mode("silent").await;
    let cleared = daemon
        .store()
        .clear_ineligible_schedule(
            SEAT_CLAUDE,
            living.auto_wake_config_json.as_deref(),
            due,
            false,
            None,
        )
        .await
        .unwrap();
    assert!(cleared);
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, None);
    assert_eq!(stored_skip_reason(&daemon, SEAT_CLAUDE).await, None);

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn a_cron_retry_whose_deadline_passes_during_the_sweep_is_not_queued() {
    let (daemon, root) = bootstrap_test_daemon("retry-clock").await;
    let utc = FixedOffset::east_opt(0).unwrap();
    let at = |d: u32, h: u32| utc.with_ymd_and_hms(2026, 12, d, h, 0, 0).unwrap().to_utc();
    let ms = |ms: i64| DateTime::<Utc>::from_timestamp_millis(ms).unwrap();
    let stagger = cron_stagger_ms(SEAT_CLAUDE);
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(cron_wake("0 9 * * *"))).await;
    // The 09:00 occurrence was rate-limited and retries 2 s before its deadline.
    let nine = at(14, 9).timestamp_millis();
    let deadline = nine + stagger + 10 * 60_000;
    sqlx::query(
        "UPDATE agent_delivery_seats SET last_cron_occurrence_ms = ?, next_scheduled_wake_ms = ?,
             last_skip_reason = 'rate'
         WHERE seat_id = ?",
    )
    .bind(nine)
    .bind(deadline - 2_000)
    .bind(SEAT_CLAUDE)
    .execute(daemon.store().pool())
    .await
    .unwrap();

    // The seat is picked up 1 s before the deadline, but by the time the wake would be queued
    // the clock is 30 s past it: nothing is queued, no skip row, and the schedule moves on.
    let reads = std::cell::Cell::new(0);
    let clock = || {
        reads.set(reads.get() + 1);
        if reads.get() == 1 {
            ms(deadline - 1_000)
        } else {
            ms(deadline + 30_000)
        }
    };
    daemon
        .runtime()
        .sweep_scheduled_wakes_with_clock(clock, &utc)
        .await
        .unwrap();
    assert!(reads.get() >= 2);
    assert!(daemon
        .store()
        .claim_next_ready_operation(&[])
        .await
        .unwrap()
        .is_none());
    assert!(skip_reasons(&daemon, SEAT_CLAUDE).await.is_empty());
    assert_eq!(
        next_wake_ms(&daemon, SEAT_CLAUDE).await,
        Some(at(15, 9).timestamp_millis() + stagger)
    );
    assert_eq!(stored_skip_reason(&daemon, SEAT_CLAUDE).await, None);

    // The queue checks the deadline itself, reading its clock inside the transaction: not at all
    // when the guard already rejects the wake, and exactly once when it gets to the deadline.
    let queue_reads = std::cell::Cell::new(0);
    let queue_clock = || {
        queue_reads.set(queue_reads.get() + 1);
        ms(deadline + 1)
    };
    let mut advance = wake_advance(&daemon, SEAT_CLAUDE, None).await;
    advance.retry_deadline_ms = Some(deadline);
    let stale = ScheduleAdvance {
        expected_next_ms: Some(1),
        ..advance.clone()
    };
    for (advance, want_reads) in [(&stale, 0), (&advance, 1)] {
        queue_reads.set(0);
        let admission = daemon
            .store()
            .enqueue_scheduled_wake(
                SEAT_CLAUDE,
                "Look around.".into(),
                None,
                "Check-in · Custom".into(),
                queue_clock,
                advance,
            )
            .await
            .unwrap();
        assert_eq!(queue_reads.get(), want_reads);
        let expected_expired = want_reads == 1;
        assert_eq!(
            matches!(admission, WakeAdmission::Expired),
            expected_expired
        );
        assert_eq!(
            matches!(admission, WakeAdmission::Unavailable),
            !expected_expired
        );
    }
    assert!(scheduled_wake_states(&daemon, SEAT_CLAUDE).await.is_empty());

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn a_stale_untrusted_snapshot_cannot_clear_after_trust_is_restored() {
    let (daemon, root) = bootstrap_test_daemon("stale-untrusted").await;
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(interval_wake(30, false))).await;
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let set_trust = |hash: Option<&'static str>| {
        let pool = daemon.store().pool().clone();
        let repo = repo.to_string_lossy().to_string();
        async move {
            sqlx::query("UPDATE projects SET repo_path = ?, repo_trust_hash = ? WHERE id = ?")
                .bind(repo)
                .bind(hash)
                .bind(PROJECT_ID)
                .execute(&pool)
                .await
                .unwrap();
        }
    };
    // A sweep sees the project folder untrusted ...
    set_trust(None).await;
    let untrusted = daemon
        .store()
        .get_scheduled_wake_record(SEAT_CLAUDE)
        .await
        .unwrap()
        .unwrap();
    assert!(untrusted.project_untrusted());
    let due = untrusted.next_scheduled_wake_ms;
    assert!(due.is_some());
    let captured = Some((
        untrusted.project_repo_path.as_deref(),
        untrusted.project_repo_trust_hash.as_deref(),
    ));
    let clear = || {
        daemon.store().clear_ineligible_schedule(
            SEAT_CLAUDE,
            untrusted.auto_wake_config_json.as_deref(),
            due,
            false,
            captured,
        )
    };

    // ... then the user trusts it again, with the same config and due time. The stale
    // "untrusted" clear no longer matches the project's trust inputs and is refused.
    set_stored_skip_reason(&daemon, SEAT_CLAUDE, Some("rate")).await;
    set_trust(Some(TEST_TRUST_HASH)).await;
    assert!(!clear().await.unwrap());
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, due);
    assert_eq!(
        stored_skip_reason(&daemon, SEAT_CLAUDE).await.as_deref(),
        Some("rate")
    );

    // Control: while the folder really is untrusted, the same clear goes through.
    set_trust(None).await;
    assert!(clear().await.unwrap());
    assert_eq!(next_wake_ms(&daemon, SEAT_CLAUDE).await, None);
    assert_eq!(stored_skip_reason(&daemon, SEAT_CLAUDE).await, None);

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn a_human_turn_finishing_keeps_a_pending_cron_retry() {
    let (daemon, root) = bootstrap_test_daemon("retry-after-turn").await;
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(cron_wake("* * * * *"))).await;
    // This minute's occurrence was rate-limited and retries 90 s after its fire time.
    let last = Utc::now().timestamp_millis() / 60_000 * 60_000;
    let retry = last + cron_stagger_ms(SEAT_CLAUDE) + 90_000;
    sqlx::query(
        "UPDATE agent_delivery_seats SET last_cron_occurrence_ms = ?, next_scheduled_wake_ms = ?,
             last_skip_reason = 'rate'
         WHERE seat_id = ?",
    )
    .bind(last)
    .bind(retry)
    .bind(SEAT_CLAUDE)
    .execute(daemon.store().pool())
    .await
    .unwrap();
    let before = daemon
        .runtime()
        .get_snapshot(SEAT_CLAUDE)
        .await
        .unwrap()
        .next_scheduled_wake_at;
    assert_ne!(before.map(|at| at.timestamp_millis()), Some(retry));

    // A human turn runs and finishes; the turn-end recompute must keep the retry.
    let _worker = daemon.start_dispatch_worker().await;
    admit_human_prompt(&daemon, SEAT_CLAUDE, "human-turn", "hello").await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        let snapshot = daemon
            .runtime()
            .get_snapshot(SEAT_CLAUDE)
            .await
            .unwrap()
            .next_scheduled_wake_at;
        if snapshot != before {
            assert_eq!(snapshot.map(|at| at.timestamp_millis()), Some(retry));
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the turn-end recompute did not run"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let record = daemon
        .store()
        .get_scheduled_wake_record(SEAT_CLAUDE)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(record.next_scheduled_wake_ms, Some(retry));
    assert_eq!(record.last_skip_reason.as_deref(), Some("rate"));

    let _ = daemon.graceful_shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn clearing_skip_reasons_after_a_turn_keeps_retry_reasons_in_one_statement() {
    let (daemon, root) = bootstrap_test_daemon("keep-retry-reason").await;
    set_seat_auto_wake(&daemon, SEAT_CLAUDE, Some(interval_wake(30, false))).await;
    for reason in ["rate", "cli_not_ready", "cli_limit"] {
        set_stored_skip_reason(&daemon, SEAT_CLAUDE, Some(reason)).await;
        daemon
            .store()
            .clear_non_retry_skip_reason(SEAT_CLAUDE)
            .await
            .unwrap();
        assert_eq!(
            stored_skip_reason(&daemon, SEAT_CLAUDE).await.as_deref(),
            Some(reason)
        );
    }
    for reason in [Some("quiet"), Some("busy"), None] {
        set_stored_skip_reason(&daemon, SEAT_CLAUDE, reason).await;
        daemon
            .store()
            .clear_non_retry_skip_reason(SEAT_CLAUDE)
            .await
            .unwrap();
        assert_eq!(stored_skip_reason(&daemon, SEAT_CLAUDE).await, None);
    }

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
        expected_daemon_epoch: None,
    }
}
