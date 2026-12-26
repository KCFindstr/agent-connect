//! Upgrades and downgrades: what an older app may open, and what a schema step may change.

use std::collections::BTreeMap;

use super::*;

use crate::store::SCHEMA_VERSION;

const V1: MigrationStep = MIGRATIONS[0];
const ADDITIVE_NEXT: MigrationStep = MigrationStep {
    version: SCHEMA_VERSION + 1,
    name: "future_additive",
    sql: "CREATE TABLE future_notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
          ALTER TABLE messages ADD COLUMN future_note TEXT;
          ALTER TABLE messages ADD COLUMN future_flag INTEGER NOT NULL DEFAULT 7;
          CREATE INDEX future_messages ON messages(future_note);",
    // Additive, so it repeats the latest released step's minimum.
    min_app_version: MIGRATIONS[MIGRATIONS.len() - 1].min_app_version,
};
const BREAKING_NEXT: MigrationStep = MigrationStep {
    version: SCHEMA_VERSION + 2,
    name: "future_breaking",
    sql: "ALTER TABLE messages RENAME COLUMN content_md TO body_md;",
    min_app_version: "0.3.0",
};

fn with_future_steps(extra: &[MigrationStep]) -> Vec<MigrationStep> {
    let mut all = MIGRATIONS.to_vec();
    all.extend_from_slice(extra);
    all
}

struct TestDb(PathBuf);

impl TestDb {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("acr-db-compat-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> PathBuf {
        self.0.join("guild.sqlite")
    }

    fn backups(&self) -> Vec<PathBuf> {
        let mut found: Vec<PathBuf> = std::fs::read_dir(&self.0)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.to_string_lossy().contains(".bak-"))
            .collect();
        // By length first, so `v9` comes before `v10`.
        found.sort_by_key(|path| (path.as_os_str().len(), path.clone()));
        found
    }

    async fn raw(&self) -> SqlitePool {
        open_raw(&self.path()).await
    }

    /// Opens the database the way an app with these steps and this version would.
    async fn upgrade(&self, steps: &[MigrationStep], app_version: &str) -> CoreResult<()> {
        let pool = self.raw().await;
        let result = prepare_schema(&pool, Some(&self.path()), steps, app_version).await;
        pool.close().await;
        result
    }
}

