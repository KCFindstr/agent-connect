use acr_core::runtime::{SessionFence, ThreadScope};
use acr_drivers::claude::wire::{normalize_claude_frame, ClaudeNormalizerState};
use acr_drivers::codex::wire::{normalize_codex_frame, CodexNormalizerState};
use acr_drivers::protocol::DriverEvent;
use serde_json::json;

fn fence() -> SessionFence {
    SessionFence {
        connection_id: "conn".into(),
        seat_id: "seat".into(),
        daemon_epoch: 1,
        conn_gen: 1,
        harness_session_id: Some("root".into()),
    }
}

#[test]
fn codex_completed_item_keeps_child_scope_and_terminal_can_supply_full_text() {
    let mut state = CodexNormalizerState {
        root_thread_id: Some("root".into()),
        ..Default::default()
    };
    let frame = serde_json::from_value(json!({
        "method":"item/completed", "params":{"threadId":"child","turnId":"turn","item":{"id":"item","type":"agentMessage","text":"Child answer"}}
    })).unwrap();
    assert!(normalize_codex_frame(&fence(), &mut state, &frame).iter().any(|(_, event)| {
        matches!(&event.thread_scope, ThreadScope::Child { child_id, .. } if child_id == "child")
            && matches!(&event.event, DriverEvent::AssistantSnapshot { item_id: Some(id), text, .. } if id == "item" && text == "Child answer")
    }));
    let frame = serde_json::from_value(json!({
        "method":"turn/completed","params":{"threadId":"root","turn":{"id":"lead","status":"completed","items":[
            {"type":"agentMessage","id":"item-1","text":"First"}, {"type":"agentMessage","id":"item-2","text":"Second"}
        ]}}
    })).unwrap();
    let events = normalize_codex_frame(&fence(), &mut state, &frame);
    assert!(
        matches!(&events[0].1.event, DriverEvent::AssistantSnapshot { item_id: None, text, .. } if text == "First\n\nSecond")
    );
    assert!(matches!(
        &events[1].1.event,
        DriverEvent::TurnTerminal { .. }
    ));
}

#[test]
fn codex_review_findings_show_as_a_reply_once() {
    let mut state = CodexNormalizerState {
        root_thread_id: Some("root".into()),
        ..Default::default()
    };
    let review = "Found 1 issue:\n- Off by one in parse()";
    let frame = serde_json::from_value(json!({
        "method":"item/completed", "params":{"threadId":"root","turnId":"review-turn","item":{
            "id":"exit-1","type":"exitedReviewMode","review":review
        }}
    }))
    .unwrap();
    assert!(normalize_codex_frame(&fence(), &mut state, &frame).iter().any(|(_, event)| {
        matches!(&event.event, DriverEvent::AssistantSnapshot { item_id: Some(id), text, .. } if id == "exit-1" && text == review)
    }));
    // The turn's own item list repeats the review; it isn't added a second time.
    let frame = serde_json::from_value(json!({
        "method":"turn/completed","params":{"threadId":"root","turn":{"id":"review-turn","status":"completed","items":[
            {"type":"enteredReviewMode","id":"enter-1","review":"current changes"},
            {"type":"exitedReviewMode","id":"exit-1","review":review}
        ]}}
    })).unwrap();
    let snapshots: Vec<_> = normalize_codex_frame(&fence(), &mut state, &frame)
        .into_iter()
        .filter_map(|(_, event)| match event.event {
            DriverEvent::AssistantSnapshot { item_id, text, .. } => Some((item_id, text)),
            _ => None,
        })
        .collect();
    // The same reply comes once more under the same item id, so the chat keeps one copy.
    assert_eq!(
        snapshots,
        vec![(Some("exit-1".to_string()), review.to_string())]
    );

    // When only the terminal frame carries it, the review still becomes the turn's reply.
    let mut state = CodexNormalizerState {
        root_thread_id: Some("root".into()),
        ..Default::default()
    };
    let frame = serde_json::from_value(json!({
        "method":"turn/completed","params":{"threadId":"root","turn":{"id":"review-turn","status":"completed","items":[
            {"type":"enteredReviewMode","id":"enter-1","review":"current changes"},
            {"type":"exitedReviewMode","id":"exit-1","review":review}
        ]}}
    })).unwrap();
    let events = normalize_codex_frame(&fence(), &mut state, &frame);
    assert!(events.iter().any(|(_, event)| matches!(&event.event,
        DriverEvent::AssistantSnapshot { text, .. } if text == review)));
}

