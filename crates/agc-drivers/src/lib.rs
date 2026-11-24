//! Harness driver abstractions for Agent Connect: Re:Code.
//!
//! Every CLI / API harness (`CodexDriver`, `ClaudeCodeDriver`, `GenericAcpDriver`,
//! `ByokApiDriver`, plus M0 deterministic fake drivers) implements `AgentDriver`
//! and emits normalized `DriverEvent` envelopes fenced by `(daemon_epoch, conn_gen)`.

pub mod manifest;
pub mod protocol;
pub mod registry;
pub mod trait_def;

pub use manifest::{DriverCapabilities, DriverManifest, SchemaCompatibility};
pub use protocol::{
    ApprovalRequestPayload, DriverError, DriverEvent, DriverLaunchConfig, DriverRequest,
    DriverResult, SubagentEvent, UserInputOption, UserInputRequestPayload,
};
pub use registry::DriverRegistry;
pub use trait_def::{AgentDriver, DriverEventStream, DriverSession};
