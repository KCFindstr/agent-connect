//! Unified supervised duplex NDJSON/RPC transport (`P0.4`, `P1.1`, `P1.4`, `P1.16`, `P2.1`).
//!
//! Guarantees:
//! - **Atomic Closed Admission (`P1.1`):** `PendingRpcTable::fail_all_and_close` atomically
//!   closes RPC admission under the same lock that fails every in-flight waiter.
//! - **Flush-Acknowledged Writes (`P0.4`, `P1.1`):** `NdjsonWriterHandle::send_json` awaits real
//!   `write_all` + `flush` confirmation from the dedicated writer task. A writer I/O fault
//!   transitions the handle to `Closed`, fails every queued frame's ack, and triggers the
//!   registered fault callback to wake all pending RPCs immediately.
//! - **Cancellation-Safe Queued RPCs (`P1.1`):** `call_rpc_with_timeout` installs an RAII drop
//!   guard that removes the pending entry AND flips a per-frame `cancelled` flag so a timed-out
//!   or dropped RPC still sitting in the writer queue is skipped and NEVER transmitted late.
//! - **Aggregate Byte Budget (`P1.4`):** Enforces `MAX_OUTBOUND_QUEUE_BYTES` (`16 MiB`) across
//!   all queued outbound frames so slow pipes cannot grow memory unboundedly.
//! - **Reserved Fault Delivery (`P1.1`):** `emit_fenced_event` uses bounded `CONTROL_SEND_TIMEOUT`,
//!   and `try_emit_fault` notifies on fault without deadlocking the stdout demux loop.

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use acr_core::runtime::{SessionFence, ThreadScope};
use chrono::Utc;
use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::task::JoinHandle;

use crate::ndjson::{read_ndjson_line, NdjsonRead, MAX_NDJSON_LINE_BYTES};
use crate::protocol::{DriverError, DriverEvent, DriverResult, EventOrigin, FencedDriverEvent};

/// Maximum time the reader waits for a control-channel consumer before declaring backpressure fault.
pub const CONTROL_SEND_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum time a single outbound frame write + flush may take before faulting the writer (`P1.1`).
pub const OUTBOUND_WRITE_TIMEOUT: Duration = Duration::from_secs(60);

/// Maximum outbound queued frames in the dedicated writer channel.
const OUTBOUND_WRITE_QUEUE_CAP: usize = 2048;

/// Aggregate byte budget across all queued outbound frames (`64 MiB`, `P1.4`).
pub const MAX_OUTBOUND_QUEUE_BYTES: usize = 64 * 1024 * 1024;

/// Per-session retained inbound byte budget across pre-bind / command-catalog buffers (`4 MiB`, `P1.4`).
pub const MAX_RETAINED_INBOUND_BYTES: usize = 4 * 1024 * 1024;

/// Live in-flight event publisher byte budget for long-running turns (`64 MiB`).
pub const MAX_LIVE_PUBLISHER_BYTES: usize = 64 * 1024 * 1024;

/// Maximum concurrent in-flight correlated RPC waiters (`P1.4`).
const MAX_PENDING_RPCS: usize = 256;

const WRITER_OPEN: u8 = 0;
const WRITER_DRAINING: u8 = 1;
const WRITER_CLOSED: u8 = 2;

/// Atomic outbound frame lifecycle states (`P0.4`):
/// - `FRAME_QUEUED (0)`: waiting in channel; safe to revoke via CAS before OS pipe write.
/// - `FRAME_CANCELLED (1)`: guaranteed never written to OS pipe (`write_all` was never entered).
/// - `FRAME_WRITING (2)`: writer entered `write_all`; caller drop/timeout MUST fence claim as indeterminate!
pub const FRAME_QUEUED: u8 = 0;
pub const FRAME_CANCELLED: u8 = 1;
pub const FRAME_WRITING: u8 = 2;

/// Attempts to cancel a still-queued outbound frame before `write_all` begins (`P0.4`).
/// Returns `true` ONLY when the frame is definitively `FRAME_CANCELLED` (never entered `write_all`).
pub fn cancel_frame_if_not_writing(state: &AtomicU8) -> bool {
    let _ = state.compare_exchange(
        FRAME_QUEUED,
        FRAME_CANCELLED,
        Ordering::AcqRel,
        Ordering::Acquire,
    );
    state.load(Ordering::Acquire) == FRAME_CANCELLED
}

#[derive(Debug)]
struct PendingState<K> {
    closed: bool,
    close_reason: Option<String>,
    map: HashMap<K, oneshot::Sender<DriverResult<Value>>>,
}

/// Cancellation-safe, atomically-closeable pending RPC map keyed by provider request ID (`K`).
#[derive(Debug)]
pub struct PendingRpcTable<K>
where
    K: Eq + Hash + Clone + Send + 'static,
{
    inner: Arc<Mutex<PendingState<K>>>,
}

impl<K> Clone for PendingRpcTable<K>
where
    K: Eq + Hash + Clone + Send + 'static,
{
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

impl<K> Default for PendingRpcTable<K>
where
    K: Eq + Hash + Clone + Send + 'static,
{
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(PendingState {
                closed: false,
                close_reason: None,
                map: HashMap::new(),
            })),
        }
    }
}

impl<K> PendingRpcTable<K>
where
    K: Eq + Hash + Clone + Send + 'static,
{
    pub async fn insert(&self, id: K) -> DriverResult<oneshot::Receiver<DriverResult<Value>>> {
        let (tx, rx) = oneshot::channel();
        let mut st = self.inner.lock().await;
        if st.closed {
            return Err(match &st.close_reason {
                Some(reason) => DriverError::Transport(reason.clone()),
                None => DriverError::Closed,
            });
        }
        if st.map.len() >= MAX_PENDING_RPCS {
            return Err(DriverError::ControlBackpressure(format!(
                "in-flight RPC table reached cap of {MAX_PENDING_RPCS}"
            )));
        }
        if st.map.contains_key(&id) {
            return Err(DriverError::Protocol(
                "duplicate outbound request id in pending table".into(),
            ));
        }
        st.map.insert(id, tx);
        Ok(rx)
    }

    pub async fn resolve(&self, id: &K, outcome: DriverResult<Value>) -> bool {
        let tx = self.inner.lock().await.map.remove(id);
        if let Some(sender) = tx {
            let _ = sender.send(outcome);
            true
        } else {
            false
        }
    }

    pub async fn remove(&self, id: &K) {
        self.inner.lock().await.map.remove(id);
    }

    /// Best-effort synchronous removal used by RAII drop guards when a caller future is dropped.
    pub fn remove_best_effort(&self, id: K) {
        if let Ok(mut st) = self.inner.try_lock() {
            st.map.remove(&id);
        } else {
            let inner = Arc::clone(&self.inner);
            tokio::spawn(async move {
                inner.lock().await.map.remove(&id);
            });
        }
    }

    /// Atomically closes RPC admission AND fails EVERY in-flight waiter (`P1.1`).
    pub async fn fail_all(&self, reason: &str) {
        let drained: Vec<_> = {
            let mut st = self.inner.lock().await;
            st.closed = true;
            st.close_reason = Some(reason.to_string());
            st.map.drain().collect()
        };
        for (_, tx) in drained {
            let _ = tx.send(Err(DriverError::Transport(reason.to_string())));
        }
    }

    pub fn fail_all_detached(&self, reason: String) {
        let table = self.clone();
        tokio::spawn(async move {
            table.fail_all(&reason).await;
        });
    }
}

