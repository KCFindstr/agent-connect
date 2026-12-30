//! Remote PC (`companion:desktop`) authorization, workspace/artifact confinement,
//! allowlisted localhost preview proxy, persistent session survival across daemon restarts,
//! local-only security admin enforcement, and LocalUser IPC Companion administration tests.

use std::path::PathBuf;

use acr_core::domain::{CreateProjectPodRequest, ProjectPodDraft};
use acr_core::policy::{
    CompanionTransportMode, Principal, RemoteApprovalPolicy, COMPANION_DESKTOP_SCOPE,
};
use acr_daemon::companion::build_companion_router;
use acr_daemon::ipc::LocalUserMessage;
use acr_daemon::ipc_transport::connect_local_user_client_verified;
use acr_daemon::{DaemonConfig, DaemonEvent, DaemonHandle, SecretVaultKind};
use axum::body::{to_bytes, Body};
use axum::http::{header, Method, Request, StatusCode};
use serde_json::{json, Map, Value};
use tower::ServiceExt;
use uuid::Uuid;

const TEST_ORIGIN: &str = "http://192.168.1.20:41732";
const TEST_HOST: &str = "192.168.1.20:41732";

fn req_for(method: Method, uri: &str) -> axum::http::request::Builder {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::HOST, TEST_HOST)
}

fn unique_temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("acr-be7-{tag}-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Where a page downloads `source` from, or asks about it first.
fn download_uri(source: &Value, check: bool) -> String {
    format!(
        "/api/v1/downloads?source={}{}",
        percent_encode(&source.to_string()),
        if check { "&check=true" } else { "" }
    )
}

async fn read_json(resp: axum::response::Response) -> Value {
    let bytes = to_bytes(resp.into_body(), 4 * 1024 * 1024).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

/// Enrolls a device against `router` using the daemon's pairing challenge flow and returns
/// `(device_id, session_cookie_header, csrf_token)`.
async fn enroll_device(
    daemon: &DaemonHandle,
    router: &axum::Router,
    label: &str,
    scopes: Vec<String>,
    passphrase: &str,
) -> (String, String, String) {
    let (challenge, _url) = daemon
        .create_companion_pairing_challenge(scopes, Some(300))
        .unwrap();
    let req = req_for(Method::POST, "/api/v1/auth/enroll")
        .header(header::ORIGIN, TEST_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "challengeId": challenge.challenge_id,
                "passphrase": passphrase,
                "deviceLabel": label,
                "scopes": []
            })
            .to_string(),
        ))
        .unwrap();
    let resp = router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::CREATED, "enroll should succeed");
    let cookie = resp
        .headers()
        .get(header::SET_COOKIE)
        .expect("Set-Cookie header")
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let body = read_json(resp).await;
    let device_id = body["deviceId"].as_str().unwrap().to_owned();
    let csrf = body["csrfToken"].as_str().unwrap().to_owned();
    (device_id, cookie, csrf)
}

