trait Power {
    fn on_ac(&self) -> bool;
    fn set_system_required(&self, required: bool) -> bool;
}

struct KeepAwake<P: Power> {
    power: P,
    held: bool,
}

impl<P: Power> KeepAwake<P> {
    fn new(power: P) -> Self {
        Self { power, held: false }
    }

    fn update(&mut self, enabled: bool, has_work: bool) {
        let required = enabled && has_work && self.power.on_ac();
        if required != self.held && self.power.set_system_required(required) {
            self.held = required;
        }
    }
}

impl<P: Power> Drop for KeepAwake<P> {
    fn drop(&mut self) {
        self.update(false, false);
    }
}

#[cfg(windows)]
struct WindowsPower;

#[cfg(windows)]
impl Power for WindowsPower {
    fn on_ac(&self) -> bool {
        use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};

        let mut status = std::mem::MaybeUninit::<SYSTEM_POWER_STATUS>::uninit();
        // The documented API writes the status structure on success.
        unsafe {
            GetSystemPowerStatus(status.as_mut_ptr()) != 0 && status.assume_init().ACLineStatus == 1
        }
    }

    fn set_system_required(&self, required: bool) -> bool {
        use windows_sys::Win32::System::Power::{
            SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
        };

        let flags = ES_CONTINUOUS | if required { ES_SYSTEM_REQUIRED } else { 0 };
        // Windows associates the request with the calling thread.
        unsafe { SetThreadExecutionState(flags) != 0 }
    }
}

#[cfg(any(windows, test))]
async fn has_enabled_work(enabled: bool, query: impl AsyncFnOnce() -> bool) -> bool {
    enabled && query().await
}