#[test]
fn claude_assistant_items_and_result_only_replies_are_recovered() {
    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("root".into()),
        active_human_turn_uuid: Some("turn".into()),
        ..Default::default()
    };
    let assistant = serde_json::from_value(json!({
        "type":"assistant","session_id":"root","uuid":"message-frame","message":{"id":"message-id","content":[
            {"type":"text","text":"First "},{"type":"text","text":"response"}
        ]}
    })).unwrap();
    let events = normalize_claude_frame(&fence(), &mut state, assistant).unwrap();
    assert!(events.iter().any(|(_, event)| matches!(&event.event,
        DriverEvent::AssistantSnapshot { item_id: Some(id), text, .. } if id == "message-id" && text == "First response")));
    let result = || {
        serde_json::from_value(json!({"type":"result","session_id":"root","result":"Final answer"}))
            .unwrap()
    };
    let events = normalize_claude_frame(&fence(), &mut state, result()).unwrap();
    assert!(!events
        .iter()
        .any(|(_, event)| matches!(event.event, DriverEvent::AssistantSnapshot { .. })));
    state.active_human_turn_uuid = Some("new-turn".into());
    let events = normalize_claude_frame(&fence(), &mut state, result()).unwrap();
    assert!(events.iter().any(|(_, event)| matches!(&event.event,
        DriverEvent::AssistantSnapshot { item_id: None, text, .. } if text == "Final answer")));
}

#[test]
fn claude_result_costs_are_deltas_and_requested_model_stays_separate() {
    use acr_core::ledgers::UsageCostSource;

    let mut state = ClaudeNormalizerState {
        observed_session_id: Some("root".into()),
        model_slug: "requested-alias".into(),
        ..Default::default()
    };
    let mut run = |index: usize, generation, total: Option<f64>, usage: bool, error: bool| {
        state.active_human_turn_uuid = Some(format!("turn-{index}"));
        let mut frame = json!({
            "type": "result", "session_id": "root", "uuid": format!("result-{index}"),
            "total_cost_usd": total, "is_error": error,
            "modelUsage": {"claude-actual": {}}
        });
        if usage {
            frame["usage"] = json!({"input_tokens": 9, "output_tokens": 3});
        }
        let fence = SessionFence {
            conn_gen: generation,
            ..fence()
        };
        let events =
            normalize_claude_frame(&fence, &mut state, serde_json::from_value(frame).unwrap())
                .unwrap();
        assert!(events.iter().any(|(_, event)| matches!(&event.event,
            DriverEvent::TurnModelReported { actual_model, .. } if actual_model == "claude-actual")));
        if error {
            assert!(events.iter().any(|(_, event)| matches!(
                &event.event,
                DriverEvent::TurnTerminal {
                    outcome: acr_drivers::protocol::TurnOutcome::Failed { .. },
                    ..
                }
            )));
        }
        events.into_iter().find_map(|(_, event)| match event.event {
            DriverEvent::UsageReported { sample } => {
                assert_eq!(sample.actual_model.as_deref(), Some("claude-actual"));
                assert_eq!(sample.model_slug, "requested-alias");
                assert_eq!(
                    sample.cost_source,
                    UsageCostSource::from_cost(sample.estimated_cost_usd)
                );
                Some(sample.estimated_cost_usd)
            }
            _ => None,
        })
    };
    let check = |actual: Option<Option<f64>>, expected: f64| {
        assert!(
            (actual.unwrap().unwrap() - expected).abs() < 1e-10,
            "{actual:?}"
        );
    };
    check(run(1, 1, Some(0.00074149), true, false), 0.00074149);
    check(run(2, 1, Some(0.00095172), true, false), 0.00021023);
    check(run(3, 1, Some(0.00100936), true, false), 0.00005764);
    check(run(4, 1, Some(0.0002), true, false), 0.0002);
    assert_eq!(run(5, 1, None, true, false), Some(None));
    assert_eq!(run(6, 1, Some(0.0004), false, false), None);
    check(run(7, 1, Some(0.0005), true, true), 0.0001);
    check(run(8, 2, Some(0.0007), true, false), 0.0007);
}

#[test]
fn codex_turn_model_is_reported_by_the_native_turn_and_never_inferred_from_the_request() {
    let mut state = CodexNormalizerState {
        root_thread_id: Some("root".into()),
        model_slug: "requested-alias".into(),
        ..Default::default()
    };
    let mut normalize = |value| {
        normalize_codex_frame(
            &fence(),
            &mut state,
            &serde_json::from_value(value).unwrap(),
        )
    };
    let usage = || {
        json!({"method":"thread/tokenUsage/updated","params":{
            "threadId":"root","turnId":"turn","tokenUsage":{"last":{"inputTokens":10,"outputTokens":2}}
        }})
    };
    let sample = |events: Vec<(_, acr_drivers::protocol::FencedDriverEvent)>| {
        events
            .into_iter()
            .find_map(|(_, event)| match event.event {
                DriverEvent::UsageReported { sample } => Some(sample),
                _ => None,
            })
            .unwrap()
    };
    assert_eq!(sample(normalize(usage())).actual_model, None);
    let events = normalize(json!({"method":"turn/started","params":{
        "threadId":"root","turn":{"id":"turn","model":"provider-model"}
    }}));
    assert!(events.iter().any(|(_, event)| matches!(&event.event,
        DriverEvent::TurnModelReported { actual_model, .. } if actual_model == "provider-model")));
    let sample = sample(normalize(usage()));
    assert_eq!(sample.model_slug, "requested-alias");
    assert_eq!(sample.actual_model.as_deref(), Some("provider-model"));
    assert_eq!(sample.estimated_cost_usd, None);
}