/// RAII byte-budget reservation so cancelled `tx.send()` calls, failed sends, or dropped queued
/// frames NEVER leak outbound byte budget (`P1.4`).
struct ByteReservation {
    counter: Arc<AtomicUsize>,
    len: usize,
}

impl Drop for ByteReservation {
    fn drop(&mut self) {
        self.counter.fetch_sub(self.len, Ordering::SeqCst);
    }
}

type WriteAuthorizer = Box<dyn FnOnce() -> DriverResult<()> + Send>;

struct OutboundFrame {
    bytes: Vec<u8>,
    _reservation: ByteReservation,
    write_state: Option<Arc<AtomicU8>>,
    authorize: Option<WriteAuthorizer>,
    flush_ack: Option<oneshot::Sender<DriverResult<()>>>,
}

/// Dedicated async NDJSON writer handle with flush acknowledgement, RAII byte-budget enforcement,
/// pre-write authorization (`P0.4`), persistent close wake (`P1.1`), and fault propagation.
#[derive(Clone)]
pub struct NdjsonWriterHandle {
    tx: mpsc::Sender<OutboundFrame>,
    state: Arc<AtomicU8>,
    queued_bytes: Arc<AtomicUsize>,
    close_tx: Arc<tokio::sync::watch::Sender<bool>>,
}