#[cfg(windows)]
pub(crate) fn start(
    store: acr_core::sqlite::SqliteStore,
    manager: std::sync::Arc<crate::runtime_manager::RuntimeManager>,
    mut shutdown: tokio::sync::broadcast::Receiver<()>,
) -> tokio::task::JoinHandle<()> {
    let runtime = tokio::runtime::Handle::current();
    // A blocking worker keeps acquire and release on the same OS thread.
    tokio::task::spawn_blocking(move || {
        runtime.block_on(async move {
            let mut hold = KeepAwake::new(WindowsPower);
            let mut poll = tokio::time::interval(std::time::Duration::from_secs(5));
            poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    biased;
                    _ = shutdown.recv() => break,
                    _ = poll.tick() => {}
                }
                let check_work = async {
                    let enabled = store
                        .load_guild_settings()
                        .await
                        .ok()
                        .is_some_and(|settings| settings.keep_awake_on_ac);
                    has_enabled_work(enabled, async || manager.has_runnable_work().await).await
                };
                let has_work = tokio::select! {
                    biased;
                    _ = shutdown.recv() => break,
                    work = check_work => work,
                };
                hold.update(true, has_work);
            }
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    struct FakePower {
        mains: Cell<bool>,
        changes: RefCell<Vec<bool>>,
    }

    impl Power for &FakePower {
        fn on_ac(&self) -> bool {
            self.mains.get()
        }

        fn set_system_required(&self, required: bool) -> bool {
            self.changes.borrow_mut().push(required);
            true
        }
    }

    #[tokio::test]
    async fn disabled_keep_awake_skips_the_operations_query() {
        let calls = Cell::new(0);
        let query = async || {
            calls.set(calls.get() + 1);
            true
        };
        assert!(!has_enabled_work(false, query).await);
        assert_eq!(calls.get(), 0);
        assert!(has_enabled_work(true, query).await);
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn keep_awake_tracks_work_power_preference_and_shutdown() {
        let power = FakePower {
            mains: Cell::new(true),
            changes: RefCell::new(Vec::new()),
        };
        let mut hold = KeepAwake::new(&power);
        hold.update(false, true);
        hold.update(true, false);
        assert!(power.changes.borrow().is_empty());
        hold.update(true, true);
        hold.update(true, true);
        power.mains.set(false);
        hold.update(true, true);
        power.mains.set(true);
        hold.update(true, true);
        hold.update(false, true);
        hold.update(true, true);
        hold.update(true, false);
        hold.update(true, true);
        drop(hold);
        assert_eq!(
            *power.changes.borrow(),
            [true, false, true, false, true, false, true, false]
        );
    }
}

#[cfg(test)]
mod readiness_tests {
    use acr_core::sqlite::SqliteStore;
    use std::path::Path;

    async fn fixture() -> SqliteStore {
        let store = SqliteStore::open(Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO causal_roots (root_id, project_id, created_at, created_at_ms)
             VALUES ('fixture', 'proj-starter-guild', '2026-12-02T00:00:00Z', 0);
             INSERT INTO operations
                (op_id, seat_id, principal_id, client_request_id, request_digest,
                 root_causal_id, state, kind, daemon_epoch, created_at, created_at_ms)
             VALUES ('queued', 'seat-claude-lead', 'desktop', 'queued', 'digest',
                     'fixture', 'queued', 'user_prompt', 1, '2026-12-02T00:00:00Z', 0);",
        )
        .execute(store.pool())
        .await
        .unwrap();
        store
    }

    async fn apply(store: &SqliteStore, sql: &'static str) {
        sqlx::raw_sql(sql).execute(store.pool()).await.unwrap();
    }

    async fn assert_blocked(store: &SqliteStore) {
        assert!(!store.has_runnable_work(&[]).await.unwrap());
        assert!(store
            .claim_next_ready_operation(&[])
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn restart_holds_commands_and_project_talk_before_and_after_claim() {
        let store = fixture().await;
        let held = ["seat-claude-lead".into()];
        for kind in ["slash_command", "project_talk"] {
            sqlx::query("UPDATE operations SET kind = ?, input_ref = ?")
                .bind(kind)
                .bind(
                    serde_json::to_string(
                        &acr_core::commands::PromptInputEnvelope::LiteralPrompt {
                            text: "message".into(),
                            attributed_context: Vec::new(),
                        },
                    )
                    .unwrap(),
                )
                .execute(store.pool())
                .await
                .unwrap();
            assert!(!store
                .has_runnable_work_with_cli_holds(&[], &held)
                .await
                .unwrap());
            assert!(store
                .claim_ready_with_cli_holds(&[], &held)
                .await
                .unwrap()
                .is_none());
            let (op, _) = store.claim_next_queued_operation().await.unwrap().unwrap();
            assert_eq!(op.op_id, "queued");
            // A change arriving just after claim must preserve that same operation.
            assert!(store.defer_for_cli_release(&op.op_id).await.unwrap());
            assert!(store.has_runnable_work(&[]).await.unwrap());
        }
    }

    #[tokio::test]
    async fn ready_and_live_work_respect_seat_and_quota_rules() {
        let store = fixture().await;
        let held = ["seat-claude-lead".into()];
        assert!(store.has_runnable_work(&[]).await.unwrap());
        assert!(!store.has_runnable_work(&held).await.unwrap());
        assert!(store
            .claim_next_ready_operation(&held)
            .await
            .unwrap()
            .is_none());

        apply(&store, "UPDATE operations SET kind = 'slash_command'").await;
        assert!(store.has_runnable_work(&held).await.unwrap());
        apply(&store, "UPDATE operations SET kind = 'user_prompt'").await;

        for update in [
            "UPDATE seat_instances SET user_paused = 1 WHERE seat_id = 'seat-claude-lead'",
            "UPDATE seat_instances SET user_paused = 0, user_asleep = 1 WHERE seat_id = 'seat-claude-lead'",
        ] {
            apply(&store, update).await;
            assert_blocked(&store).await;
        }
        store.retire_seat(&"seat-claude-lead".into()).await.unwrap();
        apply(
            &store,
            "UPDATE seat_instances SET user_asleep = 0 WHERE seat_id = 'seat-claude-lead'",
        )
        .await;
        assert_blocked(&store).await;

        for state in ["dispatching", "accepted", "cancelling"] {
            sqlx::query("UPDATE operations SET state = ?")
                .bind(state)
                .execute(store.pool())
                .await
                .unwrap();
            assert!(store.has_runnable_work(&held).await.unwrap(), "{state}");
        }
    }

    #[tokio::test]
    async fn wakes_need_deliverable_inbox_work_and_an_enabled_project() {
        let store = fixture().await;
        apply(&store, "UPDATE operations SET kind = 'agent_wake'").await;
        assert_blocked(&store).await;
        apply(&store,
            "UPDATE seat_instances SET autonomy_mode = 'living' WHERE seat_id = 'seat-claude-lead';
             INSERT INTO agent_inbox
                (id, target_seat_id, sender_name, kind, text, post_id, root_id, depth, created_at_ms)
             VALUES ('inbox', 'seat-claude-lead', 'Sender', 'notify', 'Work', 'post', 'fixture', 1, 0);
             UPDATE projects SET agent_wakes = 0 WHERE id = 'proj-starter-guild';",
        ).await;
        assert_blocked(&store).await;
        apply(
            &store,
            "UPDATE projects SET agent_wakes = 1 WHERE id = 'proj-starter-guild'",
        )
        .await;
        // A wake queued just before its agent met a limit waits like any other turn.
        let quota_held = ["seat-claude-lead".into()];
        assert!(!store.has_runnable_work(&quota_held).await.unwrap());
        assert!(store.has_runnable_work(&[]).await.unwrap());
        assert!(store
            .claim_next_ready_operation(&[])
            .await
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn claimed_steers_and_indeterminate_turns_block_until_cleanup_can_clear_them() {
        let store = fixture().await;
        sqlx::query("UPDATE operations SET queue_claimed_epoch = ?")
            .bind(store.daemon_epoch())
            .execute(store.pool())
            .await
            .unwrap();
        assert_blocked(&store).await;
        apply(
            &store,
            "INSERT INTO operations
                (op_id, seat_id, principal_id, client_request_id, request_digest,
                 root_causal_id, state, kind, daemon_epoch, created_at, created_at_ms)
             SELECT 'next', seat_id, principal_id, 'next', request_digest,
                    root_causal_id, state, kind, daemon_epoch, created_at, created_at_ms
             FROM operations WHERE op_id = 'queued';",
        )
        .await;
        assert_blocked(&store).await;
        apply(&store, "UPDATE operations SET state = 'indeterminate', queue_claimed_epoch = NULL WHERE op_id = 'queued'").await;
        assert_blocked(&store).await;
        apply(
            &store,
            "UPDATE operations SET process_ended = 1 WHERE op_id = 'queued'",
        )
        .await;
        assert!(store.has_runnable_work(&[]).await.unwrap());
        assert_eq!(
            store
                .claim_next_ready_operation(&[])
                .await
                .unwrap()
                .unwrap()
                .0
                .op_id,
            "next"
        );
    }

    #[tokio::test]
    async fn shared_folder_lease_from_another_seat_does_not_block_runnable_work() {
        let store = fixture().await;
        apply(
            &store,
            "INSERT INTO harness_sessions
                (connection_id, seat_id, harness, cli_version, schema_hash, canonical_cwd,
                 trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms)
             VALUES ('holder', 'seat-gpt-lead', 'codex', '0', 'schema', 'fixture',
                     'untrusted', 1, 1, '2026-12-02T00:00:00Z', 0);
             INSERT INTO worktree_bindings
                (seat_id, repo_common_dir, worktree_path, branch_ref, base_oid,
                 state, lease_holder_connection_id, process_tree_id, process_tree_verified_dead, writer_lease_epoch)
             VALUES ('seat-gpt-lead', 'git', 'fixture', 'branch', 'oid', 'active', 'holder', 'tree', 0, 1);",
        )
        .await;
        assert!(store.has_runnable_work(&[]).await.unwrap());
        assert!(store
            .claim_next_ready_operation(&[])
            .await
            .unwrap()
            .is_some());
    }
}
