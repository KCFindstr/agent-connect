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

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::task::{Context, Poll};
use std::time::Duration;

use acr_core::ids::NativeRequestId;
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    ClientCapabilities, FileSystemCapabilities, Implementation, InitializeRequest, RequestId,
};
use agent_client_protocol::v1::{self, ConnectionTo};
use agent_client_protocol::{Agent, Client, ErrorCode, Lines, UntypedMessage};
use futures_util::sink::Sink;
use futures_util::stream;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, BufReader};
use tokio::sync::{oneshot, watch, Mutex};

use crate::ndjson::{read_ndjson_line, NdjsonRead, MAX_NDJSON_LINE_BYTES};
use crate::protocol::{DriverError, DriverResult};
use crate::transport::{AbortOnDrop, NdjsonWriterHandle};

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

/// Maps an `agent_client_protocol::Error` into our normalized `DriverError`.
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
        return DriverError::Transport(err.message);
    }
    DriverError::Protocol(format!("acp rpc error {}: {}", err.code, err.message))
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

pub(crate) type ResponseGuardMap = Arc<StdMutex<HashMap<AcpRequestId, PendingResponseWriteGuard>>>;
pub(crate) type PendingResponderMap = Arc<StdMutex<HashMap<NativeRequestId, v1::Responder<Value>>>>;

/// Inspects an outgoing JSON-RPC line serialized by `agent_client_protocol::Lines`.
/// Returns `(response_id, allow_while_draining)`.
fn classify_outgoing_sdk_line(line: &str) -> (Option<AcpRequestId>, bool) {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return (None, false);
    };
    let Some(obj) = val.as_object() else {
        return (None, false);
    };
    if let Some(method) = obj.get("method").and_then(Value::as_str) {
        return (None, method == "session/close");
    }
    if let Some(id_val) = obj.get("id") {
        let id = match id_val {
            Value::Number(n) => n.as_i64().map(AcpRequestId::Int),
            Value::String(s) => Some(AcpRequestId::Str(s.clone())),
            _ => None,
        };
        return (id, false);
    }
    (None, false)
}

struct SdkLineSink {
    writer: NdjsonWriterHandle,
    guards: ResponseGuardMap,
    in_flight: Option<Pin<Box<dyn Future<Output = std::io::Result<()>> + Send>>>,
}

