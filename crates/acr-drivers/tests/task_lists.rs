use acr_core::runtime::{SessionFence, TaskListItem, TaskListItemStatus};
use acr_drivers::acp::wire::{normalize_acp_frame, AcpNormalizerState};
use acr_drivers::claude::wire::{normalize_claude_frame, ClaudeNormalizerState};
use acr_drivers::codex::wire::{normalize_codex_frame, CodexNormalizerState};
use acr_drivers::protocol::{DriverEvent, FencedDriverEvent};
use serde_json::{json, Value};

fn fence() -> SessionFence {
    SessionFence {
        seat_id: "seat".into(),
        connection_id: "connection".into(),
        daemon_epoch: 1,
        conn_gen: 1,
        harness_session_id: Some("root".into()),
    }
}

fn checklist(
    events: Vec<(bool, FencedDriverEvent)>,
    turn: &str,
    source: &str,
) -> Vec<TaskListItem> {
    events
        .into_iter()
        .find_map(|(reliable, frame)| match frame.event {
            DriverEvent::TaskListUpdated {
                turn_id,
                source_label,
                items,
            } => {
                assert!(reliable);
                assert_eq!(turn_id, turn);
                assert_eq!(source_label, source);
                Some(items)
            }
            _ => None,
        })
        .expect("task list event")
}

#[test]
fn codex_plan_notification_and_tool_payload_are_bounded() {
    let mut state = CodexNormalizerState {
        root_thread_id: Some("root".into()),
        ..Default::default()
    };
    state
        .active_turn_by_thread
        .insert("root".into(), "turn".into());
    for method in ["turn/plan/updated", "update_plan"] {
        let frame = serde_json::from_value(json!({
            "method": method,
            "params": { "plan": vec![json!({ "step": "Inspect\n\u{202e} changes", "status": "in_progress" }); 55] }
        })).unwrap();
        let items = checklist(
            normalize_codex_frame(&fence(), &mut state, &frame),
            "turn",
            "Codex plan",
        );
        assert_eq!(items.len(), 50);
        assert_eq!(items[0].content, "Inspect changes");
        assert_eq!(items[0].status, TaskListItemStatus::InProgress);
    }
}

#[test]
fn claude_todos_and_ordered_task_tools_use_the_current_turn() {
    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("root".into()),
        active_human_turn_uuid: Some("turn".into()),
        ..Default::default()
    };
    let tool = |state: &mut ClaudeNormalizerState, name: &str, id: &str, input: Value| {
        let frame = serde_json::from_value(json!({
            "type": "assistant", "session_id": "root",
            "message": { "content": [{ "type": "tool_use", "name": name, "id": id, "input": input }] }
        })).unwrap();
        normalize_claude_frame(&fence(), state, frame).unwrap()
    };
    let todo = tool(
        &mut state,
        "TodoWrite",
        "todo",
        json!({ "todos": [{ "content": "Read files", "status": "completed" }] }),
    );
    assert_eq!(
        checklist(todo, "turn", "TodoWrite")[0].status,
        TaskListItemStatus::Completed
    );
    let created = tool(
        &mut state,
        "TaskCreate",
        "create",
        json!({ "subject": "Review implementation" }),
    );
    assert_eq!(
        checklist(created, "turn", "TodoWrite")[0].status,
        TaskListItemStatus::Pending
    );
    let result = serde_json::from_value(json!({
        "type": "user", "session_id": "root",
        "message": { "content": [{ "type": "tool_result", "tool_use_id": "create", "content": "Task #7 created successfully: Review implementation" }] }
    })).unwrap();
    normalize_claude_frame(&fence(), &mut state, result).unwrap();
    let updated = tool(
        &mut state,
        "TaskUpdate",
        "update",
        json!({ "taskId": "7", "status": "in_progress" }),
    );
    assert_eq!(
        checklist(updated, "turn", "TodoWrite")[0].status,
        TaskListItemStatus::InProgress
    );
    state.active_human_turn_uuid = Some("next".into());
    let created = tool(
        &mut state,
        "TaskCreate",
        "new",
        json!({ "subject": "Check output" }),
    );
    assert_eq!(checklist(created, "next", "TodoWrite").len(), 1);
}

#[test]
fn acp_plan_only_updates_the_bound_live_turn() {
    let mut state = AcpNormalizerState {
        bound_session_id: Some("root".into()),
        active_turn_id: Some("turn".into()),
        ..Default::default()
    };
    let frame = serde_json::from_value(json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": { "sessionId": "root", "update": { "sessionUpdate": "plan",
            "entries": [{ "content": "Verify", "status": "pending", "priority": "high" }] } }
    }))
    .unwrap();
    let items = checklist(
        normalize_acp_frame(&fence(), &mut state, &frame).events,
        "turn",
        "Agent plan",
    );
    assert_eq!(items[0].status, TaskListItemStatus::Pending);
    state.quarantining_load_replay = true;
    assert!(normalize_acp_frame(&fence(), &mut state, &frame)
        .events
        .is_empty());
}