impl NdjsonWriterHandle {
    /// Spawns a dedicated writer task over any `AsyncWrite` without a fault callback.
    pub fn spawn<W>(writer: W) -> (Self, JoinHandle<()>)
    where
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::spawn_with_fault_hook(writer, |_| {})
    }

    /// Spawns a dedicated writer task invoking `on_write_fault` if the underlying pipe breaks (`P1.1`).
    pub fn spawn_with_fault_hook<W, F>(mut writer: W, on_write_fault: F) -> (Self, JoinHandle<()>)
    where
        W: AsyncWrite + Unpin + Send + 'static,
        F: FnOnce(String) + Send + 'static,
    {
        let (tx, mut rx) = mpsc::channel::<OutboundFrame>(OUTBOUND_WRITE_QUEUE_CAP);
        let state = Arc::new(AtomicU8::new(WRITER_OPEN));
        let queued_bytes = Arc::new(AtomicUsize::new(0));
        let (close_tx, mut close_rx) = tokio::sync::watch::channel(false);
        let close_tx = Arc::new(close_tx);
        let task_state = Arc::clone(&state);

        let task = tokio::spawn(async move {
            let mut fault_hook = Some(on_write_fault);
            let mut write_err_reason: Option<String> = None;

            loop {
                if task_state.load(Ordering::SeqCst) == WRITER_CLOSED || *close_rx.borrow() {
                    task_state.store(WRITER_CLOSED, Ordering::SeqCst);
                    rx.close();
                    while let Ok(frame) = rx.try_recv() {
                        if let Some(ack) = frame.flush_ack {
                            let err = match &write_err_reason {
                                Some(reason) => DriverError::Transport(reason.clone()),
                                None => DriverError::Closed,
                            };
                            let _ = ack.send(Err(err));
                        }
                    }
                    break;
                }

                // P1.1: `watch::Receiver::changed()` is level-triggered/persistent so an idle
                // writer can NEVER miss a `close()` signal arriving before `select!` polls!
                let next_frame = tokio::select! {
                    biased;
                    _ = close_rx.changed() => None,
                    maybe_frame = rx.recv() => maybe_frame,
                };

                let Some(frame) = next_frame else {
                    if task_state.load(Ordering::SeqCst) == WRITER_CLOSED || *close_rx.borrow() {
                        continue;
                    }
                    break;
                };

                if task_state.load(Ordering::SeqCst) == WRITER_CLOSED {
                    if let Some(ack) = frame.flush_ack {
                        let _ = ack.send(Err(DriverError::Closed));
                    }
                    continue;
                }

                if let Some(reason) = &write_err_reason {
                    if let Some(ack) = frame.flush_ack {
                        let _ = ack.send(Err(DriverError::Transport(reason.clone())));
                    }
                    continue;
                }

                // Skip frames whose caller already timed out or dropped BEFORE authorization (`P0.4`, `P1.1`)!
                if frame
                    .write_state
                    .as_ref()
                    .map(|s| s.load(Ordering::Acquire) == FRAME_CANCELLED)
                    .unwrap_or(false)
                {
                    if let Some(ack) = frame.flush_ack {
                        let _ = ack.send(Err(DriverError::Timeout(
                            "outbound frame cancelled before write".to_string(),
                        )));
                    }
                    continue;
                }

                // Final writer-boundary authorization check (`P0.4`): revokes expired or
                // invalidated approval/user-input replies right before OS pipe write!
                if let Some(auth) = frame.authorize {
                    if let Err(err) = auth() {
                        if let Some(ref ws) = frame.write_state {
                            let _ = ws.compare_exchange(
                                FRAME_QUEUED,
                                FRAME_CANCELLED,
                                Ordering::AcqRel,
                                Ordering::Acquire,
                            );
                        }
                        if let Some(ack) = frame.flush_ack {
                            let _ = ack.send(Err(err));
                        }
                        continue;
                    }
                }

                // Atomically commit `FRAME_QUEUED -> FRAME_WRITING` right before `write_all` (`P0.4`).
                // If caller dropped/cancelled concurrently, CAS fails and ZERO bytes hit the OS pipe!
                if let Some(ref ws) = frame.write_state {
                    if ws
                        .compare_exchange(
                            FRAME_QUEUED,
                            FRAME_WRITING,
                            Ordering::AcqRel,
                            Ordering::Acquire,
                        )
                        .is_err()
                    {
                        if let Some(ack) = frame.flush_ack {
                            let _ = ack.send(Err(DriverError::Timeout(
                                "outbound frame cancelled before write".to_string(),
                            )));
                        }
                        continue;
                    }
                }

                let io_res = tokio::time::timeout(OUTBOUND_WRITE_TIMEOUT, async {
                    writer.write_all(&frame.bytes).await?;
                    writer.flush().await
                })
                .await;

                match io_res {
                    Ok(Ok(())) => {
                        if let Some(ack) = frame.flush_ack {
                            let _ = ack.send(Ok(()));
                        }
                    }
                    Ok(Err(err)) => {
                        let reason = format!("outbound stdio write/flush failed: {err}");
                        task_state.store(WRITER_CLOSED, Ordering::SeqCst);
                        if let Some(ack) = frame.flush_ack {
                            let _ = ack.send(Err(DriverError::Transport(reason.clone())));
                        }
                        if let Some(hook) = fault_hook.take() {
                            hook(reason.clone());
                        }
                        write_err_reason = Some(reason);
                        rx.close();
                    }
                    Err(_) => {
                        let reason = format!(
                            "outbound stdio write/flush timed out after {}s",
                            OUTBOUND_WRITE_TIMEOUT.as_secs()
                        );
                        task_state.store(WRITER_CLOSED, Ordering::SeqCst);
                        if let Some(ack) = frame.flush_ack {
                            let _ = ack.send(Err(DriverError::Timeout(reason.clone())));
                        }
                        if let Some(hook) = fault_hook.take() {
                            hook(reason.clone());
                        }
                        write_err_reason = Some(reason);
                        rx.close();
                    }
                }
            }
            task_state.store(WRITER_CLOSED, Ordering::SeqCst);
        });

        (
            Self {
                tx,
                state,
                queued_bytes,
                close_tx,
            },
            task,
        )
    }

    /// Marks the transport as draining so all new non-shutdown writes fail closed (`P1.7`).
    pub fn enter_draining(&self) {
        let _ = self.state.compare_exchange(
            WRITER_OPEN,
            WRITER_DRAINING,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }

    /// Permanently closes outbound admission AND persists the close signal via `watch` so even
    /// an idle writer wakes reliably and revokes all queued unsent frames (`P1.1`).
    pub fn close(&self) {
        self.state.store(WRITER_CLOSED, Ordering::SeqCst);
        let _ = self.close_tx.send(true);
    }

    pub fn is_draining(&self) -> bool {
        self.state.load(Ordering::SeqCst) != WRITER_OPEN
    }

    pub fn is_closed(&self) -> bool {
        self.state.load(Ordering::SeqCst) == WRITER_CLOSED
    }

    /// Returns currently reserved queued outbound bytes (for testing & telemetry, `P1.4`).
    pub fn queued_bytes(&self) -> usize {
        self.queued_bytes.load(Ordering::SeqCst)
    }

    fn reserve_bytes(&self, len: usize) -> DriverResult<ByteReservation> {
        let mut cur = self.queued_bytes.load(Ordering::SeqCst);
        loop {
            let next = cur.saturating_add(len);
            if next > MAX_OUTBOUND_QUEUE_BYTES {
                return Err(DriverError::ControlBackpressure(format!(
                    "outbound stdio queue exceeded byte budget ({MAX_OUTBOUND_QUEUE_BYTES} bytes)"
                )));
            }
            match self
                .queued_bytes
                .compare_exchange(cur, next, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => {
                    return Ok(ByteReservation {
                        counter: Arc::clone(&self.queued_bytes),
                        len,
                    });
                }
                Err(actual) => cur = actual,
            }
        }
    }

    /// Serializes `value` as compact NDJSON, enqueues it, and **awaits real OS pipe flush** (`P0.4`, `P1.1`).
    pub async fn send_json<T: Serialize + ?Sized>(&self, value: &T) -> DriverResult<()> {
        self.send_json_inner(value, false, None, None).await
    }

    /// Serializes `value` and authorizes it AT THE WRITER BOUNDARY immediately before `write_all` (`P0.4`).
    pub async fn send_json_authorized<T, F>(&self, value: &T, authorize: F) -> DriverResult<()>
    where
        T: Serialize + ?Sized,
        F: FnOnce() -> DriverResult<()> + Send + 'static,
    {
        self.send_json_inner(value, false, None, Some(Box::new(authorize)))
            .await
    }

    /// Serializes `value`, authorizes it at the writer boundary, and exposes the atomic
    /// `FRAME_QUEUED` / `FRAME_CANCELLED` / `FRAME_WRITING` state handle so caller drop guards
    /// NEVER reopen an approval claim once `write_all` has actually started (`P0.4`).
    pub async fn send_json_authorized_tracked<T, F>(
        &self,
        value: &T,
        write_state: Arc<AtomicU8>,
        authorize: F,
    ) -> DriverResult<()>
    where
        T: Serialize + ?Sized,
        F: FnOnce() -> DriverResult<()> + Send + 'static,
    {
        self.send_json_inner(value, false, Some(write_state), Some(Box::new(authorize)))
            .await
    }

    /// Enqueues and awaits flush even while draining (for teardown RPCs like `thread/unsubscribe`).
    pub async fn send_json_even_if_draining<T: Serialize + ?Sized>(
        &self,
        value: &T,
    ) -> DriverResult<()> {
        self.send_json_inner(value, true, None, None).await
    }

    /// Enqueues an already-serialized compact NDJSON line (without trailing newline), authorizes
    /// it at the writer boundary if an authorizer is supplied, and awaits OS pipe flush.
    pub(crate) async fn send_raw_line_authorized(
        &self,
        line: String,
        allow_while_draining: bool,
        write_state: Option<Arc<AtomicU8>>,
        authorize: Option<WriteAuthorizer>,
    ) -> DriverResult<()> {
        let mut bytes = line.into_bytes();
        bytes.push(b'\n');
        self.send_bytes_inner(bytes, allow_while_draining, write_state, authorize)
            .await
    }

    async fn send_json_inner<T: Serialize + ?Sized>(
        &self,
        value: &T,
        allow_while_draining: bool,
        write_state: Option<Arc<AtomicU8>>,
        authorize: Option<WriteAuthorizer>,
    ) -> DriverResult<()> {
        let mut bytes = serde_json::to_vec(value).map_err(|err| {
            DriverError::Protocol(format!("failed to serialize outbound json frame: {err}"))
        })?;
        bytes.push(b'\n');
        self.send_bytes_inner(bytes, allow_while_draining, write_state, authorize)
            .await
    }

    async fn send_bytes_inner(
        &self,
        bytes: Vec<u8>,
        allow_while_draining: bool,
        write_state: Option<Arc<AtomicU8>>,
        authorize: Option<WriteAuthorizer>,
    ) -> DriverResult<()> {
        let st = self.state.load(Ordering::SeqCst);
        if st == WRITER_CLOSED || (!allow_while_draining && st == WRITER_DRAINING) {
            return Err(DriverError::Closed);
        }
        let reservation = self.reserve_bytes(bytes.len())?;

        // P0.4: Always bind an RAII caller-cancellation guard to the atomic write_state handle so
        // dropping/timing out revokes the frame ONLY if it has not yet entered `FRAME_WRITING`!
        let state_handle = write_state.unwrap_or_else(|| Arc::new(AtomicU8::new(FRAME_QUEUED)));
        struct FrameCancelGuard {
            state: Arc<AtomicU8>,
            armed: bool,
        }
        impl Drop for FrameCancelGuard {
            fn drop(&mut self) {
                if self.armed {
                    let _ = cancel_frame_if_not_writing(&self.state);
                }
            }
        }
        let mut cancel_guard = FrameCancelGuard {
            state: Arc::clone(&state_handle),
            armed: true,
        };

        let (ack_tx, ack_rx) = oneshot::channel();
        let frame = OutboundFrame {
            bytes,
            _reservation: reservation,
            write_state: Some(state_handle),
            authorize,
            flush_ack: Some(ack_tx),
        };
        tokio::time::timeout(OUTBOUND_WRITE_TIMEOUT, self.tx.send(frame))
            .await
            .map_err(|_| DriverError::Timeout("outbound stdio queue send timed out".into()))?
            .map_err(|_| DriverError::Closed)?;
        let ack_res = tokio::time::timeout(OUTBOUND_WRITE_TIMEOUT, ack_rx)
            .await
            .map_err(|_| {
                DriverError::Timeout("outbound stdio flush acknowledgement timed out".into())
            })?
            .map_err(|_| DriverError::Closed)?;
        cancel_guard.armed = false;
        ack_res
    }

    /// Non-blocking enqueue suitable for inline reader-generated replies (e.g. ACP auto-permission).
    pub fn try_send_json<T: Serialize + ?Sized>(&self, value: &T) -> DriverResult<()> {
        self.try_send_json_with_auth(value, None)
    }

    /// Non-blocking enqueue with a writer-boundary authorization predicate (`P0.4`, `P0.6`).
    pub fn try_send_json_with_auth<T: Serialize + ?Sized>(
        &self,
        value: &T,
        authorize: Option<WriteAuthorizer>,
    ) -> DriverResult<()> {
        if self.state.load(Ordering::SeqCst) != WRITER_OPEN {
            return Err(DriverError::Closed);
        }
        let mut bytes = serde_json::to_vec(value).map_err(|err| {
            DriverError::Protocol(format!("failed to serialize outbound json frame: {err}"))
        })?;
        bytes.push(b'\n');
        let reservation = self.reserve_bytes(bytes.len())?;

        let frame = OutboundFrame {
            bytes,
            _reservation: reservation,
            write_state: None,
            authorize,
            flush_ack: None,
        };
        self.tx.try_send(frame).map_err(|err| match err {
            mpsc::error::TrySendError::Full(_) => DriverError::ControlBackpressure(
                "outbound stdio writer queue saturated".to_string(),
            ),
            mpsc::error::TrySendError::Closed(_) => DriverError::Closed,
        })
    }
}

