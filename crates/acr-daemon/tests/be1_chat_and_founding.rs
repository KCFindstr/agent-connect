use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use acr_core::commands::PromptInputEnvelope;
use acr_core::domain::{
    CollaborationMode, CreateProjectPodRequest, DispatchTarget, HarnessKind, ProjectPodDraft,
    StationKind, TownObject,
};
use acr_core::error::RejectionCode;
use acr_core::policy::{CompanionTransportMode, OperationAdmissionRequest, Principal};
use acr_core::runtime::{OperationRecord, OperationState, ThreadScope};
use acr_core::settings::BuildEditRequest;
use acr_core::sqlite::chat::{ChatContent, ChatHistoryRequest, ChatTurnStatus};
use acr_core::sqlite::SqliteStore;
use acr_daemon::companion::build_companion_router;
use acr_daemon::{DaemonConfig, DaemonEvent, DaemonHandle};
use acr_drivers::fake::{FakeDriver, FaultProfile};
use axum::{
    body::Body,
    http::{header, Request, StatusCode},
};
use serde_json::{json, Value};
use tower::ServiceExt;
use uuid::Uuid;

const SEAT: &str = "seat-claude-lead";
const PROJECT: &str = "proj-starter-guild";

fn test_config() -> DaemonConfig {
    let mut config = DaemonConfig::for_testing();
    let root = std::env::temp_dir().join(format!("acr-be1-{}", Uuid::new_v4()));
    let data = root.join("data");
    config.data_dir = data.clone();
    config.database_path = data.join("guild.sqlite");
    config.worktrees_dir = data.join("worktrees");
    config.blobs_dir = data.join("blobs");
    config.seed_starter_campus = true;
    config.companion.transport_mode = CompanionTransportMode::LanHttps;
    config.companion.allowed_origin = Some("https://chat.example.test".into());
    config
}

fn history_request(epoch: i64) -> ChatHistoryRequest {
    ChatHistoryRequest {
        expected_daemon_epoch: epoch,
        thread_key: None,
        before_seq: None,
        limit: None,
    }
}

async fn start_fake(daemon: &DaemonHandle, profile: FaultProfile) {
    daemon
        .runtime()
        .register_driver(Arc::new(
            FakeDriver::new(HarnessKind::ClaudeCode).with_fault_profile(profile),
        ))
        .await
        .unwrap();
    daemon.start_dispatch_worker().await;
}

