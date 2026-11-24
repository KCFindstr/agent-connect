use agc_core::runtime::SessionFence;
use async_trait::async_trait;
use tokio::sync::mpsc;

use crate::manifest::{DriverManifest, SchemaCompatibility};
use crate::protocol::{
    DriverLaunchRequest, DriverRequest, DriverResult, FencedDriverEvent,
    ProcessTreeTerminationProof, SessionReleaseReceipt, VerifiedLaunchPlan,
};

/// Guaranteed control-plane channel (approvals, session bindings, turn ack/start/terminal)
/// separated from best-effort coalesced streaming deltas (P1-2).
pub struct DriverEventChannels {
    pub control: mpsc::Receiver<FencedDriverEvent>,
    pub deltas: mpsc::Receiver<FencedDriverEvent>,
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