struct RpcCallGuard<K>
where
    K: Eq + Hash + Clone + Send + 'static,
{
    pending: PendingRpcTable<K>,
    id: Option<K>,
    write_state: Arc<AtomicU8>,
}

impl<K> RpcCallGuard<K>
where
    K: Eq + Hash + Clone + Send + 'static,
{
    fn disarm(&mut self) {
        self.id = None;
    }
}

impl<K> Drop for RpcCallGuard<K>
where
    K: Eq + Hash + Clone + Send + 'static,
{
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            let _ = cancel_frame_if_not_writing(&self.write_state);
            self.pending.remove_best_effort(id);
        }
    }
}

/// Sends a correlated RPC over `writer`, awaits pipe flush AND response inside `pending` under a
/// SINGLE total timeout (`P1.1`). If timed out or dropped mid-await, the RAII guard immediately
/// cancels any still-queued write AND removes the pending entry.
pub async fn call_rpc_with_timeout<K, P>(
    writer: &NdjsonWriterHandle,
    pending: &PendingRpcTable<K>,
    id: K,
    frame: &P,
    timeout: Duration,
    allow_while_draining: bool,
    method_label: &str,
) -> DriverResult<Value>
where
    K: Eq + Hash + Clone + Send + 'static,
    P: Serialize + ?Sized,
{
    let rx = pending.insert(id.clone()).await?;
    let write_state = Arc::new(AtomicU8::new(FRAME_QUEUED));
    let mut guard = RpcCallGuard {
        pending: pending.clone(),
        id: Some(id.clone()),
        write_state: Arc::clone(&write_state),
    };

    let fut = async {
        writer
            .send_json_inner(frame, allow_while_draining, Some(write_state), None)
            .await?;
        rx.await.map_err(|_| DriverError::Closed)?
    };

    match tokio::time::timeout(timeout, fut).await {
        Ok(Ok(val)) => {
            guard.disarm();
            Ok(val)
        }
        Ok(Err(err)) => {
            drop(guard);
            Err(err)
        }
        Err(_) => {
            drop(guard);
            Err(DriverError::Timeout(format!(
                "RPC `{method_label}` timed out after {}s",
                timeout.as_secs()
            )))
        }
    }
}

/// RAII task guard that aborts its `JoinHandle` on drop so cancelling bootstrap, teardown awaits,
/// or dropping a live session never detaches background I/O or publisher tasks (R7/R8 P2).
pub struct AbortOnDrop<T = ()>(Option<JoinHandle<T>>);

impl<T> AbortOnDrop<T> {
    pub fn new(handle: JoinHandle<T>) -> Self {
        Self(Some(handle))
    }

    pub fn abort(&self) {
        if let Some(h) = &self.0 {
            h.abort();
        }
    }

    pub fn take(&mut self) -> Option<JoinHandle<T>> {
        self.0.take()
    }

    /// Aborts the task and awaits completion under a bounded timeout while keeping `Drop` armed
    /// if the caller itself is cancelled mid-await.
    pub async fn abort_and_join_bounded(&mut self, timeout: Duration) {
        if let Some(h) = self.0.as_mut() {
            h.abort();
            let _ = tokio::time::timeout(timeout, h).await;
        }
        self.0 = None;
    }

    /// Awaits natural exit up to `grace`, then aborts and awaits up to `abort_wait` while keeping
    /// `Drop` armed across every await point.
    pub async fn join_or_abort_bounded(&mut self, grace: Duration, abort_wait: Duration) {
        if let Some(h) = self.0.as_mut() {
            if tokio::time::timeout(grace, &mut *h).await.is_err() {
                h.abort();
                let _ = tokio::time::timeout(abort_wait, h).await;
            }
        }
        self.0 = None;
    }
}

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        self.abort();
    }
}