#[tokio::test]
async fn pocket_vs_remote_pc_capability_isolation_and_security_boundaries() {
    let root = unique_temp_dir("isolation");
    let project_dir = root.join("repo");
    let outside_dir = root.join("outside-secret");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(&outside_dir).unwrap();
    std::fs::write(project_dir.join("README.md"), "# Hello Remote PC\n").unwrap();
    let outside_file = outside_dir.join("secret.txt");
    std::fs::write(&outside_file, "TOP_SECRET_OUTSIDE_FILE").unwrap();

    let mut cfg = DaemonConfig::for_testing();
    cfg.data_dir = root.join("data");
    cfg.worktrees_dir = root.join("worktrees");
    cfg.blobs_dir = root.join("blobs");
    cfg.seed_starter_campus = true;
    cfg.companion.transport_mode = CompanionTransportMode::LanHttp;
    cfg.companion.allowed_origin = Some(TEST_ORIGIN.to_owned());
    cfg.companion.bind_address = Some("127.0.0.1:41732".to_owned());

    let daemon = DaemonHandle::bootstrap(cfg).await.unwrap();
    let passphrase = "remote-pc-test-passphrase-1";
    daemon.set_companion_passphrase(passphrase).unwrap();

    // Create a project bound to `project_dir`.
    let created = daemon
        .create_project_pod(CreateProjectPodRequest {
            client_request_id: Uuid::new_v4().to_string(),
            expected_daemon_epoch: daemon.daemon_epoch(),
            draft: ProjectPodDraft {
                name: "Remote Test Project".into(),
                repo_path: project_dir.display().to_string(),
                accent_color: "#7c5cff".into(),
                shape_glyph: "diamond".into(),
                collaboration_mode: None,
            },
        })
        .await
        .unwrap();

    let router = build_companion_router(
        daemon.clone(),
        daemon.companion_auth().clone(),
        daemon.ws_registry().clone(),
    )
    .unwrap();

    // Pair Pocket Companion (read+write only) and Remote PC (`companion:desktop`).
    let (_pocket_id, pocket_cookie, pocket_csrf) = enroll_device(
        &daemon,
        &router,
        "Pocket Phone",
        vec!["companion:read".into(), "companion:write".into()],
        passphrase,
    )
    .await;
    let (desktop_id, desktop_cookie, desktop_csrf) = enroll_device(
        &daemon,
        &router,
        "Remote Laptop",
        vec![COMPANION_DESKTOP_SCOPE.into()],
        passphrase,
    )
    .await;

    // 1. Pocket Companion gets redacted snapshot and is denied on desktop routes.
    let pocket_snap_resp = router
        .clone()
        .oneshot(
            req_for(Method::GET, "/api/v1/snapshot")
                .header(header::COOKIE, &pocket_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(pocket_snap_resp.status(), StatusCode::OK);
    let pocket_snap = read_json(pocket_snap_resp).await;
    assert_eq!(pocket_snap["desktopAccess"], json!(false));
    assert!(pocket_snap.get("fullSnapshot").is_none() || pocket_snap["fullSnapshot"].is_null());

    for (method, uri, body) in [
        (Method::GET, "/api/v1/fs/complete?prefix=", Body::empty()),
        (Method::GET, "/api/v1/diagnostics", Body::empty()),
        (
            Method::GET,
            &format!(
                "/api/v1/projects/{}/files/read?relPath=README.md",
                created.id
            ),
            Body::empty(),
        ),
        (
            Method::GET,
            &download_uri(
                &json!({ "kind": "file", "projectId": created.id, "path": "README.md" }),
                false,
            ),
            Body::empty(),
        ),
        (
            Method::GET,
            &download_uri(
                &json!({ "kind": "artifact", "projectId": created.id, "artifactId": "art-1" }),
                true,
            ),
            Body::empty(),
        ),
        (
            Method::POST,
            "/api/v1/inline-html-preview",
            Body::from(
                json!({
                    "projectId": created.id,
                    "html": "<h1>blocked</h1>"
                })
                .to_string(),
            ),
        ),
    ] {
        let mut req = req_for(method.clone(), uri).header(header::COOKIE, &pocket_cookie);
        if method != Method::GET {
            req = req
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &pocket_csrf)
                .header(header::CONTENT_TYPE, "application/json");
        }
        let resp = router
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "Pocket Companion must be denied on {uri}"
        );
    }

    // 2. Remote PC gets full unredacted snapshot.
    let desktop_snap_resp = router
        .clone()
        .oneshot(
            req_for(Method::GET, "/api/v1/snapshot")
                .header(header::COOKIE, &desktop_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(desktop_snap_resp.status(), StatusCode::OK);
    let desktop_snap = read_json(desktop_snap_resp).await;
    assert_eq!(desktop_snap["desktopAccess"], json!(true));
    assert!(desktop_snap["fullSnapshot"]["projects"].is_array());

    // 3. Host path autocomplete works for Remote PC.
    let complete_uri = format!(
        "/api/v1/fs/complete?prefix={}&mode=files",
        percent_encode(&format!("{}/", project_dir.display()))
    );
    let complete_resp = router
        .clone()
        .oneshot(
            req_for(Method::GET, &complete_uri)
                .header(header::COOKIE, &desktop_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(complete_resp.status(), StatusCode::OK);
    let complete_body = read_json(complete_resp).await;
    assert!(complete_body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["path"].as_str().unwrap_or("").ends_with("README.md")));

    // 4. Workspace file read succeeds inside project AND normal outside host files succeed under
    //    the sensitive-path blocklist while sensitive credential/key files are strictly rejected.
    let read_ok_uri = format!(
        "/api/v1/projects/{}/files/read?relPath=README.md",
        created.id
    );
    let read_ok = router
        .clone()
        .oneshot(
            req_for(Method::GET, &read_ok_uri)
                .header(header::COOKIE, &desktop_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(read_ok.status(), StatusCode::OK);
    let read_body = read_json(read_ok).await;
    assert!(read_body["text"]
        .as_str()
        .unwrap_or("")
        .contains("Hello Remote PC"));

    let outside_uri = format!(
        "/api/v1/projects/{}/files/read?relPath={}",
        created.id,
        percent_encode(&outside_file.display().to_string())
    );
    let read_outside = router
        .clone()
        .oneshot(
            req_for(Method::GET, &outside_uri)
                .header(header::COOKIE, &desktop_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        read_outside.status(),
        StatusCode::OK,
        "regular non-sensitive host file should be readable on Remote PC"
    );

    let sensitive_file = outside_file.parent().unwrap().join("id_ed25519");
    std::fs::write(&sensitive_file, "-----BEGIN OPENSSH PRIVATE KEY-----\n").unwrap();
    let sensitive_uri = format!(
        "/api/v1/projects/{}/files/read?relPath={}",
        created.id,
        percent_encode(&sensitive_file.display().to_string())
    );
    let read_sensitive = router
        .clone()
        .oneshot(
            req_for(Method::GET, &sensitive_uri)
                .header(header::COOKIE, &desktop_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        read_sensitive.status(),
        StatusCode::FORBIDDEN,
        "sensitive credential/key file outside workspace must be blocked"
    );

    // ACR's own data_dir (`run/local-user.token`, `vault.json`, etc.) must be strictly blocked.
    let run_dir = daemon.config().data_dir.join("run");
    std::fs::create_dir_all(&run_dir).unwrap();
    let ipc_token_file = run_dir.join("local-user.token");
    std::fs::write(&ipc_token_file, "SECRET_IPC_TOKEN").unwrap();
    let ipc_token_uri = format!(
        "/api/v1/projects/{}/files/read?relPath={}",
        created.id,
        percent_encode(&ipc_token_file.display().to_string())
    );
    let read_ipc_token = router
        .clone()
        .oneshot(
            req_for(Method::GET, &ipc_token_uri)
                .header(header::COOKIE, &desktop_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        read_ipc_token.status(),
        StatusCode::FORBIDDEN,
        "ACR data_dir/run/local-user.token must be blocked for Remote PC"
    );

    let vault_file = daemon.config().data_dir.join("vault.json");
    std::fs::write(&vault_file, "{\"companion_argon2id_hash\":\"secret\"}").unwrap();
    let vault_uri = format!(
        "/api/v1/projects/{}/files/read?relPath={}",
        created.id,
        percent_encode(&vault_file.display().to_string())
    );
    let read_vault = router
        .clone()
        .oneshot(
            req_for(Method::GET, &vault_uri)
                .header(header::COOKIE, &desktop_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        read_vault.status(),
        StatusCode::FORBIDDEN,
        "ACR data_dir/vault.json must be blocked for Remote PC"
    );

    // 4b. Downloads: whole files of any type with their name, under the same access rules as reading,
    //     and only up to the download limit.
    let get = |uri: String| {
        let request = req_for(Method::GET, &uri)
            .header(header::COOKIE, &desktop_cookie)
            .body(Body::empty())
            .unwrap();
        let router = router.clone();
        async move { router.oneshot(request).await.unwrap() }
    };
    let video: Vec<u8> = (0..700_001u32).map(|n| (n % 251) as u8).collect();
    std::fs::write(project_dir.join("片段 1.mp4"), &video).unwrap();
    let video_source =
        json!({ "kind": "file", "projectId": created.id, "seatId": null, "path": "片段 1.mp4" });
    let info = get(download_uri(&video_source, true)).await;
    assert_eq!(info.status(), StatusCode::OK);
    assert_eq!(
        read_json(info).await,
        json!({ "name": "片段 1.mp4", "byteSize": video.len(), "limitBytes": 128u64 << 20 })
    );
    let file = get(download_uri(&video_source, false)).await;
    assert_eq!(file.status(), StatusCode::OK);
    assert_eq!(
        file.headers()[header::CONTENT_LENGTH],
        video.len().to_string()
    );
    assert_eq!(
        file.headers()[header::CONTENT_DISPOSITION],
        "attachment; filename=\"__ 1.mp4\"; filename*=UTF-8''%E7%89%87%E6%AE%B5%201.mp4"
    );
    assert_eq!(file.headers()["x-acr-attachment-mime"], "video/mp4");
    assert_eq!(to_bytes(file.into_body(), usize::MAX).await.unwrap(), video);

    let artifact = daemon
        .pin_uploaded_artifact(
            &Principal::Desktop,
            &created.id,
            "report.zip",
            None,
            b"PK\x03\x04 report".to_vec(),
            None,
        )
        .await
        .unwrap();
    let artifact_source = json!({ "kind": "artifact", "projectId": created.id, "artifactId": artifact.artifact_id });
    let file = get(download_uri(&artifact_source, false)).await;
    assert_eq!(file.status(), StatusCode::OK);
    assert!(file.headers()[header::CONTENT_DISPOSITION]
        .to_str()
        .unwrap()
        .contains("filename=\"report.zip\""));
    assert_eq!(
        to_bytes(file.into_body(), usize::MAX).await.unwrap(),
        b"PK\x03\x04 report".as_slice()
    );

    for blocked in [&sensitive_file, &ipc_token_file, &vault_file] {
        for check in [true, false] {
            let source = json!({ "kind": "file", "projectId": created.id, "path": blocked });
            let refused = get(download_uri(&source, check)).await;
            assert_eq!(refused.status(), StatusCode::FORBIDDEN, "{blocked:?}");
        }
    }
    let unknown = get("/api/v1/downloads?source=README.md".into()).await;
    assert_eq!(unknown.status(), StatusCode::BAD_REQUEST);

    daemon
        .patch_settings(
            &Principal::Desktop,
            acr_core::setting_specs::PatchSettingsRequest {
                harness: None,
                set: [(
                    "limits.downloadMb".into(),
                    acr_core::setting_specs::SettingValue::int(2),
                )]
                .into(),
                reset: vec![],
            },
        )
        .await
        .unwrap();
    std::fs::File::create(project_dir.join("huge.bin"))
        .unwrap()
        .set_len((2 << 20) + 1)
        .unwrap();
    let huge = json!({ "kind": "file", "projectId": created.id, "path": "huge.bin" });
    let info = read_json(get(download_uri(&huge, true)).await).await;
    assert_eq!(info["byteSize"], json!((2u64 << 20) + 1));
    assert_eq!(info["limitBytes"], json!(2u64 << 20));
    assert_eq!(
        get(download_uri(&huge, false)).await.status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    std::fs::remove_file(project_dir.join("huge.bin")).unwrap();

    // 5. Inline HTML preview creation & confined artifact-frame serving.
    let preview_create = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/inline-html-preview")
                .header(header::COOKIE, &desktop_cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &desktop_csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "projectId": created.id,
                        "html": "<h1>Live Widget</h1>"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(preview_create.status(), StatusCode::OK);
    let preview_handle = read_json(preview_create).await;
    let preview_id = preview_handle["previewId"].as_str().unwrap();

    // The largest accepted page registers even when every byte needs a six-byte JSON escape.
    let large_create = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/inline-html-preview")
                .header(header::COOKIE, &desktop_cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &desktop_csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "projectId": created.id,
                        "html": "\u{b}".repeat(acr_core::html_artifact::MAX_INLINE_HTML_BYTES)
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(large_create.status(), StatusCode::OK);

    let frame_uri = format!("/api/v1/artifact-frame/_inline/{preview_id}?readyToken=tok_ready123");
    let frame_resp = router
        .clone()
        .oneshot(
            req_for(Method::GET, &frame_uri)
                .header(header::COOKIE, &desktop_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(frame_resp.status(), StatusCode::OK);
    let csp = frame_resp
        .headers()
        .get(header::CONTENT_SECURITY_POLICY)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        csp.contains("sandbox allow-scripts"),
        "artifact frame HTTP CSP must isolate top-level tabs in an opaque origin: {csp}"
    );
    assert!(
        csp.contains("frame-ancestors 'self'"),
        "artifact frame HTTP CSP must restrict frame-ancestors: {csp}"
    );
    let frame_html = String::from_utf8(
        to_bytes(frame_resp.into_body(), 1024 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(frame_html.contains("Live Widget"));
    assert!(
        frame_html.contains(r#"{type:"acr:artifact-ready",token:"tok_ready123"}"#),
        "the frame reports that it started: {frame_html}"
    );
    let meta_start = frame_html
        .find(r#"<meta http-equiv="Content-Security-Policy""#)
        .expect("injected meta CSP tag");
    let meta_end = frame_html[meta_start..].find('>').unwrap() + meta_start;
    let meta_tag = &frame_html[meta_start..=meta_end];
    assert!(
        !meta_tag.contains("sandbox") && !meta_tag.contains("frame-ancestors"),
        "injected <meta> CSP must omit directives ignored by browsers in meta tags: {meta_tag}"
    );

    // 6. Live dev-server preview proxy is removed so untrusted dev-server scripts never share
    //    the Companion origin.
    let removed_proxy = router
        .clone()
        .oneshot(
            req_for(Method::GET, "/api/v1/preview/any-id/")
                .header(header::COOKIE, &desktop_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(removed_proxy.status(), StatusCode::NOT_FOUND);

    // 7. Strict local-only Companion security admin, settings optimistic concurrency revision
    //    check, per-resource sync events, and server-side pairing challenge cancellation.
    let mut events_rx = daemon.subscribe_events();
    let mut settings = daemon.store().load_guild_settings().await.unwrap();
    settings.remote_approval_policy = RemoteApprovalPolicy::ReadAndStopOnly;
    let forbidden_settings = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/settings/desktop")
                .header(header::COOKIE, &desktop_cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &desktop_csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::to_string(&settings).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        forbidden_settings.status(),
        StatusCode::FORBIDDEN,
        "Remote PC must not change remoteApprovalPolicy"
    );

    let mut ok_settings = daemon.store().load_guild_settings().await.unwrap();
    let initial_rev = ok_settings.revision;
    ok_settings.reduce_motion = !ok_settings.reduce_motion;
    let allowed_settings = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/settings/desktop")
                .header(header::COOKIE, &desktop_cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &desktop_csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::to_string(&ok_settings).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(allowed_settings.status(), StatusCode::OK);
    let saved_settings = read_json(allowed_settings).await;
    assert_eq!(saved_settings["revision"], json!(initial_rev + 1));

    // Re-sending the stale revision must be rejected with 409 Conflict.
    let stale_settings = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/settings/desktop")
                .header(header::COOKIE, &desktop_cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &desktop_csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::to_string(&ok_settings).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        stale_settings.status(),
        StatusCode::CONFLICT,
        "stale settings revision must fail with 409 Conflict"
    );

    // Patching setup state emits SetupStateUpdated; settings write emitted SettingsUpdated.
    let setup_resp = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/setup-state")
                .header(header::COOKIE, &desktop_cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &desktop_csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "patch": { "lastStep": "project" },
                        "expectedDaemonEpoch": daemon.daemon_epoch()
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(setup_resp.status(), StatusCode::OK);

    let mut saw_settings_updated = false;
    let mut saw_setup_updated = false;
    while let Ok(ev) = events_rx.try_recv() {
        match ev {
            DaemonEvent::SettingsUpdated { .. } => saw_settings_updated = true,
            DaemonEvent::SetupStateUpdated { .. } => saw_setup_updated = true,
            _ => {}
        }
    }
    assert!(saw_settings_updated, "expected SettingsUpdated event");
    assert!(saw_setup_updated, "expected SetupStateUpdated event");

    // Canceling an outstanding pairing challenge invalidates its link server-side.
    let (canceled_ch, _) = daemon
        .create_companion_pairing_challenge(vec![COMPANION_DESKTOP_SCOPE.into()], Some(300))
        .unwrap();
    assert!(daemon
        .cancel_companion_pairing_challenge(&canceled_ch.challenge_id)
        .unwrap());
    let enroll_canceled = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/auth/enroll")
                .header(header::ORIGIN, TEST_ORIGIN)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "challengeId": canceled_ch.challenge_id,
                        "passphrase": passphrase,
                        "deviceLabel": "Should Fail",
                        "scopes": []
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        enroll_canceled.status(),
        StatusCode::CONFLICT,
        "canceled pairing challenge must be rejected server-side"
    );

    // Direct passphrase sign-in without a pairing challenge works and respects `rememberMe`.
    let ephemeral_resp = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/auth/enroll")
                .header(header::ORIGIN, TEST_ORIGIN)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "passphrase": passphrase,
                        "deviceLabel": "Ephemeral Browser",
                        "rememberMe": false
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ephemeral_resp.status(), StatusCode::CREATED);
    let ephemeral_set_cookie = ephemeral_resp
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(
        !ephemeral_set_cookie.contains("Max-Age="),
        "rememberMe=false must issue a session cookie without Max-Age"
    );
    let ephemeral_cookie = ephemeral_set_cookie.split(';').next().unwrap().to_string();
    // Ephemeral session works during the live page lifecycle, then refuses resume on refresh.
    let live_check = router
        .clone()
        .oneshot(
            req_for(Method::GET, "/api/v1/snapshot")
                .header(header::COOKIE, &ephemeral_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(live_check.status(), StatusCode::OK);
    let resume_after_refresh = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/auth/session")
                .header(header::ORIGIN, TEST_ORIGIN)
                .header(header::COOKIE, &ephemeral_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        resume_after_refresh.status(),
        StatusCode::UNAUTHORIZED,
        "rememberMe=false session must not resume after page refresh"
    );
    assert!(
        resume_after_refresh
            .headers()
            .get(header::SET_COOKIE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.contains("Max-Age=0")),
        "failed ephemeral resume must clear session cookie"
    );

    // Remembered direct passphrase sign-in resumes cleanly across refresh.
    let remembered_resp = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/auth/enroll")
                .header(header::ORIGIN, TEST_ORIGIN)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "passphrase": passphrase,
                        "deviceLabel": "Remembered Browser",
                        "rememberMe": true
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(remembered_resp.status(), StatusCode::CREATED);
    let remembered_set_cookie = remembered_resp
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(
        remembered_set_cookie.contains("Max-Age="),
        "rememberMe=true must include Max-Age on Set-Cookie"
    );
    let remembered_cookie = remembered_set_cookie.split(';').next().unwrap().to_string();
    let resume_remembered = router
        .clone()
        .oneshot(
            req_for(Method::POST, "/api/v1/auth/session")
                .header(header::ORIGIN, TEST_ORIGIN)
                .header(header::COOKIE, &remembered_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resume_remembered.status(), StatusCode::OK);

    let remote_desktop_principal = Principal::RemoteDevice {
        device_id: desktop_id.clone(),
        scopes: vec![COMPANION_DESKTOP_SCOPE.into()],
    };
    assert!(daemon
        .list_managed_devices(&remote_desktop_principal)
        .await
        .is_err());
    assert!(daemon
        .revoke_device(
            &remote_desktop_principal,
            &desktop_id,
            daemon.daemon_epoch()
        )
        .await
        .is_err());

    daemon.graceful_shutdown().await.unwrap();
    drop(daemon);
    let _ = std::fs::remove_dir_all(&root);
}

/// A seat's Worktree sits inside the data directory. Its files open by full path like they do by
/// relative path, and nothing else in the data directory does.
#[tokio::test]
async fn remote_pc_reads_a_seats_own_worktree_by_full_path_only() {
    let root = unique_temp_dir("own-worktree");
    let project_dir = root.join("repo");
    std::fs::create_dir_all(&project_dir).unwrap();

    let mut cfg = DaemonConfig::for_testing();
    cfg.data_dir = root.join("data");
    cfg.worktrees_dir = cfg.data_dir.join("worktrees");
    cfg.blobs_dir = cfg.data_dir.join("blobs");
    cfg.seed_starter_campus = true;
    cfg.companion.transport_mode = CompanionTransportMode::LanHttp;
    cfg.companion.allowed_origin = Some(TEST_ORIGIN.to_owned());
    cfg.companion.bind_address = Some("127.0.0.1:41732".to_owned());
    let daemon = DaemonHandle::bootstrap(cfg).await.unwrap();
    let passphrase = "own-worktree-passphrase-1";
    daemon.set_companion_passphrase(passphrase).unwrap();

    let created = daemon
        .create_project_pod(CreateProjectPodRequest {
            client_request_id: Uuid::new_v4().to_string(),
            expected_daemon_epoch: daemon.daemon_epoch(),
            draft: ProjectPodDraft {
                name: "Own Worktree Pod".into(),
                repo_path: project_dir.display().to_string(),
                accent_color: "#7c5cff".into(),
                shape_glyph: "diamond".into(),
                collaboration_mode: None,
            },
        })
        .await
        .unwrap();
    let inspection = daemon
        .inspect_project_trust(&Principal::Desktop, &created.id)
        .await
        .unwrap();
    daemon
        .set_project_trust(
            &Principal::Desktop,
            &created.id,
            Some(&inspection.settings_hash),
            true,
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();

    let mut seats = Vec::new();
    for name in ["First", "Second"] {
        let seat = daemon
            .create_seat(
                &Principal::Desktop,
                acr_core::management::CreateSeatRequest {
                    client_request_id: Uuid::new_v4().to_string(),
                    expected_daemon_epoch: daemon.daemon_epoch(),
                    draft: acr_core::management::SeatDraft {
                        project_id: created.id.clone(),
                        display_name: name.into(),
                        source: acr_core::management::SeatSource::Custom {
                            settings: acr_core::management::SeatSettingsDraft {
                                harness: acr_core::domain::HarnessKind::Codex,
                                family: "gpt".into(),
                                model_id: "gpt-5.3-codex".into(),
                                effort: None,
                                approval_mode: Some(acr_core::domain::ApprovalMode::Manual),
                                autonomy_mode: Some(acr_core::domain::AutonomyMode::WorkFocused),
                            },
                        },
                        seat_role: acr_core::domain::SeatRole::Worker,
                        seat_object_id: None,
                    },
                },
            )
            .await
            .unwrap();
        let worktree = daemon
            .config()
            .worktrees_dir
            .join(&created.id)
            .join(&seat.seat_id);
        std::fs::create_dir_all(worktree.join("docs")).unwrap();
        let page = worktree.join("docs").join("demo.html");
        std::fs::write(&page, format!("<h1>{name}</h1>")).unwrap();
        sqlx::query(
            "INSERT INTO worktree_bindings (seat_id, repo_common_dir, worktree_path, branch_ref, base_oid, state, writer_lease_epoch, process_tree_verified_dead)
             VALUES (?, ?, ?, 'HEAD', 'HEAD', 'active', 0, 1)",
        )
        .bind(&seat.seat_id)
        .bind(project_dir.display().to_string())
        .bind(worktree.display().to_string())
        .execute(daemon.store().pool())
        .await
        .unwrap();
        seats.push((seat.seat_id, page));
    }

    let router = build_companion_router(
        daemon.clone(),
        daemon.companion_auth().clone(),
        daemon.ws_registry().clone(),
    )
    .unwrap();
    let (_id, cookie, _csrf) = enroll_device(
        &daemon,
        &router,
        "Remote Desktop",
        vec![COMPANION_DESKTOP_SCOPE.into()],
        passphrase,
    )
    .await;
    let read = |path: String, seat: Option<String>| {
        let seat = seat.map_or_else(String::new, |id| format!("&seatId={}", percent_encode(&id)));
        let uri = format!(
            "/api/v1/projects/{}/files/read?relPath={}{seat}",
            created.id,
            percent_encode(&path)
        );
        let request = req_for(Method::GET, &uri)
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap();
        let router = router.clone();
        async move { router.oneshot(request).await.unwrap() }
    };

    let (first, first_page) = seats[0].clone();
    let (_, second_page) = seats[1].clone();
    let own = read(first_page.display().to_string(), Some(first.clone())).await;
    assert_eq!(own.status(), StatusCode::OK);
    let own = read_json(own).await;
    assert_eq!(own["text"], json!("<h1>First</h1>"));
    assert_eq!(own["relPath"], json!("docs/demo.html"));

    let data_dir = daemon.config().data_dir.clone();
    let blob = data_dir.join("blobs").join("sample.txt");
    let vault = data_dir.join("vault.json");
    let token = data_dir.join("run").join("local-user.token");
    for file in [&blob, &vault, &token] {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "SECRET").unwrap();
    }
    let climbing = first_page
        .parent()
        .unwrap()
        .join("../../../../vault.json")
        .display()
        .to_string();
    for (what, path, seat) in [
        ("another seat's worktree", second_page.display().to_string(), Some(first.clone())),
        ("a worktree without its seat", first_page.display().to_string(), None),
        ("the vault", vault.display().to_string(), Some(first.clone())),
        ("the vault through the worktree", climbing, Some(first.clone())),
        ("the local token", token.display().to_string(), Some(first.clone())),
        ("a stored blob", blob.display().to_string(), Some(first.clone())),
    ] {
        let status = read(path, seat).await.status();
        assert_eq!(status, StatusCode::FORBIDDEN, "{what} must stay blocked");
    }

    daemon.graceful_shutdown().await.unwrap();
    drop(daemon);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn persisted_session_survives_daemon_restart_and_revocation_purges_it() {
    let root = unique_temp_dir("restart-persist");
    let passphrase = "restart-survival-passphrase-1";

    let make_config = || {
        let mut cfg = DaemonConfig::for_data_dir(root.clone());
        cfg.secret_vault = SecretVaultKind::File;
        cfg.seed_starter_campus = false;
        cfg.companion.transport_mode = CompanionTransportMode::LanHttp;
        cfg.companion.allowed_origin = Some(TEST_ORIGIN.to_owned());
        cfg.companion.bind_address = Some("127.0.0.1:41732".to_owned());
        cfg
    };

    // Boot #1: set passphrase, pair a Remote PC device, verify cookie works.
    let daemon1 = DaemonHandle::bootstrap(make_config()).await.unwrap();
    daemon1.set_companion_passphrase(passphrase).unwrap();
    let router1 = build_companion_router(
        daemon1.clone(),
        daemon1.companion_auth().clone(),
        daemon1.ws_registry().clone(),
    )
    .unwrap();
    let (device_id, cookie, _csrf) = enroll_device(
        &daemon1,
        &router1,
        "Persistent Remote PC",
        vec![COMPANION_DESKTOP_SCOPE.into()],
        passphrase,
    )
    .await;

    let resp1 = router1
        .clone()
        .oneshot(
            req_for(Method::GET, "/api/v1/snapshot")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp1.status(), StatusCode::OK);
    daemon1.graceful_shutdown().await.unwrap();
    drop(router1);
    drop(daemon1);

    // Boot #2: fresh DaemonHandle on the same SQLite DB + FileSecretVault.
    let daemon2 = DaemonHandle::bootstrap(make_config()).await.unwrap();
    let router2 = build_companion_router(
        daemon2.clone(),
        daemon2.companion_auth().clone(),
        daemon2.ws_registry().clone(),
    )
    .unwrap();

    let resp2 = router2
        .clone()
        .oneshot(
            req_for(Method::GET, "/api/v1/snapshot")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        resp2.status(),
        StatusCode::OK,
        "persisted session cookie must remain valid after host daemon restart"
    );
    let snap2 = read_json(resp2).await;
    assert_eq!(snap2["desktopAccess"], json!(true));

    // Revoking the device locally immediately invalidates the persisted session.
    daemon2.revoke_companion_device(&device_id).await.unwrap();
    let resp_revoked = router2
        .clone()
        .oneshot(
            req_for(Method::GET, "/api/v1/snapshot")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        resp_revoked.status(),
        StatusCode::UNAUTHORIZED,
        "revoked device session must fail closed immediately"
    );

    daemon2.graceful_shutdown().await.unwrap();
    drop(router2);
    drop(daemon2);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn local_user_ipc_companion_admin_flow_works_for_headless_cli() {
    let root = unique_temp_dir("headless-ipc");
    let mut cfg = DaemonConfig::for_data_dir(root.clone());
    cfg.secret_vault = SecretVaultKind::File;
    cfg.seed_starter_campus = false;
    cfg.companion.transport_mode = CompanionTransportMode::LanHttp;
    cfg.companion.allowed_origin = Some(TEST_ORIGIN.to_owned());
    cfg.companion.bind_address = Some("127.0.0.1:41732".to_owned());

    let daemon = DaemonHandle::bootstrap(cfg.clone()).await.unwrap();
    let ipc_task = daemon.start_local_ipc_server().unwrap();
    daemon.track_background_task(ipc_task).await;

    let token = std::fs::read_to_string(root.join("run").join("local-user.token"))
        .unwrap()
        .trim()
        .to_owned();
    let expected_pid: u32 = std::fs::read_to_string(root.join("run").join("daemon.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();

    let send_ipc = |command: &str, args: Map<String, Value>| {
        let endpoint = cfg.ipc_endpoint.clone();
        let token = token.clone();
        let cmd = command.to_owned();
        async move {
            let (mut client, _peer) =
                connect_local_user_client_verified(&endpoint, &token, expected_pid)
                    .await
                    .unwrap();
            let req_id = Uuid::new_v4().to_string();
            let msg = LocalUserMessage::CliQuery {
                request_id: req_id.clone(),
                command: cmd,
                args,
            };
            client
                .write_json_timeout(&msg, std::time::Duration::from_secs(5))
                .await
                .unwrap();
            let line = client
                .read_line_timeout(std::time::Duration::from_secs(5))
                .await
                .unwrap();
            let reply: LocalUserMessage = serde_json::from_str(&line).unwrap();
            match reply {
                LocalUserMessage::CliResponse {
                    request_id,
                    ok: true,
                    payload,
                } if request_id == req_id => payload,
                other => panic!("unexpected IPC reply: {other:?}"),
            }
        }
    };

    let status0 = send_ipc("companion.status", Map::new()).await;
    assert_eq!(status0["enabled"], json!(true));
    assert_eq!(status0["passphraseConfigured"], json!(false));

    let mut pass_args = Map::new();
    pass_args.insert(
        "passphrase".into(),
        Value::String("headless-cli-passphrase-1".into()),
    );
    let set_resp = send_ipc("companion.set_passphrase", pass_args).await;
    assert_eq!(set_resp["configured"], json!(true));

    let mut pair_args = Map::new();
    pair_args.insert("scopes".into(), json!([COMPANION_DESKTOP_SCOPE]));
    pair_args.insert("ttlSecs".into(), json!(180));
    let pair_resp = send_ipc("companion.pair", pair_args).await;
    assert!(
        !pair_resp["challengeId"].as_str().unwrap_or("").is_empty(),
        "companion.pair must return a non-empty challengeId"
    );
    assert!(
        pair_resp.get("code").is_none(),
        "6-digit pairing code has been removed"
    );
    assert!(pair_resp["pairingUrl"]
        .as_str()
        .unwrap()
        .starts_with(&format!("{TEST_ORIGIN}/pair?challenge=")));
    assert_eq!(pair_resp["scopes"], json!([COMPANION_DESKTOP_SCOPE]));

    let devices_resp = send_ipc("companion.devices", Map::new()).await;
    assert!(devices_resp["devices"].is_array());

    daemon.graceful_shutdown().await.unwrap();
    drop(daemon);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn remote_pc_can_raise_seat_and_project_approval_modes_while_pocket_cannot() {
    let root = unique_temp_dir("approval-parity");
    let project_dir = root.join("repo");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::write(project_dir.join("README.md"), "# Approval parity\n").unwrap();

    let mut cfg = DaemonConfig::for_testing();
    cfg.data_dir = root.join("data");
    cfg.worktrees_dir = root.join("worktrees");
    cfg.blobs_dir = root.join("blobs");
    cfg.seed_starter_campus = true;
    cfg.companion.transport_mode = CompanionTransportMode::LanHttp;
    cfg.companion.allowed_origin = Some(TEST_ORIGIN.to_owned());
    cfg.companion.bind_address = Some("127.0.0.1:41732".to_owned());

    let daemon = DaemonHandle::bootstrap(cfg).await.unwrap();
    let passphrase = "approval-parity-passphrase-1";
    daemon.set_companion_passphrase(passphrase).unwrap();

    // Create a trusted project with an active seat starting in `manual`.
    let created = daemon
        .create_project_pod(CreateProjectPodRequest {
            client_request_id: Uuid::new_v4().to_string(),
            expected_daemon_epoch: daemon.daemon_epoch(),
            draft: ProjectPodDraft {
                name: "Approval Parity Pod".into(),
                repo_path: project_dir.display().to_string(),
                accent_color: "#7c5cff".into(),
                shape_glyph: "diamond".into(),
                collaboration_mode: None,
            },
        })
        .await
        .unwrap();
    let inspection = daemon
        .inspect_project_trust(&Principal::Desktop, &created.id)
        .await
        .unwrap();
    daemon
        .set_project_trust(
            &Principal::Desktop,
            &created.id,
            Some(&inspection.settings_hash),
            true,
            daemon.daemon_epoch(),
        )
        .await
        .unwrap();
    let seat = daemon
        .create_seat(
            &Principal::Desktop,
            acr_core::management::CreateSeatRequest {
                client_request_id: Uuid::new_v4().to_string(),
                expected_daemon_epoch: daemon.daemon_epoch(),
                draft: acr_core::management::SeatDraft {
                    project_id: created.id.clone(),
                    display_name: "Parity Tester".into(),
                    source: acr_core::management::SeatSource::Custom {
                        settings: acr_core::management::SeatSettingsDraft {
                            harness: acr_core::domain::HarnessKind::Codex,
                            family: "gpt".into(),
                            model_id: "gpt-5.3-codex".into(),
                            effort: None,
                            approval_mode: Some(acr_core::domain::ApprovalMode::Manual),
                            autonomy_mode: Some(acr_core::domain::AutonomyMode::WorkFocused),
                        },
                    },
                    seat_role: acr_core::domain::SeatRole::Worker,
                    seat_object_id: None,
                },
            },
        )
        .await
        .unwrap();

    let router = build_companion_router(
        daemon.clone(),
        daemon.companion_auth().clone(),
        daemon.ws_registry().clone(),
    )
    .unwrap();

    let (_pocket_id, pocket_cookie, pocket_csrf) = enroll_device(
        &daemon,
        &router,
        "Pocket Phone",
        vec!["companion:read".into(), "companion:write".into()],
        passphrase,
    )
    .await;
    let (_desktop_id, desktop_cookie, desktop_csrf) = enroll_device(
        &daemon,
        &router,
        "Remote Desktop",
        vec![COMPANION_DESKTOP_SCOPE.into()],
        passphrase,
    )
    .await;

    // 0. Snapshot exposes keepAwakeAvailable matching host OS for Remote PC only.
    let desktop_snap = read_json(
        router
            .clone()
            .oneshot(
                req_for(Method::GET, "/api/v1/snapshot")
                    .header(header::COOKIE, &desktop_cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(desktop_snap["desktopAccess"], json!(true));
    assert_eq!(desktop_snap["keepAwakeAvailable"], json!(cfg!(windows)));

    let pocket_snap = read_json(
        router
            .clone()
            .oneshot(
                req_for(Method::GET, "/api/v1/snapshot")
                    .header(header::COOKIE, &pocket_cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(pocket_snap["desktopAccess"], json!(false));
    assert_eq!(pocket_snap["keepAwakeAvailable"], json!(false));

    // 1. Pocket Companion is denied raising seat or project approval mode.
    let pocket_seat_raise = router
        .clone()
        .oneshot(
            req_for(
                Method::POST,
                &format!("/api/v1/seats/{}/approval-mode", seat.seat_id),
            )
            .header(header::COOKIE, &pocket_cookie)
            .header(header::ORIGIN, TEST_ORIGIN)
            .header("x-acr-csrf", &pocket_csrf)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "clientRequestId": Uuid::new_v4().to_string(),
                    "approvalMode": "auto_workspace"
                })
                .to_string(),
            ))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        pocket_seat_raise.status(),
        StatusCode::FORBIDDEN,
        "Pocket Companion must not raise seat approval mode"
    );

    let pocket_proj_raise = router
        .clone()
        .oneshot(
            req_for(
                Method::POST,
                &format!("/api/v1/projects/{}/approval-mode", created.id),
            )
            .header(header::COOKIE, &pocket_cookie)
            .header(header::ORIGIN, TEST_ORIGIN)
            .header("x-acr-csrf", &pocket_csrf)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "mode": "auto_workspace",
                    "expectedDaemonEpoch": daemon.daemon_epoch()
                })
                .to_string(),
            ))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        pocket_proj_raise.status(),
        StatusCode::FORBIDDEN,
        "Pocket Companion must not raise project approval mode"
    );

    // 2. Remote PC (`companion:desktop`) can raise seat approval mode all the way to full_control.
    for target in ["auto_workspace", "full_control", "manual"] {
        let resp = router
            .clone()
            .oneshot(
                req_for(
                    Method::POST,
                    &format!("/api/v1/seats/{}/approval-mode", seat.seat_id),
                )
                .header(header::COOKIE, &desktop_cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &desktop_csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "clientRequestId": Uuid::new_v4().to_string(),
                        "approvalMode": target
                    })
                    .to_string(),
                ))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::OK,
            "Remote PC must be allowed to set seat approval mode to {target}"
        );
    }

    // 3. Remote PC (`companion:desktop`) can raise project approval mode all the way to full_control
    //    and every active trusted seat follows without `remote_raise` skips.
    for target in ["auto_workspace", "full_control"] {
        let resp = router
            .clone()
            .oneshot(
                req_for(
                    Method::POST,
                    &format!("/api/v1/projects/{}/approval-mode", created.id),
                )
                .header(header::COOKIE, &desktop_cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &desktop_csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "mode": target,
                        "expectedDaemonEpoch": daemon.daemon_epoch()
                    })
                    .to_string(),
                ))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::OK,
            "Remote PC must be allowed to raise project approval mode to {target}"
        );
        let outcome = read_json(resp).await;
        assert_eq!(outcome["pod"]["defaultApprovalMode"], json!(target));
        assert_eq!(outcome["seats"][0]["approvalMode"], json!(target));
        assert_eq!(outcome["seats"][0]["skipped"], json!(null));
    }

    // 4. Pocket Companion may still tighten/lower the seat back to manual.
    let pocket_lower = router
        .clone()
        .oneshot(
            req_for(
                Method::POST,
                &format!("/api/v1/seats/{}/approval-mode", seat.seat_id),
            )
            .header(header::COOKIE, &pocket_cookie)
            .header(header::ORIGIN, TEST_ORIGIN)
            .header("x-acr-csrf", &pocket_csrf)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "clientRequestId": Uuid::new_v4().to_string(),
                    "approvalMode": "manual"
                })
                .to_string(),
            ))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        pocket_lower.status(),
        StatusCode::OK,
        "Pocket Companion may still lower seat approval mode"
    );

    daemon.graceful_shutdown().await.unwrap();
    drop(daemon);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn remote_pc_custom_persona_cas_and_tombstone_delete_query_round_trip() {
    let root = unique_temp_dir("custom-persona-cas");
    let mut cfg = DaemonConfig::for_testing();
    cfg.data_dir = root.join("data");
    cfg.worktrees_dir = root.join("worktrees");
    cfg.blobs_dir = root.join("blobs");
    cfg.seed_starter_campus = false;
    cfg.companion.transport_mode = CompanionTransportMode::LanHttp;
    cfg.companion.allowed_origin = Some(TEST_ORIGIN.to_owned());
    cfg.companion.bind_address = Some("127.0.0.1:41732".to_owned());

    let daemon = DaemonHandle::bootstrap(cfg).await.unwrap();
    let passphrase = "remote-pc-cas-passphrase-1";
    daemon.set_companion_passphrase(passphrase).unwrap();
    let router = build_companion_router(
        daemon.clone(),
        daemon.companion_auth().clone(),
        daemon.ws_registry().clone(),
    )
    .unwrap();
    let (_dev_id, cookie, csrf) = enroll_device(
        &daemon,
        &router,
        "Remote PC CAS",
        vec![COMPANION_DESKTOP_SCOPE.into()],
        passphrase,
    )
    .await;
    let epoch = daemon.daemon_epoch();

    let make_persona = |voice: &str| {
        json!({
            "schemaVersion": 1,
            "id": "custom.remote-cas-1",
            "family": "gemini",
            "builtIn": false,
            "name": { "en": "Remote Scout", "zh": "远程斥候" },
            "archetype": { "en": "Scout", "zh": "斥候" },
            "selfName": { "en": "I", "zh": "本喵" },
            "userTitle": { "en": "Captain", "zh": "队长" },
            "voice": { "en": voice, "zh": voice },
            "accent": "#8b5cf6",
            "lines": {
                "greet": { "en": "", "zh": "" },
                "start": { "en": "", "zh": "" },
                "approval": { "en": "", "zh": "" },
                "done": { "en": "", "zh": "" },
                "error": { "en": "", "zh": "" },
                "sleep": { "en": "", "zh": "" },
                "idle": { "en": "", "zh": "" }
            }
        })
    };

    // 1. Create with expectedRevision=0 succeeds at revision 1.
    let create_resp = router
        .clone()
        .oneshot(
            req_for(Method::PUT, "/api/v1/custom-personas")
                .header(header::COOKIE, &cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "persona": make_persona("v1"),
                        "expectedDaemonEpoch": epoch,
                        "expectedRevision": 0
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(create_resp.status(), StatusCode::OK);
    let created = read_json(create_resp).await;
    assert_eq!(created["revision"], json!(1));

    // 2. Update with expectedRevision=1 succeeds at revision 2.
    let update_resp = router
        .clone()
        .oneshot(
            req_for(Method::PUT, "/api/v1/custom-personas")
                .header(header::COOKIE, &cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "persona": make_persona("v2"),
                        "expectedDaemonEpoch": epoch,
                        "expectedRevision": 1
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(update_resp.status(), StatusCode::OK);
    let updated = read_json(update_resp).await;
    assert_eq!(updated["revision"], json!(2));

    // 3. Stale update with expectedRevision=1 returns 409 REVISION_CONFLICT.
    let stale_put = router
        .clone()
        .oneshot(
            req_for(Method::PUT, "/api/v1/custom-personas")
                .header(header::COOKIE, &cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "persona": make_persona("stale-v1"),
                        "expectedDaemonEpoch": epoch,
                        "expectedRevision": 1
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stale_put.status(), StatusCode::CONFLICT);
    assert_eq!(read_json(stale_put).await["code"], json!("REVISION_CONFLICT"));

    // 4. Stale DELETE query with expectedRevision=1 returns 409 REVISION_CONFLICT.
    let stale_del = router
        .clone()
        .oneshot(
            req_for(
                Method::DELETE,
                &format!(
                    "/api/v1/custom-personas/custom.remote-cas-1?expectedDaemonEpoch={epoch}&expectedRevision=1"
                ),
            )
            .header(header::COOKIE, &cookie)
            .header(header::ORIGIN, TEST_ORIGIN)
            .header("x-acr-csrf", &csrf)
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stale_del.status(), StatusCode::CONFLICT);
    assert_eq!(read_json(stale_del).await["code"], json!("REVISION_CONFLICT"));

    // 5. Matching DELETE query with expectedRevision=2 tombstones the persona.
    let ok_del = router
        .clone()
        .oneshot(
            req_for(
                Method::DELETE,
                &format!(
                    "/api/v1/custom-personas/custom.remote-cas-1?expectedDaemonEpoch={epoch}&expectedRevision=2"
                ),
            )
            .header(header::COOKIE, &cookie)
            .header(header::ORIGIN, TEST_ORIGIN)
            .header("x-acr-csrf", &csrf)
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok_del.status(), StatusCode::OK);
    assert_eq!(read_json(ok_del).await["deleted"], json!(true));

    // 6. Late PUT after deletion must fail with 409 REVISION_CONFLICT and never resurrect it.
    let late_put = router
        .clone()
        .oneshot(
            req_for(Method::PUT, "/api/v1/custom-personas")
                .header(header::COOKIE, &cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "persona": make_persona("resurrect-attempt"),
                        "expectedDaemonEpoch": epoch,
                        "expectedRevision": 2
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(late_put.status(), StatusCode::CONFLICT);
    assert_eq!(read_json(late_put).await["code"], json!("REVISION_CONFLICT"));

    let list_resp = router
        .clone()
        .oneshot(
            req_for(Method::GET, "/api/v1/custom-personas")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(list_resp.status(), StatusCode::OK);
    assert_eq!(read_json(list_resp).await, json!([]));

    // 7. Empty-DB DELETE ahead of an in-flight create records a tombstone and blocks late PUT(0).
    let pre_del = router
        .clone()
        .oneshot(
            req_for(
                Method::DELETE,
                &format!(
                    "/api/v1/custom-personas/custom.remote-inflight?expectedDaemonEpoch={epoch}&expectedRevision=0"
                ),
            )
            .header(header::COOKIE, &cookie)
            .header(header::ORIGIN, TEST_ORIGIN)
            .header("x-acr-csrf", &csrf)
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(pre_del.status(), StatusCode::OK);
    assert_eq!(read_json(pre_del).await["deleted"], json!(false));

    let mut late_create_body = make_persona("late-create");
    late_create_body["id"] = json!("custom.remote-inflight");
    let late_create = router
        .clone()
        .oneshot(
            req_for(Method::PUT, "/api/v1/custom-personas")
                .header(header::COOKIE, &cookie)
                .header(header::ORIGIN, TEST_ORIGIN)
                .header("x-acr-csrf", &csrf)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "persona": late_create_body,
                        "expectedDaemonEpoch": epoch,
                        "expectedRevision": 0
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(late_create.status(), StatusCode::CONFLICT);
    assert_eq!(read_json(late_create).await["code"], json!("REVISION_CONFLICT"));

    daemon.graceful_shutdown().await.unwrap();
    drop(daemon);
    let _ = std::fs::remove_dir_all(&root);
}
