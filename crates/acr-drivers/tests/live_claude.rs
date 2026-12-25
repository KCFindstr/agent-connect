//! Live checks with a signed-in Claude Code CLI. One runs a small Haiku turn, so they are ignored by default:
//! `cargo test -p acr-drivers --test live_claude -- --ignored --nocapture`

use std::time::Duration;

use acr_core::domain::{ApprovalMode, CollaborationMode, HarnessKind, TrustProfile};
use acr_core::ids::NativeRequestId;
use acr_core::runtime::{ApprovalChoice, ThreadScope};
use acr_drivers::claude::ClaudeCodeDriver;
use acr_drivers::{AgentDriver, DriverEvent, DriverLaunchRequest, DriverRequest, SubagentEvent};

const PROMPT: &str = "Use the Agent tool once with run_in_background true and subagent_type \
general-purpose, and this prompt: 'Run the Bash command `mkdir made-by-child` and report the \
result.' Then end your turn at once with the word STARTED. Do not wait for the agent.";

#[tokio::test]
#[ignore = "requires a signed-in Claude Code CLI and runs a small model turn"]
async fn background_subagent_approval_is_accepted_after_the_lead_turn_ended() {
    let folder = std::env::temp_dir().join(format!("acr-live-approval-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let driver = ClaudeCodeDriver::new();
    let plan = driver
        .prepare_launch(DriverLaunchRequest {
            connection_id: "conn-live".into(),
            seat_id: "seat-live".into(),
            harness: HarnessKind::ClaudeCode,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: folder.to_string_lossy().into_owned(),
            model_slug: "haiku".into(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: Default::default(),
            collaboration_mode: CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::Untrusted,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 0,
            env_allowlist: Default::default(),
            resume_binding: None,
        })
        .await
        .unwrap();
    let (session, mut channels) = driver.spawn_session(plan).await.unwrap();
    let fence = session.fence().clone();
    session
        .send_fenced(
            &fence,
            DriverRequest::StartTurn {
                client_request_id: "live-1".into(),
                target_thread: ThreadScope::Lead,
                prompt_text: PROMPT.into(),
                attributed_context: None,
                child_handle: None,
            },
        )
        .await
        .unwrap();

    let mut lead_ended = false;
    let mut waiting: Option<NativeRequestId> = None;
    let mut approved = false;
    let finished = tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            let event = tokio::select! {
                event = channels.control.recv() => event.expect("session ended").event,
                Some(_) = channels.deltas.recv() => continue,
                Some(_) = channels.snapshots.recv() => continue,
            };
            match event {
                DriverEvent::ApprovalRequested { payload } if payload.child_id.is_some() => {
                    println!("subagent asks: {}", payload.title);
                    waiting = Some(payload.native_request_id);
                }
                DriverEvent::ApprovalRequested { payload } => {
                    let choice = allow(payload.native_request_id);
                    session.send_fenced(&fence, choice).await.unwrap();
                }
                DriverEvent::ApprovalResolvedExternally { native_request_id } => {
                    assert_ne!(Some(native_request_id), waiting, "the subagent still waits");
                }
                DriverEvent::TurnTerminal { .. } => {
                    println!("lead turn ended");
                    lead_ended = true;
                }
                DriverEvent::Subagent {
                    event: SubagentEvent::Updated { .. } | SubagentEvent::Completed { .. },
                } if approved && folder.join("made-by-child").is_dir() => break,
                _ => {}
            }
            if lead_ended && !approved {
                if let Some(id) = waiting.clone() {
                    session
                        .send_fenced(&fence, allow(id))
                        .await
                        .expect("a late approval still reaches the subagent");
                    println!("approved after the lead turn");
                    approved = true;
                }
            }
        }
    })
    .await;
    session.kill_process_tree().await.unwrap();
    let _ = std::fs::remove_dir_all(&folder);
    finished.expect("the subagent ran its approved command");
}

fn allow(native_request_id: NativeRequestId) -> DriverRequest {
    DriverRequest::ResolveApproval {
        native_request_id,
        choice_id: None,
        choice: ApprovalChoice::AllowOnce,
        note: None,
    }
}

/// Prints what the model picker gets, with the models newer than the installed CLI.
#[tokio::test]
#[ignore = "requires a signed-in Claude Code CLI"]
async fn live_claude_model_list() {
    use acr_drivers::trait_def::AgentDriver;
    let health = ClaudeCodeDriver::new().probe_health().await;
    for model in &health.models {
        println!(
            "{} | {} | {:?} | {:?} | auto {:?}",
            model.id, model.label, model.quota_model_slug, model.efforts, model.smart_approval
        );
    }
    assert!(!health.models.is_empty());
}
