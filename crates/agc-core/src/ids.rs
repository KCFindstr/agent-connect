//! Canonical identifier and epoch aliases shared across all crates.
//!
//! String IDs remain opaque canonical identifiers (UUIDv4 or stable slugs)
//! serialized identically in Rust IPC, HTTP/WS JSON, SQLite, and TypeScript.

pub type ProjectId = String;
pub type SeatId = String;
pub type PresetId = String;
pub type ObjectId = String;
pub type OperationId = String;
pub type ApprovalId = String;
pub type RootCausalId = String;
pub type DeliveryId = String;
pub type TaskId = String;
pub type ArtifactId = String;
pub type GrantId = String;
pub type DeviceId = String;
pub type ClientRequestId = String;

/// Monotonic daemon boot epoch persisted in SQLite `daemon_meta`.
pub type DaemonEpoch = u64;

/// Monotonic transport connection generation per seat (fences stale approvals/events).
pub type ConnGen = u64;

/// Monotonic project/daemon policy revision checked at tool/command call time.
pub type PolicyRevision = u64;

/// Monotonic command catalog revision per seat session.
pub type CatalogRevision = u64;
