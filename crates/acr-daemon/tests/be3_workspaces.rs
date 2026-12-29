//! Seat workspaces with real temporary Git repositories and fake drivers. No vendor turns.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use acr_core::attachments::PromptFilesTarget;
use acr_core::commands::PromptInputEnvelope;
use acr_core::domain::{DispatchTarget, HarnessKind, UpdateProjectRequest};
use acr_core::error::{CoreError, RejectionCode};
use acr_core::policy::{OperationAdmissionRequest, Principal};
use acr_core::runtime::{AuthState, OperationState, SeatWorkspaceView, ThreadScope, WorkspaceKind};
use acr_core::sqlite::{OsReapMechanism, SqliteStore};
use acr_daemon::workspaces::{ProjectWorktree, RemoveWorktreeRequest};
use acr_daemon::{DaemonConfig, DaemonEvent, DaemonHandle};
use acr_drivers::fake::{FakeDriver, FaultProfile};
use acr_drivers::{
    AgentDriver, DriverError, DriverEventChannels, DriverLaunchRequest, DriverManifest,
    DriverSession, VerifiedLaunchPlan,
};
use uuid::Uuid;

const PROJECT: &str = "proj-starter-guild";
const CLAUDE: &str = "seat-claude-lead";
const GPT: &str = "seat-gpt-lead";
const LOCAL: Principal = Principal::Desktop;

struct Fixture {
    daemon: DaemonHandle,
    root: PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

async fn boot(hold_turns: bool) -> Fixture {
    let drivers = [HarnessKind::ClaudeCode, HarnessKind::Codex].map(|harness| {
        let fake = FakeDriver::new(harness).with_fault_profile(if hold_turns {
            FaultProfile::EmitChatBurst {
                final_snapshot: false,
                wait_for_interrupt: true,
            }
        } else {
            FaultProfile::None
        });
        Arc::new(fake) as Arc<dyn AgentDriver>
    });
    boot_with(drivers.into()).await
}

async fn boot_with(drivers: Vec<Arc<dyn AgentDriver>>) -> Fixture {
    let root = std::env::temp_dir().join(format!("acr-be3-{}", Uuid::new_v4()));
    let mut config = DaemonConfig::for_testing();
    config.data_dir = root.join("data");
    config.database_path = config.data_dir.join("guild.sqlite");
    config.worktrees_dir = config.data_dir.join("worktrees");
    config.blobs_dir = config.data_dir.join("blobs");
    config.seed_starter_campus = true;
    let daemon = DaemonHandle::bootstrap(config).await.unwrap();
    for driver in drivers {
        daemon.runtime().register_driver(driver).await.unwrap();
    }
    daemon.start_dispatch_worker().await;
    Fixture { daemon, root }
}

impl Fixture {
    fn repo(&self) -> PathBuf {
        self.root.join("repo")
    }

    async fn bind(&self, path: &Path) {
        std::fs::create_dir_all(path).unwrap();
        self.daemon
            .store()
            .update_project(
                &LOCAL,
                &serde_json::from_value::<UpdateProjectRequest>(serde_json::json!({
                    "projectId": PROJECT, "repoPath": path.to_str().unwrap(),
                }))
                .unwrap(),
            )
            .await
            .unwrap();
    }

