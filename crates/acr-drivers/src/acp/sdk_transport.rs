//! Official `agent-client-protocol` (`5.9.0`) SDK transport adapter over our supervised
//! `ProcessTreeGuard` stdio pipes (`NdjsonWriterHandle` + `read_ndjson_line` bounded framing).
//!
//! Preserves every security and ordering invariant of `GenericAcpDriver`:
//! - Hard `MAX_NDJSON_LINE_BYTES` line-length cap before JSON parsing.
//! - Non-JSON / non-JSON-RPC-2.0 stdout banner filtering before SDK dispatch.
//! - Write-boundary authorization (`policy_epoch` / `turn_epoch` / `revoked_flag`) and
//!   `FRAME_QUEUED -> FRAME_WRITING` CAS tracking for permission replies.
//! - Ordered `PreparedRequest::on_receiving_result` barriers for `session/new` binding and
//!   `PromptFinalizerBarrier` EOF coordination.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::task::{Context, Poll};
use std::time::Duration;

use acr_core::ids::NativeRequestId;
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    ClientCapabilities, FileSystemCapabilities, Implementation, InitializeRequest, RequestId,
};
use agent_client_protocol::v1::{self, ConnectionTo};
use agent_client_protocol::{
    Agent, Client, ErrorCode, Lines, RawJsonRpcMessage, RawJsonRpcParams, UntypedMessage,
};
use futures_util::sink::Sink;
use futures_util::stream;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, BufReader};
use tokio::sync::{mpsc, oneshot, watch, Mutex, OwnedSemaphorePermit, Semaphore};

use crate::ndjson::{read_ndjson_line, NdjsonRead, MAX_NDJSON_LINE_BYTES};
use crate::protocol::{DriverError, DriverResult};
use crate::transport::{
    cancel_frame_if_not_writing, AbortOnDrop, NdjsonWriterHandle, FRAME_CANCELLED, FRAME_QUEUED,
};

use super::wire::AcpRequestId;
use super::{PromptFinalizerBarrier, PromptFinalizerGuard};

/// Builds a typed ACP v1 `InitializeRequest` strictly keeping `fs.readTextFile = false`,
/// `fs.writeTextFile = false`, and `terminal = false`.
pub fn build_sdk_initialize_request() -> InitializeRequest {
    InitializeRequest::new(ProtocolVersion::V1)
        .client_capabilities(
            ClientCapabilities::new()
                .fs(FileSystemCapabilities::new()
                    .read_text_file(false)
                    .write_text_file(false))
                .terminal(false),
        )
        .client_info(Implementation::new(
            "agent-connect",
            env!("CARGO_PKG_VERSION"),
        ))
}

/// Converts an `agent_client_protocol::v1::schema::RequestId` into our lossless `AcpRequestId`.
pub fn acp_request_id_from_sdk(id: &RequestId) -> AcpRequestId {
    match id {
        RequestId::Number(n) => AcpRequestId::Int(*n),
        RequestId::Str(s) => AcpRequestId::Str(s.clone()),
        RequestId::Null => AcpRequestId::Str("null".to_string()),
    }
}

/// Maps an `agent_client_protocol::Error` into our normalized `DriverError` without echoing
/// provider-controlled error text (retaining code-only diagnostics so raw messages cannot leak
/// credentials or prompt text).
pub fn map_sdk_error(err: agent_client_protocol::Error) -> DriverError {
    if err.code == ErrorCode::from(-32000) {
        return DriverError::AuthRequired;
    }
    let lower = err.message.to_ascii_lowercase();
    if ["no active turn", "no active prompt", "turn has already ended"]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return DriverError::StaleTurn {
            expected: String::new(),
            active: None,
        };
    }
    if agent_client_protocol::is_incoming_transport_closed(&err)
        || lower.contains("never received")
        || lower.contains("connection closed")
        || lower.contains("outgoing queue closed")
    {
        return DriverError::Transport("ACP transport closed".to_string());
    }
    DriverError::Protocol(format!("ACP RPC error {}", i32::from(err.code)))
}

type WriteAuthorizer = Box<dyn FnOnce() -> DriverResult<()> + Send>;

pub(crate) struct PendingResponseWriteGuard {
    pub write_state: Option<Arc<AtomicU8>>,
    pub authorize: Option<WriteAuthorizer>,
    pub ack_tx: Option<oneshot::Sender<DriverResult<()>>>,
    pub suppress: bool,
}

impl PendingResponseWriteGuard {
    pub fn suppressed() -> Self {
        Self {
            write_state: None,
            authorize: None,
            ack_tx: None,
            suppress: true,
        }
    }
}

/// Bounded number of inbound JSON-RPC requests/notifications allowed to be buffered inside
/// the SDK actor ahead of our handlers (applies read backpressure before unbounded memory growth).
const MAX_INBOUND_SDK_BUFFERED_FRAMES: usize = 64;

type InboundFrameQueue = Arc<StdMutex<VecDeque<(usize, OwnedSemaphorePermit)>>>;

pub(crate) enum PendingPermissionResponder {
    /// Fresh SDK responder not yet consumed.
    Sdk {
        responder: v1::Responder<Value>,
        is_ask_user: bool,
    },
    /// Previous attempt consumed the SDK responder but was cancelled BEFORE `FRAME_WRITING`
    /// (zero bytes hit the OS pipe); retries serialize the JSON-RPC 2.0 response directly through
    /// `NdjsonWriterHandle` using the preserved `AcpRequestId`.
    RetryableDirect {
        rpc_id: AcpRequestId,
        is_ask_user: bool,
    },
}

fn cancelled_responder_payload(is_ask_user: bool) -> Value {
    if is_ask_user {
        json!({ "outcome": "cancelled" })
    } else {
        json!({ "outcome": { "outcome": "cancelled" } })
    }
}

pub(crate) type ResponseGuardMap = Arc<StdMutex<HashMap<AcpRequestId, PendingResponseWriteGuard>>>;
pub(crate) type PendingResponderMap =
    Arc<StdMutex<HashMap<NativeRequestId, PendingPermissionResponder>>>;

enum OutgoingLineKind {
    Request {
        id: AcpRequestId,
        allow_while_draining: bool,
    },
    Response {
        id: AcpRequestId,
    },
    Notification {
        allow_while_draining: bool,
    },
    Other,
}

fn parse_jsonrpc_id(val: &Value) -> Option<AcpRequestId> {
    match val {
        Value::Number(n) => n.as_i64().map(AcpRequestId::Int),
        Value::String(s) => Some(AcpRequestId::Str(s.clone())),
        _ => None,
    }
}