/// Shared bootstrap-abort / teardown helper across all native stdio adapters (`P1.1`, `P2.1`, R8 P2).
/// Immediately wraps all task handles in `AbortOnDrop` BEFORE the first `.await` so cancellation
/// at any await point aborts every remaining task instead of detaching it.
pub async fn teardown_supervised_transport<K>(
    writer: &NdjsonWriterHandle,
    pending: &PendingRpcTable<K>,
    reason: &str,
    reader_task: Option<JoinHandle<()>>,
    writer_task: Option<JoinHandle<()>>,
    child: Option<&mut crate::process::SupervisedChild>,
    tree_guard: Option<&crate::process::ProcessTreeGuard>,
    stderr_task: Option<JoinHandle<bool>>,
    fence: Option<SessionFence>,
) -> Option<crate::protocol::ProcessTreeTerminationProof>
where
    K: Eq + Hash + Clone + Send + 'static,
{
    let mut reader_guard = reader_task.map(AbortOnDrop::new);
    let mut writer_guard = writer_task.map(AbortOnDrop::new);
    let mut stderr_guard = stderr_task.map(AbortOnDrop::new);

    writer.close();
    pending.fail_all(reason).await;
    if let Some(ref mut t) = reader_guard {
        t.abort_and_join_bounded(Duration::from_millis(500)).await;
    }
    if let Some(ref mut t) = writer_guard {
        t.join_or_abort_bounded(Duration::from_millis(500), Duration::from_millis(100))
            .await;
    }
    let proof = match (child, tree_guard) {
        (Some(c), Some(guard)) => Some(guard.terminate_and_verify(c, fence).await),
        _ => None,
    };
    if let Some(ref mut t) = stderr_guard {
        t.abort_and_join_bounded(Duration::from_millis(250)).await;
    }
    proof
}

/// Bounded non-deadlocking event emitter used by stdout demux loops (`P1.1`).
/// - Control events use a bounded `CONTROL_SEND_TIMEOUT` so a wedged consumer triggers an
///   explicit backpressure fault instead of freezing RPC response correlation forever.
/// - Delta events use `try_send` (best-effort coalesced/droppable per §5.2).
pub async fn emit_fenced_event(
    control_tx: &mpsc::Sender<FencedDriverEvent>,
    delta_tx: &crate::trait_def::DriverDeltaSender,
    is_control: bool,
    event: FencedDriverEvent,
) -> DriverResult<()> {
    if matches!(event.event, DriverEvent::AssistantSnapshot { .. }) {
        delta_tx.send(event);
        return Ok(());
    }
    if is_control {
        match tokio::time::timeout(CONTROL_SEND_TIMEOUT, control_tx.send(event)).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(DriverError::Closed),
            Err(_) => Err(DriverError::ControlBackpressure(
                "control event channel backpressure timeout".to_string(),
            )),
        }
    } else {
        delta_tx.send(event);
        Ok(())
    }
}

/// Helper to emit a final `TransportFaulted` control notification with a short bounded grace
/// window before giving up so fault delivery is never lost on a momentarily full queue (`P1.1`).
pub async fn emit_fault_bounded(
    control_tx: &mpsc::Sender<FencedDriverEvent>,
    fence: SessionFence,
    reason: String,
    recoverable: bool,
) {
    let ev = FencedDriverEvent {
        fence,
        thread_scope: ThreadScope::Lead,
        origin: EventOrigin::LiveTurn,
        emitted_at: Utc::now(),
        event: DriverEvent::TransportFaulted {
            reason,
            recoverable,
        },
    };
    if control_tx.try_send(ev.clone()).is_err() {
        let _ = tokio::time::timeout(Duration::from_millis(500), control_tx.send(ev)).await;
    }
}

/// Synchronous best-effort fault emitter retained for non-async fault paths.
pub fn try_emit_fault(
    control_tx: &mpsc::Sender<FencedDriverEvent>,
    fence: SessionFence,
    reason: String,
    recoverable: bool,
) {
    let _ = control_tx.try_send(FencedDriverEvent {
        fence,
        thread_scope: ThreadScope::Lead,
        origin: EventOrigin::LiveTurn,
        emitted_at: Utc::now(),
        event: DriverEvent::TransportFaulted {
            reason,
            recoverable,
        },
    });
}

/// Generic NDJSON reader pump driving a per-driver line callback over ANY `AsyncRead`, with an
/// explicit `watch::Receiver<bool>` cancellation signal so an idle open stdout pipe can be
/// stopped immediately on publisher fault or overflow without waiting for EOF (R8 P1 #2).
pub fn spawn_ndjson_reader_cancellable<R, F, Fut, C, CFut>(
    stdout: R,
    cancel_rx: tokio::sync::watch::Receiver<bool>,
    on_line: F,
    on_close: C,
) -> JoinHandle<()>
where
    R: AsyncRead + Unpin + Send + 'static,
    F: FnMut(String) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = DriverResult<()>> + Send,
    C: FnOnce(Option<DriverError>) -> CFut + Send + 'static,
    CFut: std::future::Future<Output = ()> + Send,
{
    spawn_ndjson_pump(stdout, cancel_rx, on_line, on_close, MAX_NDJSON_LINE_BYTES)
}

pub(crate) fn spawn_ndjson_reader_bounded<R, F, Fut, C, CFut>(
    stdout: R,
    on_line: F,
    on_close: C,
    limit: usize,
) -> JoinHandle<()>
where
    R: AsyncRead + Unpin + Send + 'static,
    F: FnMut(String) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = DriverResult<()>> + Send,
    C: FnOnce(Option<DriverError>) -> CFut + Send + 'static,
    CFut: std::future::Future<Output = ()> + Send,
{
    let (_, cancel_rx) = tokio::sync::watch::channel(false);
    spawn_ndjson_pump(stdout, cancel_rx, on_line, on_close, limit)
}

fn spawn_ndjson_pump<R, F, Fut, C, CFut>(
    stdout: R,
    mut cancel_rx: tokio::sync::watch::Receiver<bool>,
    mut on_line: F,
    on_close: C,
    limit: usize,
) -> JoinHandle<()>
where
    R: AsyncRead + Unpin + Send + 'static,
    F: FnMut(String) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = DriverResult<()>> + Send,
    C: FnOnce(Option<DriverError>) -> CFut + Send + 'static,
    CFut: std::future::Future<Output = ()> + Send,
{
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::with_capacity(8192);
        let close_err = loop {
            if *cancel_rx.borrow() {
                break Some(DriverError::Closed);
            }
            let read_res = tokio::select! {
                biased;
                changed = cancel_rx.changed() => {
                    match changed {
                        Ok(()) if *cancel_rx.borrow() => break Some(DriverError::Closed),
                        Ok(()) => continue,
                        Err(_) => {
                            // Sender dropped: continue reading until EOF.
                            read_ndjson_line(&mut reader, &mut buf, limit).await
                        }
                    }
                }
                res = read_ndjson_line(&mut reader, &mut buf, limit) => res,
            };
            match read_res {
                Ok(NdjsonRead::Line(line)) => {
                    if let Err(err) = on_line(line).await {
                        break Some(err);
                    }
                }
                Ok(NdjsonRead::Eof) => break None,
                Err(err) => break Some(err),
            }
        };
        on_close(close_err).await;
    })
}