    async fn prompt(&self, seat: &str, id: &str) -> Result<String, CoreError> {
        self.daemon
            .admit_operation(
                &LOCAL,
                OperationAdmissionRequest {
                    attachment_ids: Vec::new(),
                    client_request_id: id.into(),
                    target: DispatchTarget::Seat {
                        seat_id: seat.into(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: format!("prompt {id}"),
                        attributed_context: vec![],
                    },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                    btw_mentions: Vec::new(),
                    artifact_mentions: Vec::new(),
                },
            )
            .await
            .map(|ack| ack.operation_id)
    }

    async fn reach(&self, op: &str, state: OperationState) {
        let reached = tokio::time::timeout(Duration::from_secs(20), async {
            while self.daemon.store().get_operation(op).await.unwrap().state != state {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        if reached.is_err() {
            let now = self.daemon.store().get_operation(op).await.unwrap();
            panic!("{op} stayed {:?} instead of {state:?}", now.state);
        }
    }

    async fn view(&self, seat: &str) -> Option<SeatWorkspaceView> {
        self.daemon
            .get_seat_runtime(seat)
            .await
            .unwrap()
            .unwrap()
            .workspace
    }

    async fn stop(&self, seat: &str) -> bool {
        self.daemon
            .interrupt_turn(&LOCAL, &seat.to_owned(), ThreadScope::Lead, None, None)
            .await
            .unwrap()
    }

    async fn cwd(&self, op: &str) -> String {
        sqlx::query_scalar(
            "SELECT h.canonical_cwd FROM harness_sessions h
             JOIN operations o ON o.connection_id = h.connection_id WHERE o.op_id = ?",
        )
        .bind(op)
        .fetch_one(self.daemon.db_pool())
        .await
        .unwrap()
    }

    async fn worktrees(&self) -> Vec<ProjectWorktree> {
        self.daemon
            .list_project_worktrees(&LOCAL, PROJECT)
            .await
            .unwrap()
    }

    async fn run(&self, seat: &str, id: &str) -> String {
        let op = self.prompt(seat, id).await.unwrap();
        self.reach(&op, OperationState::Completed).await;
        // The folder is free only after cleanup.
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let cwd = self.cwd(&op).await;
                if !self.daemon.store().worktree_in_use(&cwd).await.unwrap() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            // The seat stays locked a moment longer, and cleanup skips a locked seat. A removal
            // naming the wrong commit reports the lock and never removes anything.
            let cwd = self.cwd(&op).await;
            if let Some(worktree) = self
                .worktrees()
                .await
                .into_iter()
                .find(|worktree| worktree.display_path == cwd)
            {
                let mut probe = self.removal(&worktree);
                probe.expected_head = Some("not-a-commit".into());
                while code(self.daemon.remove_worktree(&LOCAL, probe.clone()).await)
                    == RejectionCode::WriterLeaseHeld
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }
        })
        .await
        .unwrap();
        op
    }

    fn removal(&self, worktree: &ProjectWorktree) -> RemoveWorktreeRequest {
        RemoveWorktreeRequest {
            worktree_id: worktree.worktree_id.clone(),
            expected_daemon_epoch: self.daemon.daemon_epoch(),
            expected_head: worktree.head_oid.clone(),
            discard: false,
            expected_dirty: None,
            expected_contents_token: worktree.contents_token.clone(),
            expected_unmerged_commits: None,
        }
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.test",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "init.defaultBranch=main",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn make_repo(path: &Path) {
    std::fs::create_dir_all(path).unwrap();
    git(path, &["init", "--quiet"]);
    std::fs::write(path.join("a.txt"), "one\n").unwrap();
    git(path, &["add", "."]);
    git(path, &["commit", "--quiet", "-m", "first"]);
}

fn code<T: std::fmt::Debug>(result: Result<T, CoreError>) -> RejectionCode {
    result.unwrap_err().to_wire_rejection().code
}

#[tokio::test]
async fn the_second_seat_gets_its_own_worktree_and_the_checkout_stays_as_it_was() {
    let fx = boot(false).await;
    let repo = fx.repo();
    make_repo(&repo);
    let marker = fx.root.join("hook-ran");
    let hook = repo.join(".git/hooks/post-checkout");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(
        &hook,
        format!(
            "#!/bin/sh\ntouch '{}'\n",
            marker.to_str().unwrap().replace('\\', "/")
        ),
    )
    .unwrap();
    fx.bind(&repo).await;
    fx.set_use_worktrees(true).await;
    let local = acr_core::policy::Principal::Desktop;
    let review = fx
        .daemon
        .inspect_project_trust(&local, PROJECT)
        .await
        .unwrap();
    fx.daemon
        .set_project_trust(
            &local,
            PROJECT,
            Some(&review.settings_hash),
            true,
            fx.daemon.daemon_epoch(),
        )
        .await
        .unwrap();
    std::fs::write(repo.join("AGENTS.md"), "Changed after review\n").unwrap();
    std::fs::write(repo.join("a.txt"), "user edit\n").unwrap();
    std::fs::write(repo.join("untracked.txt"), "mine\n").unwrap();
    let before = git(&repo, &["status", "--porcelain"]);

    let first = fx.run(CLAUDE, "first").await;
    assert_eq!(Path::new(&fx.cwd(&first).await), repo);
    assert_eq!(
        fx.view(CLAUDE).await.unwrap().kind,
        WorkspaceKind::Repository
    );
    assert!(
        fx.view(GPT).await.is_none(),
        "not decided before its first turn"
    );

    let second = fx.run(GPT, "second").await;
    let worktree = fx.cwd(&second).await;
    assert!(Path::new(&worktree).starts_with(fx.daemon.worktrees().root_dir()));
    let view = fx.view(GPT).await.unwrap();
    assert_eq!(view.kind, WorkspaceKind::Worktree);
    assert_eq!(view.display_path.as_deref(), Some(worktree.as_str()));
    assert!(view.branch.unwrap().starts_with("acr/"));
    assert_eq!(
        std::fs::read_to_string(Path::new(&worktree).join("a.txt"))
            .unwrap()
            .trim(),
        "one"
    );

    let picked = fx
        .daemon
        .collect_prompt_files(
            &LOCAL,
            fx.daemon.daemon_epoch(),
            Some(&PromptFilesTarget {
                project_id: PROJECT.into(),
                seat_id: Some(GPT.into()),
            }),
            vec![repo.join("a.txt"), Path::new(&worktree).join("a.txt")],
        )
        .await
        .unwrap();
    assert_eq!(picked.mentions[0].path, "a.txt");
    assert_eq!(picked.mentions.len(), 1);
    assert_eq!(picked.attachments.len(), 1);
    let (_, bytes) = fx
        .daemon
        .read_prompt_attachment(
            &LOCAL,
            fx.daemon.daemon_epoch(),
            &picked.attachments[0].attachment_id,
        )
        .await
        .unwrap();
    assert_eq!(bytes, b"user edit\n");

    // The same seat keeps the same folder, so its session can continue.
    let third = fx.run(GPT, "third").await;
    assert_eq!(fx.cwd(&third).await, worktree);
    let (_, persisted_cwd, profile) = fx
        .daemon
        .store()
        .load_latest_resume_tuple(&GPT.into())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(persisted_cwd, worktree);
    assert_eq!(profile, acr_core::domain::TrustProfile::UserTrusted);
    let again = fx.run(CLAUDE, "fourth").await;
    assert_eq!(Path::new(&fx.cwd(&again).await), repo);
    assert_eq!(fx.worktrees().await.len(), 1);

    assert_eq!(git(&repo, &["status", "--porcelain"]), before);
    assert_eq!(git(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/main");
    assert_eq!(
        std::fs::read_to_string(repo.join("a.txt")).unwrap(),
        "user edit\n"
    );
    assert!(!marker.exists(), "a repository hook ran");
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn two_first_prompts_at_once_never_share_a_repository() {
    let fx = boot(true).await;
    make_repo(&fx.repo());
    fx.bind(&fx.repo()).await;
    fx.set_use_worktrees(true).await;
    let a = fx.prompt(CLAUDE, "a").await.unwrap();
    let b = fx.prompt(GPT, "b").await.unwrap();
    fx.reach(&a, OperationState::Accepted).await;
    fx.reach(&b, OperationState::Accepted).await;
    assert_ne!(fx.cwd(&a).await, fx.cwd(&b).await);
    let listed = fx.worktrees().await;
    assert_eq!(listed.len(), 1);
    assert!(listed[0].in_use);
    assert_eq!(
        code(
            fx.daemon
                .remove_worktree(&LOCAL, fx.removal(&listed[0]))
                .await
        ),
        RejectionCode::WriterLeaseHeld
    );
    assert!(fx.stop(CLAUDE).await);
    assert!(fx.stop(GPT).await);
    fx.reach(&a, OperationState::Interrupted).await;
    fx.reach(&b, OperationState::Interrupted).await;
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn a_folder_that_is_no_repository_allows_concurrent_seats() {
    let fx = boot(true).await;
    let plain = fx.root.join("plain");
    fx.bind(&plain).await;
    let a = fx.prompt(CLAUDE, "a").await.unwrap();
    fx.reach(&a, OperationState::Accepted).await;
    let b = fx.prompt(GPT, "b").await.unwrap();
    fx.reach(&b, OperationState::Accepted).await;
    assert_eq!(Path::new(&fx.cwd(&a).await), plain);
    assert_eq!(Path::new(&fx.cwd(&b).await), plain);
    // The same request again is the same prompt.
    assert_eq!(fx.prompt(GPT, "b").await.unwrap(), b);

    // Companion sees the workspace kind without exposing host paths.
    let snapshot = serde_json::to_value(fx.daemon.companion_snapshot().await.unwrap()).unwrap();
    assert!(!snapshot.to_string().contains("plain"));

    assert!(fx.stop(CLAUDE).await);
    assert!(fx.stop(GPT).await);
    fx.reach(&a, OperationState::Interrupted).await;
    fx.reach(&b, OperationState::Interrupted).await;
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn a_waiting_prompt_can_be_cancelled_and_ends_with_its_seat() {
    let fx = boot(true).await;
    fx.bind(&fx.root.join("plain")).await;
    let a = fx.prompt(CLAUDE, "a").await.unwrap();
    fx.reach(&a, OperationState::Accepted).await;
    fx.daemon
        .set_seat_awake(&LOCAL, GPT, false, fx.daemon.daemon_epoch())
        .await
        .unwrap();
    let b = fx.prompt(GPT, "b").await.unwrap();
    let c = fx.prompt(GPT, "c").await.unwrap();
    fx.reach(&b, OperationState::Queued).await;

    let other = fx.root.join("other");
    std::fs::create_dir_all(&other).unwrap();
    let request = serde_json::from_value::<UpdateProjectRequest>(serde_json::json!({
        "projectId": PROJECT, "repoPath": other.to_str().unwrap(),
    }))
    .unwrap();
    let error = fx
        .daemon
        .store()
        .update_project(&LOCAL, &request)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("queued prompts"), "{error}");
    assert!(!fx.stop(GPT).await);
    assert_eq!(
        fx.daemon
            .cancel_queued_prompt(&LOCAL, &b, fx.daemon.daemon_epoch())
            .await
            .unwrap(),
        acr_core::policy::PromptQueueOutcome::Cancelled
    );
    fx.reach(&b, OperationState::Interrupted).await;
    fx.reach(&c, OperationState::Queued).await;

    fx.daemon
        .retire_seat(&LOCAL, GPT, fx.daemon.daemon_epoch())
        .await
        .unwrap();
    assert!(fx
        .daemon
        .store()
        .get_operation(&c)
        .await
        .unwrap()
        .state
        .is_terminal());
    // The seat that works is not disturbed.
    fx.reach(&a, OperationState::Accepted).await;
    fx.stop(CLAUDE).await;
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn the_queue_of_a_waiting_seat_is_bounded() {
    let fx = boot(true).await;
    fx.bind(&fx.root.join("plain")).await;
    let active = fx.prompt(GPT, "active").await.unwrap();
    fx.reach(&active, OperationState::Accepted).await;
    for n in 0..32 {
        fx.prompt(GPT, &format!("q{n}")).await.unwrap();
    }
    assert_eq!(code(fx.prompt(GPT, "q32").await), RejectionCode::QueueFull);
    fx.stop(GPT).await;
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn the_queue_is_bounded_before_the_first_workspace_wait() {
    for repository in [true, false] {
        let fx = boot(true).await;
        if repository {
            fx.bind(&fx.root.join("plain")).await;
        }
        let holder = fx.prompt(CLAUDE, "holder").await.unwrap();
        fx.reach(&holder, OperationState::Accepted).await;
        fx.daemon
            .set_seat_awake(&LOCAL, GPT, false, fx.daemon.daemon_epoch())
            .await
            .unwrap();
        for n in 0..32 {
            fx.prompt(GPT, &format!("burst-{n}")).await.unwrap();
        }
        assert_eq!(
            code(fx.prompt(GPT, "overflow").await),
            RejectionCode::QueueFull
        );
        assert!(fx.stop(CLAUDE).await);
        fx.daemon.graceful_shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn concurrent_retries_cancel_only_one_waiting_prompt() {
    let fx = boot(true).await;
    fx.bind(&fx.root.join("plain")).await;
    let holder = fx.prompt(GPT, "holder").await.unwrap();
    fx.reach(&holder, OperationState::Accepted).await;
    let first = fx.prompt(GPT, "first").await.unwrap();
    fx.reach(&first, OperationState::Queued).await;
    let next = fx.prompt(GPT, "next").await.unwrap();
    let epoch = fx.daemon.daemon_epoch();
    let cancel = || fx.daemon.cancel_queued_prompt(&LOCAL, &first, epoch);
    let (a, b) = tokio::join!(cancel(), cancel());
    let outcomes = [a.unwrap(), b.unwrap()];
    assert!(outcomes.contains(&acr_core::policy::PromptQueueOutcome::Cancelled));
    assert!(outcomes.contains(&acr_core::policy::PromptQueueOutcome::AlreadyStarted));
    fx.reach(&first, OperationState::Interrupted).await;
    assert_eq!(
        fx.daemon.store().get_operation(&next).await.unwrap().state,
        OperationState::Queued
    );
    fx.stop(GPT).await;
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[cfg(any(unix, windows))]
#[tokio::test]
async fn rejected_launch_for_a_replaced_repository_or_app_folder() {
    for repository in [true, false] {
        let fx = boot(false).await;
        let folder = if repository {
            let folder = fx.repo();
            fx.bind(&folder).await;
            folder
        } else {
            let op = fx.run(CLAUDE, "before-replacement").await;
            PathBuf::from(fx.cwd(&op).await)
        };
        let target = fx.root.join("different-folder");
        std::fs::create_dir(&target).unwrap();
        std::fs::remove_dir(&folder).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &folder).unwrap();
        #[cfg(windows)]
        assert!(Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&folder)
            .arg(&target)
            .output()
            .unwrap()
            .status
            .success());

        let mut events = fx.daemon.subscribe_events();
        let op = fx.prompt(CLAUDE, "replaced").await.unwrap();
        fx.reach(&op, OperationState::Failed).await;
        let rejection = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let DaemonEvent::HarnessLaunchRejected { rejection, .. } =
                    events.recv().await.unwrap()
                {
                    break rejection;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(rejection.code, RejectionCode::Conflict);
        assert!(
            rejection.message.contains("moved or replaced")
                && rejection.message.contains("project settings")
        );
        fx.daemon.graceful_shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn a_project_without_a_folder_gets_a_private_one_from_the_app() {
    let fx = boot(false).await;
    let op = fx.run(CLAUDE, "a").await;
    let cwd = PathBuf::from(fx.cwd(&op).await);
    assert_eq!(cwd, fx.root.join("data").join("workspaces").join(PROJECT));
    assert!(cwd.is_dir());
    assert_eq!(
        fx.view(CLAUDE).await.unwrap().kind,
        WorkspaceKind::AppFolder
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(cwd.metadata().unwrap().permissions().mode() & 0o777, 0o700);
    }
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn a_repository_that_names_programs_is_not_split() {
    let fx = boot(true).await;
    let repo = fx.repo();
    make_repo(&repo);
    let marker = fx.root.join("filter-ran");
    git(
        &repo,
        &[
            "config",
            "filter.evil.smudge",
            &format!("touch '{}'", marker.to_str().unwrap().replace('\\', "/")),
        ],
    );
    std::fs::write(repo.join(".gitattributes"), "* filter=evil\n").unwrap();
    git(&repo, &["add", ".gitattributes"]);
    git(&repo, &["commit", "--quiet", "-m", "filter"]);
    let _ = std::fs::remove_file(&marker);
    fx.bind(&repo).await;
    fx.set_use_worktrees(true).await;
    let a = fx.prompt(CLAUDE, "a").await.unwrap();
    fx.reach(&a, OperationState::Accepted).await;
    let b = fx.prompt(GPT, "b").await.unwrap();
    // Explicit isolation may not silently share an unsupported checkout.
    fx.reach(&b, OperationState::Failed).await;
    assert!(fx.worktrees().await.is_empty());
    assert!(!marker.exists(), "a repository filter ran");
    fx.stop(CLAUDE).await;
    fx.daemon.graceful_shutdown().await.unwrap();
}

impl Fixture {
    async fn set_use_worktrees(&self, on: bool) {
        let updated = self
            .daemon
            .store()
            .update_project(
                &LOCAL,
                &serde_json::from_value::<UpdateProjectRequest>(serde_json::json!({
                    "projectId": PROJECT, "useWorktrees": on,
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(updated.0.use_worktrees, on);
    }
}

#[tokio::test]
async fn without_worktrees_seats_share_the_repository_concurrently() {
    let fx = boot(true).await;
    let repo = fx.repo();
    make_repo(&repo);
    fx.bind(&repo).await;
    let project = fx
        .daemon
        .store()
        .get_project(&PROJECT.into())
        .await
        .unwrap();
    assert!(
        !project.use_worktrees,
        "new projects do not use worktrees by default"
    );

    let a = fx.prompt(CLAUDE, "a").await.unwrap();
    fx.reach(&a, OperationState::Accepted).await;
    let b = fx.prompt(GPT, "b").await.unwrap();
    fx.reach(&b, OperationState::Accepted).await;
    assert_eq!(Path::new(&fx.cwd(&a).await), repo);
    assert_eq!(Path::new(&fx.cwd(&b).await), repo);
    assert!(fx.worktrees().await.is_empty());

    assert!(fx.stop(CLAUDE).await);
    assert!(fx.stop(GPT).await);
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn enabling_worktrees_later_keeps_main_folder_for_first_runner() {
    let fx = boot(false).await;
    let repo = fx.repo();
    make_repo(&repo);
    fx.bind(&repo).await;

    // Both seats run in the shared folder while worktrees are off.
    let first = fx.run(CLAUDE, "shared-a").await;
    let second = fx.run(GPT, "shared-b").await;
    assert_eq!(Path::new(&fx.cwd(&first).await), repo);
    assert_eq!(Path::new(&fx.cwd(&second).await), repo);
    assert!(fx.worktrees().await.is_empty());

    // Turn worktrees ON: the first seat to run next keeps the main folder, and the second gets a worktree.
    fx.set_use_worktrees(true).await;
    let after_a = fx.run(CLAUDE, "after-a").await;
    let after_b = fx.run(GPT, "after-b").await;
    assert_eq!(Path::new(&fx.cwd(&after_a).await), repo);
    assert_ne!(Path::new(&fx.cwd(&after_b).await), repo);
    assert_eq!(fx.worktrees().await.len(), 1);
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn without_worktrees_uses_the_folder_directly_and_keeps_a_worktree_a_seat_already_has() {
    let fx = boot(false).await;
    let repo = fx.repo();
    make_repo(&repo);
    fx.bind(&repo).await;
    fx.set_use_worktrees(true).await;

    // Before the switch the second seat gets a worktree.
    let first = fx.run(CLAUDE, "first").await;
    assert_eq!(Path::new(&fx.cwd(&first).await), repo);
    let second = fx.run(GPT, "second").await;
    let worktree = fx.cwd(&second).await;
    assert!(Path::new(&worktree).starts_with(fx.daemon.worktrees().root_dir()));

    // Its conversation and edits live there, so it keeps it; no new worktree is made.
    fx.set_use_worktrees(false).await;
    let third = fx.run(GPT, "third").await;
    assert_eq!(fx.cwd(&third).await, worktree);
    let fourth = fx.run(CLAUDE, "fourth").await;
    assert_eq!(Path::new(&fx.cwd(&fourth).await), repo);
    assert_eq!(fx.worktrees().await.len(), 1);

    // On again: nothing else changes until a seat needs a folder.
    fx.set_use_worktrees(true).await;
    let fifth = fx.run(GPT, "fifth").await;
    assert_eq!(fx.cwd(&fifth).await, worktree);
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn releasing_a_resident_cli_frees_its_worktree_before_the_reply() {
    let fx = boot_with(vec![
        Arc::new(FakeDriver::new(HarnessKind::ClaudeCode)),
        Arc::new(FakeDriver::new(HarnessKind::Codex).with_idle_reuse()),
    ])
    .await;
    let repo = fx.repo();
    make_repo(&repo);
    fx.bind(&repo).await;
    fx.set_use_worktrees(true).await;
    fx.run(CLAUDE, "main").await;
    let op = fx.prompt(GPT, "resident").await.unwrap();
    fx.reach(&op, OperationState::Completed).await;
    let tree = fx.worktrees().await.remove(0);
    assert!(tree.in_use);
    let connection = fx
        .daemon
        .store()
        .get_operation(&op)
        .await
        .unwrap()
        .connection_id
        .unwrap();
    fx.daemon
        .stop_seat_background_tasks(&LOCAL, GPT, &connection, true, fx.daemon.daemon_epoch())
        .await
        .unwrap();
    // Reuse the very same confirmation, with no delay or retry for lease cleanup.
    fx.daemon
        .remove_worktree(&LOCAL, fx.removal(&tree))
        .await
        .unwrap();
    assert!(fx.worktrees().await.is_empty());
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn worktrees_are_removed_only_when_nothing_can_be_lost() {
    let fx = boot(false).await;
    let repo = fx.repo();
    make_repo(&repo);
    fx.bind(&repo).await;
    fx.set_use_worktrees(true).await;
    fx.run(CLAUDE, "a").await;
    let op = fx.run(GPT, "b").await;
    let path = PathBuf::from(fx.cwd(&op).await);

    let remote = Principal::RemoteDevice {
        device_id: "d".into(),
        scopes: vec![],
    };
    assert_eq!(
        code(fx.daemon.list_project_worktrees(&remote, PROJECT).await),
        RejectionCode::Forbidden
    );

    // Uncommitted work.
    std::fs::write(path.join("new.txt"), "work\n").unwrap();
    let dirty = fx.worktrees().await.remove(0);
    assert_eq!(dirty.dirty, Some(true));
    assert_eq!(dirty.unmerged_commits, Some(0));
    assert_eq!(
        code(fx.daemon.remove_worktree(&remote, fx.removal(&dirty)).await),
        RejectionCode::Forbidden
    );
    assert_eq!(
        code(fx.daemon.remove_worktree(&LOCAL, fx.removal(&dirty)).await),
        RejectionCode::Conflict
    );

    // A new file and a rewrite both invalidate an earlier discard confirmation.
    let discard = |listed: &ProjectWorktree| {
        let mut request = fx.removal(listed);
        request.discard = true;
        request.expected_dirty = listed.dirty;
        request.expected_unmerged_commits = listed.unmerged_commits;
        request
    };
    assert!(dirty.contents_token.is_some());
    std::fs::create_dir(path.join("new-dir")).unwrap();
    std::fs::write(path.join("new-dir/later.txt"), "later work").unwrap();
    let later = fx.worktrees().await.remove(0);
    assert_eq!(later.dirty, dirty.dirty);
    assert_eq!(later.head_oid, dirty.head_oid);
    assert_eq!(
        code(fx.daemon.remove_worktree(&LOCAL, discard(&dirty)).await),
        RejectionCode::Conflict
    );
    assert!(path.join("new-dir/later.txt").is_file());
    std::fs::write(
        path.join("new-dir/later.txt"),
        "a changed file with a different size",
    )
    .unwrap();
    assert_eq!(
        code(fx.daemon.remove_worktree(&LOCAL, discard(&later)).await),
        RejectionCode::Conflict
    );

    // A commit only this branch has, and a stale answer about it.
    git(&path, &["add", "."]);
    git(&path, &["commit", "--quiet", "-m", "agent work"]);
    let mut stale = fx.removal(&dirty);
    stale.discard = true;
    stale.expected_dirty = Some(true);
    stale.expected_unmerged_commits = Some(0);
    assert_eq!(
        code(fx.daemon.remove_worktree(&LOCAL, stale).await),
        RejectionCode::Conflict
    );
    let committed = fx.worktrees().await.remove(0);
    assert_eq!(committed.dirty, Some(false));
    assert_eq!(committed.unmerged_commits, Some(1));
    assert_eq!(
        code(
            fx.daemon
                .remove_worktree(&LOCAL, fx.removal(&committed))
                .await
        ),
        RejectionCode::Conflict
    );
    assert!(path.is_dir());
    let mut agreed = fx.removal(&committed);
    agreed.discard = true;
    agreed.expected_dirty = Some(false);
    agreed.expected_unmerged_commits = Some(1);
    let outcome = fx.daemon.remove_worktree(&LOCAL, agreed).await.unwrap();
    assert!(outcome.branch_kept, "the commit still has its branch");
    assert!(!path.exists());
    assert_eq!(
        git(&repo, &["rev-parse", &outcome.branch]),
        committed.head_oid.unwrap()
    );
    assert!(fx.worktrees().await.is_empty());

    // The seat starts again in a new worktree on another branch. Merged work leaves nothing behind.
    let op = fx.run(GPT, "c").await;
    let path = PathBuf::from(fx.cwd(&op).await);
    let clean = fx.worktrees().await.remove(0);
    assert_ne!(clean.branch, outcome.branch);
    let removed = fx
        .daemon
        .remove_worktree(&LOCAL, fx.removal(&clean))
        .await
        .unwrap();
    assert!(!removed.branch_kept);
    assert!(!path.exists());
    assert!(!git(&repo, &["branch", "--list", "acr/*"]).contains(&removed.branch));
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn a_deleted_worktree_folder_comes_back_from_its_branch() {
    let fx = boot(false).await;
    let repo = fx.repo();
    make_repo(&repo);
    fx.bind(&repo).await;
    fx.set_use_worktrees(true).await;
    fx.run(CLAUDE, "a").await;
    let op = fx.run(GPT, "b").await;
    let path = PathBuf::from(fx.cwd(&op).await);
    std::fs::write(path.join("kept.txt"), "kept\n").unwrap();
    git(&path, &["add", "."]);
    git(&path, &["commit", "--quiet", "-m", "agent work"]);
    std::fs::remove_dir_all(&path).unwrap();
    let missing = fx.worktrees().await.remove(0);
    assert!(missing.missing);
    assert_eq!(missing.unmerged_commits, Some(1));

    let op = fx.run(GPT, "c").await;
    assert_eq!(PathBuf::from(fx.cwd(&op).await), path);
    assert_eq!(
        std::fs::read_to_string(path.join("kept.txt"))
            .unwrap()
            .trim(),
        "kept"
    );

    // A folder someone else put there is not used and not deleted.
    std::fs::remove_dir_all(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    std::fs::write(path.join("other.txt"), "not ours\n").unwrap();
    let mut events = fx.daemon.subscribe_events();
    let op = fx.prompt(GPT, "d").await.unwrap();
    fx.reach(&op, OperationState::Failed).await;
    let mut rejected = false;
    while let Ok(event) = events.try_recv() {
        rejected |=
            matches!(event, DaemonEvent::HarnessLaunchRejected { seat_id, .. } if seat_id == GPT);
    }
    assert!(rejected, "the user is told");
    assert!(path.join("other.txt").exists());
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn worktrees_per_project_are_limited() {
    let fx = boot(false).await;
    let repo = fx.repo();
    make_repo(&repo);
    fx.bind(&repo).await;
    fx.set_use_worktrees(true).await;
    fx.run(CLAUDE, "a").await;
    for n in 0..16 {
        sqlx::query(
            "INSERT INTO managed_worktrees (worktree_id, project_id, seat_id, repo_path,
                repo_common_dir, worktree_path, branch_ref, base_oid, created_at)
             VALUES (?, ?, 'gone', 'r', 'r', ?, 'refs/heads/acr/x', 'o', 'now')",
        )
        .bind(format!("wt-{n}"))
        .bind(PROJECT)
        .bind(format!("p{n}"))
        .execute(fx.daemon.db_pool())
        .await
        .unwrap();
    }
    let mut events = fx.daemon.subscribe_events();
    let op = fx.prompt(GPT, "b").await.unwrap();
    fx.reach(&op, OperationState::Failed).await;
    let mut seen = None;
    while let Ok(event) = events.try_recv() {
        if let DaemonEvent::HarnessLaunchRejected { rejection, .. } = event {
            seen = Some(rejection.code);
        }
    }
    assert_eq!(seen, Some(RejectionCode::WorktreeLimit));
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn a_cut_off_turn_frees_its_seat_only_with_proof() {
    let root = std::env::temp_dir().join(format!("acr-be3-store-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let database = root.join("guild.sqlite");
    let admit = |id: &str| OperationAdmissionRequest {
        attachment_ids: Vec::new(),
        client_request_id: id.into(),
        target: DispatchTarget::Seat {
            seat_id: CLAUDE.into(),
        },
        input: PromptInputEnvelope::LiteralPrompt {
            text: "hello".into(),
            attributed_context: vec![],
        },
        expected_turn_id: None,
        mentions: Vec::new(),
        btw_mentions: Vec::new(),
        artifact_mentions: Vec::new(),
    };
    // An earlier run: a turn was sent, then the app was cut off.
    let store = SqliteStore::open(&database, false).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    let earlier = store.daemon_epoch();
    store.record_daemon_run(4_000_000_000, "1").await.unwrap();
    let op = store
        .admit_operation(&LOCAL, &admit("cut"))
        .await
        .unwrap()
        .ack
        .operation_id;
    store.claim_next_queued_operation().await.unwrap().unwrap();
    store
        .record_harness_session(
            &"conn-1".into(),
            &CLAUDE.into(),
            HarnessKind::ClaudeCode,
            "1",
            "s",
            None,
            "C:/work",
            acr_core::domain::TrustProfile::Untrusted,
            None,
            1,
        )
        .await
        .unwrap();
    store
        .acquire_worktree_lease(
            &CLAUDE.into(),
            "C:/work",
            "C:/work",
            "HEAD",
            "HEAD",
            &"conn-1".into(),
            Some("pre-spawn:conn-1"),
        )
        .await
        .unwrap();
    store
        .mark_inflight_ops_indeterminate_on_sleep()
        .await
        .unwrap();
    store.close().await;

    let store = SqliteStore::open(&database, false).await.unwrap();
    let next = store
        .admit_operation(&LOCAL, &admit("next"))
        .await
        .unwrap()
        .ack
        .operation_id;
    assert!(store.claim_next_queued_operation().await.unwrap().is_none());
    let held: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM worktree_bindings WHERE seat_id = ? AND (lease_holder_connection_id IS NOT NULL OR process_tree_verified_dead = 0)",
    )
    .bind(CLAUDE)
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(held, 1);
    assert!(store
        .release_ended_epoch(store.daemon_epoch(), OsReapMechanism::WindowsJobObject)
        .await
        .is_err());
    let runs = store.earlier_daemon_runs().await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].daemon_epoch, earlier);
    assert_eq!(
        store
            .release_ended_epoch(earlier, OsReapMechanism::WindowsJobObject)
            .await
            .unwrap(),
        (1, 1)
    );
    let held_after: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM worktree_bindings WHERE seat_id = ? AND (lease_holder_connection_id IS NOT NULL OR process_tree_verified_dead = 0)",
    )
    .bind(CLAUDE)
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(held_after, 0);
    let (claimed, _) = store.claim_next_queued_operation().await.unwrap().unwrap();
    assert_eq!(claimed.op_id, next);
    // The cut-off turn is settled as interrupted and never sent again.
    assert_eq!(
        store.get_operation(&op).await.unwrap().state,
        OperationState::Interrupted
    );
    store.close().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn a_queued_prompt_survives_a_restart() {
    let root = std::env::temp_dir().join(format!("acr-be3-store-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let database = root.join("guild.sqlite");
    let store = SqliteStore::open(&database, false).await.unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    let op = store
        .admit_operation(
            &LOCAL,
            &OperationAdmissionRequest {
                attachment_ids: Vec::new(),
                client_request_id: "wait".into(),
                target: DispatchTarget::Seat {
                    seat_id: GPT.into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "hello".into(),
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
        .ack
        .operation_id;
    store.close().await;
    let store = SqliteStore::open(&database, false).await.unwrap();
    let (claimed, intent) = store.claim_next_queued_operation().await.unwrap().unwrap();
    assert_eq!(claimed.op_id, op);
    assert_eq!(intent.prompt_text(), "hello");
    store.close().await;
    let _ = std::fs::remove_dir_all(&root);
}

/// Refuses to launch as signed out while `signed_out` is set.
struct SignInDriver {
    inner: FakeDriver,
    signed_out: Arc<AtomicBool>,
}

#[async_trait::async_trait]
impl AgentDriver for SignInDriver {
    fn manifest(&self) -> &DriverManifest {
        self.inner.manifest()
    }
    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> Result<VerifiedLaunchPlan, DriverError> {
        if self.signed_out.load(Ordering::SeqCst) {
            return Err(DriverError::AuthRequired);
        }
        self.inner.prepare_launch(request).await
    }
    async fn spawn_session(
        &self,
        plan: VerifiedLaunchPlan,
    ) -> Result<(Box<dyn DriverSession>, DriverEventChannels), DriverError> {
        self.inner.spawn_session(plan).await
    }
}

#[tokio::test]
async fn a_finished_turn_clears_the_sign_out_on_every_seat_of_that_cli() {
    let signed_out = Arc::new(AtomicBool::new(true));
    let fixture = boot_with(vec![Arc::new(SignInDriver {
        inner: FakeDriver::new(HarnessKind::ClaudeCode),
        signed_out: Arc::clone(&signed_out),
    })])
    .await;
    make_repo(&fixture.repo());
    fixture.bind(&fixture.repo()).await;
    let epoch = fixture.daemon.daemon_epoch();
    let second = fixture
        .daemon
        .create_seat(
            &LOCAL,
            serde_json::from_value(serde_json::json!({
                "expectedDaemonEpoch": epoch, "clientRequestId": "second-claude",
                "draft": {
                    "projectId": PROJECT, "displayName": "Second Claude", "seatObjectId": null,
                    "seatRole": "lead",
                    "source": { "kind": "custom", "settings": {
                        "harness": "claude_code", "family": "claude", "modelId": "vendor/model",
                        "effort": null, "approvalMode": "manual", "autonomyMode": "work_focused",
                    } },
                },
            }))
            .unwrap(),
        )
        .await
        .unwrap()
        .seat_id;
    let auth = |seat: &str| {
        let daemon = &fixture.daemon;
        let seat = seat.to_owned();
        async move {
            daemon
                .get_seat_runtime(&seat)
                .await
                .unwrap()
                .unwrap()
                .auth_state
        }
    };

    for (seat, id) in [(CLAUDE, "out-1"), (second.as_str(), "out-2")] {
        let op = fixture.prompt(seat, id).await.unwrap();
        fixture.reach(&op, OperationState::Failed).await;
        assert!(
            matches!(auth(seat).await, AuthState::Expired { reason: Some(reason) } if reason == "HARNESS_SIGNED_OUT"),
            "{seat} must show the sign-out"
        );
    }

    signed_out.store(false, Ordering::SeqCst);
    fixture.run(CLAUDE, "back").await;
    for seat in [CLAUDE, second.as_str()] {
        tokio::time::timeout(Duration::from_secs(5), async {
            while auth(seat).await != AuthState::Ok {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{seat} still shows the sign-out"));
    }
}

#[tokio::test]
async fn git_file_mentions_use_only_safe_repository_metadata_and_refuse_replacement() {
    use acr_daemon::file_mentions::SearchProjectFiles;

    let fx = boot(false).await;
    let repo = fx.repo();
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "--quiet"]);
    std::fs::write(repo.join(".gitignore"), "ignored.txt\n").unwrap();
    std::fs::write(repo.join("tracked.txt"), "tracked\n").unwrap();
    git(&repo, &["add", "tracked.txt"]);
    std::fs::write(repo.join("visible.txt"), "visible\n").unwrap();
    std::fs::write(repo.join("ignored.txt"), "ignored\n").unwrap();
    let marker = fx.root.join("fsmonitor-ran");
    let hook = repo.join("monitor.sh");
    std::fs::write(&hook, format!("#!/bin/sh\ntouch '{}'\n", marker.display())).unwrap();
    git(
        &repo,
        &[
            "config",
            "--local",
            "core.fsmonitor",
            hook.to_str().unwrap(),
        ],
    );
    fx.bind(&repo).await;
    let request = || SearchProjectFiles {
        project_id: PROJECT.into(),
        seat_id: None,
        query: "txt".into(),
        limit: Some(50),
    };
    let paths = fx
        .daemon
        .search_project_files(&LOCAL, request())
        .await
        .unwrap()
        .items
        .into_iter()
        .map(|entry| entry.path)
        .collect::<Vec<_>>();
    assert!(paths.contains(&"tracked.txt".into()));
    assert!(paths.contains(&"visible.txt".into()));
    assert!(!paths.contains(&"ignored.txt".into()));
    assert!(!marker.exists());
    std::fs::rename(&repo, repo.with_extension("old")).unwrap();
    std::fs::create_dir(&repo).unwrap();
    assert_eq!(
        code(fx.daemon.search_project_files(&LOCAL, request()).await),
        RejectionCode::UntrustedWorkspace
    );
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn native_prompt_selection_mentions_inside_paths_and_copies_elsewhere() {
    let fx = boot(false).await;
    let repo = fx.repo();
    fx.bind(&repo).await;
    let folder = repo.join("src");
    std::fs::create_dir(&folder).unwrap();
    let inside = folder.join("large.bin");
    let sparse = std::fs::File::create(&inside).unwrap();
    sparse
        .set_len(acr_core::attachments::FILE_LIMIT as u64 + 1)
        .unwrap();
    drop(sparse);
    let outside = fx.root.join("outside");
    std::fs::create_dir(&outside).unwrap();
    let picture = outside.join("photo.png");
    std::fs::write(
        &picture,
        b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x10\0\0\0\x20",
    )
    .unwrap();
    let epoch = fx.daemon.daemon_epoch();
    let target = PromptFilesTarget {
        project_id: PROJECT.into(),
        seat_id: None,
    };
    let picked = fx
        .daemon
        .collect_prompt_files(
            &LOCAL,
            epoch,
            Some(&target),
            vec![
                inside.clone(),
                folder.clone(),
                picture.clone(),
                outside.clone(),
            ],
        )
        .await
        .unwrap();
    assert_eq!(
        picked
            .mentions
            .iter()
            .map(|mention| mention.path.as_str())
            .collect::<Vec<_>>(),
        ["src/large.bin", "src"]
    );
    assert_eq!(picked.attachments.len(), 1);
    assert_eq!(picked.attachments[0].mime, "image/png");
    assert_eq!(picked.refused.len(), 1);
    assert_eq!(
        serde_json::to_value(&picked.refused[0]).unwrap(),
        serde_json::json!({"name":"outside","reason":"folder"})
    );
    let small = folder.join("small.txt");
    std::fs::write(&small, "inside").unwrap();
    let null_pick = fx
        .daemon
        .collect_prompt_files(&LOCAL, epoch, None, vec![small.clone()])
        .await
        .unwrap();
    assert!(null_pick.mentions.is_empty());
    assert_eq!(null_pick.attachments[0].name, "small.txt");
    let missing = PromptFilesTarget {
        project_id: "missing".into(),
        seat_id: None,
    };
    let fallback = fx
        .daemon
        .collect_prompt_files(&LOCAL, epoch, Some(&missing), vec![small.clone()])
        .await
        .unwrap();
    assert!(fallback.mentions.is_empty());
    assert_eq!(fallback.attachments[0].name, "small.txt");
    assert_eq!(
        code(
            fx.daemon
                .collect_prompt_files(&LOCAL, epoch, Some(&target), vec![small.clone(); 21])
                .await
        ),
        RejectionCode::TooManyAttachments
    );
    assert_eq!(
        code(
            fx.daemon
                .collect_prompt_files(&LOCAL, epoch + 1, Some(&target), vec![])
                .await
        ),
        RejectionCode::Conflict
    );

    #[cfg(windows)]
    for spelling in [
        fx.root.join("REPO/src/small.txt"),
        std::fs::canonicalize(&small).unwrap(),
    ] {
        assert_eq!(
            fx.daemon
                .project_mention_for_path(&LOCAL, epoch, &target, spelling)
                .await
                .unwrap()
                .unwrap()
                .path,
            "src/small.txt"
        );
    }

    let link = repo.join("junction");
    #[cfg(windows)]
    assert!(Command::new("cmd")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(&link)
        .arg(&outside)
        .status()
        .unwrap()
        .success());
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    for picked in [link.clone(), link.join("photo.png")] {
        assert!(fx
            .daemon
            .project_mention_for_path(&LOCAL, epoch, &target, picked)
            .await
            .unwrap()
            .is_none());
    }
    assert_eq!(
        code(
            fx.daemon
                .collect_prompt_files(&LOCAL, epoch, Some(&target), vec![link.join("photo.png")])
                .await
        ),
        RejectionCode::AttachmentUnreadable
    );
    #[cfg(windows)]
    std::fs::remove_dir(link).unwrap();
    #[cfg(unix)]
    {
        std::fs::remove_file(link).unwrap();
        let file_link = repo.join("file-link.png");
        std::os::unix::fs::symlink(picture, &file_link).unwrap();
        assert!(fx
            .daemon
            .project_mention_for_path(&LOCAL, epoch, &target, file_link)
            .await
            .unwrap()
            .is_none());
    }
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn phase4_project_policy_paths_pruning_and_shelving() {
    let fx = boot(false).await;
    let repo = fx.repo();
    make_repo(&repo);
    git(&repo, &["branch", "review-base"]);
    std::fs::write(repo.join("a.txt"), "current branch\n").unwrap();
    git(&repo, &["commit", "-am", "advance main", "--quiet"]);
    fx.bind(&repo).await;
    fx.set_use_worktrees(true).await;
    let current = fx
        .daemon
        .store()
        .get_project(&PROJECT.into())
        .await
        .unwrap();
    let update = |mut fields: serde_json::Value| {
        fields["projectId"] = serde_json::json!(PROJECT);
        serde_json::from_value::<UpdateProjectRequest>(fields).unwrap()
    };
    let patch = update(serde_json::json!({
        "customInstructionsMd": "  Prefer small\u{202e} edits.  ",
        "worktreeBaseBranch": "review-base",
        "worktreeBranchPrefix": "review/",
        "autoCleanupWorktreesOnRetire": true,
        "defaultAutonomyMode": "silent",
        "wakeDebounceSeconds": 300,
        "maxConcurrentTurns": 1
    }));
    let changed = fx
        .daemon
        .update_project(&LOCAL, patch.clone())
        .await
        .unwrap();
    assert_eq!(
        changed.custom_instructions_md.as_deref(),
        Some("Prefer small edits.")
    );
    assert_eq!(
        changed.default_autonomy_mode,
        Some(acr_core::domain::AutonomyMode::Silent)
    );
    assert_eq!(changed.wake_debounce_seconds, Some(300));
    assert_eq!(changed.max_concurrent_turns, Some(1));
    assert_eq!(changed.policy_revision, current.policy_revision + 1);
    let unchanged = fx.daemon.update_project(&LOCAL, patch).await.unwrap();
    assert_eq!(unchanged.policy_revision, changed.policy_revision);
    for invalid in [
        serde_json::json!({ "worktreeBaseBranch": "../main" }),
        serde_json::json!({ "worktreeBranchPrefix": "with spaces" }),
        serde_json::json!({ "maxConcurrentTurns": 0 }),
        serde_json::json!({ "wakeDebounceSeconds": 301 }),
    ] {
        assert_eq!(
            code(fx.daemon.update_project(&LOCAL, update(invalid)).await),
            RejectionCode::InvalidInput
        );
    }
    let cleared = fx.daemon.update_project(&LOCAL, update(serde_json::json!({
        "customInstructionsMd": null, "defaultAutonomyMode": null, "wakeDebounceSeconds": null,
    }))).await.unwrap();
    assert_eq!(
        (
            cleared.custom_instructions_md,
            cleared.default_autonomy_mode,
            cleared.wake_debounce_seconds
        ),
        (None, None, None)
    );
    assert!(cleared.auto_cleanup_worktrees_on_retire);

    let resolved = fx
        .daemon
        .resolve_workspace_full_path(&LOCAL, &PROJECT.into(), None, "a.txt")
        .await
        .unwrap();
    assert_eq!(Path::new(&resolved), repo.join("a.txt"));
    assert!(fx
        .daemon
        .resolve_workspace_full_path(&LOCAL, &PROJECT.into(), None, "../repo/a.txt")
        .await
        .is_err());
    assert!(fx
        .daemon
        .resolve_workspace_full_path(&LOCAL, &PROJECT.into(), None, "missing.txt")
        .await
        .is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(repo.join("a.txt"), repo.join("link.txt")).unwrap();
        assert!(fx
            .daemon
            .resolve_workspace_full_path(&LOCAL, &PROJECT.into(), None, "link.txt")
            .await
            .is_err());
    }

    fx.run(CLAUDE, "shared-folder").await;
    let op = fx.run(GPT, "configured-worktree").await;
    let worktree = PathBuf::from(fx.cwd(&op).await);
    assert!(fx.worktrees().await[0].branch.starts_with("review/"));
    assert_eq!(
        std::fs::read_to_string(worktree.join("a.txt"))
            .unwrap()
            .trim(),
        "one"
    );
    std::fs::write(worktree.join("dirty.txt"), "keep this").unwrap();
    let pruned = fx
        .daemon
        .prune_project_worktrees(&LOCAL, PROJECT)
        .await
        .unwrap();
    assert_eq!((pruned.removed_count, pruned.skipped_dirty_count), (0, 1));
    std::fs::remove_file(worktree.join("dirty.txt")).unwrap();
    let pruned = fx
        .daemon
        .prune_project_worktrees(&LOCAL, PROJECT)
        .await
        .unwrap();
    assert_eq!(
        (pruned.removed_count, pruned.skipped_dirty_count),
        (1, 0),
        "{:?}",
        pruned.errors
    );
    assert!(!worktree.exists());

    let epoch = fx.daemon.daemon_epoch();
    assert_eq!(
        code(
            fx.daemon
                .shelve_project_pod(&LOCAL, &PROJECT.into(), epoch + 1)
                .await
        ),
        RejectionCode::Conflict
    );
    let shelved = fx
        .daemon
        .shelve_project_pod(&LOCAL, &PROJECT.into(), epoch)
        .await
        .unwrap();
    assert!(shelved.orphaned_at.is_some());
    assert_eq!(
        fx.daemon.store().get_seat(GPT).await.unwrap().project_id,
        PROJECT
    );
    assert_eq!(
        fx.daemon
            .shelve_project_pod(&LOCAL, &PROJECT.into(), epoch)
            .await
            .unwrap()
            .orphaned_at,
        shelved.orphaned_at
    );
    fx.daemon.undo_last_build_edit().await.unwrap();
    assert!(fx
        .daemon
        .store()
        .get_project(&PROJECT.into())
        .await
        .unwrap()
        .orphaned_at
        .is_none());
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn phase4_project_turn_limit_queues_other_seats_until_a_slot_frees() {
    let fx = boot(true).await;
    fx.daemon
        .update_project(
            &LOCAL,
            UpdateProjectRequest {
                project_id: PROJECT.into(),
                max_concurrent_turns: Some(Some(1)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let first = fx.prompt(CLAUDE, "hold-slot").await.unwrap();
    fx.reach(&first, OperationState::Accepted).await;
    let next = fx.prompt(GPT, "wait-for-slot").await.unwrap();
    assert!(fx
        .daemon
        .store()
        .claim_next_queued_operation()
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        fx.daemon.store().get_operation(&next).await.unwrap().state,
        OperationState::Queued
    );
    assert!(fx.stop(CLAUDE).await);
    fx.reach(&next, OperationState::Accepted).await;
    assert!(fx.stop(GPT).await);
    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn prune_cleans_empty_worktree_directory_and_relative_gitdir() {
    let fx = boot(false).await;
    let repo = fx.repo();
    make_repo(&repo);
    fx.bind(&repo).await;
    fx.set_use_worktrees(true).await;
    fx.run(CLAUDE, "a").await;

    // 1. A clean worktree whose `.git` uses a relative `gitdir:` path is verified and pruned.
    let op = fx.run(GPT, "b").await;
    let path = PathBuf::from(fx.cwd(&op).await);
    let dot_git = path.join(".git");
    let raw = std::fs::read_to_string(&dot_git).unwrap();
    let abs_gitdir = std::fs::canonicalize(raw.trim().strip_prefix("gitdir: ").unwrap()).unwrap();
    let canon_path = std::fs::canonicalize(&path).unwrap();
    let mut from_parts: Vec<_> = canon_path.components().collect();
    let mut to_parts: Vec<_> = abs_gitdir.components().collect();
    let common = from_parts
        .iter()
        .zip(to_parts.iter())
        .take_while(|(a, b)| a == b)
        .count();
    from_parts.drain(..common);
    to_parts.drain(..common);
    let mut rel_parts = vec!["..".to_string(); from_parts.len()];
    rel_parts.extend(
        to_parts
            .into_iter()
            .map(|c| c.as_os_str().to_string_lossy().into_owned()),
    );
    let rel_gitdir = rel_parts.join("/");
    std::fs::write(&dot_git, format!("gitdir: {rel_gitdir}\n")).unwrap();
    let pruned = fx
        .daemon
        .prune_project_worktrees(&LOCAL, PROJECT)
        .await
        .unwrap();
    assert!(pruned.errors.is_empty(), "{:?}", pruned.errors);
    assert_eq!(pruned.removed_count, 1);
    assert!(!path.exists());

    // 2. An empty worktree directory without `.git` is also verified and pruned cleanly.
    let op2 = fx.run(GPT, "c").await;
    let path2 = PathBuf::from(fx.cwd(&op2).await);
    std::fs::remove_dir_all(&path2).unwrap();
    std::fs::create_dir(&path2).unwrap();
    let pruned2 = fx
        .daemon
        .prune_project_worktrees(&LOCAL, PROJECT)
        .await
        .unwrap();
    assert_eq!(pruned2.removed_count, 1);
    assert!(pruned2.errors.is_empty(), "{:?}", pruned2.errors);
    assert!(!path2.exists());
    assert!(fx.worktrees().await.is_empty());

    fx.daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn removing_or_pruning_worktree_clears_only_affected_sleeping_seat_session_id() {
    const GEMINI: &str = "seat-gemini-lead";
    let drivers: Vec<Arc<dyn AgentDriver>> = [
        HarnessKind::ClaudeCode,
        HarnessKind::Codex,
        HarnessKind::Acp,
    ]
    .into_iter()
    .map(|harness| Arc::new(FakeDriver::new(harness)) as Arc<dyn AgentDriver>)
    .collect();
    let fx = boot_with(drivers).await;
    let repo = fx.repo();
    make_repo(&repo);
    fx.bind(&repo).await;
    fx.set_use_worktrees(true).await;

    // 1. Run one turn on CLAUDE (main repo), GPT (worktree 1), and GEMINI (worktree 2) so all
    //    three sleep with valid `fence.harness_session_id`.
    let op_claude = fx.run(CLAUDE, "claude main repo turn").await;
    let op_gpt = fx.run(GPT, "gpt worktree turn").await;
    let op_gemini = fx.run(GEMINI, "gemini worktree turn").await;
    let claude_cwd = fx.cwd(&op_claude).await;
    let gpt_cwd = fx.cwd(&op_gpt).await;
    let gemini_cwd = fx.cwd(&op_gemini).await;
    assert_ne!(gpt_cwd, claude_cwd);
    assert_ne!(gemini_cwd, claude_cwd);
    assert_ne!(gpt_cwd, gemini_cwd);

    let claude_sid = fx
        .daemon
        .runtime()
        .get_snapshot(CLAUDE)
        .await
        .unwrap()
        .fence
        .harness_session_id
        .expect("CLAUDE sleeping seat should retain its harness_session_id");
    let gpt_sid = fx
        .daemon
        .runtime()
        .get_snapshot(GPT)
        .await
        .unwrap()
        .fence
        .harness_session_id
        .expect("GPT sleeping seat should retain its harness_session_id");
    let gemini_sid = fx
        .daemon
        .runtime()
        .get_snapshot(GEMINI)
        .await
        .unwrap()
        .fence
        .harness_session_id
        .expect("GEMINI sleeping seat should retain its harness_session_id");
    assert_ne!(gpt_sid, gemini_sid);

    // 2. Single worktree removal (`remove_worktree`) clears GPT's sleeping session ID immediately
    //    without touching CLAUDE (main repo) or GEMINI (other worktree).
    let listed = fx.worktrees().await;
    let gpt_wt = listed
        .iter()
        .find(|wt| wt.seat_id == GPT)
        .expect("GPT worktree listed");
    fx.daemon
        .remove_worktree(&LOCAL, fx.removal(gpt_wt))
        .await
        .unwrap();

    assert_eq!(
        fx.daemon
            .runtime()
            .get_snapshot(GPT)
            .await
            .unwrap()
            .fence
            .harness_session_id,
        None,
        "remove_worktree must immediately clear the affected sleeping seat's harness_session_id"
    );
    assert_eq!(
        fx.daemon
            .runtime()
            .get_snapshot(CLAUDE)
            .await
            .unwrap()
            .fence
            .harness_session_id
            .as_deref(),
        Some(claude_sid.as_str()),
        "remove_worktree must not affect another seat on the main repo"
    );
    assert_eq!(
        fx.daemon
            .runtime()
            .get_snapshot(GEMINI)
            .await
            .unwrap()
            .fence
            .harness_session_id
            .as_deref(),
        Some(gemini_sid.as_str()),
        "remove_worktree must not affect another seat's sleeping worktree session"
    );

    // 3. Give GPT a fresh worktree with a dirty file (so batch prune skips it), then run
    //    `prune_project_worktrees` to remove GEMINI's clean worktree.
    let op_gpt_new = fx.run(GPT, "gpt fresh worktree turn").await;
    let gpt_new_cwd = PathBuf::from(fx.cwd(&op_gpt_new).await);
    std::fs::write(gpt_new_cwd.join("dirty.txt"), "keep me\n").unwrap();
    let gpt_new_sid = fx
        .daemon
        .runtime()
        .get_snapshot(GPT)
        .await
        .unwrap()
        .fence
        .harness_session_id
        .expect("GPT should have a new harness_session_id");

    let pruned = fx
        .daemon
        .prune_project_worktrees(&LOCAL, PROJECT)
        .await
        .unwrap();
    assert_eq!(pruned.removed_count, 1);
    assert_eq!(pruned.skipped_dirty_count, 1);
    assert!(pruned.errors.is_empty(), "{:?}", pruned.errors);

    assert_eq!(
        fx.daemon
            .runtime()
            .get_snapshot(GEMINI)
            .await
            .unwrap()
            .fence
            .harness_session_id,
        None,
        "prune_project_worktrees must immediately clear the pruned sleeping seat's harness_session_id"
    );
    assert_eq!(
        fx.daemon
            .runtime()
            .get_snapshot(GPT)
            .await
            .unwrap()
            .fence
            .harness_session_id
            .as_deref(),
        Some(gpt_new_sid.as_str()),
        "prune_project_worktrees must not clear a seat whose worktree was kept"
    );

    // 4. Removing an older unattached worktree belonging to a seat that has already switched to
    //    a newer session/workspace must preserve the seat's newer session ID.
    let project_repo = fx
        .daemon
        .store()
        .get_project(&PROJECT.into())
        .await
        .unwrap()
        .repo_path
        .unwrap();
    let gpt_wt_id_old = format!("wt-old-{}", Uuid::new_v4());
    let old_wt_path = fx.root.join("old-wt-missing");
    fx.daemon
        .store()
        .record_managed_worktree(&acr_core::sqlite::ManagedWorktree {
            worktree_id: gpt_wt_id_old.clone(),
            project_id: PROJECT.into(),
            seat_id: GPT.into(),
            repo_path: project_repo.clone(),
            repo_common_dir: PathBuf::from(&project_repo)
                .join(".git")
                .to_string_lossy()
                .into_owned(),
            worktree_path: old_wt_path.to_string_lossy().into_owned(),
            branch_ref: "refs/heads/acr/old-switched".into(),
            base_oid: "0000000000000000000000000000000000000000".into(),
            created_at: chrono::Utc::now().to_rfc3339(),
            branch_created_by_app: true,
        })
        .await
        .unwrap();
    let listed_again = fx.worktrees().await;
    let old_wt = listed_again
        .iter()
        .find(|wt| wt.worktree_id == gpt_wt_id_old)
        .expect("old unattached worktree listed");
    fx.daemon
        .remove_worktree(&LOCAL, fx.removal(old_wt))
        .await
        .unwrap();
    assert_eq!(
        fx.daemon
            .runtime()
            .get_snapshot(GPT)
            .await
            .unwrap()
            .fence
            .harness_session_id
            .as_deref(),
        Some(gpt_new_sid.as_str()),
        "removing an old worktree must not clear a seat that switched to a newer worktree/session"
    );

    fx.daemon.graceful_shutdown().await.unwrap();
}