async fn prompt(daemon: &DaemonHandle, request_id: &str) -> String {
    daemon
        .admit_operation(
            &Principal::Desktop,
            OperationAdmissionRequest {
                attachment_ids: Vec::new(),
                client_request_id: request_id.into(),
                target: DispatchTarget::Seat {
                    seat_id: SEAT.into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "Prompt ghp_user_secret".into(),
                    attributed_context: vec![],
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                btw_mentions: Vec::new(),
                artifact_mentions: Vec::new(),
            },
        )
        .await
        .unwrap()
        .operation_id
}

async fn wait_for_state(
    daemon: &DaemonHandle,
    operation_id: &str,
    state: OperationState,
) -> OperationRecord {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let op = daemon.store().get_operation(operation_id).await.unwrap();
            if op.state == state {
                break op;
            }
            assert!(
                !op.state.is_terminal(),
                "unexpected terminal state {:?}",
                op.state
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("operation did not settle")
}

#[tokio::test]
async fn fake_chat_overflow_reconciles_final_reply_and_pages_scoped_history() {
    let config = test_config();
    let daemon = DaemonHandle::bootstrap(config).await.unwrap();
    start_fake(
        &daemon,
        FaultProfile::EmitChatBurst {
            final_snapshot: true,
            wait_for_interrupt: false,
        },
    )
    .await;
    let mut events = daemon.subscribe_events();
    let operation = prompt(&daemon, "burst-complete").await;
    let settled = wait_for_state(&daemon, &operation, OperationState::Completed).await;
    let epoch = daemon.daemon_epoch();
    let page = daemon
        .get_chat_history(&Principal::Desktop, history_request(epoch))
        .await
        .unwrap();
    let lead = page
        .threads
        .iter()
        .find(|thread| thread.thread_key == SEAT)
        .unwrap();
    assert_eq!(lead.entries.len(), 4);
    let reply = lead
        .entries
        .iter()
        .find(|entry| matches!(entry.content, ChatContent::Assistant { .. }))
        .unwrap();
    assert_eq!(
        Some(reply.turn_id.as_str()),
        settled.harness_turn_id.as_deref()
    );
    assert_eq!(reply.turn_status, ChatTurnStatus::Completed);
    assert!(!reply.truncated);
    match &reply.content {
        ChatContent::Assistant { text, .. } => {
            assert_eq!(
                text.split_whitespace()
                    .filter(|word| *word == "word")
                    .count(),
                512
            );
            assert!(text.ends_with("final [REDACTED]"));
            assert!(!text.contains("STALE FENCE"));
        }
        _ => unreachable!(),
    }
    assert!(
        matches!(&lead.entries[0].content, ChatContent::User { text, .. } if text == "Prompt [REDACTED]")
    );
    assert!(lead.entries.iter().any(|entry| matches!(&entry.content,
        ChatContent::ToolCall { input, output: Some(output), succeeded: Some(true), .. } if input.contains("[REDACTED]") && output == "Tool output [REDACTED]"
    )));
    let child = page
        .threads
        .iter()
        .find(|thread| thread.thread_key == format!("child:{SEAT}:helper"))
        .unwrap();
    assert_eq!(child.entries.len(), 1);
    assert_eq!(child.entries[0].turn_id, "child-turn");
    assert_eq!(child.entries[0].turn_status, ChatTurnStatus::Completed);

    let mut saw_live = false;
    while let Ok(event) = events.try_recv() {
        if let DaemonEvent::ChatUpsert {
            daemon_epoch,
            thread_key,
            entries,
        } = event
        {
            assert_eq!(daemon_epoch, epoch);
            assert!(entries.iter().all(|entry| entry.thread_key == thread_key));
            saw_live |= entries.iter().any(|entry| entry.id == reply.id);
        }
    }
    assert!(saw_live);
    let request = ChatHistoryRequest {
        thread_key: Some(SEAT.into()),
        limit: Some(2),
        ..history_request(epoch)
    };
    let newest = daemon
        .get_chat_history(&Principal::Desktop, request.clone())
        .await
        .unwrap();
    let cursor = newest.threads[0].next_cursor.unwrap();
    let older = daemon
        .get_chat_history(
            &Principal::Desktop,
            ChatHistoryRequest {
                before_seq: Some(cursor),
                ..request
            },
        )
        .await
        .unwrap();
    assert!(older.threads[0]
        .entries
        .iter()
        .all(|entry| entry.seq < cursor));
    assert!(older.threads[0].next_cursor.is_none());
    assert_eq!(
        daemon
            .get_chat_history(&Principal::Desktop, history_request(epoch - 1))
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::Conflict
    );

    let router = build_companion_router(
        daemon.clone(),
        daemon.companion_auth().clone(),
        daemon.ws_registry().clone(),
    )
    .unwrap();
    let get = |cookie: String| {
        router.clone().oneshot(
            Request::builder()
                .uri(format!("/api/v1/chat/history?expectedDaemonEpoch={epoch}"))
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
    };
    assert_eq!(
        get("acr_session=invalid".into()).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    for (id, scope, expected) in [
        ("visible", format!("seat:{SEAT}"), 2),
        ("hidden", "seat:seat-gpt-lead".into(), 0),
        ("project-hidden", "project:another".into(), 0),
    ] {
        daemon
            .store()
            .enroll_device(&id.to_owned(), id, &["companion:read".into(), scope])
            .await
            .unwrap();
        let session = daemon
            .companion_auth()
            .issue_session_for_device(id)
            .unwrap();
        let response = get(format!("acr_session={}", session.session_cookie_value))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        let threads = body["threads"].as_array().unwrap();
        assert_eq!(threads.len(), expected);
        for entry in threads
            .iter()
            .flat_map(|thread| thread["entries"].as_array().unwrap())
        {
            if entry["kind"] == "tool_call" {
                assert_eq!(entry["input"], "");
                assert!(entry["output"].is_null());
            }
        }
    }
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn fake_chat_interrupt_marks_partial_reply() {
    let config = test_config();
    let daemon = DaemonHandle::bootstrap(config).await.unwrap();
    start_fake(
        &daemon,
        FaultProfile::EmitChatBurst {
            final_snapshot: false,
            wait_for_interrupt: true,
        },
    )
    .await;
    let operation = prompt(&daemon, "burst-interrupt").await;
    let active = wait_for_state(&daemon, &operation, OperationState::Accepted).await;
    assert!(daemon
        .interrupt_turn(
            &Principal::Desktop,
            &SEAT.into(),
            ThreadScope::Lead,
            active.harness_turn_id,
            None
        )
        .await
        .unwrap());
    wait_for_state(&daemon, &operation, OperationState::Interrupted).await;
    let epoch = daemon.daemon_epoch();
    let get_reply = |page: acr_core::sqlite::chat::ChatHistoryPage| {
        page.threads
            .into_iter()
            .find(|thread| thread.thread_key == SEAT)
            .unwrap()
            .entries
            .into_iter()
            .find(|entry| matches!(entry.content, ChatContent::Assistant { .. }))
            .unwrap()
    };
    let reply = get_reply(
        daemon
            .get_chat_history(&Principal::Desktop, history_request(epoch))
            .await
            .unwrap(),
    );
    assert!(reply.truncated);
    assert_eq!(reply.turn_status, ChatTurnStatus::Interrupted);
    assert!(
        matches!(&reply.content, ChatContent::Assistant { text, .. } if !text.contains("STALE FENCE"))
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn prior_epoch_streaming_reply_becomes_indeterminate_without_losing_sequence() {
    let config = test_config();
    std::fs::create_dir_all(&config.data_dir).unwrap();
    let store = SqliteStore::open(&config.database_path, false)
        .await
        .unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    let now = chrono::Utc::now();
    let epoch = store.daemon_epoch();
    let mut entries = [acr_core::sqlite::chat::ChatEntry {
        rewound_at: None,
        attachments: Vec::new(),
        id: "stream-before-crash".into(),
        seq: 0,
        seat_id: SEAT.into(),
        project_id: PROJECT.into(),
        thread_key: SEAT.into(),
        turn_id: "vendor-turn".into(),
        created_at: now,
        updated_at: now,
        turn_status: ChatTurnStatus::Streaming,
        truncated: false,
        content: ChatContent::Assistant {
            text: "Persisted part".into(),
            author_label: "Claude".into(),
        },
    }];
    store
        .write_chat_batch("crashed-operation", &mut entries)
        .await
        .unwrap();
    store.close().await;
    drop(store);
    let reopened = SqliteStore::open(&config.database_path, false)
        .await
        .unwrap();
    assert_eq!(reopened.daemon_epoch(), epoch + 1);
    let page = reopened
        .chat_history(&Principal::Desktop, history_request(epoch + 1))
        .await
        .unwrap();
    let recovered = &page.threads[0].entries[0];
    assert_eq!(recovered.seq, entries[0].seq);
    assert_eq!(recovered.content, entries[0].content);
    assert_eq!(recovered.turn_status, ChatTurnStatus::Indeterminate);
    assert!(recovered.truncated);
}

#[tokio::test]
async fn thinking_activity_status_and_tool_categories_survive_a_reload() {
    let config = test_config();
    std::fs::create_dir_all(&config.data_dir).unwrap();
    let store = SqliteStore::open(&config.database_path, false)
        .await
        .unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    let now = chrono::Utc::now();
    let entry = |id: &str, content: ChatContent| acr_core::sqlite::chat::ChatEntry {
        rewound_at: None,
        attachments: Vec::new(),
        id: id.into(),
        seq: 0,
        seat_id: SEAT.into(),
        project_id: PROJECT.into(),
        thread_key: SEAT.into(),
        turn_id: "turn".into(),
        created_at: now,
        updated_at: now,
        turn_status: ChatTurnStatus::Completed,
        truncated: false,
        content,
    };
    let mut entries = [
        entry(
            "thought",
            ChatContent::Thinking {
                text: "**Checking files**".into(),
            },
        ),
        entry(
            "compaction",
            ChatContent::Activity {
                activity: acr_core::sqlite::chat::ChatActivityKind::Retrying,
                attempt: Some(2),
                max_attempts: Some(10),
            },
        ),
        entry(
            "summary",
            ChatContent::Status {
                text: "Finding *.txt".into(),
            },
        ),
        entry(
            "read",
            ChatContent::ToolCall {
                tool_name: "File a.txt".into(),
                input: "{}".into(),
                output: None,
                succeeded: Some(true),
                category: Some("read".into()),
                parsed_command: None,
                parsed_output: None,
            },
        ),
    ];
    store
        .write_chat_batch("operation", &mut entries)
        .await
        .unwrap();
    let page = store
        .chat_history(&Principal::Desktop, history_request(store.daemon_epoch()))
        .await
        .unwrap();
    let saved: Vec<_> = page.threads[0]
        .entries
        .iter()
        .map(|entry| &entry.content)
        .collect();
    // Live-only `Status` rows are broadcast with a valid seq (>= 1) but never persisted to history.
    assert!(entries[2].seq >= 1);
    let expected: Vec<_> = entries
        .iter()
        .filter(|entry| !matches!(entry.content, ChatContent::Status { .. }))
        .map(|entry| &entry.content)
        .collect();
    assert_eq!(saved, expected);
}

#[tokio::test]
async fn create_and_abandon_project_pod_validate_and_preserve_two_step_founding() {
    let config = test_config();
    let repo = config.data_dir.parent().unwrap().join("repository");
    std::fs::create_dir_all(&repo).unwrap();
    let daemon = DaemonHandle::bootstrap(config).await.unwrap();
    let epoch = daemon.daemon_epoch();
    let mut events = daemon.subscribe_events();
    let request = CreateProjectPodRequest {
        client_request_id: "found-1".into(),
        expected_daemon_epoch: epoch,
        draft: ProjectPodDraft {
            name: " Foundry ".into(),
            repo_path: repo.to_string_lossy().into_owned(),
            accent_color: "#7AF".into(),
            shape_glyph: "F".into(),
            collaboration_mode: Some(CollaborationMode::NativeTeam),
        },
    };
    let (first, retry) = tokio::join!(
        daemon.create_project_pod(request.clone()),
        daemon.create_project_pod(request.clone())
    );
    let pod = first.unwrap();
    assert_eq!(pod.id, retry.unwrap().id);
    assert_eq!(pod.name, "Foundry");
    assert_eq!(
        PathBuf::from(pod.repo_path.unwrap()),
        acr_core::artifact_fs::normalize_windows_verbatim_prefix(&repo.canonicalize().unwrap())
            .unwrap()
    );
    assert!(pod.repo_trust_hash.is_none());
    assert!(
        matches!(events.try_recv().unwrap(), DaemonEvent::CampusUpdated { reason, .. } if reason == "project_created")
    );
    assert!(events.try_recv().is_err());
    let mut conflicting = request.clone();
    conflicting.draft.name = "Other".into();
    assert_eq!(
        daemon
            .create_project_pod(conflicting.clone())
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::IdempotencyConflict
    );
    conflicting.client_request_id = "found-2".into();
    conflicting.draft.repo_path = repo.join(".").to_string_lossy().into_owned();
    let duplicated = daemon
        .create_project_pod(conflicting.clone())
        .await
        .unwrap_err()
        .to_wire_rejection();
    assert_eq!(duplicated.code, RejectionCode::DuplicateRepoPath);
    assert!(duplicated.message.contains("repoPath"));
    conflicting.draft.repo_path = "relative/path".into();
    assert_eq!(
        daemon
            .create_project_pod(conflicting)
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::InvalidInput
    );
    for (name, accent, shape) in [
        ("bad\nname", "#FFF", "A"),
        ("Valid", "blue", "A"),
        ("Valid", "#FFF", ""),
    ] {
        let mut invalid = request.clone();
        invalid.client_request_id = "invalid".into();
        invalid.draft.name = name.into();
        invalid.draft.accent_color = accent.into();
        invalid.draft.shape_glyph = shape.into();
        assert_eq!(
            daemon
                .create_project_pod(invalid)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::InvalidInput
        );
    }
    daemon.abandon_project_pod(&pod.id, epoch).await.unwrap();
    assert_eq!(
        daemon
            .create_project_pod(request.clone())
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::Conflict
    );
    let another = daemon
        .create_project_pod(CreateProjectPodRequest {
            client_request_id: "found-3".into(),
            ..request
        })
        .await
        .unwrap();
    daemon
        .store()
        .apply_build_edit(BuildEditRequest::PlaceObject {
            object: TownObject {
                id: "be1-project-anchor".into(),
                kind: StationKind::RugPod,
                asset_id: "rug".into(),
                gx: 30,
                gz: 30,
                rot: 0,
                project_id: Some(another.id.clone()),
                metadata: json!({"spanX": 2, "spanZ": 2}).as_object().unwrap().clone(),
            },
        })
        .await
        .unwrap();
    assert_eq!(
        daemon
            .abandon_project_pod(&another.id, epoch)
            .await
            .unwrap_err()
            .to_wire_rejection()
            .code,
        RejectionCode::Conflict
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn companion_attachment_routes_and_search_share_live_scope_and_raw_bytes() {
    let daemon = DaemonHandle::bootstrap(test_config()).await.unwrap();
    let epoch = daemon.daemon_epoch();
    let router = build_companion_router(
        daemon.clone(),
        daemon.companion_auth().clone(),
        daemon.ws_registry().clone(),
    )
    .unwrap();
    for (id, scopes) in [
        (
            "be10b-owner",
            vec!["companion:write".into(), format!("seat:{SEAT}")],
        ),
        (
            "be10b-reader",
            vec!["companion:read".into(), format!("seat:{SEAT}")],
        ),
        (
            "be10b-hidden",
            vec!["companion:read".into(), "seat:seat-gpt-lead".into()],
        ),
    ] {
        daemon
            .store()
            .enroll_device(&id.into(), id, &scopes)
            .await
            .unwrap();
    }
    let owner = daemon
        .companion_auth()
        .issue_session_for_device("be10b-owner")
        .unwrap();
    let reader = daemon
        .companion_auth()
        .issue_session_for_device("be10b-reader")
        .unwrap();
    let hidden = daemon
        .companion_auth()
        .issue_session_for_device("be10b-hidden")
        .unwrap();
    let payload = b"%PDF-fixture";
    let upload = |csrf: &str, current: i64| {
        router.clone().oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/attachments")
                .header(header::ORIGIN, "https://chat.example.test")
                .header(
                    header::COOKIE,
                    format!("acr_session={}", owner.session_cookie_value),
                )
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .header("x-acr-csrf", csrf)
                .header("x-acr-daemon-epoch", current.to_string())
                .header("x-acr-attachment-name", "plan%20%E4%B8%AD%E6%96%87.pdf")
                .body(Body::from(payload.as_slice()))
                .unwrap(),
        )
    };
    assert_eq!(
        upload("invalid", epoch).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        upload(&owner.csrf_token, epoch - 1).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let response = upload(&owner.csrf_token, epoch).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["x-acr-daemon-epoch"].to_str().unwrap(),
        epoch.to_string()
    );
    let body: Value = serde_json::from_slice(
        &axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(body["name"], "plan 中文.pdf");
    assert_eq!(body["mime"], "application/pdf");
    let attachment_id = body["attachmentId"].as_str().unwrap().to_owned();
    let fetch = |cookie: &str, uri: String| {
        router.clone().oneshot(
            Request::builder()
                .uri(uri)
                .header(header::COOKIE, format!("acr_session={cookie}"))
                .body(Body::empty())
                .unwrap(),
        )
    };
    let file_url = format!("/api/v1/attachments/{attachment_id}");
    let response = fetch(&owner.session_cookie_value, file_url.clone())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["x-acr-attachment-mime"],
        "application/pdf"
    );
    assert_eq!(
        response.headers()[header::CONTENT_DISPOSITION],
        "attachment"
    );
    assert_eq!(
        &axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap()[..],
        payload
    );
    assert_eq!(
        fetch(&reader.session_cookie_value, file_url.clone())
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    let principal = Principal::RemoteDevice {
        device_id: "be10b-owner".into(),
        scopes: vec!["companion:write".into()],
    };
    let ack = daemon
        .admit_operation(
            &principal,
            OperationAdmissionRequest {
                client_request_id: "be10b-search".into(),
                target: DispatchTarget::Seat {
                    seat_id: SEAT.into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "search this 中文".into(),
                    attributed_context: vec![],
                },
                expected_turn_id: None,
                mentions: vec![],
                btw_mentions: Vec::new(),
                artifact_mentions: vec![],
                attachment_ids: vec![attachment_id],
            },
        )
        .await
        .unwrap();
    assert_eq!(
        fetch(&reader.session_cookie_value, file_url.clone())
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        fetch(&hidden.session_cookie_value, file_url)
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    let search = "/api/v1/history/search?query=%E4%B8%AD%E6%96%87";
    let around = format!(
        "/api/v1/chat/history/around?threadKey={SEAT}&entryId={}&before=0&after=0",
        ack.operation_id
    );
    for (session, visible) in [(&reader, 1), (&hidden, 0)] {
        for (uri, key) in [(search.to_owned(), "items"), (around.clone(), "entries")] {
            let response = fetch(&session.session_cookie_value, uri).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            let body: Value = serde_json::from_slice(
                &axum::body::to_bytes(response.into_body(), 4096)
                    .await
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(body[key].as_array().unwrap().len(), visible);
        }
    }
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn untrusted_codex_fake_receives_a_read_only_attachment_copy_outside_the_project() {
    let config = test_config();
    let data_dir = config.data_dir.clone();
    let daemon = DaemonHandle::bootstrap(config).await.unwrap();
    daemon
        .runtime()
        .register_driver(Arc::new(FakeDriver::new(HarnessKind::Codex)))
        .await
        .unwrap();
    let seat = "seat-gpt-lead";
    let epoch = daemon.daemon_epoch();
    let file = daemon
        .add_prompt_attachment(
            &Principal::Desktop,
            epoch,
            "notes.txt",
            b"file-only prompt".into(),
        )
        .await
        .unwrap();
    let ack = daemon
        .admit_operation(
            &Principal::Desktop,
            OperationAdmissionRequest {
                client_request_id: "be10b-fake-codex".into(),
                target: DispatchTarget::Seat {
                    seat_id: seat.into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: String::new(),
                    attributed_context: vec![],
                },
                expected_turn_id: None,
                mentions: vec![],
                btw_mentions: Vec::new(),
                artifact_mentions: vec![],
                attachment_ids: vec![file.attachment_id.clone()],
            },
        )
        .await
        .unwrap();
    assert_eq!(
        ack.attachments[0].handed_over,
        acr_core::attachments::HandedOver::Path
    );
    daemon.start_dispatch_worker().await;
    wait_for_state(&daemon, &ack.operation_id, OperationState::Completed).await;
    let output = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let page = daemon
                .get_chat_history(
                    &Principal::Desktop,
                    ChatHistoryRequest {
                        thread_key: Some(seat.into()),
                        ..history_request(epoch)
                    },
                )
                .await
                .unwrap();
            if let Some(text) = page
                .threads
                .into_iter()
                .flat_map(|thread| thread.entries)
                .find_map(|entry| match entry.content {
                    ChatContent::Assistant { text, .. } => Some(text),
                    _ => None,
                })
            {
                break text;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let path = output
        .lines()
        .find_map(|line| line.strip_prefix("Attachment: notes.txt, text/plain, "))
        .unwrap();
    let path = std::path::Path::new(path.trim());
    assert!(path.starts_with(data_dir));
    assert_eq!(std::fs::read(path).unwrap(), b"file-only prompt");
    assert!(std::fs::metadata(path).unwrap().permissions().readonly());
    let (cwd, trust): (String, String) = sqlx::query_as(
        "SELECT canonical_cwd, trust_profile FROM harness_sessions WHERE seat_id = ? ORDER BY created_at_ms DESC LIMIT 1"
    ).bind(seat).fetch_one(daemon.db_pool()).await.unwrap();
    assert_eq!(trust, "untrusted");
    assert!(!path.starts_with(cwd));
    daemon.graceful_shutdown().await.unwrap();
}