/// Generic NDJSON reader pump driving a per-driver line callback over ANY `AsyncRead`.
/// Guarantees that EOF, oversize framing errors, or backpressure faults invoke `on_close` once.
pub fn spawn_ndjson_reader<R, F, Fut, C, CFut>(stdout: R, on_line: F, on_close: C) -> JoinHandle<()>
where
    R: AsyncRead + Unpin + Send + 'static,
    F: FnMut(String) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = DriverResult<()>> + Send,
    C: FnOnce(Option<DriverError>) -> CFut + Send + 'static,
    CFut: std::future::Future<Output = ()> + Send,
{
    let (_tx, rx) = tokio::sync::watch::channel(false);
    spawn_ndjson_reader_cancellable(stdout, rx, on_line, on_close)
}

/// Conservative owned-heap byte estimator for a normalized `FencedDriverEvent` used to enforce
/// retained-byte caps in provisional ACK staging buffers even when a small wire frame fans out
/// into large normalized payloads or duplicates IDs across multiple owned strings (R10 P2 #1).
pub fn estimate_fenced_event_bytes(ev: &FencedDriverEvent) -> usize {
    let scope_bytes = match &ev.thread_scope {
        acr_core::runtime::ThreadScope::Lead => 0,
        acr_core::runtime::ThreadScope::Child {
            child_id,
            native_thread_id,
        } => child_id
            .capacity()
            .saturating_add(native_thread_id.as_ref().map_or(0, String::capacity)),
    };
    let base = 128usize
        .saturating_add(ev.fence.connection_id.capacity())
        .saturating_add(ev.fence.seat_id.capacity())
        .saturating_add(
            ev.fence
                .harness_session_id
                .as_ref()
                .map_or(0, String::capacity),
        )
        .saturating_add(scope_bytes);
    let body = match &ev.event {
        DriverEvent::SessionBound {
            harness_session_id,
            cli_version,
            canonical_cwd,
            ..
        } => harness_session_id
            .len()
            .saturating_add(cli_version.len())
            .saturating_add(canonical_cwd.len()),
        DriverEvent::CommandCatalogDiscovered { entries } => entries
            .capacity()
            .saturating_mul(std::mem::size_of::<acr_core::commands::CommandEntry>())
            .saturating_add(
                entries
                    .iter()
                    .map(|e| {
                        let schema_bytes = match &e.arg_schema {
                            acr_core::commands::CommandArgSchema::None => 0,
                            acr_core::commands::CommandArgSchema::Freeform { hint } => hint.len(),
                            acr_core::commands::CommandArgSchema::Structured { json_schema } => {
                                serde_json::to_string(json_schema).map_or(256, |s| s.len())
                            }
                        };
                        96usize
                            .saturating_add(e.command_id.len())
                            .saturating_add(e.display_name.len())
                            .saturating_add(e.native_spelling.len())
                            .saturating_add(e.description.as_ref().map_or(0, String::len))
                            .saturating_add(e.arg_hint.as_ref().map_or(0, String::len))
                            .saturating_add(schema_bytes)
                    })
                    .fold(0usize, usize::saturating_add),
            ),
        DriverEvent::TurnAcknowledged {
            client_request_id,
            turn_id,
            ..
        } => turn_id
            .len()
            .saturating_add(client_request_id.as_ref().map_or(0, String::len)),
        DriverEvent::TurnStarted { turn_id } => turn_id.len(),
        DriverEvent::InterruptSettled {
            correlation_id,
            turn_id,
            ..
        } => correlation_id
            .len()
            .saturating_add(turn_id.as_ref().map_or(0, String::len)),
        DriverEvent::AssistantDelta {
            turn_id,
            child_id,
            item_id,
            text_delta,
        } => turn_id
            .len()
            .saturating_add(child_id.as_ref().map_or(0, String::len))
            .saturating_add(item_id.as_ref().map_or(0, String::len))
            .saturating_add(text_delta.len()),
        DriverEvent::Thinking {
            turn_id,
            child_id,
            item_id,
            text,
            ..
        } => turn_id
            .len()
            .saturating_add(child_id.as_ref().map_or(0, String::len))
            .saturating_add(item_id.as_ref().map_or(0, String::len))
            .saturating_add(text.len()),
        DriverEvent::TurnActivity { turn_id, .. } => turn_id.len().saturating_add(32),
        DriverEvent::TaskSummary { turn_id, text } => turn_id
            .len()
            .saturating_add(text.as_ref().map_or(0, String::len)),
        DriverEvent::ChildPrompt {
            turn_id,
            child_id,
            item_id,
            text,
        } => turn_id
            .len()
            .saturating_add(child_id.len())
            .saturating_add(item_id.as_ref().map_or(0, String::len))
            .saturating_add(text.len()),
        DriverEvent::AssistantSnapshot {
            turn_id,
            item_id,
            text,
            ..
        } => turn_id
            .len()
            .saturating_add(item_id.as_ref().map_or(0, String::len))
            .saturating_add(text.len()),
        DriverEvent::ToolStarted {
            turn_id,
            child_id,
            tool_call_id,
            tool_name,
            input,
            category,
            parsed_command,
        } => turn_id
            .len()
            .saturating_add(child_id.as_ref().map_or(0, String::len))
            .saturating_add(tool_call_id.len())
            .saturating_add(tool_name.len())
            .saturating_add(category.as_ref().map_or(0, String::len))
            .saturating_add(serde_json::to_string(input).map_or(256, |s| s.len()))
            .saturating_add(
                parsed_command
                    .as_ref()
                    .map_or(0, |cmd| serde_json::to_string(cmd).map_or(128, |s| s.len())),
            ),
        DriverEvent::ToolCompleted {
            turn_id,
            child_id,
            tool_call_id,
            output_summary,
            parsed_output,
            ..
        } => turn_id
            .len()
            .saturating_add(child_id.as_ref().map_or(0, String::len))
            .saturating_add(tool_call_id.len())
            .saturating_add(output_summary.as_ref().map_or(0, String::len))
            .saturating_add(
                parsed_output
                    .as_ref()
                    .map_or(0, |out| serde_json::to_string(out).map_or(128, |s| s.len())),
            ),
        DriverEvent::FileEdited {
            turn_id,
            path,
            before,
            after,
            patch,
            old_path,
            ..
        } => {
            turn_id.len()
                + path.len()
                + old_path.as_ref().map_or(0, String::len)
                + before.as_ref().map_or(0, String::len)
                + after.as_ref().map_or(0, String::len)
                + patch.as_ref().map_or(0, String::len)
        }
        DriverEvent::CheckpointRecorded { turn_id } => turn_id.len(),
        DriverEvent::PlanUpdated { turn_id, text } => turn_id.len() + text.len(),
        DriverEvent::TaskListUpdated {
            turn_id,
            source_label,
            items,
        } => {
            turn_id.len()
                + source_label.len()
                + items
                    .iter()
                    .map(|item| item.content.len() + 16)
                    .sum::<usize>()
        }
        DriverEvent::BackgroundTaskStarted {
            task_id,
            title,
            detail,
            schedule,
            ..
        } => task_id
            .len()
            .saturating_add(title.len())
            .saturating_add(detail.as_ref().map_or(0, String::len))
            .saturating_add(schedule.as_ref().map_or(0, String::len))
            .saturating_add(32),
        DriverEvent::BackgroundTaskUpdated {
            task_id,
            title,
            detail,
            ..
        } => task_id
            .len()
            .saturating_add(title.as_ref().map_or(0, String::len))
            .saturating_add(detail.as_ref().map_or(0, String::len))
            .saturating_add(24),
        DriverEvent::BackgroundTaskEnded {
            task_id, detail, ..
        } => task_id
            .len()
            .saturating_add(detail.as_ref().map_or(0, String::len))
            .saturating_add(16),
        DriverEvent::DiffUpdated {
            turn_id,
            unified_diff,
        } => turn_id.len().saturating_add(unified_diff.len()),
        DriverEvent::ApprovalRequested { payload } => {
            let req_id_bytes = match &payload.native_request_id {
                acr_core::ids::NativeRequestId::Int { .. } => 16,
                acr_core::ids::NativeRequestId::Str { value } => value.len().saturating_add(24),
            };
            let choices_bytes = payload
                .offered_choices
                .capacity()
                .saturating_mul(std::mem::size_of::<acr_core::runtime::OfferedApprovalChoice>())
                .saturating_add(
                    payload
                        .offered_choices
                        .iter()
                        .map(|c| {
                            48usize
                                .saturating_add(c.choice_id.len())
                                .saturating_add(c.label.len())
                        })
                        .fold(0usize, usize::saturating_add),
                );
            req_id_bytes
                .saturating_add(payload.title.len())
                .saturating_add(payload.canonical_payload.len())
                .saturating_add(payload.cwd.as_ref().map_or(0, String::len))
                .saturating_add(payload.turn_id.as_ref().map_or(0, String::len))
                .saturating_add(payload.thread_id.as_ref().map_or(0, String::len))
                .saturating_add(payload.child_id.as_ref().map_or(0, String::len))
                .saturating_add(payload.item_id.as_ref().map_or(0, String::len))
                .saturating_add(choices_bytes)
        }
        DriverEvent::ApprovalResolvedExternally { native_request_id } => match native_request_id {
            acr_core::ids::NativeRequestId::Int { .. } => 64,
            acr_core::ids::NativeRequestId::Str { value } => value.len().saturating_add(64),
        },
        DriverEvent::UserInputRequested { payload } => {
            let req_id_bytes = match &payload.native_request_id {
                acr_core::ids::NativeRequestId::Int { .. } => 16,
                acr_core::ids::NativeRequestId::Str { value } => value.len().saturating_add(24),
            };
            let questions_bytes = payload
                .questions
                .capacity()
                .saturating_mul(std::mem::size_of::<acr_core::runtime::InteractiveQuestion>())
                .saturating_add(
                    payload
                        .questions
                        .iter()
                        .map(|q| {
                            64usize
                                .saturating_add(q.question_id.len())
                                .saturating_add(q.prompt.len())
                                .saturating_add(
                                    q.options.capacity().saturating_mul(std::mem::size_of::<
                                        acr_core::runtime::InteractiveQuestionOption,
                                    >(
                                    )),
                                )
                                .saturating_add(
                                    q.options
                                        .iter()
                                        .map(|o| {
                                            48usize
                                                .saturating_add(o.id.len())
                                                .saturating_add(o.label.len())
                                                .saturating_add(
                                                    o.description.as_ref().map_or(0, String::len),
                                                )
                                        })
                                        .fold(0usize, usize::saturating_add),
                                )
                        })
                        .fold(0usize, usize::saturating_add),
                );
            req_id_bytes
                .saturating_add(payload.title.len())
                .saturating_add(payload.turn_id.as_ref().map_or(0, String::len))
                .saturating_add(payload.thread_id.as_ref().map_or(0, String::len))
                .saturating_add(payload.child_id.as_ref().map_or(0, String::len))
                .saturating_add(questions_bytes)
        }
        DriverEvent::Subagent { event } => serde_json::to_string(event).map_or(256, |s| s.len()),
        DriverEvent::TurnModelReported {
            turn_id,
            actual_model,
        } => turn_id.len().saturating_add(actual_model.len()),
        DriverEvent::UsageReported { sample } => sample
            .id
            .len()
            .saturating_add(sample.seat_id.len())
            .saturating_add(sample.model_slug.len())
            .saturating_add(sample.actual_model.as_ref().map_or(0, String::len))
            .saturating_add(sample.harness_turn_id.len())
            .saturating_add(sample.child_id.as_ref().map_or(0, String::len))
            .saturating_add(64),
        DriverEvent::ContextMetricsUpdated { metrics } => metrics
            .seat_id
            .len()
            .saturating_add(metrics.harness_session_id.len())
            .saturating_add(64),
        DriverEvent::AccountQuotaUpdated { quota } => quota
            .provider
            .len()
            .saturating_add(quota.account_id.len())
            .saturating_add(quota.limit_bucket.len())
            .saturating_add(64),
        DriverEvent::AuthStateChanged {
            provider,
            account_id,
            ..
        } => provider
            .len()
            .saturating_add(account_id.len())
            .saturating_add(64),
        DriverEvent::TurnTerminal { turn_id, outcome } => {
            let extra = match outcome {
                crate::protocol::TurnOutcome::Failed { error_message } => error_message.len(),
                _ => 0,
            };
            turn_id.len().saturating_add(extra)
        }
        DriverEvent::ReconciliationResult {
            correlation_id,
            outcome,
            ..
        } => correlation_id
            .as_ref()
            .map_or(0, String::len)
            .saturating_add(serde_json::to_string(outcome).map_or(128, |s| s.len()))
            .saturating_add(64),
        DriverEvent::CliReviewDecided { review } => review
            .review_id
            .len()
            .saturating_add(review.turn_id.len())
            .saturating_add(review.title.len()),
        DriverEvent::TransportFaulted { reason, .. } => reason.len(),
    };
    base.saturating_add(body)
}

