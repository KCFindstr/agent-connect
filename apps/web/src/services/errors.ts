import type { CoreRejection, RejectionCode } from "@agc/shared-types";

/**
 * Exhaustive by construction: adding a `RejectionCode` to `@agc/shared-types` without listing it here
 * (or listing a code that no longer exists) is a compile error.
 */
const REJECTION_CODE_TABLE: Readonly<Record<RejectionCode, true>> = {
  STALE_CATALOG: true,
  POLICY_DENIED: true,
  UNAVAILABLE_ON_REMOTE: true,
  STALE_CONN_GEN: true,
  STALE_EXPECTED_TURN: true,
  ALREADY_DECIDED: true,
  BUDGET_EXHAUSTED: true,
  CYCLE_DETECTED: true,
  NO_WHITEBOARD_IN_POD: true,
  WORK_FOCUSED_MODE: true,
  CROSS_PROJECT_DENIED: true,
  UNTRUSTED_WORKSPACE: true,
  WRITER_LEASE_HELD: true,
  INVALID_STATE_TRANSITION: true,
  INVALID_INPUT: true,
  IDEMPOTENCY_CONFLICT: true,
  UNAUTHORIZED: true,
  FORBIDDEN: true,
  SERVICE_UNAVAILABLE: true,
  NOT_FOUND: true,
  CONFLICT: true,
};

export function isRejectionCode(value: unknown): value is RejectionCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(REJECTION_CODE_TABLE, value);
}

/** Typed failure from any transport, carrying the daemon's canonical `RejectionCode`. */
export class DaemonClientError extends Error implements CoreRejection {
  readonly code: RejectionCode;

  constructor(code: RejectionCode, message: string) {
    super(message);
    this.name = "DaemonClientError";
    this.code = code;
  }
}

export function isCoreRejection(value: unknown): value is CoreRejection {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return isRejectionCode(record.code) && typeof record.message === "string";
}

/** Normalize Tauri rejections, HTTP bodies, and thrown errors into a `DaemonClientError`. */
export function toDaemonClientError(error: unknown): DaemonClientError {
  if (error instanceof DaemonClientError) return error;
  if (isCoreRejection(error)) return new DaemonClientError(error.code, error.message);
  if (error instanceof Error) return new DaemonClientError("SERVICE_UNAVAILABLE", error.message);
  return new DaemonClientError("SERVICE_UNAVAILABLE", typeof error === "string" ? error : "Unknown daemon error");
}

/** Rejects with a typed `SERVICE_UNAVAILABLE` for operations a transport does not expose yet. */
export function unsupported(transport: string, operation: string): Promise<never> {
  return Promise.reject(
    new DaemonClientError("SERVICE_UNAVAILABLE", `${operation} is not exposed over ${transport} yet`),
  );
}