/// Inspects an outgoing JSON-RPC line serialized by `agent_client_protocol::Lines`.
fn classify_outgoing_sdk_line(line: &str) -> OutgoingLineKind {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return OutgoingLineKind::Other;
    };
    let Some(obj) = val.as_object() else {
        return OutgoingLineKind::Other;
    };
    if let Some(method) = obj.get("method").and_then(Value::as_str) {
        let allow_while_draining = method == "session/close";
        if let Some(id) = obj.get("id").and_then(parse_jsonrpc_id) {
            return OutgoingLineKind::Request {
                id,
                allow_while_draining,
            };
        }
        return OutgoingLineKind::Notification {
            allow_while_draining,
        };
    }
    if let Some(id) = obj.get("id").and_then(parse_jsonrpc_id) {
        return OutgoingLineKind::Response { id };
    }
    OutgoingLineKind::Other
}

struct SdkLineSink {
    writer: NdjsonWriterHandle,
    request_guards: ResponseGuardMap,
    response_guards: ResponseGuardMap,
    local_reply_tx: mpsc::UnboundedSender<String>,
    in_flight: Option<Pin<Box<dyn Future<Output = std::io::Result<()>> + Send>>>,
}

impl SdkLineSink {
    fn new(
        writer: NdjsonWriterHandle,
        request_guards: ResponseGuardMap,
        response_guards: ResponseGuardMap,
        local_reply_tx: mpsc::UnboundedSender<String>,
    ) -> Self {
        Self {
            writer,
            request_guards,
            response_guards,
            local_reply_tx,
            in_flight: None,
        }
    }

    fn poll_in_flight(&mut self, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        if let Some(fut) = self.in_flight.as_mut() {
            match fut.as_mut().poll(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(res) => {
                    self.in_flight = None;
                    return Poll::Ready(res);
                }
            }
        }
        Poll::Ready(Ok(()))
    }
}

fn retire_cancelled_request_reply(
    local_reply_tx: &mpsc::UnboundedSender<String>,
    cancelled_request_id: Option<&AcpRequestId>,
) {
    if let Some(req_id) = cancelled_request_id {
        if let Ok(raw) = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": { "code": -32800, "message": "cancelled" },
        })) {
            let _ = local_reply_tx.send(raw);
        }
    }
}

impl Sink<String> for SdkLineSink {
    type Error = std::io::Error;

    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.poll_in_flight(cx)
    }

    fn start_send(mut self: Pin<&mut Self>, line: String) -> Result<(), Self::Error> {
        let (guard, allow_while_draining, request_id) = match classify_outgoing_sdk_line(&line) {
            OutgoingLineKind::Request {
                id,
                allow_while_draining,
            } => {
                let guard = self
                    .request_guards
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&id);
                (guard, allow_while_draining, Some(id))
            }
            OutgoingLineKind::Response { id } => (
                self.response_guards
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&id),
                false,
                None,
            ),
            OutgoingLineKind::Notification {
                allow_while_draining,
            } => (None, allow_while_draining, None),
            OutgoingLineKind::Other => (None, false, None),
        };
        let writer = self.writer.clone();
        let local_reply_tx = self.local_reply_tx.clone();

        let fut = async move {
            if let Some(guard) = guard {
                if guard.suppress {
                    if let Some(ack_tx) = guard.ack_tx {
                        let _ = ack_tx.send(Ok(()));
                    }
                    return Ok(());
                }
                if guard
                    .write_state
                    .as_ref()
                    .is_some_and(|ws| ws.load(Ordering::Acquire) == FRAME_CANCELLED)
                {
                    retire_cancelled_request_reply(&local_reply_tx, request_id.as_ref());
                    if let Some(ack_tx) = guard.ack_tx {
                        let _ = ack_tx.send(Err(DriverError::Timeout(
                            "outbound frame cancelled before write".to_string(),
                        )));
                    }
                    return Ok(());
                }
                let ws_check = guard.write_state.clone();
                let res = writer
                    .send_raw_line_authorized(
                        line,
                        allow_while_draining,
                        guard.write_state,
                        guard.authorize,
                    )
                    .await;
                let cancelled_before_write = ws_check
                    .as_ref()
                    .is_some_and(|ws| ws.load(Ordering::Acquire) == FRAME_CANCELLED);
                if cancelled_before_write {
                    retire_cancelled_request_reply(&local_reply_tx, request_id.as_ref());
                }
                let is_policy_suppress = matches!(
                    &res,
                    Err(DriverError::ApprovalRejected(_)) | Err(DriverError::PolicyViolation(_))
                );
                let non_fatal = res.is_ok() || is_policy_suppress || cancelled_before_write;
                if let Some(ack_tx) = guard.ack_tx {
                    let sink_err = if non_fatal {
                        None
                    } else {
                        res.as_ref().err().map(ToString::to_string)
                    };
                    let _ = ack_tx.send(res);
                    if let Some(reason) = sink_err {
                        return Err(std::io::Error::other(reason));
                    }
                    return Ok(());
                }
                if non_fatal {
                    return Ok(());
                }
                return res.map_err(|err| std::io::Error::other(err.to_string()));
            }
            writer
                .send_raw_line_authorized(line, allow_while_draining, None, None)
                .await
                .map_err(|err| std::io::Error::other(err.to_string()))
        };

        self.in_flight = Some(Box::pin(fut));
        Ok(())
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.poll_in_flight(cx)
    }

    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        match self.poll_in_flight(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(res) => Poll::Ready(res),
        }
    }
}

struct BoundedReaderState<R> {
    reader: BufReader<R>,
    buf: Vec<u8>,
    cancel_rx: watch::Receiver<bool>,
    stdout_eof_tx: watch::Sender<bool>,
    prompt_activity_tx: Option<watch::Sender<u64>>,
    inbound_sem: Arc<Semaphore>,
    inbound_request_frames: InboundFrameQueue,
    inbound_notif_frames: InboundFrameQueue,
    close_err: Arc<StdMutex<Option<DriverError>>>,
    terminated: bool,
}

