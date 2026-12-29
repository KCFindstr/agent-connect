/**
 * Canonical identifier, epoch, and safe-integer aliases mirroring `crates/acr-core/src/ids.rs`.
 *
 * Integer width contract (P1-14):
 * All numeric counters (`DaemonEpoch`, `ConnGen`, `PolicyRevision`, `CatalogRevision`,
 * sequence numbers, versions, byte sizes, token totals) are bounded to
 * `[0, MAX_SAFE_JS_INT]` (`2^53 - 1 = 9_007_199_254_740_991`) across Rust, SQLite, and JS.
 */

export const MAX_SAFE_JS_INT = 9_007_199_254_740_991 as const;

export type ProjectId = string;
export type SeatId = string;
export type PresetId = string;
export type ObjectId = string;
export type OperationId = string;
export type ApprovalId = string;
export type ConnectionId = string;
export type RootCausalId = string;
export type DeliveryId = string;
export type TaskId = string;
export type ArtifactId = string;
export type GrantId = string;
export type DeviceId = string;
export type ClientRequestId = string;
export type PrincipalId = string;

/** ISO 8601 RFC 3339 UTC timestamp string. */
export type IsoTimestamp = string;

/** Monotonic daemon boot epoch persisted in SQLite `daemon_meta` (`0..=MAX_SAFE_JS_INT`). */
export type DaemonEpoch = number;

/** Monotonic transport connection generation per seat (`0..=MAX_SAFE_JS_INT`). */
export type ConnGen = number;

/** Monotonic project/daemon policy revision checked at tool/command call time. */
export type PolicyRevision = number;

/** Monotonic command catalog revision per seat session. */
export type CatalogRevision = number;

/** Losslessly tagged vendor native request ID (preserves Codex int vs string JSON-RPC IDs, P0-3). */
export type NativeRequestId =
  | { kind: "int"; value: number }
  | { kind: "str"; value: string };

/** Canonical typed rejection codes mirroring `acr_core::error::RejectionCode`. */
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
  | "CODEX_PROJECT_CONFIG_ACTIVE"
  | "APPROVAL_MODE_DOWNGRADED"
  | "WORKSPACE_UNREADABLE"
  | "WRITER_LEASE_HELD"
  | "OWN_WRITER_LEASE_HELD"
  | "WORKTREE_LIMIT"
  | "QUEUE_FULL"
  | "ATTACHMENT_TOO_LARGE"
  | "TOO_MANY_ATTACHMENTS"
  | "ATTACHMENT_UNREADABLE"
  | "ATTACHMENT_INCOMPLETE"
  | "ATTACHMENT_STORE_FULL"
  | "FILES_NOT_STEERABLE"
  | "COMMAND_NOT_STEERABLE"
  | "INVALID_STATE_TRANSITION"
  | "INVALID_INPUT"
  | "IDEMPOTENCY_CONFLICT"
  | "DUPLICATE_REPO_PATH"
  | "STALE_TRUST_HASH"
  | "REVIEW_LIMIT_EXCEEDED"
  | "BELOW_MINIMUM"
  | "INVALID_CLI_VERSION"
  | "HANDSHAKE_FAILED"
  | "HARNESS_SIGNED_OUT"
  | "UNSUPPORTED_MODEL"
  | "INDETERMINATE"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "SERVICE_UNAVAILABLE"
  | "NOT_FOUND"
  | "CONFLICT"
  | "REVISION_CONFLICT"
  | "INVALID_PERSONA"
  | "SEAT_NOT_FOUND"
  | "INSUFFICIENT_COINS"
  /** A purchase would cost more than the total the user confirmed; ask again. */
  | "PRICE_CHANGED";

/** Safe wire-serialized rejection payload shared across Tauri IPC and Companion HTTP (P2-2). */
export interface CoreRejection {
  code: RejectionCode;
  message: string;
}

export type TurnId = string;