impl SdkLineSink {
    fn new(writer: NdjsonWriterHandle, guards: ResponseGuardMap) -> Self {
        Self {
            writer,
            guards,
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

impl Sink<String> for SdkLineSink {
    type Error = std::io::Error;

    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.poll_in_flight(cx)
    }

    fn start_send(mut self: Pin<&mut Self>, line: String) -> Result<(), Self::Error> {
        let (response_id, allow_while_draining) = classify_outgoing_sdk_line(&line);
        let guard = response_id.and_then(|id| {
            self.guards
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id)
        });
        let writer = self.writer.clone();

        let fut = async move {
            if let Some(guard) = guard {
                if guard.suppress {
                    if let Some(ack_tx) = guard.ack_tx {
                        let _ = ack_tx.send(Ok(()));
                    }
                    return Ok(());
                }
                let res = writer
                    .send_raw_line_authorized(line, false, guard.write_state, guard.authorize)
                    .await;
                let is_policy_suppress = matches!(
                    &res,
                    Err(DriverError::ApprovalRejected(_)) | Err(DriverError::PolicyViolation(_))
                );
                if let Some(ack_tx) = guard.ack_tx {
                    let sink_err = match &res {
                        Ok(()) => None,
                        Err(_) if is_policy_suppress => None,
                        Err(err) => Some(err.to_string()),
                    };
                    let _ = ack_tx.send(res);
                    if let Some(reason) = sink_err {
                        return Err(std::io::Error::other(reason));
                    }
                    return Ok(());
                }
                if is_policy_suppress {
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
    prompt_activity_tx: Option<watch::Sender<u64>>,
    last_line_bytes: Arc<AtomicUsize>,
    close_err: Arc<StdMutex<Option<DriverError>>>,
    terminated: bool,
}

fn bounded_ndjson_line_stream<R>(
    stdout: R,
    cancel_rx: watch::Receiver<bool>,
    prompt_activity_tx: Option<watch::Sender<u64>>,
    last_line_bytes: Arc<AtomicUsize>,
    close_err: Arc<StdMutex<Option<DriverError>>>,
) -> impl futures_util::Stream<Item = std::io::Result<String>> + Send + 'static
where
    R: AsyncRead + Unpin + Send + 'static,
{
    let state = BoundedReaderState {
        reader: BufReader::new(stdout),
        buf: Vec::new(),
        cancel_rx,
        prompt_activity_tx,
        last_line_bytes,
        close_err,
        terminated: false,
    };

    stream::unfold(state, |mut st| async move {
        if st.terminated {
            return None;
        }
        loop {
            if *st.cancel_rx.borrow() {
                return None;
            }
            let read_res = tokio::select! {
                biased;
                _ = st.cancel_rx.changed() => {
                    if *st.cancel_rx.borrow() {
                        return None;
                    }
                    continue;
                }
                res = read_ndjson_line(&mut st.reader, &mut st.buf, MAX_NDJSON_LINE_BYTES) => res,
            };
            match read_res {
                Ok(NdjsonRead::Eof) => {
                    return None;
                }
                Ok(NdjsonRead::Line(line)) => {
                    // Enforce JSON-RPC 2.0 envelope and silently skip non-JSON diagnostic banners
                    // before feeding `agent_client_protocol::Lines`.
                    let Ok(val) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if val.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
                        continue;
                    }
                    if let Some(ref tx) = st.prompt_activity_tx {
                        tx.send_modify(|n| *n = n.wrapping_add(1));
                    }
                    st.last_line_bytes.store(line.len(), Ordering::Release);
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
                    return Some((Err(std::io::Error::other(msg)), st));
                }
            }
        }
    })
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

/// Live `agent-client-protocol` `5.9.0` client transport wrapping supervised stdio streams.
pub(crate) struct AcpSdkClient {
    cx: ConnectionTo<Agent>,
    writer: NdjsonWriterHandle,
    response_guards: ResponseGuardMap,
    pending_responders: PendingResponderMap,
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
        let response_guards: ResponseGuardMap = Arc::new(StdMutex::new(HashMap::new()));
        let pending_responders: PendingResponderMap = Arc::new(StdMutex::new(HashMap::new()));
        let last_line_bytes = Arc::new(AtomicUsize::new(0));
        let close_err_slot: Arc<StdMutex<Option<DriverError>>> = Arc::new(StdMutex::new(None));

        let sink = SdkLineSink::new(writer.clone(), Arc::clone(&response_guards));
        let line_stream = bounded_ndjson_line_stream(
            stdout,
            cancel_rx,
            prompt_activity_tx,
            Arc::clone(&last_line_bytes),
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

        let req_bytes = Arc::clone(&last_line_bytes);
        let req_guards = Arc::clone(&response_guards);
        let req_responders = Arc::clone(&pending_responders);
        let notif_bytes = Arc::clone(&last_line_bytes);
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
                        let bytes = req_bytes.load(Ordering::Acquire);
                        let guards = Arc::clone(&req_guards);
                        let responders = Arc::clone(&req_responders);
                        async move { handler(req, responder, bytes, guards, responders).await }
                    },
                    agent_client_protocol::on_receive_request!(),
                )
                .on_receive_notification(
                    move |notif: UntypedMessage, _cx: ConnectionTo<Agent>| {
                        let handler = Arc::clone(&on_notification);
                        let bytes = notif_bytes.load(Ordering::Acquire);
                        async move { handler(notif, bytes).await }
                    },
                    agent_client_protocol::on_receive_notification!(),
                )
                .on_close(move |_cx: ConnectionTo<Agent>| async move {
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
            response_guards,
            pending_responders,
            keepalive_tx: StdMutex::new(Some(keepalive_tx)),
            conn_task: Mutex::new(conn_task),
            writer_task: Mutex::new(writer_task),
        }))
    }

    pub(crate) fn writer(&self) -> &NdjsonWriterHandle {
        &self.writer
    }

    /// Sends a JSON-RPC 2.0 request via `agent_client_protocol::v1::ConnectionTo` and awaits the
    /// response with a strict timeout.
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
        let sent = self.cx.send_request(msg);
        match tokio::time::timeout(timeout, sent.block_task()).await {
            Ok(Ok(val)) => Ok(val),
            Ok(Err(err)) => Err(map_sdk_error(err)),
            Err(_) => Err(DriverError::Timeout(format!(
                "ACP `{method}` RPC timed out after {}s",
                timeout.as_secs()
            ))),
        }
    }

    /// Sends a JSON-RPC 2.0 request using `PreparedRequest::on_receiving_result` so `on_ordered`
    /// runs synchronously inside the SDK's ordered-response barrier BEFORE the next inbound
    /// notification is dispatched.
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
        let (tx, rx) = oneshot::channel::<DriverResult<Value>>();
        self.cx
            .prepare_request(msg)
            .on_receiving_result(move |result| async move {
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
            })
            .map_err(map_sdk_error)?;

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(DriverError::Closed),
            Err(_) => Err(DriverError::Timeout(format!(
                "ACP `{method}` RPC timed out after {}s",
                timeout.as_secs()
            ))),
        }
    }

    /// Dispatches a `session/prompt` request through the SDK with an ordered-response callback
    /// wired into `PromptFinalizerBarrier` so clean stdout EOF cannot overtake `TurnTerminal`.
    pub(crate) fn start_prompt_rpc(
        &self,
        params: Value,
        prompt_barrier: &PromptFinalizerBarrier,
    ) -> DriverResult<(
        AcpRequestId,
        oneshot::Receiver<DriverResult<Value>>,
        PromptFinalizerGuard,
    )> {
        if self.writer.is_draining() {
            return Err(DriverError::Closed);
        }
        let msg = UntypedMessage::new("session/prompt", params).map_err(map_sdk_error)?;
        let prepared = self.cx.prepare_request(msg);
        let rpc_id = acp_request_id_from_sdk(prepared.id());
        let finalizer_guard = prompt_barrier.register(rpc_id.clone());
        let (tx, rx) = oneshot::channel::<DriverResult<Value>>();
        let barrier = prompt_barrier.clone();
        let id_for_cb = rpc_id.clone();
        if let Err(err) = prepared.on_receiving_result(move |result| async move {
            let mapped = result.map_err(map_sdk_error);
            let tracked = barrier.mark_resolved(&id_for_cb);
            let delivered = tx.send(mapped).is_ok();
            if tracked && !delivered {
                barrier.clear_resolved(&id_for_cb);
            }
            Ok(())
        }) {
            drop(finalizer_guard);
            return Err(map_sdk_error(err));
        }
        Ok((rpc_id, rx, finalizer_guard))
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
        self.suppress_all_pending_responders();
        if let Some(tx) = self
            .keepalive_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(());
        }
        self.writer.close();
    }

    /// Replies to a pending `session/request_permission` request via its SDK `Responder` with
    /// writer-boundary authorization and `FRAME_QUEUED -> FRAME_WRITING` tracking.
    pub(crate) async fn respond_permission_authorized(
        &self,
        native_id: &NativeRequestId,
        result: Value,
        write_state: Arc<AtomicU8>,
        authorize: WriteAuthorizer,
    ) -> DriverResult<()> {
        let responder = self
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
        for id in ids {
            let Some(responder) = responders.remove(id) else {
                continue;
            };
            if send_cancelled_reply {
                let _ = responder.respond(json!({ "outcome": { "outcome": "cancelled" } }));
            } else {
                guards.insert(
                    AcpRequestId::from(id),
                    PendingResponseWriteGuard::suppressed(),
                );
                drop(responder);
            }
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
        for (id, responder) in drained {
            guards.insert(
                AcpRequestId::from(&id),
                PendingResponseWriteGuard::suppressed(),
            );
            drop(responder);
        }
    }

    /// Signals the SDK connection to stop, closes the writer, and joins/aborts background tasks.
    pub(crate) async fn close_and_join(&self) {
        self.suppress_all_pending_responders();
        if let Some(tx) = self
            .keepalive_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(());
        }
        self.writer.close();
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