impl<R> Drop for BoundedReaderState<R> {
    fn drop(&mut self) {
        let _ = self.stdout_eof_tx.send(true);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InboundFrameBucket {
    Request,
    Notification,
    Response,
}

/// Validates a line against the SDK's exact `RawJsonRpcMessage` envelope BEFORE acquiring any
/// inbound semaphore permit or pushing into the FIFO byte queues. Malformed envelopes (non-JSON,
/// array batches, invalid `params`/`id`, or malformed `$/cancel_request`) return `None` and are
/// skipped without leaking permits or shifting byte accounting.
fn classify_inbound_sdk_line(line: &str) -> Option<InboundFrameBucket> {
    let parsed: RawJsonRpcMessage = serde_json::from_str(line).ok()?;
    match parsed {
        RawJsonRpcMessage::Request(_) => Some(InboundFrameBucket::Request),
        RawJsonRpcMessage::Notification(notif) => {
            if notif.method.as_ref() == "$/cancel_request" {
                let has_valid_req_id = matches!(
                    notif.params,
                    Some(RawJsonRpcParams::Object(ref map))
                        if matches!(
                            map.get("requestId"),
                            Some(Value::Number(_) | Value::String(_))
                        )
                );
                if !has_valid_req_id {
                    return None;
                }
            }
            Some(InboundFrameBucket::Notification)
        }
        RawJsonRpcMessage::Response(_) => Some(InboundFrameBucket::Response),
    }
}

#[allow(clippy::too_many_arguments)]
fn bounded_ndjson_line_stream<R>(
    stdout: R,
    cancel_rx: watch::Receiver<bool>,
    local_reply_rx: mpsc::UnboundedReceiver<String>,
    prompt_activity_tx: Option<watch::Sender<u64>>,
    inbound_sem: Arc<Semaphore>,
    inbound_request_frames: InboundFrameQueue,
    inbound_notif_frames: InboundFrameQueue,
    close_err: Arc<StdMutex<Option<DriverError>>>,
) -> impl futures_util::Stream<Item = std::io::Result<String>> + Send + 'static
where
    R: AsyncRead + Unpin + Send + 'static,
{
    let (stdout_eof_tx, stdout_eof_rx) = watch::channel(false);
    let local_cancel_rx = cancel_rx.clone();

    let state = BoundedReaderState {
        reader: BufReader::new(stdout),
        buf: Vec::new(),
        cancel_rx,
        stdout_eof_tx,
        prompt_activity_tx,
        inbound_sem,
        inbound_request_frames,
        inbound_notif_frames,
        close_err,
        terminated: false,
    };

    // Keep stdout NDJSON reads in their own sequential stream so a local synthetic reply can
    // NEVER cancel or reset an in-progress partial `read_ndjson_line` future!
    let stdout_stream = Box::pin(stream::unfold(state, |mut st| async move {
        if st.terminated {
            let _ = st.stdout_eof_tx.send(true);
            return None;
        }
        loop {
            if *st.cancel_rx.borrow() {
                let _ = st.stdout_eof_tx.send(true);
                return None;
            }
            let read_res = tokio::select! {
                biased;
                _ = st.cancel_rx.changed() => {
                    if *st.cancel_rx.borrow() {
                        let _ = st.stdout_eof_tx.send(true);
                        return None;
                    }
                    continue;
                }
                res = read_ndjson_line(&mut st.reader, &mut st.buf, MAX_NDJSON_LINE_BYTES) => res,
            };
            match read_res {
                Ok(NdjsonRead::Eof) => {
                    let _ = st.stdout_eof_tx.send(true);
                    return None;
                }
                Ok(NdjsonRead::Line(line)) => {
                    // Enforce the SDK's exact `RawJsonRpcMessage` envelope BEFORE acquiring any
                    // inbound permit or feeding `agent_client_protocol::Lines`. Non-JSON banners
                    // and malformed envelopes are skipped without leaking permits or shifting FIFO
                    // byte accounting.
                    let Some(bucket) = classify_inbound_sdk_line(&line) else {
                        continue;
                    };
                    if let Some(ref tx) = st.prompt_activity_tx {
                        tx.send_modify(|n| *n = n.wrapping_add(1));
                    }
                    // Gate inbound requests and notifications behind a bounded semaphore and
                    // record each frame's exact byte length in 1-for-1 FIFO order so slow
                    // handlers apply backpressure before unbounded SDK buffering and every event
                    // is charged its exact wire size.
                    match bucket {
                        InboundFrameBucket::Request | InboundFrameBucket::Notification => {
                            let permit = tokio::select! {
                                biased;
                                _ = st.cancel_rx.changed() => {
                                    if *st.cancel_rx.borrow() {
                                        let _ = st.stdout_eof_tx.send(true);
                                        return None;
                                    }
                                    continue;
                                }
                                res = Arc::clone(&st.inbound_sem).acquire_owned() => match res {
                                    Ok(p) => p,
                                    Err(_) => {
                                        let _ = st.stdout_eof_tx.send(true);
                                        return None;
                                    }
                                },
                            };
                            let queue = if bucket == InboundFrameBucket::Request {
                                &st.inbound_request_frames
                            } else {
                                &st.inbound_notif_frames
                            };
                            queue
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .push_back((line.len(), permit));
                        }
                        InboundFrameBucket::Response => {}
                    }
                    return Some((Ok(line), st));
                }
                Err(err) => {
                    let msg = err.to_string();
                    {
                        let mut slot = st.close_err.lock().unwrap_or_else(|e| e.into_inner());
                        if slot.is_none() {
                            *slot = Some(err);
                        }
                    }
                    st.terminated = true;
                    let _ = st.stdout_eof_tx.send(true);
                    return Some((Err(std::io::Error::other(msg)), st));
                }
            }
        }
    }));

    // Local synthetic JSON-RPC error responses for pre-write cancelled outgoing requests:
    // retires the SDK's internal `pending_replies` entry cleanly without touching the OS pipe or
    // acquiring inbound permits, and terminates immediately once stdout reaches EOF or cancels.
    let local_reply_stream = Box::pin(stream::unfold(
        (local_reply_rx, local_cancel_rx, stdout_eof_rx),
        |(mut rx, mut cancel_rx, mut eof_rx)| async move {
            loop {
                if *cancel_rx.borrow() {
                    return None;
                }
                if *eof_rx.borrow() {
                    return rx.try_recv().ok().map(|reply| (Ok(reply), (rx, cancel_rx, eof_rx)));
                }
                tokio::select! {
                    biased;
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            return None;
                        }
                    }
                    _ = eof_rx.changed() => {
                        if *eof_rx.borrow() {
                            return rx.try_recv().ok().map(|reply| (Ok(reply), (rx, cancel_rx, eof_rx)));
                        }
                    }
                    maybe_reply = rx.recv() => {
                        return maybe_reply.map(|reply| (Ok(reply), (rx, cancel_rx, eof_rx)));
                    }
                }
            }
        },
    ));

    stream::select(stdout_stream, local_reply_stream)
}

