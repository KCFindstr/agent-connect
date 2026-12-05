use acr_core::domain::{ApprovalMode, SeatLifecycleState};
use acr_core::error::{CoreError, RejectionCode};
use acr_core::management::CreateSeatRequest;
use acr_core::policy::{Principal, ProjectApprovalModeAppliesFrom, ProjectApprovalModeSkip};
use acr_daemon::{DaemonConfig, DaemonEvent, DaemonHandle};

const ORIGIN: &str = "https://be14.example.test";
const PROJECT: &str = "proj-starter-guild";
const DESKTOP: Principal = Principal::Desktop;
const CLAUDE: &str = "seat-claude-lead";
const GPT: &str = "seat-gpt-lead";

async fn boot() -> DaemonHandle {
    let mut config = DaemonConfig::for_testing();
    config.seed_starter_campus = true;
    config.companion.allowed_origin = Some(ORIGIN.into());
    config.companion.transport_mode = acr_core::policy::CompanionTransportMode::LanHttps;
    config.data_dir = std::env::temp_dir().join(format!("acr-be14-{}", uuid::Uuid::new_v4()));
    config.database_path = config.data_dir.join("guild.sqlite");
    config.worktrees_dir = config.data_dir.join("worktrees");
    config.blobs_dir = config.data_dir.join("blobs");
    std::fs::create_dir_all(&config.data_dir).unwrap();
    let root = config.data_dir.to_string_lossy().into_owned();
    let daemon = DaemonHandle::bootstrap(config).await.unwrap();
    sqlx::query("UPDATE projects SET repo_path = ?, repo_trust_hash = NULL WHERE id = ?")
        .bind(root)
        .bind(PROJECT)
        .execute(daemon.db_pool())
        .await
        .unwrap();
    daemon
        .set_project_trust(&DESKTOP, PROJECT, None, false, daemon.daemon_epoch())
        .await
        .unwrap();
    daemon
}