/// Maximum queued live batches in `BoundedEventPublisher` (shared by Claude & ACP adapters, R9 P1 #4).
pub const MAX_EVENT_PUBLISHER_BATCHES: usize = 16_384;

pub enum EventPublisherMsg {
    StartupFlush(Vec<(bool, FencedDriverEvent)>),
    LiveBatch {
        events: Vec<(bool, FencedDriverEvent)>,
        approx_bytes: usize,
    },
    TransportFault {
        fence: SessionFence,
        reason: String,
    },
    OrderedEvents {
        events: Vec<(bool, FencedDriverEvent)>,
        done: oneshot::Sender<bool>,
    },
}

pub enum TryPushBatchErr {
    AlreadyFaulted,
    Overflow {
        reason: String,
        startup_active: bool,
    },
}

struct BoundedEventPubInner {
    queue: std::collections::VecDeque<EventPublisherMsg>,
    live_batches: usize,
    live_bytes: usize,
    startup_in_flight: bool,
    faulted: bool,
}

/// Shared non-blocking bounded event publisher queue preserving `StartupFlush` across live
/// overflow and decoupling `reader_task` RPC demux from `control_tx` backpressure (R9 P1 #4).
#[derive(Clone)]
pub struct BoundedEventPublisher {
    inner: Arc<std::sync::Mutex<BoundedEventPubInner>>,
    notify: Arc<tokio::sync::Notify>,
}