/// Callback invoked for each inbound JSON-RPC 2.0 request from the ACP agent
/// (such as `session/request_permission`).
pub(crate) type InboundRequestHandler = Arc<
    dyn Fn(
            UntypedMessage,
            v1::Responder<Value>,
            usize,
            ResponseGuardMap,
            PendingResponderMap,
        ) -> Pin<Box<dyn Future<Output = Result<(), agent_client_protocol::Error>> + Send>>
        + Send
        + Sync,
>;

/// Callback invoked for each inbound JSON-RPC 2.0 notification from the ACP agent
/// (such as `session/update`, `_x.ai/*`, `_auth/*`).
pub(crate) type InboundNotificationHandler = Arc<
    dyn Fn(
            UntypedMessage,
            usize,
        ) -> Pin<Box<dyn Future<Output = Result<(), agent_client_protocol::Error>> + Send>>
        + Send
        + Sync,
>;

/// Callback invoked once when the inbound ACP transport reaches EOF or errors.
pub(crate) type TransportCloseHandler =
    Box<dyn FnOnce(Option<DriverError>) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send>;

/// RAII guard cancelling a queued outbound request (`FRAME_QUEUED -> FRAME_CANCELLED`) if its
/// caller times out or drops before `NdjsonWriterHandle` commits `FRAME_WRITING`.
struct OutboundRequestCancelGuard {
    write_state: Arc<AtomicU8>,
    armed: bool,
}

impl OutboundRequestCancelGuard {
    fn new(write_state: Arc<AtomicU8>) -> Self {
        Self {
            write_state,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for OutboundRequestCancelGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = cancel_frame_if_not_writing(&self.write_state);
        }
    }
}

/// RAII guard restoring a retryable permission responder if a permission reply attempt fails or
/// drops BEFORE `FRAME_WRITING` (and the permission has not been revoked).
struct PermissionResponderRestoreGuard {
    pending_responders: PendingResponderMap,
    native_id: NativeRequestId,
    rpc_id: AcpRequestId,
    is_ask_user: bool,
    write_state: Arc<AtomicU8>,
    revoked: Arc<AtomicBool>,
    armed: bool,
}

impl PermissionResponderRestoreGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PermissionResponderRestoreGuard {
    fn drop(&mut self) {
        if self.armed
            && cancel_frame_if_not_writing(&self.write_state)
            && !self.revoked.load(Ordering::Acquire)
        {
            self.pending_responders
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .entry(self.native_id.clone())
                .or_insert_with(|| PendingPermissionResponder::RetryableDirect {
                    rpc_id: self.rpc_id.clone(),
                    is_ask_user: self.is_ask_user,
                });
        }
    }
}

/// Prepared `session/prompt` request whose RPC ID is already reserved before submission, allowing
/// atomic registration under the normalizer lock prior to publishing on the SDK transport.
pub(crate) struct PreparedPromptRpc {
    prepared: v1::PreparedRequest<Value>,
    rpc_id: AcpRequestId,
}

impl PreparedPromptRpc {
    pub(crate) fn rpc_id(&self) -> AcpRequestId {
        self.rpc_id.clone()
    }
}

/// Live `agent-client-protocol` `5.9.0` client transport wrapping supervised stdio streams.
pub(crate) struct AcpSdkClient {
    cx: ConnectionTo<Agent>,
    writer: NdjsonWriterHandle,
    request_guards: ResponseGuardMap,
    response_guards: ResponseGuardMap,
    pending_responders: PendingResponderMap,
    inbound_request_frames: InboundFrameQueue,
    inbound_notif_frames: InboundFrameQueue,
    keepalive_tx: StdMutex<Option<oneshot::Sender<()>>>,
    conn_task: Mutex<AbortOnDrop>,
    writer_task: Mutex<AbortOnDrop>,
}

impl Drop for AcpSdkClient {
    fn drop(&mut self) {
        self.close_transport();
    }
}

