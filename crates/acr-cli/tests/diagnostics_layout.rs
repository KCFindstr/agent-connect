use std::path::Path;
use std::process::{Command, Output};

use acr_core::settings::CampusLayoutExport;
use acr_core::sqlite::SqliteStore;
use serde_json::Value;
use uuid::Uuid;

fn command(dir: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_acr"));
    command.current_dir(dir);
    command
}

fn assert_success(output: Output) -> Vec<u8> {
    assert!(
        output.status.success(),
        "acr failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

#[tokio::test]
async fn doctor_reports_wal_health_under_writer_lock_and_only_scans_path() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let writer = SqliteStore::open(&db, false).await.unwrap();
    writer.seed_starter_campus_if_empty().await.unwrap();
    #[cfg(windows)]
    let tool = {
        let tool = dir.join("git.CMD");
        std::fs::write(&tool, "@echo tool was run > executed-tool\r\n").unwrap();
        tool
    };
    #[cfg(unix)]
    let tool = {
        use std::os::unix::fs::PermissionsExt;
        let tool = dir.join("git");
        std::fs::write(&tool, "#!/bin/sh\necho tool was run > executed-tool\n").unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        tool
    };
    let stdout = assert_success(
        command(&dir)
            .env("PATH", &dir)
            .env("PATHEXT", ".EXE;.CMD;.BAT")
            .args(["doctor", "--json", "--data-dir"])
            .arg(&dir)
            .output()
            .unwrap(),
    );
    let report: Value = serde_json::from_slice(&stdout).unwrap();
    assert_eq!(report["dataDirReadable"], true);
    assert_eq!(report["dataDirWritable"], true);
    assert_eq!(report["databaseReadable"], true);
    assert_eq!(
        report["database"]["schemaVersion"],
        acr_core::store::SCHEMA_VERSION
    );
    assert_eq!(report["database"]["daemonEpoch"], writer.daemon_epoch());
    assert_eq!(report["database"]["journalMode"], "wal");
    assert_eq!(report["database"]["quickCheck"], serde_json::json!(["ok"]));
    assert_eq!(report["database"]["counts"]["projects"], 1);
    assert_eq!(report["database"]["counts"]["seats"], 3);
    assert_eq!(report["database"]["counts"]["town_tiles"], 100);
    assert_eq!(report["database"]["counts"]["activity_log"], 0);
    assert_eq!(report["tools"]["git"], tool.to_string_lossy().as_ref());
    assert!(!dir.join("executed-tool").exists());
    writer.close().await;
    drop(writer);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn layout_cli_exports_with_writer_lock_and_imports_offline() {
    let dir = std::env::temp_dir().join(format!("acr-layout-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let file = dir.join("layout.json");
    let writer = SqliteStore::open(&db, false).await.unwrap();
    writer.seed_starter_campus_if_empty().await.unwrap();
    assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&db)
            .arg("--out")
            .arg(&file)
            .output()
            .unwrap(),
    );
    let prior: CampusLayoutExport =
        serde_json::from_reader(std::fs::File::open(&file).unwrap()).unwrap();
    prior.validate().unwrap();
    assert_eq!(prior.tiles.len(), 100);
    assert!(!prior.decor.is_empty());
    let mut changed = prior.clone();
    changed.tiles[0].tile_kind = "tile_accent".into();
    std::fs::write(&file, serde_json::to_vec(&changed).unwrap()).unwrap();
    writer.close().await;
    drop(writer);

    let stdout = assert_success(
        command(&dir)
            .args(["layout", "import"])
            .arg(&file)
            .arg("--db")
            .arg(&db)
            .output()
            .unwrap(),
    );
    assert!(String::from_utf8_lossy(&stdout).contains("Undo ID undo-"));
    let exported = assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&db)
            .output()
            .unwrap(),
    );
    let actual: CampusLayoutExport = serde_json::from_slice(&exported).unwrap();
    assert_eq!(actual.tiles, changed.tiles);
    assert_eq!(actual.decor, changed.decor);

    let writer = SqliteStore::open(&db, false).await.unwrap();
    writer.undo_last_build_edit().await.unwrap().unwrap();
    assert_eq!(writer.list_tiles().await.unwrap(), prior.tiles);
    writer.close().await;
    drop(writer);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn layout_export_rejects_hardlink_alias_and_sqlite_sidecars() {
    let dir = std::env::temp_dir().join(format!("acr-export-clobber-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let writer = SqliteStore::open(&db, false).await.unwrap();
    writer.seed_starter_campus_if_empty().await.unwrap();

    let db_hardlink = dir.join("db-hardlink.json");
    std::fs::hard_link(&db, &db_hardlink).unwrap();

    let wal = dir.join("guild.sqlite-wal");
    let shm = dir.join("guild.sqlite-shm");
    let journal = dir.join("guild.sqlite-journal");
    assert!(
        wal.exists(),
        "WAL sidecar should exist while writer is open"
    );
    let wal_hardlink = dir.join("wal-hardlink.json");
    std::fs::hard_link(&wal, &wal_hardlink).unwrap();

    for target in [&db, &db_hardlink, &wal, &shm, &journal, &wal_hardlink] {
        let out = command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&db)
            .arg("--out")
            .arg(target)
            .output()
            .unwrap();
        assert!(
            !out.status.success(),
            "layout export MUST reject protected destination `{}`",
            target.display()
        );
    }

    let header = &std::fs::read(&db).unwrap()[..16];
    assert_eq!(
        header, b"SQLite format 3\0",
        "SQLite database bytes must remain untouched"
    );
    let diag = SqliteStore::inspect_database(&db).await.unwrap();
    assert_eq!(diag.quick_check, vec!["ok".to_string()]);

    // Close writer so `-wal`/`-shm`/`-journal` may be absent, then assert Windows trailing
    // dot/space aliases targeting absent sidecars are STILL rejected (P0-1).
    writer.close().await;
    drop(writer);
    #[cfg(windows)]
    {
        for alias in [
            dir.join("guild.sqlite-wal."),
            dir.join("guild.sqlite-wal "),
            dir.join("guild.sqlite-shm."),
            dir.join("guild.sqlite-journal "),
            dir.join("guild.lock."),
        ] {
            let out = command(&dir)
                .args(["layout", "export", "--db"])
                .arg(&db)
                .arg("--out")
                .arg(&alias)
                .output()
                .unwrap();
            assert!(
                !out.status.success(),
                "layout export MUST reject Windows dot/space sidecar alias `{}`",
                alias.display()
            );
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn layout_cli_4096_tile_roundtrip_succeeds_under_1mib_cap() {
    let dir = std::env::temp_dir().join(format!("acr-layout-4096-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let export_file = dir.join("full-4096.json");

    let store = SqliteStore::open(&db, false).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    let mut full = store.export_campus_layout().await.unwrap();
    full.tiles = (0..64)
        .flat_map(|gx| {
            (0..64).map(move |gz| acr_core::domain::TownTile {
                gx,
                gz,
                tile_kind: "tile_wood".into(),
                variant: None,
            })
        })
        .collect();
    assert_eq!(full.tiles.len(), acr_core::settings::MAX_LAYOUT_TILES);
    store.import_campus_layout(&full).await.unwrap();
    store.close().await;
    drop(store);

    // Export 4,096 pretty-printed tiles (~400 KB) and immediately re-import via CLI.
    assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&db)
            .arg("--out")
            .arg(&export_file)
            .output()
            .unwrap(),
    );
    let exported_bytes = std::fs::metadata(&export_file).unwrap().len() as usize;
    assert!(
        exported_bytes > 256 * 1024
            && exported_bytes <= acr_core::settings::MAX_LAYOUT_IMPORT_BYTES,
        "4096-tile pretty JSON ({exported_bytes} bytes) must fit inside 1 MiB cap"
    );
    assert_success(
        command(&dir)
            .args(["layout", "import"])
            .arg(&export_file)
            .arg("--db")
            .arg(&db)
            .output()
            .unwrap(),
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn layout_import_rejects_oversized_and_directory_inputs_before_parsing() {
    let dir = std::env::temp_dir().join(format!("acr-import-cap-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    let writer = SqliteStore::open(&db, false).await.unwrap();
    writer.seed_starter_campus_if_empty().await.unwrap();
    writer.close().await;
    drop(writer);

    let big_file = dir.join("oversized.json");
    let big_blob = "a".repeat(acr_core::settings::MAX_LAYOUT_IMPORT_BYTES + 1024);
    std::fs::write(&big_file, format!(r#"{{"padding":"{big_blob}"}}"#)).unwrap();

    let out_big = command(&dir)
        .args(["layout", "import"])
        .arg(&big_file)
        .arg("--db")
        .arg(&db)
        .output()
        .unwrap();
    assert!(
        !out_big.status.success(),
        "oversized layout import (>256 KiB) must be rejected"
    );

    let out_dir = command(&dir)
        .args(["layout", "import"])
        .arg(&dir)
        .arg("--db")
        .arg(&db)
        .output()
        .unwrap();
    assert!(
        !out_dir.status.success(),
        "directory input to layout import must be rejected"
    );

    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn offline_layout_import_preserves_daemon_epoch_pending_approvals_and_inflight_ops() {
    use acr_core::commands::PromptInputEnvelope;
    use acr_core::domain::{DispatchTarget, HarnessKind, TrustProfile};
    use acr_core::ids::NativeRequestId;
    use acr_core::policy::{OperationAdmissionRequest, Principal};
    use acr_core::runtime::{
        ApprovalChoice, ApprovalDecisionState, ApprovalDeliveryState, ApprovalRecord,
        ApprovalRiskClass, ApprovalState, OperationState, PendingRequestPayload,
        VendorResolutionState,
    };

    let dir = std::env::temp_dir().join(format!("acr-import-maint-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");

    let (epoch_before, initial_layout, op_id) = {
        let store = SqliteStore::open(&db, false).await.unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let epoch = store.daemon_epoch();
        store
            .record_harness_session(
                &"conn-maint-1".to_owned(),
                &"seat-claude-lead".to_owned(),
                HarnessKind::ClaudeCode,
                "2.1.330",
                "h-maint-1",
                Some("sess-maint-1"),
                "C:\\repo",
                TrustProfile::Untrusted,
                None,
                1,
            )
            .await
            .unwrap();
        let layout = store.export_campus_layout().await.unwrap();
        let created_at = layout.exported_at;
        let expires_at = serde_json::from_value(serde_json::json!("2099-01-01T00:00:00Z")).unwrap();
        store
            .record_pending_approval(&ApprovalRecord {
                approval_id: "app-maint-1".into(),
                connection_id: "conn-maint-1".into(),
                seat_id: "seat-claude-lead".into(),
                child_id: None,
                daemon_epoch: epoch,
                conn_gen: 1,
                native_request_id: "42".into(),
                native_request_key: NativeRequestId::Int { value: 42 },
                thread_id: None,
                turn_id: None,
                item_id: None,
                title: "Run cargo check".into(),
                canonical_payload: "cargo check".into(),
                payload_byte_len: 11,
                canonical_action_digest: "a".repeat(64),
                cwd: None,
                risk_class: ApprovalRiskClass::Low,
                allowed_choices: vec![ApprovalChoice::AllowOnce],
                offered_choices: vec![],
                questions: vec![],
                request_payload: PendingRequestPayload::ToolApproval {
                    canonical_payload: "cargo check".into(),
                    payload_byte_len: 11,
                    canonical_action_digest: "a".repeat(64),
                    cwd: None,
                    risk_class: ApprovalRiskClass::Low,
                    offered_choices: vec![],
                },
                state: ApprovalState::Pending,
                decision_state: ApprovalDecisionState::Pending,
                delivery_state: ApprovalDeliveryState::NotSent,
                vendor_resolution: VendorResolutionState::Open,
                chosen: None,
                decided_by: None,
                created_at,
                expires_at,
            })
            .await
            .unwrap();
        let admitted = store
            .admit_operation(
                &Principal::Desktop,
                &OperationAdmissionRequest {
                    client_request_id: "maint-op-1".into(),
                    target: DispatchTarget::Seat {
                        seat_id: "seat-claude-lead".into(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "check workspace".into(),
                        attributed_context: vec![],
                    },
                    expected_turn_id: None,
                },
            )
            .await
            .unwrap();
        let claimed = store.claim_next_queued_operation().await.unwrap();
        assert!(claimed.is_some());
        store.close().await;
        (epoch, layout, admitted.ack.operation_id)
    };

    // 1. Failing offline import (decor ID collision) must NOT touch daemon_epoch, pending approvals, or in-flight ops.
    let mut colliding = initial_layout.clone();
    colliding.decor[0].id = "obj-desk-claude".into();
    let collide_file = dir.join("collide.json");
    std::fs::write(&collide_file, serde_json::to_vec(&colliding).unwrap()).unwrap();
    let collide_out = command(&dir)
        .args(["layout", "import"])
        .arg(&collide_file)
        .arg("--db")
        .arg(&db)
        .output()
        .unwrap();
    assert!(!collide_out.status.success());

    // 2. Succeeding offline import must ALSO leave daemon_epoch, pending approvals, and in-flight ops intact.
    let mut valid = initial_layout.clone();
    valid.tiles[0].tile_kind = "tile_accent".into();
    let valid_file = dir.join("valid.json");
    std::fs::write(&valid_file, serde_json::to_vec(&valid).unwrap()).unwrap();
    assert_success(
        command(&dir)
            .args(["layout", "import"])
            .arg(&valid_file)
            .arg("--db")
            .arg(&db)
            .output()
            .unwrap(),
    );

    let diag = SqliteStore::inspect_database(&db).await.unwrap();
    assert_eq!(
        diag.daemon_epoch,
        Some(epoch_before as u64),
        "offline layout import must never advance daemon_epoch"
    );

    let maint = SqliteStore::open_for_maintenance(&db).await.unwrap();
    let pending = maint
        .list_pending_approvals(Some("seat-claude-lead"))
        .await
        .unwrap();
    assert_eq!(
        pending.len(),
        1,
        "offline layout import must not expire pending approvals"
    );
    assert_eq!(pending[0].decision_state, ApprovalDecisionState::Pending);
    let op = maint.get_operation(&op_id).await.unwrap();
    assert_eq!(
        op.state,
        OperationState::Dispatching,
        "offline layout import must not mark in-flight operations indeterminate"
    );
    maint.close().await;
    drop(maint);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn doctor_exits_nonzero_on_corrupt_sqlite_file() {
    let dir = std::env::temp_dir().join(format!("acr-doctor-corrupt-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("guild.sqlite");
    std::fs::write(&db, b"this is definitely not a valid sqlite database").unwrap();

    let output = command(&dir)
        .args(["doctor", "--json", "--data-dir"])
        .arg(&dir)
        .output()
        .unwrap();
    assert!(
        !output.status.success(),
        "acr doctor MUST exit non-zero when SQLite inspection fails"
    );
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(
        report["databaseError"].is_string(),
        "doctor --json must still emit databaseError details before exiting non-zero"
    );

    // P2-2: When symlink_metadata succeeds on an existing but unreadable DB, `acr doctor` must
    // exit nonzero AND preserve the `File::open` OS error in `databaseError`!
    let unreadable_db = dir.join("unreadable.sqlite");
    std::fs::write(&unreadable_db, b"SQLite format 3\0").unwrap();
    #[cfg(windows)]
    let _exclusive_lock = {
        use std::os::windows::fs::OpenOptionsExt;
        // share_mode(0) lets symlink_metadata succeed while blocking File::open with sharing violation.
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&unreadable_db)
            .unwrap()
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&unreadable_db, std::fs::Permissions::from_mode(0o000)).unwrap();
    }
    let unread_out = command(&dir)
        .args(["doctor", "--json", "--db"])
        .arg(&unreadable_db)
        .output()
        .unwrap();
    #[cfg(windows)]
    drop(_exclusive_lock);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&unreadable_db, std::fs::Permissions::from_mode(0o600));
    }
    assert!(
        !unread_out.status.success(),
        "acr doctor MUST exit non-zero on unreadable database"
    );
    let unread_report: Value = serde_json::from_slice(&unread_out.stdout).unwrap();
    assert_eq!(unread_report["databaseExists"], true);
    assert_eq!(unread_report["databaseReadable"], false);
    assert!(
        unread_report["databaseError"]
            .as_str()
            .is_some_and(|msg| !msg.is_empty()),
        "acr doctor MUST preserve File::open error in databaseError, got: {unread_report}"
    );

    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn layout_export_non_ascii_sidecar_and_import_symlink_ancestor_and_hardlink_db_guards() {
    let dir = std::env::temp_dir().join(format!("acr-r3-fs-guards-{}", Uuid::new_v4()));
    let real_dir = dir.join("real");
    std::fs::create_dir_all(&real_dir).unwrap();

    // P0-2: Non-ASCII SQLite DB name `Ä.sqlite` MUST reject absent `ä.sqlite-journal` / `ä.sqlite-wal.` on Windows.
    let unicode_db = real_dir.join("Ä.sqlite");
    let store = SqliteStore::open(&unicode_db, false).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    store.close().await;
    drop(store);

    #[cfg(windows)]
    {
        for alias in [
            real_dir.join("ä.sqlite-journal"),
            real_dir.join("ä.sqlite-wal."),
            real_dir.join("Ä.sqlite-shm "),
        ] {
            let out = command(&dir)
                .args(["layout", "export", "--db"])
                .arg(&unicode_db)
                .arg("--out")
                .arg(&alias)
                .output()
                .unwrap();
            assert!(
                !out.status.success(),
                "layout export MUST reject Windows non-ASCII sidecar alias `{}`",
                alias.display()
            );
        }
    }

    // P0-1: Exporting to a new file and then overwriting that existing regular file succeeds atomically.
    let valid_export = real_dir.join("export.json");
    assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&unicode_db)
            .arg("--out")
            .arg(&valid_export)
            .output()
            .unwrap(),
    );
    assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&unicode_db)
            .arg("--out")
            .arg(&valid_export)
            .output()
            .unwrap(),
    );

    // P1-5: CLI `layout import` MUST reject an input file reached via a symlink/junction ancestor dir!
    let linked_dir = dir.join("linked-dir");
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &linked_dir.to_string_lossy(),
                &real_dir.to_string_lossy(),
            ])
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J must succeed");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&real_dir, &linked_dir).unwrap();
    }
    let linked_import = linked_dir.join("export.json");
    let out_linked = command(&dir)
        .args(["layout", "import"])
        .arg(&linked_import)
        .arg("--db")
        .arg(&unicode_db)
        .output()
        .unwrap();
    assert!(
        !out_linked.status.success(),
        "layout import through symlink/junction ancestor MUST be rejected"
    );

    // P1-7: Read-only `export` and `doctor` invoked via junction/symlink ancestor resolve canonical
    // DB path and see live committed WAL edits while the writer is still open!
    let live_writer = SqliteStore::open(&unicode_db, false).await.unwrap();
    let mut edited_layout = live_writer.export_campus_layout().await.unwrap();
    edited_layout.tiles = vec![acr_core::domain::TownTile {
        gx: 7,
        gz: 9,
        tile_kind: "tile_accent".into(),
        variant: Some("wal_marker".into()),
    }];
    live_writer
        .import_campus_layout(&edited_layout)
        .await
        .unwrap();
    let aliased_db = linked_dir.join("Ä.sqlite");
    let aliased_export = assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&aliased_db)
            .output()
            .unwrap(),
    );
    let parsed_export: Value = serde_json::from_slice(&aliased_export).unwrap();
    assert_eq!(parsed_export["tiles"][0]["gx"], 7);
    assert_eq!(parsed_export["tiles"][0]["gz"], 9);
    assert_eq!(parsed_export["tiles"][0]["variant"], "wal_marker");
    let aliased_doctor = assert_success(
        command(&dir)
            .args(["doctor", "--json", "--db"])
            .arg(&aliased_db)
            .output()
            .unwrap(),
    );
    let doctor_json: Value = serde_json::from_slice(&aliased_doctor).unwrap();
    assert_eq!(doctor_json["database"]["counts"]["town_tiles"], 1);
    live_writer.close().await;
    drop(live_writer);

    // P1-6: Writer opens (`SqliteStore::open` and `open_for_maintenance`) MUST reject multiply
    // hard-linked DB files (`nlink > 1`) so writer locks and WAL sidecars can never split.
    let db_hardlink = real_dir.join("hardlinked-copy.sqlite");
    std::fs::hard_link(&unicode_db, &db_hardlink).unwrap();
    assert!(
        SqliteStore::open(&unicode_db, false).await.is_err(),
        "SqliteStore::open must reject multiply hard-linked DB"
    );
    assert!(
        SqliteStore::open_for_maintenance(&db_hardlink)
            .await
            .is_err(),
        "SqliteStore::open_for_maintenance must reject multiply hard-linked DB"
    );
    std::fs::remove_file(&db_hardlink).unwrap();

    // P1-8: A valid 4,096-tile + variant campus whose pretty-printed JSON exceeds 1 MiB MUST
    // export via compact fallback <= 1 MiB and re-import cleanly via CLI!
    let store = SqliteStore::open(&unicode_db, false).await.unwrap();
    let dense_tiles: Vec<acr_core::domain::TownTile> = (0..64)
        .flat_map(|gx| {
            (0..64).map(move |gz| acr_core::domain::TownTile {
                gx,
                gz,
                tile_kind: "tile_wood".into(),
                variant: Some("v".repeat(175)),
            })
        })
        .collect();
    let dense_layout = acr_core::settings::CampusLayoutExport {
        schema_version: acr_core::settings::CAMPUS_LAYOUT_EXPORT_SCHEMA_VERSION,
        exported_at: serde_json::from_str("\"2026-12-01T00:00:00Z\"").unwrap(),
        tiles: dense_tiles,
        decor: vec![],
    };
    let pretty_len = serde_json::to_vec_pretty(&dense_layout).unwrap().len();
    let compact_len = serde_json::to_vec(&dense_layout).unwrap().len();
    assert!(
        pretty_len > acr_core::settings::MAX_LAYOUT_IMPORT_BYTES
            && compact_len < acr_core::settings::MAX_LAYOUT_IMPORT_BYTES,
        "fixture must exceed 1 MiB pretty ({pretty_len}) while fitting compact ({compact_len})"
    );
    store.import_campus_layout(&dense_layout).await.unwrap();
    store.close().await;
    drop(store);

    let compact_out = real_dir.join("dense-4096.json");
    assert_success(
        command(&dir)
            .args(["layout", "export", "--db"])
            .arg(&unicode_db)
            .arg("--out")
            .arg(&compact_out)
            .output()
            .unwrap(),
    );
    let exported_size = std::fs::metadata(&compact_out).unwrap().len() as usize;
    assert!(
        exported_size <= acr_core::settings::MAX_LAYOUT_IMPORT_BYTES,
        "compact fallback export ({exported_size} bytes) must stay within 1 MiB"
    );
    assert_success(
        command(&dir)
            .args(["layout", "import"])
            .arg(&compact_out)
            .arg("--db")
            .arg(&unicode_db)
            .output()
            .unwrap(),
    );

    #[cfg(windows)]
    {
        let _ = std::fs::remove_dir(&linked_dir);
    }
    std::fs::remove_dir_all(dir).unwrap();
}