impl Default for BoundedEventPublisher {
    fn default() -> Self {
        Self::new()
    }
}

impl BoundedEventPublisher {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(std::sync::Mutex::new(BoundedEventPubInner {
                queue: std::collections::VecDeque::new(),
                live_batches: 0,
                live_bytes: 0,
                startup_in_flight: false,
                faulted: false,
            })),
            notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    pub fn push_startup(&self, events: Vec<(bool, FencedDriverEvent)>) {
        if events.is_empty() {
            return;
        }
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.faulted {
            return;
        }
        g.startup_in_flight = true;
        g.queue.push_back(EventPublisherMsg::StartupFlush(events));
        self.notify.notify_one();
    }

    pub fn finish_startup(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.startup_in_flight = false;
    }

    pub fn is_startup_active(&self) -> bool {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.startup_in_flight
            || g.queue
                .iter()
                .any(|m| matches!(m, EventPublisherMsg::StartupFlush(_)))
    }

    pub fn try_push_live(
        &self,
        events: Vec<(bool, FencedDriverEvent)>,
        approx_bytes: usize,
        fence_on_overflow: &SessionFence,
    ) -> Result<(), TryPushBatchErr> {
        if events.is_empty() {
            return Ok(());
        }
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.faulted {
            return Err(TryPushBatchErr::AlreadyFaulted);
        }
        if g.live_batches >= MAX_EVENT_PUBLISHER_BATCHES
            || g.live_bytes.saturating_add(approx_bytes) > MAX_LIVE_PUBLISHER_BYTES
        {
            let reason = format!(
                "driver event publisher queue exceeded budget ({MAX_EVENT_PUBLISHER_BATCHES} batches / {MAX_LIVE_PUBLISHER_BYTES} bytes)"
            );
            g.faulted = true;
            g.queue
                .retain(|m| matches!(m, EventPublisherMsg::StartupFlush(_)));
            let startup_active = g.startup_in_flight || !g.queue.is_empty();
            g.live_batches = 0;
            g.live_bytes = 0;
            g.queue.push_back(EventPublisherMsg::TransportFault {
                fence: fence_on_overflow.clone(),
                reason: reason.clone(),
            });
            self.notify.notify_one();
            return Err(TryPushBatchErr::Overflow {
                reason,
                startup_active,
            });
        }
        g.live_batches += 1;
        g.live_bytes = g.live_bytes.saturating_add(approx_bytes);
        g.queue.push_back(EventPublisherMsg::LiveBatch {
            events,
            approx_bytes,
        });
        self.notify.notify_one();
        Ok(())
    }

    /// Synchronously enqueues `events` behind all already-queued startup/live batches on the
    /// single FIFO publisher queue and returns a oneshot receiver that resolves to `true` once
    /// every event has been emitted by the publisher task (or `false`/closed if it faults/exits).
    /// Returns `None` immediately if the queue is already faulted.
    pub fn enqueue_ordered(
        &self,
        events: Vec<(bool, FencedDriverEvent)>,
    ) -> Option<oneshot::Receiver<bool>> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.faulted {
            return None;
        }
        let (tx, rx) = oneshot::channel();
        g.queue
            .push_back(EventPublisherMsg::OrderedEvents { events, done: tx });
        self.notify.notify_one();
        Some(rx)
    }

    /// Enqueues `events` behind all already-queued startup/live batches on the single FIFO
    /// publisher queue and awaits delivery completion. Returns `true` only when every event
    /// was emitted by the publisher task; returns `false` without hanging if the queue is
    /// already faulted or the publisher task faults/exits before finishing the batch.
    pub async fn publish_ordered(&self, events: Vec<(bool, FencedDriverEvent)>) -> bool {
        match self.enqueue_ordered(events) {
            Some(rx) => rx.await.unwrap_or(false),
            None => false,
        }
    }

    pub fn push_ordered_fault(&self, fence: SessionFence, reason: String) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.faulted {
            return;
        }
        g.faulted = true;
        g.queue
            .push_back(EventPublisherMsg::TransportFault { fence, reason });
        self.notify.notify_one();
    }

    pub fn mark_faulted(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.faulted = true;
        g.startup_in_flight = false;
        g.queue.clear();
        g.live_batches = 0;
        g.live_bytes = 0;
        self.notify.notify_one();
    }

    pub async fn recv(&self) -> Option<EventPublisherMsg> {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(msg) = g.queue.pop_front() {
                    if let EventPublisherMsg::LiveBatch { approx_bytes, .. } = &msg {
                        g.live_batches = g.live_batches.saturating_sub(1);
                        g.live_bytes = g.live_bytes.saturating_sub(*approx_bytes);
                    }
                    return Some(msg);
                }
                if g.faulted {
                    return None;
                }
            }
            notified.await;
        }
    }
}

/// RAII guard placed at the top of every `BoundedEventPublisher` consumer task so normal exits,
/// early returns, panics, and aborts always mark the publisher faulted and release any pending
/// `publish_ordered` waiters without hanging.
pub struct PublisherExitGuard(BoundedEventPublisher);

impl PublisherExitGuard {
    pub fn new(publisher: BoundedEventPublisher) -> Self {
        Self(publisher)
    }
}

impl Drop for PublisherExitGuard {
    fn drop(&mut self) {
        self.0.mark_faulted();
    }
}
