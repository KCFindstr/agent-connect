/**
 * Canonical identifier and epoch aliases mirroring `crates/agc-core/src/ids.rs`.
 */

export type ProjectId = string;
export type SeatId = string;
export type PresetId = string;
export type ObjectId = string;
export type OperationId = string;
export type ApprovalId = string;
export type RootCausalId = string;
export type DeliveryId = string;
export type TaskId = string;
export type ArtifactId = string;
export type GrantId = string;
export type DeviceId = string;
export type ClientRequestId = string;

/** ISO 8601 RFC 3339 UTC timestamp string. */
export type IsoTimestamp = string;

/** Monotonic daemon boot epoch persisted in SQLite `daemon_meta`. */
export type DaemonEpoch = number;

/** Monotonic transport connection generation per seat (fences stale approvals/events). */
export type ConnGen = number;

/** Monotonic project/daemon policy revision checked at tool/command call time. */
export type PolicyRevision = number;

/** Monotonic command catalog revision per seat session. */
export type CatalogRevision = number;

/** Canonical typed rejection codes mirroring `agc_core::error::RejectionCode`. */
export type RejectionCode =
  | "STALE_CATALOG"
  | "POLICY_DENIED"
  | "UNAVAILABLE_ON_REMOTE"
  | "STALE_CONN_GEN"
  | "STALE_EXPECTED_TURN"
  | "ALREADY_DECIDED"
  | "BUDGET_EXHAUSTED"
  | "CYCLE_DETECTED"
  | "NO_WHITEBOARD_IN_POD"
  | "WORK_FOCUSED_MODE"
  | "CROSS_PROJECT_DENIED"
  | "UNTRUSTED_WORKSPACE"
  | "WRITER_LEASE_HELD"
  | "INVALID_STATE_TRANSITION"
  | "NOT_FOUND"
  | "CONFLICT";