impl Drop for TestDb {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn open_raw(db: &Path) -> SqlitePool {
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(SqliteConnectOptions::new().filename(db).foreign_keys(true))
        .await
        .unwrap()
}

/// Every stored version record: the two numbers with their write times, `user_version`, and steps.
async fn version_records(
    pool: &SqlitePool,
) -> (Vec<(String, String, i64)>, i64, Vec<(i64, String)>) {
    let meta = sqlx::query_as(
        "SELECT key, value, updated_at_ms FROM daemon_meta
         WHERE key IN ('schema_version', 'min_app_version') ORDER BY key",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let user_version = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(pool)
        .await
        .unwrap();
    let steps = sqlx::query_as("SELECT version, checksum FROM schema_migrations ORDER BY version")
        .fetch_all(pool)
        .await
        .unwrap();
    (meta, user_version, steps)
}

async fn stored(pool: &SqlitePool, key: &str) -> Option<String> {
    sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = ?")
        .bind(key)
        .fetch_optional(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn an_older_app_uses_a_newer_compatible_database_without_changing_its_versions() {
    let db = TestDb::new();
    let store = SqliteStore::open(&db.path(), false).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    store.close().await;
    let additive_steps = with_future_steps(&[ADDITIVE_NEXT]);
    db.upgrade(&additive_steps, "0.2.0").await.unwrap();
    let pool = db.raw().await;
    let before = version_records(&pool).await;
    pool.close().await;
    assert_eq!(before.1, i64::from(ADDITIVE_NEXT.version));
    let backups = db.backups();
    assert_eq!(backups.len(), 1);

    // This app only knows up to SCHEMA_VERSION. It starts, works, and leaves every version record alone.
    let store = SqliteStore::open(&db.path(), false).await.unwrap();
    assert!(!store.list_seats().await.unwrap().is_empty());
    sqlx::query(
        "INSERT INTO messages (id, seat_id, turn_id, seq, daemon_epoch, role, content_md, created_at, created_at_ms)
         VALUES ('old-app', 'seat-claude-lead', 'turn-1', 1, 1, 'assistant', 'hi', '2026-01-01T00:00:00Z', 1)",
    )
    .execute(store.pool())
    .await
    .unwrap();
    assert_eq!(version_records(store.pool()).await, before);
    store.close().await;
    let store = SqliteStore::open_for_maintenance(&db.path()).await.unwrap();
    assert_eq!(version_records(store.pool()).await, before);
    store.close().await;

    // The newer app takes it back as it is, with the old app's row.
    db.upgrade(&additive_steps, "0.2.0").await.unwrap();
    let pool = db.raw().await;
    assert_eq!(version_records(&pool).await, before);
    let row: (String, Option<String>, i64) = sqlx::query_as(
        "SELECT content_md, future_note, future_flag FROM messages WHERE id = 'old-app'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(row, ("hi".into(), None, 7));
    pool.close().await;
    assert_eq!(db.backups(), backups);
}

#[tokio::test]
async fn an_older_app_refuses_a_breaking_database_and_a_backup_brings_it_back() {
    let db = TestDb::new();
    let store = SqliteStore::open(&db.path(), false).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    let seats = store.list_seats().await.unwrap().len();
    store.close().await;
    let breaking_steps = with_future_steps(&[ADDITIVE_NEXT, BREAKING_NEXT]);
    db.upgrade(&breaking_steps, "0.3.0")
        .await
        .unwrap();
    let pool = db.raw().await;
    let before = version_records(&pool).await;
    let epoch = stored(&pool, "daemon_epoch").await;
    pool.close().await;

    let error = SqliteStore::open(&db.path(), false).await.err().unwrap();
    assert!(matches!(error, CoreError::NewerDatabase(_)), "{error:?}");
    let message = error.to_string();
    let folder = std::fs::canonicalize(&db.0).unwrap().display().to_string();
    for part in [
        "newer version of Agent Connect",
        "version 0.3.0 or later",
        APP_VERSION,
        folder.trim_start_matches(r"\\?\"),
        DOWNGRADE_GUIDE_URL,
    ] {
        assert!(message.contains(part), "missing {part:?} in {message}");
    }
    assert!(!message.contains(r"\\?\"), "{message}");
    let pool = db.raw().await;
    assert_eq!(version_records(&pool).await, before);
    assert_eq!(stored(&pool, "daemon_epoch").await, epoch);
    pool.close().await;

    // One backup per step. Both came from before the breaking one, so this app opens either.
    let backups = db.backups();
    assert_eq!(backups.len(), 2, "{backups:?}");
    for (backup, version) in backups
        .iter()
        .zip([i64::from(SCHEMA_VERSION), i64::from(ADDITIVE_NEXT.version)])
    {
        for suffix in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(append_db_suffix(&db.path(), suffix));
        }
        std::fs::copy(backup, db.path()).unwrap();
        let store = SqliteStore::open(&db.path(), false).await.unwrap();
        assert_eq!(version_records(store.pool()).await.1, version);
        assert_eq!(store.list_seats().await.unwrap().len(), seats);
        store.close().await;
    }
}

#[tokio::test]
async fn databases_without_a_compatibility_number_get_one_unless_they_are_newer() {
    let db = TestDb::new();
    SqliteStore::open(&db.path(), false)
        .await
        .unwrap()
        .close()
        .await;
    let forget = async || {
        let pool = db.raw().await;
        sqlx::query("DELETE FROM daemon_meta WHERE key = 'min_app_version'")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
    };
    forget().await;
    let store = SqliteStore::open(&db.path(), false).await.unwrap();
    assert_eq!(
        stored(store.pool(), MIN_APP_VERSION_KEY).await.as_deref(),
        Some(MIGRATIONS.last().unwrap().min_app_version)
    );
    store.close().await;
    assert!(db.backups().is_empty());

    let additive_steps = with_future_steps(&[ADDITIVE_NEXT]);
    db.upgrade(&additive_steps, "0.2.0").await.unwrap();
    forget().await;
    let error = SqliteStore::open(&db.path(), false).await.err().unwrap();
    assert!(matches!(error, CoreError::NewerDatabase(_)), "{error:?}");
}

#[tokio::test]
async fn a_new_database_runs_every_step_without_backups() {
    let db = TestDb::new();
    std::fs::write(db.path(), b"").unwrap();
    let breaking_steps = with_future_steps(&[ADDITIVE_NEXT, BREAKING_NEXT]);
    db.upgrade(&breaking_steps, "0.3.0-rc.1")
        .await
        .unwrap();
    let pool = db.raw().await;
    assert_eq!(
        version_records(&pool).await.1,
        i64::from(BREAKING_NEXT.version)
    );
    assert_eq!(
        stored(&pool, MIN_APP_VERSION_KEY).await.as_deref(),
        Some("0.3.0")
    );
    pool.close().await;
    assert!(db.backups().is_empty());
}

#[test]
fn app_versions_compare_by_number_and_ignore_prerelease_tags() {
    assert_eq!(parse_app_version("0.1.0-rc.1"), Some((0, 1, 0)));
    assert!(parse_app_version("0.10.0") > parse_app_version("0.9.3"));
    for bad in ["", "1.2", "1.2.3.4", "v1.2.3", "newest"] {
        assert_eq!(parse_app_version(bad), None, "{bad}");
    }
}

/// Table, index, trigger, and view definitions by name, with the table each belongs to.
type Schema = BTreeMap<String, (String, String, String)>;
/// Columns by table: name, required, has a default.
type Columns = BTreeMap<String, Vec<(String, bool, bool)>>;

async fn schema_of(steps: &[MigrationStep]) -> (Schema, Columns) {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    for step in steps {
        apply_migration_step(&pool, step).await.unwrap();
    }
    let rows: Vec<(String, String, String, String)> =
        sqlx::query_as("SELECT name, type, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL")
            .fetch_all(&pool)
            .await
            .unwrap();
    let mut schema = Schema::new();
    let mut columns = Columns::new();
    for (name, kind, table, sql) in rows {
        if kind == "table" {
            let found = sqlx::query_as(
                "SELECT name, \"notnull\" <> 0, dflt_value IS NOT NULL FROM pragma_table_xinfo(?)",
            )
            .bind(&name)
            .fetch_all(&pool)
            .await
            .unwrap();
            columns.insert(name.clone(), found);
        }
        schema.insert(name, (kind, table, sql));
    }
    pool.close().await;
    (schema, columns)
}

/// `ALTER TABLE ADD COLUMN` inserts text at one place and keeps the rest of the definition.
fn only_gained_text(old: &str, new: &str) -> bool {
    let start = old
        .bytes()
        .zip(new.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    let end = old
        .bytes()
        .rev()
        .zip(new.bytes().rev())
        .take_while(|(a, b)| a == b)
        .count();
    new.len() >= old.len() && start + end >= old.len()
}

/// Structural changes in the last of `steps` that could break an app from before it.
async fn breaking_changes(steps: &[MigrationStep]) -> Vec<String> {
    let (old, old_columns) = schema_of(&steps[..steps.len() - 1]).await;
    let (new, new_columns) = schema_of(steps).await;
    let mut found = Vec::new();
    for (name, (kind, _, sql)) in &old {
        match new.get(name) {
            Some((_, _, now)) if now == sql => {}
            Some((_, _, now)) if kind == "table" && only_gained_text(sql, now) => {}
            _ => found.push(format!("{kind} {name} was removed or changed")),
        }
    }
    for (table, columns) in &old_columns {
        for (name, required, has_default) in new_columns.get(table).into_iter().flatten() {
            let is_new = !columns.iter().any(|(old, ..)| old == name);
            if is_new && *required && !has_default {
                found.push(format!("{table}.{name} is required without a default"));
            }
        }
    }
    for (name, (kind, table, sql)) in &new {
        let is_rule =
            kind == "trigger" || kind == "index" && sql.to_uppercase().starts_with("CREATE UNIQUE");
        if is_rule && !old.contains_key(name) && old.contains_key(table) {
            found.push(format!(
                "{kind} {name} adds a rule to existing table {table}"
            ));
        }
    }
    found
}

#[tokio::test]
async fn released_steps_are_numbered_and_declare_breaking_changes() {
    let app = parse_app_version(APP_VERSION).unwrap();
    for (i, step) in MIGRATIONS.iter().enumerate() {
        assert_eq!(step.version as usize, i + 1);
        let min = parse_app_version(step.min_app_version).unwrap();
        assert!(min <= app, "{}: raise the app version first", step.name);
        let Some(previous) = i.checked_sub(1).map(|i| &MIGRATIONS[i]) else {
            continue;
        };
        let previous_min = parse_app_version(previous.min_app_version).unwrap();
        assert!(min >= previous_min, "{}", step.name);
        let breaking = breaking_changes(&MIGRATIONS[..=i]).await;
        assert!(
            breaking.is_empty() || min > previous_min,
            "{} must raise min_app_version: {breaking:?}",
            step.name
        );
    }
    assert_eq!(
        MIGRATIONS.last().unwrap().version,
        crate::store::SCHEMA_VERSION
    );
}

/// Released databases already ran this file. Add a numbered step instead of editing it.
#[test]
fn the_first_schema_step_is_frozen() {
    assert_eq!(
        migration_checksum(&INITIAL_SCHEMA_SQL.replace("\r\n", "\n")),
        "b098ec0c372f36c0284866f5a81e69d23149f700b3e4c92c0c9d81dd51ff4c6d"
    );
}

#[tokio::test]
async fn the_step_check_accepts_additions_and_finds_breaking_changes() {
    assert_eq!(
        breaking_changes(&with_future_steps(&[ADDITIVE_NEXT])).await,
        Vec::<String>::new()
    );
    for sql in [
        BREAKING_NEXT.sql,
        "ALTER TABLE messages RENAME TO old_messages;",
        "ALTER TABLE seat_instances DROP COLUMN driver_id;",
        "DROP TABLE seat_rewind_resume;",
        "CREATE UNIQUE INDEX one_role ON messages(role);",
        "CREATE TRIGGER no_messages BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'no'); END;",
        // Rebuilt with another type.
        "DROP TABLE seat_rewind_resume;
         CREATE TABLE seat_rewind_resume (
             seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
             harness TEXT NOT NULL DEFAULT 'claude_code' CHECK (length(trim(harness)) > 0),
             source_session TEXT NOT NULL,
             resume_at INTEGER,
             fork_id TEXT NOT NULL
         );",
        // Rebuilt with a required column that has no default.
        "DROP TABLE seat_rewind_resume;
         CREATE TABLE seat_rewind_resume (
             seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
             harness TEXT NOT NULL DEFAULT 'claude_code' CHECK (length(trim(harness)) > 0),
             source_session TEXT NOT NULL,
             resume_at TEXT,
             fork_id TEXT NOT NULL,
             reason TEXT NOT NULL
         );",
    ] {
        let step = MigrationStep {
            version: 2,
            name: "0002_probe",
            sql,
            min_app_version: "0.1.0",
        };
        assert!(!breaking_changes(&[V1, step]).await.is_empty(), "{sql}");
    }
    assert!(only_gained_text(
        "CREATE TABLE t (a)",
        "CREATE TABLE t (a, b)"
    ));
    assert!(!only_gained_text(
        "CREATE TABLE t (a TEXT)",
        "CREATE TABLE t (a INT)"
    ));
}

#[tokio::test]
async fn migration_v3_to_v4_adds_avatar_family_and_roundtrips() {
    let db = TestDb::new();
    // Create and seed a database at schema v3 before v4 exists.
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(&db.path())
                .create_if_missing(true)
                .foreign_keys(true),
        )
        .await
        .unwrap();
    prepare_schema(&pool, Some(&db.path()), &MIGRATIONS[..3], APP_VERSION)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO projects (id, name, accent_color, shape_glyph, collaboration_mode, created_at, created_at_ms)
         VALUES ('p1', 'Proj', '#fff', '◆', 'guild_swarm', '2026-01-01T00:00:00Z', 1767225600000);
         INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug, seat_role, lifecycle_state, approval_mode, autonomy_mode, trust_profile, user_paused)
         VALUES ('seat-v3', 'p1', 'preset-claude', 'Claude', 'claude_code', 'claude', '', 'lead', 'active', 'manual', 'living', 'untrusted', 0);",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    // Opening with current SqliteStore runs additive v4 migration cleanly.
    let store = SqliteStore::open(&db.path(), false).await.unwrap();
    assert_eq!(
        stored(store.pool(), "schema_version").await.as_deref(),
        Some(SCHEMA_VERSION.to_string().as_str())
    );
    let before = store.get_seat("seat-v3").await.unwrap();
    assert_eq!(before.avatar_family, None);

    let updated = store
        .update_managed_seat(&crate::management::UpdateSeatRequest {
            expected_daemon_epoch: store.daemon_epoch(),
            seat_id: "seat-v3".into(),
            display_name: None,
            model_id: None,
            effort: None,
            approval_mode: None,
            autonomy_mode: None,
            auto_wake: None,
            avatar_family: Some(Some("grok".into())),
        })
        .await
        .unwrap();
    assert_eq!(updated.avatar_family.as_deref(), Some("grok"));
    store.close().await;

    // Reopen from disk and confirm avatar_family persisted cleanly.
    let reopened = SqliteStore::open(&db.path(), false).await.unwrap();
    assert_eq!(
        reopened.get_seat("seat-v3").await.unwrap().avatar_family.as_deref(),
        Some("grok")
    );
    reopened.close().await;
}

#[tokio::test]
async fn migration_v4_to_v5_adds_the_grok_preset_and_locks_out_0_1_1() {
    let db = TestDb::new();
    std::fs::write(db.path(), b"").unwrap();
    db.upgrade(&MIGRATIONS[..4], "0.1.1").await.unwrap();
    let grok = "SELECT harness FROM agent_presets WHERE id = 'preset-grok'";
    let pool = db.raw().await;
    let before: Option<String> = sqlx::query_scalar(grok)
        .fetch_optional(&pool)
        .await
        .unwrap();
    assert_eq!(before, None);
    pool.close().await;

    db.upgrade(&MIGRATIONS[..5], APP_VERSION).await.unwrap();
    let pool = db.raw().await;
    let after: Option<String> = sqlx::query_scalar(grok)
        .fetch_optional(&pool)
        .await
        .unwrap();
    assert_eq!(after.as_deref(), Some("grok"));
    assert_eq!(
        stored(&pool, MIN_APP_VERSION_KEY).await.as_deref(),
        Some("0.1.2")
    );
    pool.close().await;

    // 0.1.1 cannot read `harness = 'grok'`, so it refuses the database and the v4 backup opens.
    let error = db.upgrade(&MIGRATIONS[..4], "0.1.1").await.err().unwrap();
    assert!(matches!(error, CoreError::NewerDatabase(_)), "{error:?}");
    let backups = db.backups();
    assert_eq!(backups.len(), 1, "{backups:?}");
    for suffix in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(append_db_suffix(&db.path(), suffix));
    }
    std::fs::copy(&backups[0], db.path()).unwrap();
    db.upgrade(&MIGRATIONS[..4], "0.1.1").await.unwrap();
}

#[tokio::test]
async fn migration_v6_to_v7_moves_auto_wake_onto_each_agent_and_clears_the_old_sources() {
    use crate::auto_wake::{
        AutoWakeActiveHours, AutoWakePrompt, AutoWakeSchedule, BuiltinWakePrompt, SeatAutoWake,
    };

    let db = TestDb::new();
    std::fs::write(db.path(), b"").unwrap();
    db.upgrade(&MIGRATIONS[..6], APP_VERSION).await.unwrap();
    let pool = db.raw().await;
    sqlx::raw_sql(
        r#"INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms)
         VALUES ('guild_settings', '{"locale":"en","revision":3,"autoWake":{"intervalMinutes":60,"prompt":{"kind":"builtin","key":"status_note"},"audience":"living","activeHours":{"startMinute":540,"endMinute":1080,"weekdays":[1,2,3,4,5]},"skipWhenQuiet":true}}', '2026-01-01T00:00:00Z', 1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value;
         INSERT INTO projects (id, name, accent_color, shape_glyph, collaboration_mode, created_at, created_at_ms, auto_wake_json) VALUES
             ('p-guild', 'Guild', '#fff', '*', 'guild_swarm', '2026-01-01T00:00:00Z', 1767225600000, NULL),
             ('p-fast', 'Fast', '#fff', '*', 'guild_swarm', '2026-01-01T00:00:00Z', 1767225600000, '{"intervalMinutes":30,"skipWhenQuiet":false}');
         INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug, seat_role, lifecycle_state, approval_mode, autonomy_mode, trust_profile, user_paused, auto_wake_json) VALUES
             ('seat-guild', 'p-guild', 'preset-claude', 'A', 'claude_code', 'claude', '', 'lead', 'active', 'manual', 'living', 'untrusted', 0, NULL),
             ('seat-custom', 'p-guild', 'preset-gpt', 'B', 'codex', 'gpt', '', 'lead', 'active', 'manual', 'living', 'untrusted', 0, '{"prompt":{"kind":"custom","text":"Check CI"}}'),
             ('seat-focused', 'p-guild', 'preset-gemini', 'C', 'acp', 'gemini', '', 'lead', 'active', 'manual', 'work_focused', 'untrusted', 0, NULL),
             ('seat-focused-on', 'p-guild', 'preset-grok', 'D', 'grok', 'grok', '', 'lead', 'active', 'manual', 'work_focused', 'untrusted', 0, '{"audience":"living_and_work_focused","activeHours":null}'),
             ('seat-fast', 'p-fast', 'preset-claude', 'E', 'claude_code', 'claude', '', 'lead', 'active', 'manual', 'living', 'untrusted', 0, NULL),
             ('seat-off', 'p-fast', 'preset-gpt', 'F', 'codex', 'gpt', '', 'lead', 'active', 'manual', 'living', 'untrusted', 0, '{"intervalMinutes":null}'),
             ('seat-too-long', 'p-fast', 'preset-grok', 'G', 'grok', 'grok', '', 'lead', 'active', 'manual', 'living', 'untrusted', 0, '{"intervalMinutes":600000}');"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    let store = SqliteStore::open(&db.path(), false).await.unwrap();
    let weekdays = AutoWakeActiveHours {
        start_minute: 540,
        end_minute: 1080,
        weekdays: vec![1, 2, 3, 4, 5],
    };
    let guild_default = SeatAutoWake {
        enabled: true,
        schedule: AutoWakeSchedule::Interval { minutes: 60 },
        prompt: AutoWakePrompt::Builtin {
            key: BuiltinWakePrompt::StatusNote,
        },
        active_hours: Some(weekdays.clone()),
        skip_when_quiet: true,
    };
    let expected = [
        ("seat-guild", Some(guild_default.clone())),
        (
            "seat-custom",
            Some(SeatAutoWake {
                prompt: AutoWakePrompt::Custom {
                    text: "Check CI".into(),
                },
                ..guild_default.clone()
            }),
        ),
        // Work-focused under the Living audience did not wake: config kept, but Off.
        (
            "seat-focused",
            Some(SeatAutoWake {
                enabled: false,
                ..guild_default.clone()
            }),
        ),
        // A present JSON null (Any time) wins over the guild window.
        (
            "seat-focused-on",
            Some(SeatAutoWake {
                active_hours: None,
                ..guild_default.clone()
            }),
        ),
        (
            "seat-fast",
            Some(SeatAutoWake {
                schedule: AutoWakeSchedule::Interval { minutes: 30 },
                skip_when_quiet: false,
                ..guild_default.clone()
            }),
        ),
        // An explicit seat Off wins over the project interval.
        ("seat-off", None),
        // An interval outside 5..=525600 minutes is not carried over.
        ("seat-too-long", None),
    ];
    for (seat_id, want) in expected {
        assert_eq!(
            store.get_seat(seat_id).await.unwrap().auto_wake,
            want,
            "{seat_id}"
        );
    }
    let legacy: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM projects WHERE auto_wake_json IS NOT NULL),
                (SELECT COUNT(*) FROM seat_instances WHERE auto_wake_json IS NOT NULL)",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(legacy, (0, 0));
    let too_long: Option<String> = sqlx::query_scalar(
        "SELECT auto_wake_config_json FROM seat_instances WHERE seat_id = 'seat-too-long'",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(too_long, None);
    let raw_settings = stored(store.pool(), "guild_settings").await.unwrap();
    let settings: serde_json::Value = serde_json::from_str(&raw_settings).unwrap();
    assert!(settings.get("autoWake").is_none(), "{raw_settings}");
    assert_eq!(settings["revision"], 3);
    assert_eq!(store.load_guild_settings().await.unwrap().revision, 3);
    assert!(store.has_any_auto_wake_configured().await.unwrap());
    store.close().await;
}

#[tokio::test]
async fn seat_auto_wake_configs_round_trip_through_seat_updates() {
    use crate::auto_wake::{AutoWakeActiveHours, AutoWakeSchedule, SeatAutoWake};

    let db = TestDb::new();
    let store = SqliteStore::open(&db.path(), false).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    assert!(!store.has_any_auto_wake_configured().await.unwrap());
    let update = |auto_wake| crate::management::UpdateSeatRequest {
        expected_daemon_epoch: store.daemon_epoch(),
        seat_id: "seat-claude-lead".into(),
        display_name: None,
        model_id: None,
        effort: None,
        approval_mode: None,
        autonomy_mode: None,
        auto_wake,
        avatar_family: None,
    };
    let cron = SeatAutoWake {
        schedule: AutoWakeSchedule::Cron {
            expression: " 0  9 * *  mon-fri ".into(),
        },
        active_hours: Some(AutoWakeActiveHours {
            start_minute: 480,
            end_minute: 1200,
            weekdays: vec![5, 4, 3, 2, 1, 1],
        }),
        ..SeatAutoWake::default()
    };
    let saved = store
        .update_managed_seat(&update(Some(Some(cron))))
        .await
        .unwrap()
        .auto_wake
        .unwrap();
    assert_eq!(
        saved.schedule,
        AutoWakeSchedule::Cron {
            expression: "0 9 * * mon-fri".into()
        }
    );
    assert_eq!(
        saved.active_hours.as_ref().unwrap().weekdays,
        vec![1, 2, 3, 4, 5]
    );
    let disabled = SeatAutoWake {
        enabled: false,
        schedule: AutoWakeSchedule::Interval { minutes: 525_600 },
        ..SeatAutoWake::default()
    };
    store
        .update_managed_seat(&update(Some(Some(disabled.clone()))))
        .await
        .unwrap();
    // Disabled configs still validate.
    for bad in [
        AutoWakeSchedule::Interval { minutes: 4 },
        AutoWakeSchedule::Cron {
            expression: "0 0 30 2 *".into(),
        },
    ] {
        let error = store
            .update_managed_seat(&update(Some(Some(SeatAutoWake {
                enabled: false,
                schedule: bad,
                ..SeatAutoWake::default()
            }))))
            .await
            .unwrap_err();
        assert_eq!(error.to_wire_rejection().code, RejectionCode::InvalidInput);
    }
    // An absent key leaves the config alone.
    store.update_managed_seat(&update(None)).await.unwrap();
    store.close().await;

    let store = SqliteStore::open(&db.path(), false).await.unwrap();
    assert_eq!(
        store.get_seat("seat-claude-lead").await.unwrap().auto_wake,
        Some(disabled)
    );
    // Only enabled configs count for the sweep fast path.
    assert!(!store.has_any_auto_wake_configured().await.unwrap());
    let cleared = store
        .update_managed_seat(&crate::management::UpdateSeatRequest {
            expected_daemon_epoch: store.daemon_epoch(),
            seat_id: "seat-claude-lead".into(),
            display_name: None,
            model_id: None,
            effort: None,
            approval_mode: None,
            autonomy_mode: None,
            auto_wake: Some(None),
            avatar_family: None,
        })
        .await
        .unwrap();
    assert_eq!(cleared.auto_wake, None);
    store.close().await;
}

#[tokio::test]
async fn migration_v7_to_v8_adds_the_mailbox_and_keeps_existing_posts_plain() {
    let db = TestDb::new();
    std::fs::write(db.path(), b"").unwrap();
    db.upgrade(&MIGRATIONS[..7], APP_VERSION).await.unwrap();
    let pool = db.raw().await;
    sqlx::raw_sql(
        "INSERT INTO projects (id, name, accent_color, shape_glyph, collaboration_mode, created_at, created_at_ms)
             VALUES ('p-1', 'One', '#fff', '*', 'guild_swarm', '2026-01-01T00:00:00Z', 1767225600000);
         INSERT INTO whiteboard_posts (post_id, seq, project_id, channel, author_label, content_md, created_at, created_at_ms)
             VALUES ('post-old', 1, 'p-1', 'guild', 'Guild Master', 'hello', '2026-01-01T00:00:00Z', 1767225600000);",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    db.upgrade(&MIGRATIONS[..8], APP_VERSION).await.unwrap();
    let pool = db.raw().await;
    assert_eq!(
        stored(&pool, MIN_APP_VERSION_KEY).await.as_deref(),
        Some("0.1.3"),
        "additive: the minimum stays"
    );
    let (kind, notice): (Option<String>, Option<String>) = sqlx::query_as(
        "SELECT notice_kind, notice_json FROM whiteboard_posts WHERE post_id = 'post-old'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((kind, notice), (None, None));
    let indexes: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_mailbox_items' ORDER BY name",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    for wanted in [
        "idx_agent_mailbox_seat_kind_seq",
        "idx_agent_mailbox_seat_read_seq",
        "idx_agent_mailbox_source_ref",
        "idx_agent_mailbox_seat_seq",
        "idx_agent_mailbox_post",
    ] {
        assert!(indexes.iter().any(|name| name == wanted), "{wanted}: {indexes:?}");
    }
    let bad = sqlx::query("UPDATE whiteboard_posts SET notice_json = '[1]' WHERE post_id = 'post-old'")
        .execute(&pool)
        .await;
    assert!(bad.is_err(), "notice_json holds an object");
    pool.close().await;

    let store = SqliteStore::open(&db.path(), false).await.unwrap();
    let posts = store
        .list_whiteboard_posts_for_ui(&"p-1".to_owned(), None, 10)
        .await
        .unwrap();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].notice, None);
    store.close().await;
}

#[tokio::test]
async fn migration_v8_to_v9_adds_from_user_and_clears_wrong_cut_marks() {
    let db = TestDb::new();
    std::fs::write(db.path(), b"").unwrap();
    db.upgrade(&MIGRATIONS[..8], APP_VERSION).await.unwrap();
    let pool = db.raw().await;
    sqlx::raw_sql(
        "INSERT INTO projects (id, name, accent_color, shape_glyph, collaboration_mode, created_at, created_at_ms)
             VALUES ('p-1', 'One', '#fff', '*', 'guild_swarm', '2026-01-01T00:00:00Z', 1767225600000);
         INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug, seat_role, lifecycle_state, approval_mode, autonomy_mode, trust_profile, user_paused)
             VALUES ('s-1', 'p-1', 'preset-claude', 'Claude', 'claude_code', 'claude', '', 'lead', 'active', 'manual', 'living', 'untrusted', 0);
         INSERT INTO whiteboard_posts (post_id, seq, project_id, channel, author_label, content_md, created_at, created_at_ms)
             VALUES ('post-old', 1, 'p-1', 'guild', 'Guild Master', 'hello', '2026-01-01T00:00:00Z', 1767225600000);
         INSERT INTO chat_entries (id, seat_id, project_id, thread_key, operation_id, turn_id, daemon_epoch, status, truncated, created_at, updated_at)
             SELECT v.column1, 's-1', 'p-1', 's-1', 'op', 't', 1, v.column2, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
             FROM (VALUES ('short', 'completed'), ('long', 'completed'), ('stopped', 'indeterminate')) v;
         INSERT INTO messages (id, seat_id, seq, daemon_epoch, role, content_md, created_at, created_at_ms)
             VALUES ('short', 's-1', 1, 1, 'assistant', 'All of it', '2026-01-01T00:00:00Z', 1767225600000),
                    ('long', 's-1', 2, 1, 'assistant', printf('%.*c', 70000, 'x'), '2026-01-01T00:00:00Z', 1767225600000),
                    ('stopped', 's-1', 3, 1, 'assistant', 'Half of', '2026-01-01T00:00:00Z', 1767225600000);",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    db.upgrade(&MIGRATIONS[..9], APP_VERSION).await.unwrap();
    let pool = db.raw().await;
    assert_eq!(
        stored(&pool, MIN_APP_VERSION_KEY).await.as_deref(),
        Some("0.1.3"),
        "additive: the minimum stays"
    );
    let marked: Vec<String> =
        sqlx::query_scalar("SELECT id FROM chat_entries WHERE truncated = 1 ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(marked, ["long", "stopped"]);
    let from_user: bool =
        sqlx::query_scalar("SELECT from_user FROM whiteboard_posts WHERE post_id = 'post-old'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!from_user, "an old post has no proof of its author");
    pool.close().await;
}

#[tokio::test]
async fn migration_v9_to_v10_adds_room_events_and_locks_out_0_1_3() {
    let db = TestDb::new();
    std::fs::write(db.path(), b"").unwrap();
    db.upgrade(&MIGRATIONS[..9], "0.1.3").await.unwrap();
    let pool = db.raw().await;
    assert_eq!(
        stored(&pool, MIN_APP_VERSION_KEY).await.as_deref(),
        Some("0.1.3")
    );
    pool.close().await;

    db.upgrade(&MIGRATIONS[..10], APP_VERSION).await.unwrap();
    let pool = db.raw().await;
    assert_eq!(
        stored(&pool, MIN_APP_VERSION_KEY).await.as_deref(),
        Some("0.2.0"),
        "v10 writes room_spoke activity rows that 0.1.3 rejects"
    );
    let table: Option<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_events'",
    )
    .fetch_optional(&pool)
    .await
    .unwrap();
    assert_eq!(table.as_deref(), Some("room_events"));
    pool.close().await;

    // 0.1.3 refuses the upgraded v10 database, and restoring the pre-migration backup lets 0.1.3 reopen.
    let error = db.upgrade(&MIGRATIONS[..9], "0.1.3").await.err().unwrap();
    assert!(matches!(error, CoreError::NewerDatabase(_)), "{error:?}");
    let backups = db.backups();
    assert_eq!(backups.len(), 1, "{backups:?}");
    for suffix in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(append_db_suffix(&db.path(), suffix));
    }
    std::fs::copy(&backups[0], db.path()).unwrap();
    db.upgrade(&MIGRATIONS[..9], "0.1.3").await.unwrap();
}
