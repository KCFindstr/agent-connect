use std::collections::BTreeMap;
use std::time::Duration;

use acr_core::domain::{
    ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, SubagentLifecycleState,
    TrustProfile,
};
use acr_core::ids::NativeRequestId;
use acr_core::runtime::{ApprovalChoice, SessionFence, ThreadScope};
use acr_drivers::protocol::{
    DriverEvent, DriverLaunchRequest, DriverRequest, FencedDriverEvent, SubagentEvent,
};
use acr_drivers::DriverSession;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, DuplexStream};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

pub const DUPLEX_BUF_BYTES: usize = 64 * 1024;

pub fn temp_cwd() -> String {
    std::env::temp_dir().to_string_lossy().into_owned()
}

pub fn duplex_pair() -> ((DuplexStream, DuplexStream), (DuplexStream, DuplexStream)) {
    let (client_in, server_in) = tokio::io::duplex(DUPLEX_BUF_BYTES);
    let (server_out, client_out) = tokio::io::duplex(DUPLEX_BUF_BYTES);
    ((client_out, client_in), (server_in, server_out))
}

pub fn test_fence(harness_session_id: &str) -> SessionFence {
    SessionFence {
        connection_id: "conn-contract-replay".into(),
        seat_id: "seat-contract-replay".into(),
        daemon_epoch: 1,
        conn_gen: 1,
        harness_session_id: Some(harness_session_id.into()),
    }
}

pub fn test_launch_request(harness: HarnessKind, cwd: &str) -> DriverLaunchRequest {
    DriverLaunchRequest {
        connection_id: "conn-contract-replay".into(),
        seat_id: "seat-contract-replay".into(),
        harness,
        daemon_epoch: 1,
        conn_gen: 1,
        canonical_cwd: cwd.into(),
        model_slug: String::new(),
        effort: None,
        approval_mode: ApprovalMode::Manual,
        autonomy_mode: AutonomyMode::WorkFocused,
        collaboration_mode: CollaborationMode::GuildSwarm,
        trust_profile: TrustProfile::UserTrusted,
        resume_binding: None,
        mcp_config_path: None,
        world_skill_dir: None,
        port_base: 44300,
        env_allowlist: BTreeMap::new(),
    }
}

pub fn start_lead_turn(client_request_id: &str, prompt_text: &str) -> DriverRequest {
    DriverRequest::StartTurn {
        client_request_id: client_request_id.into(),
        prompt_text: prompt_text.into(),
        attributed_context: None,
        target_thread: ThreadScope::Lead,
        child_handle: None,
    }
}

pub fn steer_lead_turn(
    client_request_id: &str,
    expected_turn_id: impl Into<String>,
    input_text: &str,
) -> DriverRequest {
    DriverRequest::SteerTurn {
        client_request_id: client_request_id.into(),
        expected_turn_id: expected_turn_id.into(),
        input_text: input_text.into(),
        attributed_context: None,
        target_thread: ThreadScope::Lead,
        child_handle: None,
    }
}

pub fn interrupt_turn(
    correlation_id: &str,
    turn_id: Option<String>,
    target_thread: ThreadScope,
    child_thread_lineage: Vec<String>,
) -> DriverRequest {
    DriverRequest::InterruptTurn {
        correlation_id: Some(correlation_id.into()),
        turn_id,
        target_thread,
        child_thread_lineage,
    }
}

pub fn resolve_approval(
    native_request_id: NativeRequestId,
    choice_id: &str,
    choice: ApprovalChoice,
) -> DriverRequest {
    DriverRequest::ResolveApproval {
        native_request_id,
        choice_id: Some(choice_id.into()),
        choice,
        note: None,
    }
}

pub async fn read_json_line<R: AsyncRead + Unpin>(reader: &mut BufReader<R>) -> Value {
    let mut line = String::new();
    let n = tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line))
        .await
        .expect("timed out reading NDJSON line from driver")
        .expect("read NDJSON line");
    assert!(n > 0, "unexpected EOF while waiting for NDJSON frame");
    serde_json::from_str(line.trim()).expect("valid JSON line from driver")
}

