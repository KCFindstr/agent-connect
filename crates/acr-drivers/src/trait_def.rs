use acr_core::runtime::SessionFence;
use async_trait::async_trait;
use tokio::sync::{mpsc, watch};

use crate::manifest::{DriverManifest, SchemaCompatibility};
use crate::protocol::{
    DriverLaunchRequest, DriverRequest, DriverResult, FencedDriverEvent,
    ProcessTreeTerminationProof, SessionReleaseReceipt, VerifiedLaunchPlan,
};

/// Guaranteed control-plane channel (approvals, session bindings, turn ack/start/terminal)
/// separated from best-effort coalesced streaming deltas (P1-2), an out-of-band persistent
/// fault channel (`watch`) so a full control queue can never strand a consumer (R8 P1 #2),
/// and a startup completion watch (`startup_done`) so dispatch errors never cut off an
/// in-flight `StartupFlush` (R10 P1 #2).
pub struct DriverEventChannels {
    pub control: mpsc::Receiver<FencedDriverEvent>,
    pub deltas: mpsc::Receiver<FencedDriverEvent>,
    pub fault: watch::Receiver<Option<String>>,
    pub startup_done: watch::Receiver<bool>,
}

impl DriverEventChannels {
    pub fn without_fault(
        control: mpsc::Receiver<FencedDriverEvent>,
        deltas: mpsc::Receiver<FencedDriverEvent>,
    ) -> Self {
        let (_fault_tx, fault) = watch::channel(None);
        let (_startup_tx, startup_done) = watch::channel(true);
        Self {
            control,
            deltas,
            fault,
            startup_done,
        }
    }
}

/// Live handle to one running harness session bound to an immutable `SessionFence` (P0-2).
#[async_trait]
pub trait DriverSession: Send + Sync {
    /// Returns the immutable connection fence owned by this session.
    fn fence(&self) -> &SessionFence;

    /// Sends a request ONLY if `expected_fence` matches this session's immutable fence.
    async fn send_fenced(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
    ) -> DriverResult<()>;

    /// Gracefully releases structured ownership at a terminal boundary for `PtyOnly` handoff (P1-6).
    async fn release_for_pty(&self) -> DriverResult<SessionReleaseReceipt>;

    /// Terminates and OS-verifies death of the entire child process tree (Job Object / cgroup, P0-2).
    async fn kill_process_tree(&self) -> DriverResult<ProcessTreeTerminationProof>;
}

/// Core adapter trait implemented by every harness (`CodexDriver`, `ClaudeCodeDriver`,
/// `GenericAcpDriver`, `ByokApiDriver`, and M0 deterministic fake/chaos drivers).
#[async_trait]
pub trait AgentDriver: Send + Sync {
    /// Static versioned manifest describing executable candidates and capabilities.
    fn manifest(&self) -> &DriverManifest;

    /// Inspects the installed binary & schema version without starting a turn.
    async fn probe_compatibility(&self) -> DriverResult<SchemaCompatibility>;

    /// Validates compatibility, trust hash, resume tuple, and executable identity before launch (P1-4).
    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan>;

    /// Spawns and binds a new isolated harness session strictly from a `VerifiedLaunchPlan`.
    async fn spawn_session(
        &self,
        plan: VerifiedLaunchPlan,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)>;
}