async fn trust(daemon: &DaemonHandle) {
    let inspection = daemon
        .inspect_project_trust(&DESKTOP, PROJECT)
        .await
        .unwrap();
    daemon
        .set_project_trust(
            &DESKTOP,
            PROJECT,
            Some(&inspection.settings_hash),
            true,
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();
}

async fn set(
    daemon: &DaemonHandle,
    principal: &Principal,
    mode: Option<ApprovalMode>,
) -> Result<acr_core::policy::ProjectApprovalModeOutcome, CoreError> {
    daemon
        .set_project_approval_mode(principal, PROJECT, mode, daemon.daemon_epoch())
        .await
}

async fn remote(daemon: &DaemonHandle, id: &str, scopes: &[&str]) -> Principal {
    let device_id = id.to_owned();
    let scopes = scopes
        .iter()
        .map(|scope| (*scope).to_owned())
        .collect::<Vec<_>>();
    daemon
        .store()
        .enroll_device(&device_id, id, &scopes, None)
        .await
        .unwrap();
    Principal::RemoteDevice { device_id, scopes }
}

#[tokio::test]
async fn updates_every_active_seat_and_broadcasts_the_committed_mode() {
    let daemon = boot().await;
    trust(&daemon).await;
    daemon.store().retire_seat(&GPT.into()).await.unwrap();
    let before = daemon.store().get_project(&PROJECT.into()).await.unwrap();
    let mut events = daemon.subscribe_events();
    let result = set(&daemon, &DESKTOP, Some(ApprovalMode::FullControl))
        .await
        .unwrap();
    assert_eq!(
        result.pod.default_approval_mode,
        Some(ApprovalMode::FullControl)
    );
    assert_eq!(result.pod.policy_revision, before.policy_revision + 1);
    assert!(!result.seats.is_empty());
    let snapshot = daemon.campus_snapshot().await.unwrap();
    assert_eq!(
        snapshot
            .projects
            .iter()
            .find(|pod| pod.id == PROJECT)
            .unwrap()
            .default_approval_mode,
        Some(ApprovalMode::FullControl)
    );
    for seat in snapshot
        .seats
        .iter()
        .filter(|seat| seat.project_id == PROJECT)
    {
        let outcome = result
            .seats
            .iter()
            .find(|item| item.seat_id == seat.seat_id);
        if seat.lifecycle_state == SeatLifecycleState::Retired {
            assert_eq!(seat.approval_mode, ApprovalMode::Manual);
            assert!(outcome.is_none());
        } else {
            assert_eq!(seat.approval_mode, ApprovalMode::FullControl);
            let outcome = outcome.unwrap();
            assert_eq!(outcome.approval_mode, seat.approval_mode);
            assert_eq!(
                outcome.applies_from,
                Some(ProjectApprovalModeAppliesFrom::Now)
            );
            assert_eq!(outcome.skipped, None);
        }
    }
    assert!(
        matches!(events.try_recv().unwrap(), DaemonEvent::CampusUpdated { daemon_epoch, reason }
        if daemon_epoch == daemon.daemon_epoch() && reason == "project_approval_mode_changed")
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn smart_falls_back_by_seat_and_new_agents_can_override_the_default() {
    let daemon = boot().await;
    trust(&daemon).await;
    let result = set(&daemon, &DESKTOP, Some(ApprovalMode::Smart))
        .await
        .unwrap();
    assert_eq!(result.pod.default_approval_mode, Some(ApprovalMode::Smart));
    assert!(result
        .seats
        .iter()
        .all(|seat| seat.approval_mode == ApprovalMode::AutoWorkspace));

    for (name, source, expected) in [
        (
            "preset",
            serde_json::json!({ "kind": "preset", "presetId": "preset-claude" }),
            ApprovalMode::AutoWorkspace,
        ),
        (
            "omitted",
            serde_json::json!({ "kind": "custom", "settings": {
            "harness": "claude_code", "family": "claude", "modelId": "", "effort": null
        } }),
            ApprovalMode::AutoWorkspace,
        ),
        (
            "explicit",
            serde_json::json!({ "kind": "custom", "settings": {
            "harness": "claude_code", "family": "claude", "modelId": "", "effort": null, "approvalMode": "manual"
        } }),
            ApprovalMode::Manual,
        ),
    ] {
        let request: CreateSeatRequest = serde_json::from_value(serde_json::json!({
            "expectedDaemonEpoch": daemon.daemon_epoch(), "clientRequestId": name,
            "draft": { "projectId": PROJECT, "displayName": name, "seatObjectId": null,
                "seatRole": "worker", "source": source }
        }))
        .unwrap();
        let seat = daemon.create_seat(&DESKTOP, request).await.unwrap();
        assert_eq!(seat.approval_mode, expected);
    }
    daemon
        .set_seat_approval_mode(&CLAUDE.into(), ApprovalMode::Manual)
        .await
        .unwrap();
    let cleared = set(&daemon, &DESKTOP, None).await.unwrap();
    assert_eq!(cleared.pod.default_approval_mode, None);
    assert!(cleared.seats.is_empty());
    assert_eq!(
        daemon.store().get_seat(CLAUDE).await.unwrap().approval_mode,
        ApprovalMode::Manual
    );
    assert_eq!(
        daemon.store().get_seat(GPT).await.unwrap().approval_mode,
        ApprovalMode::AutoWorkspace
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn untrusted_projects_only_accept_manual_and_revocation_discards_the_default() {
    let daemon = boot().await;
    for mode in [
        ApprovalMode::AutoWorkspace,
        ApprovalMode::Smart,
        ApprovalMode::FullControl,
    ] {
        let error = set(&daemon, &DESKTOP, Some(mode)).await.unwrap_err();
        assert_eq!(
            error.to_wire_rejection().code,
            RejectionCode::WorkspaceUntrusted
        );
    }
    assert_eq!(
        set(&daemon, &DESKTOP, Some(ApprovalMode::Manual))
            .await
            .unwrap()
            .pod
            .default_approval_mode,
        Some(ApprovalMode::Manual)
    );
    trust(&daemon).await;
    sqlx::query("UPDATE seat_instances SET trust_profile = 'untrusted' WHERE seat_id = ?")
        .bind(CLAUDE)
        .execute(daemon.db_pool())
        .await
        .unwrap();
    let result = set(&daemon, &DESKTOP, Some(ApprovalMode::FullControl))
        .await
        .unwrap();
    let skipped = result
        .seats
        .iter()
        .find(|seat| seat.seat_id == CLAUDE)
        .unwrap();
    assert_eq!(skipped.skipped, Some(ProjectApprovalModeSkip::Untrusted));
    assert_eq!(skipped.approval_mode, ApprovalMode::Manual);
    assert_eq!(skipped.applies_from, None);
    let revoked = daemon
        .set_project_trust(&DESKTOP, PROJECT, None, false, daemon.daemon_epoch())
        .await
        .unwrap();
    assert_eq!(revoked.default_approval_mode, None);
    assert!(daemon
        .store()
        .list_seats()
        .await
        .unwrap()
        .iter()
        .filter(|seat| seat.project_id == PROJECT)
        .all(|seat| seat.approval_mode == ApprovalMode::Manual));
    trust(&daemon).await;
    assert_eq!(
        daemon
            .store()
            .get_project(&PROJECT.into())
            .await
            .unwrap()
            .default_approval_mode,
        None
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn companion_lowers_skips_raises_and_honors_authority_and_epoch() {
    let daemon = boot().await;
    trust(&daemon).await;
    let writer = remote(&daemon, "writer", &["companion:read", "companion:write"]).await;
    let reader = remote(&daemon, "reader", &["companion:read"]).await;
    let seat_scope = format!("seat:{CLAUDE}");
    let scoped = remote(&daemon, "scoped", &["companion:write", &seat_scope]).await;
    let mcp = Principal::SeatMcp {
        seat_id: CLAUDE.into(),
        connection_id: "fixture".into(),
    };
    for principal in [&reader, &scoped, &mcp] {
        let error = set(&daemon, principal, Some(ApprovalMode::Manual))
            .await
            .unwrap_err();
        assert_eq!(error.to_wire_rejection().code, RejectionCode::Forbidden);
    }
    assert_eq!(
        daemon
            .set_project_approval_mode(&writer, PROJECT, None, daemon.daemon_epoch() + 1)
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::Conflict
    );
    assert_eq!(
        set(&daemon, &writer, Some(ApprovalMode::AutoWorkspace))
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::PolicyDenied
    );
    set(&daemon, &DESKTOP, Some(ApprovalMode::FullControl))
        .await
        .unwrap();
    daemon
        .set_seat_approval_mode(&CLAUDE.into(), ApprovalMode::Manual)
        .await
        .unwrap();
    let lowered = set(&daemon, &writer, Some(ApprovalMode::AutoWorkspace))
        .await
        .unwrap();
    assert_eq!(
        lowered.pod.default_approval_mode,
        Some(ApprovalMode::AutoWorkspace)
    );
    assert!(lowered.seats.iter().any(|seat| seat.seat_id == GPT
        && seat.applies_from == Some(ProjectApprovalModeAppliesFrom::Now)
        && seat.approval_mode == ApprovalMode::AutoWorkspace));
    let skipped = lowered
        .seats
        .iter()
        .find(|seat| seat.seat_id == CLAUDE)
        .unwrap();
    assert_eq!(skipped.skipped, Some(ProjectApprovalModeSkip::RemoteRaise));
    assert_eq!(skipped.approval_mode, ApprovalMode::Manual);
    assert_eq!(skipped.applies_from, None);
    assert_eq!(
        set(&daemon, &writer, Some(ApprovalMode::Smart))
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::PolicyDenied
    );
    let summary = daemon
        .companion_snapshot_for_principal(&writer)
        .await
        .unwrap();
    assert!(summary.project_approval_mode);
    assert_eq!(
        summary
            .projects
            .iter()
            .find(|pod| pod.id == PROJECT)
            .unwrap()
            .default_approval_mode,
        Some(ApprovalMode::AutoWorkspace)
    );
    assert!(
        !daemon
            .companion_snapshot_for_principal(&scoped)
            .await
            .unwrap()
            .project_approval_mode
    );
    assert_eq!(
        set(&daemon, &writer, None)
            .await
            .unwrap()
            .pod
            .default_approval_mode,
        None
    );
    set(&daemon, &writer, Some(ApprovalMode::Manual))
        .await
        .unwrap();
    let mut settings = daemon.get_settings().await.unwrap();
    settings.default_approval_mode = ApprovalMode::AutoWorkspace;
    daemon.update_settings(&settings).await.unwrap();
    assert_eq!(
        set(&daemon, &writer, None)
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::PolicyDenied
    );
    assert_eq!(
        set(&daemon, &DESKTOP, None)
            .await
            .unwrap()
            .pod
            .default_approval_mode,
        None
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn unexpected_seat_failure_rolls_back_the_project_and_prior_seats() {
    let daemon = boot().await;
    trust(&daemon).await;
    let before = daemon.campus_snapshot().await.unwrap();
    sqlx::query(
        "CREATE TRIGGER fixture_mode_failure BEFORE UPDATE OF approval_mode ON seat_instances
        WHEN NEW.seat_id = 'seat-gpt-lead' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
    )
    .execute(daemon.db_pool())
    .await
    .unwrap();
    let mut events = daemon.subscribe_events();
    let error = set(&daemon, &DESKTOP, Some(ApprovalMode::AutoWorkspace))
        .await
        .unwrap_err();
    assert!(matches!(error, CoreError::Storage(message) if message.contains("fixture failure")));
    let after = daemon.campus_snapshot().await.unwrap();
    assert_eq!(after.seats, before.seats);
    assert_eq!(after.projects, before.projects);
    assert!(events.try_recv().is_err());
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn companion_http_requires_csrf_and_returns_an_epoch_fenced_safe_pod() {
    use axum::body::{to_bytes, Body};
    use axum::http::{header, Request, StatusCode};
    use serde_json::{json, Value};
    use tower::ServiceExt;

    let daemon = boot().await;
    trust(&daemon).await;
    set(&daemon, &DESKTOP, Some(ApprovalMode::FullControl))
        .await
        .unwrap();
    remote(&daemon, "http", &["companion:read", "companion:write"]).await;
    let router = acr_daemon::companion::build_companion_router(
        daemon.clone(),
        daemon.companion_auth().clone(),
        daemon.ws_registry().clone(),
    )
    .unwrap();
    let session = daemon
        .companion_auth()
        .issue_session_for_device("http")
        .unwrap();
    let request = |body: Value, csrf: Option<&str>| {
        let mut builder = Request::post(format!("/api/v1/projects/{PROJECT}/approval-mode"))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ORIGIN, ORIGIN)
            .header(
                header::COOKIE,
                format!("acr_session={}", session.session_cookie_value),
            );
        if let Some(csrf) = csrf {
            builder = builder.header("x-acr-csrf", csrf);
        }
        builder.body(Body::from(body.to_string())).unwrap()
    };
    let epoch = daemon.daemon_epoch();
    let body = json!({ "mode": "manual", "expectedDaemonEpoch": epoch });
    let denied = router
        .clone()
        .oneshot(request(body.clone(), None))
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    let missing = router
        .clone()
        .oneshot(request(
            json!({ "expectedDaemonEpoch": epoch }),
            Some(&session.csrf_token),
        ))
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let response = router
        .oneshot(request(body, Some(&session.csrf_token)))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-acr-daemon-epoch"], epoch.to_string());
    let body = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["pod"]["defaultApprovalMode"], "manual");
    for local in ["repoPath", "repoTrustHash", "projectSettings"] {
        assert!(body["pod"].get(local).is_none());
    }
    assert!(body["seats"]
        .as_array()
        .unwrap()
        .iter()
        .any(|seat| seat["seatId"] == GPT
            && seat["approvalMode"] == "manual"
            && seat["appliesFrom"] == "now"
            && seat["skipped"].is_null()));
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn only_desktop_and_companion_can_set_seat_approval_modes() {
    let daemon = boot().await;
    trust(&daemon).await;
    let seat = GPT.to_owned();
    for principal in [
        Principal::SeatMcp {
            seat_id: seat.clone(),
            connection_id: "fixture".into(),
        },
        Principal::LocalUser { peer_pid: 42 },
    ] {
        for error in [
            daemon
                .store()
                .set_seat_approval_mode_authorized(&principal, &seat, ApprovalMode::FullControl)
                .await
                .unwrap_err(),
            daemon
                .set_seat_approval_mode_authorized(&principal, &seat, ApprovalMode::FullControl)
                .await
                .unwrap_err(),
            daemon
                .set_seat_approval_mode_authorized(
                    &principal,
                    &"missing-seat".into(),
                    ApprovalMode::FullControl,
                )
                .await
                .unwrap_err(),
        ] {
            assert_eq!(error.to_wire_rejection().code, RejectionCode::Forbidden);
        }
        assert_eq!(
            daemon.store().get_seat(GPT).await.unwrap().approval_mode,
            ApprovalMode::Manual
        );
    }

    daemon
        .set_seat_approval_mode(&seat, ApprovalMode::AutoWorkspace)
        .await
        .unwrap();
    let device = remote(
        &daemon,
        "seat-writer",
        &["companion:write", &format!("seat:{GPT}")],
    )
    .await;
    let outcome = daemon
        .set_seat_approval_mode_authorized(&device, &seat, ApprovalMode::Manual)
        .await
        .unwrap();
    assert_eq!(
        outcome.applies_from,
        acr_core::policy::ApprovalModeAppliesFrom::Now
    );
    assert_eq!(
        daemon.store().get_seat(GPT).await.unwrap().approval_mode,
        ApprovalMode::Manual
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn companion_can_keep_full_control_without_writing_it_under_either_restricted_policy() {
    use acr_core::policy::RemoteApprovalPolicy;

    let daemon = boot().await;
    trust(&daemon).await;
    let writer = remote(&daemon, "writer", &["companion:write"]).await;
    set(&daemon, &DESKTOP, Some(ApprovalMode::FullControl))
        .await
        .unwrap();
    daemon
        .set_seat_approval_mode(&CLAUDE.into(), ApprovalMode::Manual)
        .await
        .unwrap();
    sqlx::query(
        "CREATE TRIGGER fixture_no_mode_write BEFORE UPDATE OF approval_mode ON seat_instances
         BEGIN SELECT RAISE(ABORT, 'unchanged seat written'); END",
    )
    .execute(daemon.db_pool())
    .await
    .unwrap();
    for policy in [
        RemoteApprovalPolicy::LowAndMediumOnly,
        RemoteApprovalPolicy::ReadAndStopOnly,
    ] {
        let mut settings = daemon.get_settings().await.unwrap();
        settings.remote_approval_policy = policy;
        daemon.update_settings(&settings).await.unwrap();
        let outcome = set(&daemon, &writer, Some(ApprovalMode::FullControl))
            .await
            .unwrap();
        let unchanged = outcome
            .seats
            .iter()
            .find(|seat| seat.seat_id == GPT)
            .unwrap();
        assert_eq!(unchanged.approval_mode, ApprovalMode::FullControl);
        assert_eq!(
            unchanged.applies_from,
            Some(ProjectApprovalModeAppliesFrom::Now)
        );
        assert_eq!(unchanged.skipped, None);
        let skipped = outcome
            .seats
            .iter()
            .find(|seat| seat.seat_id == CLAUDE)
            .unwrap();
        assert_eq!(skipped.approval_mode, ApprovalMode::Manual);
        assert_eq!(skipped.skipped, Some(ProjectApprovalModeSkip::RemoteRaise));
        assert_eq!(skipped.applies_from, None);
        assert_eq!(
            daemon
                .set_seat_approval_mode_authorized(
                    &writer,
                    &CLAUDE.into(),
                    ApprovalMode::FullControl
                )
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::PolicyDenied
        );
        assert_eq!(
            daemon.store().get_seat(CLAUDE).await.unwrap().approval_mode,
            ApprovalMode::Manual
        );
        assert_eq!(
            daemon.store().get_seat(GPT).await.unwrap().approval_mode,
            ApprovalMode::FullControl
        );
    }
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn project_trust_flag_tracks_review_and_revocation_in_desktop_and_companion_snapshots() {
    let daemon = boot().await;
    let reader = remote(&daemon, "reader", &["companion:read"]).await;
    let mut events = daemon.subscribe_events();
    trust(&daemon).await;
    // Project trust is independent of any seat's launch trust.
    sqlx::query("UPDATE seat_instances SET trust_profile = 'untrusted' WHERE project_id = ?")
        .bind(PROJECT)
        .execute(daemon.db_pool())
        .await
        .unwrap();

    for expected in [true, false] {
        assert!(
            matches!(events.try_recv().unwrap(), DaemonEvent::CampusUpdated { daemon_epoch, reason }
            if daemon_epoch == daemon.daemon_epoch() && reason == "project_trust_changed")
        );
        let desktop = daemon.campus_snapshot().await.unwrap();
        let project = desktop
            .projects
            .iter()
            .find(|pod| pod.id == PROJECT)
            .unwrap();
        assert_eq!(project.trusted, expected);
        assert_eq!(project.repo_trust_hash.is_some(), expected);
        let companion = daemon
            .companion_snapshot_for_principal(&reader)
            .await
            .unwrap();
        let summary = companion
            .projects
            .iter()
            .find(|pod| pod.id == PROJECT)
            .unwrap();
        let wire = serde_json::to_value(summary).unwrap();
        assert_eq!(wire["trusted"], expected);
        assert!(wire.get("repoTrustHash").is_none());
        if expected {
            let revoked = daemon
                .set_project_trust(&DESKTOP, PROJECT, None, false, daemon.daemon_epoch())
                .await
                .unwrap();
            assert!(!revoked.trusted);
        }
    }
    daemon.graceful_shutdown().await.unwrap();
}
