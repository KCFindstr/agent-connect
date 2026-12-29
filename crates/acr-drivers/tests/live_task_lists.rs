//! Live check that each signed-in CLI reports its task list, also in a later turn and after a
//! resume. It runs small turns on a cheap model, so it is ignored by default:
//! `cargo test -p acr-drivers --test live_task_lists -- --ignored --nocapture`

use std::time::Duration;

use acr_core::domain::{ApprovalMode, CollaborationMode, HarnessKind, TrustProfile};
use acr_core::runtime::{
    TaskListItem,
    TaskListItemStatus::{self, Completed, Pending},
    ThreadScope,
};
use acr_drivers::protocol::ResumeBinding;
use acr_drivers::{
    AcpVendor, AgentDriver, ClaudeCodeDriver, CodexDriver, DriverEvent, DriverLaunchRequest,
    DriverRequest, GenericAcpDriver,
};

const FIRST: &str = "Use your task list (to-do or plan) tool to make a list with exactly three \
tasks: Alpha, Beta, Gamma. Mark Alpha as completed in the list. Leave the other two pending. Do \
no other work, then reply DONE.";
const SECOND: &str =
    "Mark Beta as completed in your task list. Leave Gamma pending. Do no other work, then reply DONE.";
const THIRD: &str = "Mark Gamma as completed in your task list. Do no other work, then reply DONE.";

/// Runs one turn per prompt and returns the last list of each, with the session id.
async fn run(
    driver: &dyn AgentDriver,
    harness: HarnessKind,
    model: &str,
    folder: &str,
    resume: Option<String>,
    prompts: &[&str],
) -> (Vec<Vec<TaskListItem>>, Option<String>) {
    let plan = driver
        .prepare_launch(DriverLaunchRequest {
            connection_id: "conn-live".into(),
            seat_id: "seat-live".into(),
            harness,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: folder.into(),
            model_slug: model.into(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: Default::default(),
            collaboration_mode: CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::Untrusted,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 0,
            env_allowlist: Default::default(),
            resume_binding: resume.map(|harness_session_id| ResumeBinding {
                claude_fork: None,
                harness_session_id,
                canonical_cwd: folder.into(),
                trust_profile: TrustProfile::Untrusted,
                fork_session: false,
            }),
        })
        .await
        .unwrap();
    let (session, mut channels) = driver.spawn_session(plan).await.unwrap();
    let mut lists = Vec::new();
    let mut session_id = session.fence().harness_session_id.clone();
    for (index, prompt) in prompts.iter().enumerate() {
        session
            .send_fenced(
                &session.fence().clone(),
                DriverRequest::StartTurn {
                    client_request_id: format!("live-{index}"),
                    target_thread: ThreadScope::Lead,
                    prompt_text: (*prompt).into(),
                    attributed_context: None,
                    child_handle: None,
                },
            )
            .await
            .unwrap();
        let list = tokio::time::timeout(Duration::from_secs(120), async {
            let mut last = Vec::new();
            loop {
                let frame = tokio::select! {
                    frame = channels.control.recv() => frame.expect("session ended"),
                    Some(_) = channels.deltas.recv() => continue,
                    Some(_) = channels.snapshots.recv() => continue,
                };
                match frame.event {
                    // Claude Code names its session only once a turn runs.
                    DriverEvent::SessionBound {
                        harness_session_id, ..
                    } => session_id = Some(harness_session_id),
                    DriverEvent::TaskListUpdated { items, .. } => last = items,
                    DriverEvent::TurnTerminal { .. } => return last,
                    _ => {}
                }
            }
        })
        .await
        .expect("the turn ends");
        println!("{harness:?} {model} turn {index}: {list:?}");
        lists.push(list);
    }
    session.kill_process_tree().await.unwrap();
    (lists, session_id)
}

fn statuses(list: &[TaskListItem]) -> Vec<TaskListItemStatus> {
    list.iter().map(|item| item.status).collect()
}

async fn check(driver: &dyn AgentDriver, harness: HarnessKind, model: &str) {
    let folder =
        std::env::temp_dir().join(format!("acr-live-tasks-{harness:?}-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let cwd = folder.to_string_lossy().into_owned();
    let (lists, id) = run(driver, harness, model, &cwd, None, &[FIRST, SECOND]).await;
    assert_eq!(statuses(&lists[0]), [Completed, Pending, Pending]);
    assert_eq!(statuses(&lists[1]), [Completed, Completed, Pending]);
    let id = id.expect("a session id to resume");
    let (lists, _) = run(driver, harness, model, &cwd, Some(id), &[THIRD]).await;
    assert_eq!(statuses(&lists[0]), [Completed, Completed, Completed]);
    let _ = std::fs::remove_dir_all(&folder);
}

#[tokio::test]
#[ignore = "requires a signed-in Claude Code CLI and runs small model turns"]
async fn live_claude_task_list() {
    check(&ClaudeCodeDriver::new(), HarnessKind::ClaudeCode, "haiku").await;
}

#[tokio::test]
#[ignore = "requires a signed-in Codex CLI and runs small model turns"]
async fn live_codex_task_list() {
    check(&CodexDriver::new(), HarnessKind::Codex, "gpt-5.6-luna").await;
}

#[tokio::test]
#[ignore = "requires a signed-in Grok CLI and runs small model turns"]
async fn live_grok_task_list() {
    let driver = GenericAcpDriver::new(AcpVendor::Grok);
    check(&driver, HarnessKind::Grok, "grok-4.5").await;
}
