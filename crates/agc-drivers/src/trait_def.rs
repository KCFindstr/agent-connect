use async_trait::async_trait;
use tokio::sync::mpsc;

use crate::manifest::{DriverManifest, SchemaCompatibility};
use crate::protocol::{DriverEvent, DriverLaunchConfig, DriverRequest, DriverResult};

/// Unbounded or bounded async receiver of normalized events from a live driver session.
pub type DriverEventStream = mpsc::Receiver<DriverEvent>;

/// Live handle to one running harness session bound to `(daemon_epoch, conn_gen)`.
#[async_trait]
pub trait DriverSession: Send + Sync {
    async fn send(&self, request: DriverRequest) -> DriverResult<()>;
    async fn kill_process_tree(&self) -> DriverResult<()>;
}

/// Core adapter trait implemented by every harness (`CodexDriver`, `ClaudeCodeDriver`,
/// `GenericAcpDriver`, `ByokApiDriver`, and M0 fake/chaos drivers).
#[async_trait]
pub trait AgentDriver: Send + Sync {
    /// Static versioned manifest describing executable candidates and capabilities.
    fn manifest(&self) -> &DriverManifest;

    /// Inspects the installed binary & schema version without starting a turn.
    async fn probe_compatibility(&self) -> DriverResult<SchemaCompatibility>;

    /// Spawns and binds a new isolated harness session over raw stdio pipes / REST.
    async fn spawn_session(
        &self,
        config: DriverLaunchConfig,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventStream)>;
}