impl AcpSdkClient {
    /// Connects `Client.v1()` over `stdout`/`stdin` using `Lines` + `NdjsonWriterHandle`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn connect<R, W, F>(
        stdout: R,
        stdin: W,
        cancel_rx: watch::Receiver<bool>,
        prompt_activity_tx: Option<watch::Sender<u64>>,
        on_write_fault: F,
        on_request: InboundRequestHandler,
        on_notification: InboundNotificationHandler,
        on_close: TransportCloseHandler,
    ) -> DriverResult<Arc<Self>>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
        F: FnOnce(String) + Send + 'static,
    {
        let (writer, writer_join) = NdjsonWriterHandle::spawn_with_fault_hook(stdin, on_write_fault);
        let writer_task = AbortOnDrop::new(writer_join);
        let request_guards: ResponseGuardMap = Arc::new(StdMutex::new(HashMap::new()));
        let response_guards: ResponseGuardMap = Arc::new(StdMutex::new(HashMap::new()));
        let pending_responders: PendingResponderMap = Arc::new(StdMutex::new(HashMap::new()));
        let inbound_sem = Arc::new(Semaphore::new(MAX_INBOUND_SDK_BUFFERED_FRAMES));
        let inbound_request_frames: InboundFrameQueue = Arc::new(StdMutex::new(VecDeque::new()));
        let inbound_notif_frames: InboundFrameQueue = Arc::new(StdMutex::new(VecDeque::new()));
        let close_err_slot: Arc<StdMutex<Option<DriverError>>> = Arc::new(StdMutex::new(None));

        let (local_reply_tx, local_reply_rx) = mpsc::unbounded_channel::<String>();
        let sink = SdkLineSink::new(
            writer.clone(),
            Arc::clone(&request_guards),
            Arc::clone(&response_guards),
            local_reply_tx,
        );
        let line_stream = bounded_ndjson_line_stream(
            stdout,
            cancel_rx,
            local_reply_rx,
            prompt_activity_tx,
            Arc::clone(&inbound_sem),
            Arc::clone(&inbound_request_frames),
            Arc::clone(&inbound_notif_frames),
            Arc::clone(&close_err_slot),
        );
        let transport = Lines::new(sink, line_stream);

        let (ready_tx, ready_rx) = oneshot::channel::<ConnectionTo<Agent>>();
        let (keepalive_tx, keepalive_rx) = oneshot::channel::<()>();

        let close_fired = Arc::new(AtomicBool::new(false));
        let close_cb: Arc<StdMutex<Option<TransportCloseHandler>>> =
            Arc::new(StdMutex::new(Some(on_close)));

        let fire_close = |fired: &Arc<AtomicBool>,
                          cb_slot: &Arc<StdMutex<Option<TransportCloseHandler>>>,
                          err_slot: &Arc<StdMutex<Option<DriverError>>>,
                          fallback_err: Option<DriverError>| {
            if fired.swap(true, Ordering::AcqRel) {
                return None;
            }
            let cb = cb_slot.lock().unwrap_or_else(|e| e.into_inner()).take()?;
            let err = err_slot
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
                .or(fallback_err);
            Some(cb(err))
        };

        let req_frames = Arc::clone(&inbound_request_frames);
        let req_guards = Arc::clone(&response_guards);
        let req_responders = Arc::clone(&pending_responders);
        let notif_frames = Arc::clone(&inbound_notif_frames);
        let close_req_frames = Arc::clone(&inbound_request_frames);
        let close_notif_frames = Arc::clone(&inbound_notif_frames);
        let close_req_guards = Arc::clone(&request_guards);
        let close_resp_guards = Arc::clone(&response_guards);
        let on_close_req_guards = Arc::clone(&request_guards);
        let on_close_resp_guards = Arc::clone(&response_guards);
        let on_close_writer = writer.clone();
        let exit_writer = writer.clone();
        let on_close_fired = Arc::clone(&close_fired);
        let on_close_cb = Arc::clone(&close_cb);
        let on_close_err = Arc::clone(&close_err_slot);
        let exit_fired = Arc::clone(&close_fired);
        let exit_cb = Arc::clone(&close_cb);
        let exit_err = Arc::clone(&close_err_slot);

        let conn_join = tokio::spawn(async move {
            let ready_tx_slot = StdMutex::new(Some(ready_tx));
            let res = Client
                .v1()
                .name("agent-connect")
                .on_receive_request(
                    move |req: UntypedMessage,
                          responder: v1::Responder<Value>,
                          _cx: ConnectionTo<Agent>| {
                        let handler = Arc::clone(&on_request);
                        let (bytes, _permit) = req_frames
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .pop_front()
                            .map(|(b, p)| (b, Some(p)))
                            .unwrap_or((0, None));
                        let guards = Arc::clone(&req_guards);
                        let responders = Arc::clone(&req_responders);
                        async move {
                            let res = handler(req, responder, bytes, guards, responders).await;
                            drop(_permit);
                            res
                        }
                    },
                    agent_client_protocol::on_receive_request!(),
                )
                .on_receive_notification(
                    move |notif: UntypedMessage, _cx: ConnectionTo<Agent>| {
                        let handler = Arc::clone(&on_notification);
                        let (bytes, _permit) = notif_frames
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .pop_front()
                            .map(|(b, p)| (b, Some(p)))
                            .unwrap_or((0, None));
                        async move {
                            let res = handler(notif, bytes).await;
                            drop(_permit);
                            res
                        }
                    },
                    agent_client_protocol::on_receive_notification!(),
                )
                .on_close(move |_cx: ConnectionTo<Agent>| async move {
                    // Fence writer BEFORE clearing guards so no buffered SDK frame can bypass a
                    // cleared guard and reach the OS pipe.
                    on_close_writer.close();
                    on_close_req_guards
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clear();
                    on_close_resp_guards
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clear();
                    if let Some(fut) = fire_close(&on_close_fired, &on_close_cb, &on_close_err, None)
                    {
                        fut.await;
                    }
                    Ok(())
                })
                .connect_with(transport, move |cx: ConnectionTo<Agent>| async move {
                    if let Some(tx) = ready_tx_slot
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .take()
                    {
                        let _ = tx.send(cx.clone());
                    }
                    tokio::select! {
                        _ = keepalive_rx => Ok(()),
                        _ = cx.incoming_closed() => Ok(()),
                    }
                })
                .await;

            exit_writer.close();
            close_req_guards
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
            close_resp_guards
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
            close_req_frames
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
            close_notif_frames
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
            let fallback_err = res.err().map(map_sdk_error);
            if let Some(fut) = fire_close(&exit_fired, &exit_cb, &exit_err, fallback_err) {
                fut.await;
            }
        });
        let conn_task = AbortOnDrop::new(conn_join);

        let cx = ready_rx
            .await
            .map_err(|_| DriverError::Transport("ACP SDK connection closed before ready".into()))?;

        Ok(Arc::new(Self {
            cx,
            writer,
            request_guards,
            response_guards,
            pending_responders,
            inbound_request_frames,
            inbound_notif_frames,
            keepalive_tx: StdMutex::new(Some(keepalive_tx)),
            conn_task: Mutex::new(conn_task),
            writer_task: Mutex::new(writer_task),
        }))
    }

    pub(crate) fn writer(&self) -> &NdjsonWriterHandle {
        &self.writer
    }

    /// Sends a JSON-RPC 2.0 request via `agent_client_protocol::v1::ConnectionTo` and awaits the
    /// response with a strict timeout, cancelling the queued outbound frame on timeout or drop.
    pub(crate) async fn call_rpc(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> DriverResult<Value> {
        if self.writer.is_draining() {
            return Err(DriverError::Closed);
        }
        self.call_rpc_inner(method, params, timeout).await
    }

    /// Sends a teardown JSON-RPC 2.0 request (e.g. `session/close`) even while draining.
    pub(crate) async fn call_rpc_even_if_draining(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> DriverResult<Value> {
        if self.writer.is_closed() {
            return Err(DriverError::Closed);
        }
        self.call_rpc_inner(method, params, timeout).await
    }

    async fn call_rpc_inner(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> DriverResult<Value> {
        let msg = UntypedMessage::new(method, params).map_err(map_sdk_error)?;
        let prepared = self.cx.prepare_request(msg);
        let rpc_id = acp_request_id_from_sdk(prepared.id());
        let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
        let mut cancel_guard = OutboundRequestCancelGuard::new(Arc::clone(&write_state));
        self.request_guards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                rpc_id.clone(),
                PendingResponseWriteGuard {
                    write_state: Some(write_state),
                    authorize: None,
                    ack_tx: None,
                    suppress: false,
                },
            );
        let (tx, rx) = oneshot::channel::<DriverResult<Value>>();
        if let Err(err) = prepared.on_receiving_result(move |result| async move {
            let _ = tx.send(result.map_err(map_sdk_error));
            Ok(())
        }) {
            self.request_guards
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&rpc_id);
            cancel_guard.disarm();
            return Err(map_sdk_error(err));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => {
                cancel_guard.disarm();
                res
            }
            Ok(Err(_)) => Err(DriverError::Closed),
            Err(_) => Err(DriverError::Timeout(format!(
                "ACP `{method}` RPC timed out after {}s",
                timeout.as_secs()
            ))),
        }
    }

    /// Sends a JSON-RPC 2.0 request using `PreparedRequest::on_receiving_result` so `on_ordered`
    /// runs synchronously inside the SDK's ordered-response barrier BEFORE the next inbound
    /// notification is dispatched. Cancels the queued outbound frame on timeout or drop.
    pub(crate) async fn call_rpc_ordered<F>(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        on_ordered: F,
    ) -> DriverResult<Value>
    where
        F: FnOnce(&Value) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + 'static,
    {
        if self.writer.is_draining() {
            return Err(DriverError::Closed);
        }
        let msg = UntypedMessage::new(method, params).map_err(map_sdk_error)?;
        let prepared = self.cx.prepare_request(msg);
        let rpc_id = acp_request_id_from_sdk(prepared.id());
        let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
        let mut cancel_guard = OutboundRequestCancelGuard::new(Arc::clone(&write_state));
        self.request_guards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                rpc_id.clone(),
                PendingResponseWriteGuard {
                    write_state: Some(write_state),
                    authorize: None,
                    ack_tx: None,
                    suppress: false,
                },
            );
        let (tx, rx) = oneshot::channel::<DriverResult<Value>>();
        if let Err(err) = prepared.on_receiving_result(move |result| async move {
            match result {
                Ok(val) => {
                    on_ordered(&val).await;
                    let _ = tx.send(Ok(val));
                }
                Err(err) => {
                    let _ = tx.send(Err(map_sdk_error(err)));
                }
            }
            Ok(())
        }) {
            self.request_guards
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&rpc_id);
            cancel_guard.disarm();
            return Err(map_sdk_error(err));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => {
                cancel_guard.disarm();
                res
            }
            Ok(Err(_)) => Err(DriverError::Closed),
            Err(_) => Err(DriverError::Timeout(format!(
                "ACP `{method}` RPC timed out after {}s",
                timeout.as_secs()
            ))),
        }
    }

    /// Reserves a `session/prompt` request ID before submission so callers can atomically register
    /// the RPC ID under the normalizer lock prior to publishing it onto the SDK transport.
    pub(crate) fn prepare_prompt_rpc(&self, params: Value) -> DriverResult<PreparedPromptRpc> {
        if self.writer.is_draining() {
            return Err(DriverError::Closed);
        }
        let msg = UntypedMessage::new("session/prompt", params).map_err(map_sdk_error)?;
        let prepared = self.cx.prepare_request(msg);
        let rpc_id = acp_request_id_from_sdk(prepared.id());
        Ok(PreparedPromptRpc { prepared, rpc_id })
    }

    /// Submits a previously prepared `session/prompt` request with optional pre-write cancellation
    /// state, a write-flush acknowledgement receiver, and an ordered-response callback wired into
    /// `PromptFinalizerBarrier`.
    pub(crate) fn submit_prompt_rpc(
        &self,
        prepared: PreparedPromptRpc,
        prompt_barrier: &PromptFinalizerBarrier,
        write_state: Option<Arc<AtomicU8>>,
    ) -> DriverResult<(
        oneshot::Receiver<DriverResult<()>>,
        oneshot::Receiver<(u64, DriverResult<Value>)>,
        PromptFinalizerGuard,
    )> {
        if self.writer.is_draining() {
            return Err(DriverError::Closed);
        }
        let PreparedPromptRpc { prepared, rpc_id } = prepared;
        let finalizer_guard = prompt_barrier.register(rpc_id.clone());
        let (write_ack_tx, write_ack_rx) = oneshot::channel::<DriverResult<()>>();
        self.request_guards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                rpc_id.clone(),
                PendingResponseWriteGuard {
                    write_state,
                    authorize: None,
                    ack_tx: Some(write_ack_tx),
                    suppress: false,
                },
            );
        let (tx, rx) = oneshot::channel::<(u64, DriverResult<Value>)>();
        let barrier = prompt_barrier.clone();
        let id_for_cb = rpc_id.clone();
        if let Err(err) = prepared.on_receiving_result(move |result| async move {
            let mapped = result.map_err(map_sdk_error);
            let (tracked, response_seq) = barrier.mark_resolved(&id_for_cb);
            let delivered = tx.send((response_seq, mapped)).is_ok();
            if tracked && !delivered {
                barrier.clear_resolved(&id_for_cb);
            }
            Ok(())
        }) {
            self.request_guards
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&rpc_id);
            drop(finalizer_guard);
            return Err(map_sdk_error(err));
        }
        Ok((write_ack_rx, rx, finalizer_guard))
    }

    /// Sends a JSON-RPC 2.0 notification via `agent_client_protocol::v1::ConnectionTo`.
    pub(crate) fn send_notification(&self, method: &str, params: Value) -> DriverResult<()> {
        if self.writer.is_draining() {
            return Err(DriverError::Closed);
        }
        let msg = UntypedMessage::new(method, params).map_err(map_sdk_error)?;
        self.cx.send_notification(msg).map_err(map_sdk_error)
    }

    /// Non-blocking signal to close the SDK transport & writer on fatal fault.
    pub(crate) fn close_transport(&self) {
        // Fence writer FIRST before clearing any request/response guards.
        self.writer.close();
        self.suppress_all_pending_responders();
        self.request_guards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.response_guards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.inbound_request_frames
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.inbound_notif_frames
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        if let Some(tx) = self
            .keepalive_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(());
        }
    }

    /// Replies to a pending `session/request_permission` request via its SDK `Responder` (or
    /// retryable direct writer after a pre-write cancellation) with writer-boundary authorization
    /// and `FRAME_QUEUED -> FRAME_WRITING` tracking.
    pub(crate) async fn respond_permission_authorized(
        &self,
        native_id: &NativeRequestId,
        result: Value,
        write_state: Arc<AtomicU8>,
        revoked: Arc<AtomicBool>,
        authorize: WriteAuthorizer,
    ) -> DriverResult<()> {
        let entry = self
            .pending_responders
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(native_id)
            .ok_or_else(|| {
                DriverError::ApprovalRejected(format!(
                    "unknown or already-resolved ACP permission {:?}",
                    native_id
                ))
            })?;
        let rpc_id = AcpRequestId::from(native_id);
        let is_ask_user = match &entry {
            PendingPermissionResponder::Sdk { is_ask_user, .. }
            | PendingPermissionResponder::RetryableDirect { is_ask_user, .. } => *is_ask_user,
        };
        let mut restore_guard = PermissionResponderRestoreGuard {
            pending_responders: Arc::clone(&self.pending_responders),
            native_id: native_id.clone(),
            rpc_id: rpc_id.clone(),
            is_ask_user,
            write_state: Arc::clone(&write_state),
            revoked,
            armed: true,
        };

        let res = match entry {
            PendingPermissionResponder::Sdk { responder, .. } => {
                let (ack_tx, ack_rx) = oneshot::channel();
                self.response_guards
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(
                        rpc_id.clone(),
                        PendingResponseWriteGuard {
                            write_state: Some(write_state),
                            authorize: Some(authorize),
                            ack_tx: Some(ack_tx),
                            suppress: false,
                        },
                    );
                if let Err(err) = responder.respond(result) {
                    self.response_guards
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&rpc_id);
                    return Err(map_sdk_error(err));
                }
                ack_rx.await.map_err(|_| DriverError::Closed)?
            }
            PendingPermissionResponder::RetryableDirect {
                rpc_id: direct_id, ..
            } => {
                let line = serde_json::to_string(&json!({
                    "jsonrpc": "2.0",
                    "id": direct_id,
                    "result": result,
                }))
                .map_err(|err| DriverError::Protocol(err.to_string()))?;
                self.writer
                    .send_raw_line_authorized(line, false, Some(write_state), Some(authorize))
                    .await
            }
        };
        if res.is_ok() {
            restore_guard.disarm();
        }
        res
    }

    /// Resolves or suppresses revoked permission responders so dropping a revoked responder on a
    /// live connection never emits a spurious JSON-RPC `-32603` internal error.
    pub(crate) fn revoke_permission_responders(
        &self,
        ids: &[NativeRequestId],
        send_cancelled_reply: bool,
    ) {
        let mut responders = self
            .pending_responders
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut guards = self
            .response_guards
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut direct_cancels: Vec<(AcpRequestId, bool)> = Vec::new();
        for id in ids {
            let Some(entry) = responders.remove(id) else {
                continue;
            };
            match entry {
                PendingPermissionResponder::Sdk {
                    responder,
                    is_ask_user,
                } => {
                    if send_cancelled_reply {
                        let _ = responder.respond(cancelled_responder_payload(is_ask_user));
                    } else {
                        guards.insert(
                            AcpRequestId::from(id),
                            PendingResponseWriteGuard::suppressed(),
                        );
                        drop(responder);
                    }
                }
                PendingPermissionResponder::RetryableDirect {
                    rpc_id,
                    is_ask_user,
                } => {
                    if send_cancelled_reply {
                        direct_cancels.push((rpc_id, is_ask_user));
                    }
                }
            }
        }
        drop(guards);
        drop(responders);
        if !direct_cancels.is_empty() && !self.writer.is_closed() {
            let writer = self.writer.clone();
            tokio::spawn(async move {
                for (rpc_id, is_ask_user) in direct_cancels {
                    let _ = writer
                        .send_json(&json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": cancelled_responder_payload(is_ask_user),
                        }))
                        .await;
                }
            });
        }
    }

    /// Suppresses and drops every remaining pending permission responder (used during shutdown).
    pub(crate) fn suppress_all_pending_responders(&self) {
        let drained: Vec<_> = {
            let mut responders = self
                .pending_responders
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            responders.drain().collect()
        };
        if drained.is_empty() {
            return;
        }
        let mut guards = self
            .response_guards
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (id, entry) in drained {
            if let PendingPermissionResponder::Sdk { responder, .. } = entry {
                guards.insert(
                    AcpRequestId::from(&id),
                    PendingResponseWriteGuard::suppressed(),
                );
                drop(responder);
            }
        }
    }

    /// Signals the SDK connection to stop, closes the writer, and joins/aborts background tasks.
    pub(crate) async fn close_and_join(&self) {
        // Fence writer FIRST before clearing any request/response guards.
        self.writer.close();
        self.suppress_all_pending_responders();
        self.request_guards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.response_guards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.inbound_request_frames
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.inbound_notif_frames
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        if let Some(tx) = self
            .keepalive_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(());
        }
        self.conn_task
            .lock()
            .await
            .abort_and_join_bounded(Duration::from_millis(250))
            .await;
        self.writer_task
            .lock()
            .await
            .join_or_abort_bounded(Duration::from_millis(250), Duration::from_millis(100))
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn malformed_sdk_envelopes_do_not_acquire_or_leak_inbound_permits() {
        let (mut writer, reader) = tokio::io::duplex(64 * 1024);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let sem = Arc::new(Semaphore::new(2));
        let req_frames: InboundFrameQueue = Arc::new(StdMutex::new(VecDeque::new()));
        let notif_frames: InboundFrameQueue = Arc::new(StdMutex::new(VecDeque::new()));
        let close_err: Arc<StdMutex<Option<DriverError>>> = Arc::new(StdMutex::new(None));

        let (_local_reply_tx, local_reply_rx) = mpsc::unbounded_channel::<String>();
        let mut stream = Box::pin(bounded_ndjson_line_stream(
            reader,
            cancel_rx,
            local_reply_rx,
            None,
            Arc::clone(&sem),
            Arc::clone(&req_frames),
            Arc::clone(&notif_frames),
            close_err,
        ));

        // Send >2 malformed JSON-RPC envelopes (more than the semaphore cap of 2!), followed by
        // one valid notification and one valid request.
        let malformed_lines = [
            "not json at all\n",
            "[]\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"bad_params\",\"params\":123}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":{},\"method\":\"bad_id\"}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"$/cancel_request\",\"params\":{}}\n",
            "{\"jsonrpc\":\"1.0\",\"method\":\"wrong_ver\"}\n",
        ];
        for line in malformed_lines {
            writer.write_all(line.as_bytes()).await.unwrap();
        }
        let valid_notif = "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{}}\n";
        let valid_req =
            "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"session/request_permission\",\"params\":{}}\n";
        writer.write_all(valid_notif.as_bytes()).await.unwrap();
        writer.write_all(valid_req.as_bytes()).await.unwrap();
        writer.flush().await.unwrap();
        drop(writer);

        let first = stream
            .next()
            .await
            .expect("valid notification")
            .expect("ok");
        assert!(first.contains("session/update"));
        let second = stream.next().await.expect("valid request").expect("ok");
        assert!(second.contains("session/request_permission"));
        assert!(stream.next().await.is_none());

        // Exactly 1 notification entry and 1 request entry recorded, consuming 2 permits total;
        // zero permits leaked on the 6 malformed lines!
        assert_eq!(sem.available_permits(), 0);
        let (n_bytes, n_permit) = notif_frames.lock().unwrap().pop_front().expect("notif entry");
        assert_eq!(n_bytes, valid_notif.trim_end().len());
        let (r_bytes, r_permit) = req_frames.lock().unwrap().pop_front().expect("req entry");
        assert_eq!(r_bytes, valid_req.trim_end().len());
        assert!(notif_frames.lock().unwrap().is_empty());
        assert!(req_frames.lock().unwrap().is_empty());
        drop(n_permit);
        drop(r_permit);
        assert_eq!(sem.available_permits(), 2);
    }

    #[tokio::test]
    async fn sdk_exit_drains_request_guards_and_pre_write_cancel_retires_sdk_callback() {
        let (server_out, client_out) = tokio::io::duplex(64 * 1024);
        let (client_in, mut server_in) = tokio::io::duplex(64 * 1024);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let sdk = AcpSdkClient::connect(
            client_out,
            client_in,
            cancel_rx,
            None,
            |_| {},
            Arc::new(|_, _, _, _, _| Box::pin(async { Ok(()) })),
            Arc::new(|_, _| Box::pin(async { Ok(()) })),
            Box::new(|_| Box::pin(async {})),
        )
        .await
        .expect("connect sdk");

        // 1) Pre-write cancelled prompt request: must NOT write to the OS pipe, must wake
        // `write_ack_rx` with Timeout, and must retire the SDK's pending-reply callback cleanly!
        let barrier = PromptFinalizerBarrier::default();
        let prepared = sdk
            .prepare_prompt_rpc(json!({ "sessionId": "s-1", "prompt": [] }))
            .expect("prepare");
        let write_state = Arc::new(AtomicU8::new(FRAME_CANCELLED));
        let (write_ack_rx, resp_rx, guard) = sdk
            .submit_prompt_rpc(prepared, &barrier, Some(write_state))
            .expect("submit");
        let ack = tokio::time::timeout(Duration::from_secs(2), write_ack_rx)
            .await
            .expect("write ack timeout")
            .expect("ack channel");
        assert!(
            matches!(ack, Err(DriverError::Timeout(_))),
            "pre-write cancel should return Timeout ack, got {ack:?}"
        );
        let (_seq, resp) = tokio::time::timeout(Duration::from_secs(2), resp_rx)
            .await
            .expect("SDK callback must be retired promptly for pre-write cancelled request")
            .expect("resp channel");
        assert!(
            resp.is_err(),
            "retired SDK callback should receive local synthetic cancel error, got {resp:?}"
        );
        drop(guard);

        // Verify zero bytes were written to the OS pipe for the pre-write cancelled request.
        let mut buf = [0u8; 64];
        assert!(
            tokio::time::timeout(
                Duration::from_millis(80),
                tokio::io::AsyncReadExt::read(&mut server_in, &mut buf),
            )
            .await
            .is_err(),
            "pre-write cancelled request must not write any bytes to the pipe"
        );

        // 2) Pending `request_guards` entry when SDK exits (stdout EOF) before `start_send`:
        // `ack_rx` must wake immediately on `Err(RecvError)` instead of hanging forever.
        let (ack_tx, ack_rx) = oneshot::channel::<DriverResult<()>>();
        sdk.request_guards.lock().unwrap().insert(
            AcpRequestId::Int(999_999),
            PendingResponseWriteGuard {
                write_state: None,
                authorize: None,
                ack_tx: Some(ack_tx),
                suppress: false,
            },
        );
        drop(server_out);
        let wake = tokio::time::timeout(Duration::from_secs(2), ack_rx)
            .await
            .expect("request_guards must drain when SDK exits");
        assert!(
            wake.is_err(),
            "drained guard must drop ack_tx and wake waiter with RecvError"
        );
        sdk.close_and_join().await;
    }

    #[tokio::test]
    async fn partial_stdout_ndjson_line_survives_mid_frame_synthetic_cancel_reply() {
        let (mut writer, reader) = tokio::io::duplex(64 * 1024);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let (local_reply_tx, local_reply_rx) = mpsc::unbounded_channel::<String>();
        let sem = Arc::new(Semaphore::new(4));
        let req_frames: InboundFrameQueue = Arc::new(StdMutex::new(VecDeque::new()));
        let notif_frames: InboundFrameQueue = Arc::new(StdMutex::new(VecDeque::new()));
        let close_err: Arc<StdMutex<Option<DriverError>>> = Arc::new(StdMutex::new(None));

        let mut stream = Box::pin(bounded_ndjson_line_stream(
            reader,
            cancel_rx,
            local_reply_rx,
            None,
            Arc::clone(&sem),
            Arc::clone(&req_frames),
            Arc::clone(&notif_frames),
            close_err,
        ));

        // Write ONLY the first half of an NDJSON notification (no newline yet).
        let first_half = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","#;
        let second_half = "\"update\":{\"sessionUpdate\":\"agent_message_chunk\"}}}\n";
        writer.write_all(first_half.as_bytes()).await.unwrap();
        writer.flush().await.unwrap();

        // Poll the stream briefly so `read_ndjson_line` reads `first_half` into its buffer and
        // parks mid-frame awaiting the rest of the line, THEN inject a synthetic cancel reply!
        let next_fut = stream.next();
        tokio::pin!(next_fut);
        assert!(
            tokio::time::timeout(Duration::from_millis(30), &mut next_fut)
                .await
                .is_err(),
            "stream should be parked mid-line before second half arrives"
        );
        let synthetic = r#"{"jsonrpc":"2.0","id":42,"error":{"code":-32800,"message":"cancelled"}}"#;
        local_reply_tx.send(synthetic.to_string()).unwrap();

        let first_out = tokio::time::timeout(Duration::from_secs(2), next_fut)
            .await
            .expect("synthetic reply should yield immediately")
            .expect("stream item")
            .expect("ok");
        assert_eq!(first_out, synthetic);

        // Now write the second half of the split stdout line — it MUST reassemble completely
        // with zero lost prefix bytes!
        writer.write_all(second_half.as_bytes()).await.unwrap();
        writer.flush().await.unwrap();
        drop(writer);

        let second_out = tokio::time::timeout(Duration::from_secs(2), stream.next())
            .await
            .expect("split stdout line should arrive cleanly")
            .expect("stream item")
            .expect("ok");
        assert_eq!(
            second_out,
            format!("{first_half}{}", second_half.trim_end())
        );
        assert!(
            tokio::time::timeout(Duration::from_secs(2), stream.next())
                .await
                .expect("stream must terminate cleanly on stdout EOF")
                .is_none()
        );
    }
}
