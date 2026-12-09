use acr_core::domain::TrustProfile;
use acr_core::runtime::SessionFence;
use acr_drivers::acp::wire::{normalize_acp_frame, AcpNormalizerState};
use acr_drivers::claude::wire::{normalize_claude_frame, ClaudeNormalizerState};
use acr_drivers::codex::wire::{normalize_codex_frame, CodexNormalizerState};
use acr_drivers::DriverEvent;
use serde_json::json;

fn fence() -> SessionFence {
    SessionFence {
        connection_id: "connection".into(),
        seat_id: "seat".into(),
        daemon_epoch: 1,
        conn_gen: 1,
        harness_session_id: Some("session".into()),
    }
}

#[test]
fn codex_completed_plan_and_file_update_use_the_authoritative_item() {
    let mut state = CodexNormalizerState {
        root_thread_id: Some("session".into()),
        ..Default::default()
    };
    let notes = [
        json!({"type":"plan","id":"plan-1","text":"## Plan"}),
        json!({"type":"fileChange","id":"patch-1","status":"completed","changes":[{
            "path":"one.txt","kind":{"type":"update","move_path":"two.txt"},
            "diff":"@@ -1 +1 @@\n-old\n+new\n"
        }]}),
    ];
    for note in notes {
        let f = serde_json::from_value(json!({"method":"item/completed","params":{
            "threadId":"session","turnId":"turn","item":note
        }}))
        .unwrap();
        let events = normalize_codex_frame(&fence(), &mut state, &f);
        if note["type"] == "plan" {
            assert!(events.iter().any(|(_, f)| matches!(&f.event, DriverEvent::PlanUpdated { turn_id, text } if turn_id == "turn" && text == "## Plan")));
        } else {
            assert!(events.iter().any(|(_, f)| matches!(&f.event, DriverEvent::FileEdited { path, old_path: Some(old), .. } if path == "two.txt" && old == "one.txt")));
        }
    }
}

#[test]
fn claude_normalizes_exit_plan_edit_result_and_checkpoint_replay() {
    let mut state = ClaudeNormalizerState {
        active_human_turn_uuid: Some("turn".into()),
        plan_turn_id: Some("turn".into()),
        trust_profile: TrustProfile::UserTrusted,
        ..Default::default()
    };
    let f = serde_json::from_value(
        json!({"type":"control_request","request_id":"plan","request":{
            "subtype":"can_use_tool","tool_name":"ExitPlanMode","input":{"plan":"## Plan"}
        }}),
    )
    .unwrap();
    let events = normalize_claude_frame(&fence(), &mut state, f).unwrap();
    assert!(events.iter().any(
        |(_, f)| matches!(&f.event, DriverEvent::ApprovalRequested { payload }
        if payload.plan.as_deref() == Some("## Plan") && payload.offered_choices.len() == 2)
    ));
    let messages = [
        json!({"type":"assistant","session_id":"session","message":{"content":[
            {"type":"tool_use","id":"edit1","name":"Edit","input":{"file_path":"a.txt","old_string":"old","new_string":"new"}}
        ]}}),
        json!({"type":"user","session_id":"session","message":{"content":[{"type":"tool_result","tool_use_id":"edit1"}]}}),
        json!({"type":"user","session_id":"session","uuid":"turn","isReplay":true,"message":{"content":"prompt"}}),
    ];
    let events = messages
        .into_iter()
        .flat_map(|value| {
            normalize_claude_frame(&fence(), &mut state, serde_json::from_value(value).unwrap())
                .unwrap()
        })
        .collect::<Vec<_>>();
    assert!(events.iter().any(|(_, f)| matches!(&f.event, DriverEvent::FileEdited { before: Some(old), after: Some(new), .. } if old == "old" && new == "new")));
    assert!(events.iter().any(|(_, f)| matches!(&f.event, DriverEvent::CheckpointRecorded { turn_id } if turn_id == "turn")));
}

#[test]
fn acp_commands_are_scoped_and_edits_wait_for_successful_completion() {
    let mut state = AcpNormalizerState {
        bound_session_id: Some("session".into()),
        active_turn_id: Some("turn".into()),
        trusted_commands: true,
        review_plan_supported: true,
        ..Default::default()
    };
    let update = |state: &mut AcpNormalizerState, message| {
        let f = serde_json::from_value(json!({"jsonrpc":"2.0","method":"session/update",
            "params":{"sessionId":"session","update":message}}))
        .unwrap();
        normalize_acp_frame(&fence(), state, &f).events
    };
    let commands = json!({"sessionUpdate":"available_commands_update","availableCommands":[
        {"name":"report","description":"Prepare report","input":{"hint":"task"}},
        {"name":"hidden","description":"Private","userInvocable":false},
        {"name":"../escape","description":"Invalid"}
    ]});
    let trusted = update(&mut state, commands.clone());
    assert!(trusted.iter().any(|(_, f)| matches!(&f.event, DriverEvent::CommandCatalogDiscovered { entries }
        if entries.len() == 2 && entries.iter().any(|entry| entry.command_id == "skill:report" && entry.arg_hint.as_deref() == Some("task")))));
    state.trusted_commands = false;
    let untrusted = update(&mut state, commands);
    assert!(untrusted.iter().any(
        |(_, f)| matches!(&f.event, DriverEvent::CommandCatalogDiscovered { entries }
        if entries.len() == 2 && entries.iter().any(|entry| entry.command_id == "skill:report"))
    ));
    let staged = update(
        &mut state,
        json!({"sessionUpdate":"tool_call_update","toolCallId":"tool",
        "content":[{"type":"diff","path":"demo.txt","oldText":"old","newText":"new"}]}),
    );
    assert!(staged.is_empty());
    let completed = update(
        &mut state,
        json!({"sessionUpdate":"tool_call_update","toolCallId":"tool","status":"completed"}),
    );
    assert!(completed.iter().any(|(_, f)| matches!(&f.event, DriverEvent::FileEdited { path, whole_file: true, .. } if path == "demo.txt")));
}