pub async fn write_json_line<W: AsyncWrite + Unpin>(writer: &mut W, value: &Value) {
    let mut bytes = serde_json::to_vec(value).expect("serialize JSON line");
    bytes.push(b'\n');
    writer.write_all(&bytes).await.expect("write JSON line");
    writer.flush().await.expect("flush JSON line");
}

pub async fn write_json_burst<W: AsyncWrite + Unpin>(writer: &mut W, frames: &[Value]) {
    let mut payload = String::new();
    for frame in frames {
        payload.push_str(&frame.to_string());
        payload.push('\n');
    }
    writer
        .write_all(payload.as_bytes())
        .await
        .expect("write NDJSON burst");
    writer.flush().await.expect("flush NDJSON burst");
}

pub async fn wait_server_eof<R: AsyncRead + Unpin>(reader: &mut BufReader<R>) {
    let mut eof = String::new();
    let _ = reader.read_line(&mut eof).await;
}

pub async fn shutdown_duplex(session: Box<dyn DriverSession>, server: JoinHandle<()>) {
    session.kill_process_tree().await.unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(2), server).await;
}

pub async fn recv_control_until(
    rx: &mut mpsc::Receiver<FencedDriverEvent>,
    mut stop: impl FnMut(&FencedDriverEvent) -> bool,
) -> Vec<FencedDriverEvent> {
    let mut collected = Vec::new();
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timed out waiting for control event")
            .expect("control channel closed before expected event");
        let done = stop(&ev);
        collected.push(ev);
        if done {
            return collected;
        }
    }
}

pub async fn drain_quiet(
    rx: &mut mpsc::Receiver<FencedDriverEvent>,
    quiet_window: Duration,
) -> Vec<FencedDriverEvent> {
    let mut out = Vec::new();
    while let Ok(Some(ev)) = tokio::time::timeout(quiet_window, rx.recv()).await {
        out.push(ev);
    }
    out
}

pub fn drain_nonblocking(rx: &mut mpsc::Receiver<FencedDriverEvent>) -> Vec<FencedDriverEvent> {
    let mut out = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        out.push(ev);
    }
    out
}

pub fn assert_strictly_increasing(positions: &[usize], label: &str, events: &impl std::fmt::Debug) {
    for pair in positions.windows(2) {
        assert!(
            pair[0] < pair[1],
            "{label}: expected strictly increasing positions {positions:?}, got {events:?}"
        );
    }
}

pub fn pos_event(
    events: &[FencedDriverEvent],
    pred: impl FnMut(&FencedDriverEvent) -> bool,
    label: &str,
) -> usize {
    events
        .iter()
        .position(pred)
        .unwrap_or_else(|| panic!("{label} missing in {events:?}"))
}

pub fn pos_wire(
    events: &[(bool, FencedDriverEvent)],
    pred: impl FnMut(&(bool, FencedDriverEvent)) -> bool,
    label: &str,
) -> usize {
    events
        .iter()
        .position(pred)
        .unwrap_or_else(|| panic!("{label} missing in {events:?}"))
}

pub fn is_approval_revoked(ev: &FencedDriverEvent, id: &NativeRequestId) -> bool {
    matches!(
        &ev.event,
        DriverEvent::ApprovalResolvedExternally { native_request_id } if native_request_id == id
    )
}

pub fn is_subagent_completed(ev: &FencedDriverEvent, target_child: &str) -> bool {
    matches!(
        &ev.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Completed { child_id, .. }
        } if child_id == target_child
    )
}

pub fn is_subagent_state(
    ev: &FencedDriverEvent,
    target_child: &str,
    target_state: SubagentLifecycleState,
) -> bool {
    matches!(
        &ev.event,
        DriverEvent::Subagent {
            event: SubagentEvent::Updated {
                child_id,
                lifecycle_state: Some(state),
                ..
            }
        } if child_id == target_child && *state == target_state
    )
}
