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

use agc_core::runtime::{SessionFence, ThreadScope};
use chrono::Utc;
use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::task::JoinHandle;

use crate::ndjson::{read_ndjson_line, NdjsonRead, MAX_NDJSON_LINE_BYTES};
use crate::protocol::{DriverError, DriverEvent, DriverResult, EventOrigin, FencedDriverEvent};

/// Maximum time the reader waits for a control-channel consumer before declaring backpressure fault.
pub const CONTROL_SEND_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum time a single outbound frame write + flush may take before faulting the writer (`P1.1`).
pub const OUTBOUND_WRITE_TIMEOUT: Duration = Duration::from_secs(15);

/// Maximum outbound queued frames in the dedicated writer channel.
const OUTBOUND_WRITE_QUEUE_CAP: usize = 256;

/// Aggregate byte budget across all queued outbound frames (`16 MiB`, `P1.4`).
pub const MAX_OUTBOUND_QUEUE_BYTES: usize = 16 * 1024 * 1024;

/// Per-session retained inbound byte budget across staged/orphan buffers (`4 MiB`, `P1.4`).
pub const MAX_RETAINED_INBOUND_BYTES: usize = 4 * 1024 * 1024;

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

    async fn send_json_inner<T: Serialize + ?Sized>(
        &self,
        value: &T,
        allow_while_draining: bool,
        write_state: Option<Arc<AtomicU8>>,
        authorize: Option<WriteAuthorizer>,
    ) -> DriverResult<()> {
        let st = self.state.load(Ordering::SeqCst);
        if st == WRITER_CLOSED || (!allow_while_draining && st == WRITER_DRAINING) {
            return Err(DriverError::Closed);
        }
        let mut bytes = serde_json::to_vec(value).map_err(|err| {
            DriverError::Protocol(format!("failed to serialize outbound json frame: {err}"))
        })?;
        bytes.push(b'\n');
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

/// Shared bootstrap-abort / teardown helper across all native stdio adapters (`P1.1`, `P2.1`).
/// Closes writer admission (revoking queued unsent frames), fails pending RPCs, aborts & joins
/// reader/writer/stderr tasks, and terminates + verifies the supervised child tree if present.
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
    writer.close();
    pending.fail_all(reason).await;
    if let Some(t) = reader_task {
        t.abort();
        let _ = tokio::time::timeout(Duration::from_millis(500), t).await;
    }
    if let Some(mut t) = writer_task {
        if tokio::time::timeout(Duration::from_millis(500), &mut t)
            .await
            .is_err()
        {
            // P2.1: Abort timed-out writer task before dropping its handle (never leave detached!).
            t.abort();
            let _ = tokio::time::timeout(Duration::from_millis(100), t).await;
        }
    }
    let proof = match (child, tree_guard) {
        (Some(c), Some(guard)) => Some(guard.terminate_and_verify(c, fence).await),
        _ => None,
    };
    if let Some(t) = stderr_task {
        t.abort();
        let _ = tokio::time::timeout(Duration::from_millis(250), t).await;
    }
    proof
}

/// Bounded non-deadlocking event emitter used by stdout demux loops (`P1.1`).
/// - Control events use a bounded `CONTROL_SEND_TIMEOUT` so a wedged consumer triggers an
///   explicit backpressure fault instead of freezing RPC response correlation forever.
/// - Delta events use `try_send` (best-effort coalesced/droppable per §5.2).
pub async fn emit_fenced_event(
    control_tx: &mpsc::Sender<FencedDriverEvent>,
    delta_tx: &mpsc::Sender<FencedDriverEvent>,
    is_control: bool,
    event: FencedDriverEvent,
) -> DriverResult<()> {
    if is_control {
        match tokio::time::timeout(CONTROL_SEND_TIMEOUT, control_tx.send(event)).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(DriverError::Closed),
            Err(_) => Err(DriverError::ControlBackpressure(
                "control event channel backpressure timeout".to_string(),
            )),
        }
    } else {
        let _ = delta_tx.try_send(event);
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

/// Generic NDJSON reader pump driving a per-driver line callback over ANY `AsyncRead`.
/// Guarantees that EOF, oversize framing errors, or backpressure faults invoke `on_close` once.
pub fn spawn_ndjson_reader<R, F, Fut, C, CFut>(
    stdout: R,
    mut on_line: F,
    on_close: C,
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
            match read_ndjson_line(&mut reader, &mut buf, MAX_NDJSON_LINE_BYTES).await {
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
