import type { CoreRejection, RejectionCode } from "@acr/shared-types";

import { translateCurrent, useLocaleStore } from "../i18n";

/**
 * Exhaustive by construction: adding a `RejectionCode` to `@acr/shared-types` without listing it here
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
  CODEX_PROJECT_CONFIG_ACTIVE: true,
  APPROVAL_MODE_DOWNGRADED: true,
  WORKSPACE_UNREADABLE: true,
  WRITER_LEASE_HELD: true,
  OWN_WRITER_LEASE_HELD: true,
  WORKTREE_LIMIT: true,
  QUEUE_FULL: true,
  ATTACHMENT_TOO_LARGE: true,
  TOO_MANY_ATTACHMENTS: true,
  ATTACHMENT_UNREADABLE: true,
  ATTACHMENT_INCOMPLETE: true,
  ATTACHMENT_STORE_FULL: true,
  FILES_NOT_STEERABLE: true,
  COMMAND_NOT_STEERABLE: true,
  INVALID_STATE_TRANSITION: true,
  INVALID_INPUT: true,
  IDEMPOTENCY_CONFLICT: true,
  DUPLICATE_REPO_PATH: true,
  STALE_TRUST_HASH: true,
  REVIEW_LIMIT_EXCEEDED: true,
  BELOW_MINIMUM: true,
  INVALID_CLI_VERSION: true,
  HANDSHAKE_FAILED: true,
  HARNESS_SIGNED_OUT: true,
  UNSUPPORTED_MODEL: true,
  INDETERMINATE: true,
  UNAUTHORIZED: true,
  FORBIDDEN: true,
  SERVICE_UNAVAILABLE: true,
  NOT_FOUND: true,
  CONFLICT: true,
  REVISION_CONFLICT: true,
  INVALID_PERSONA: true,
  SEAT_NOT_FOUND: true,
  INSUFFICIENT_COINS: true,
  PRICE_CHANGED: true,
};

export function isRejectionCode(value: unknown): value is RejectionCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(REJECTION_CODE_TABLE, value);
}

/** Typed transport failure, carrying the daemon's canonical `RejectionCode`. */
export class DaemonClientError extends Error implements CoreRejection {
  readonly code: RejectionCode;
  /** The daemon wrote the message (in English); otherwise the app did, already in the user's language. */
  readonly fromDaemon: boolean;

  constructor(code: RejectionCode, message: string, fromDaemon = false) {
    super(message);
    this.name = "DaemonClientError";
    this.code = code;
    this.fromDaemon = fromDaemon;
  }
}

export function isCoreRejection(value: unknown): value is CoreRejection {
  if (typeof value !== "object" || value === null) return false;
  return "code" in value && "message" in value &&
    isRejectionCode(value.code) && typeof value.message === "string";
}

/** Normalize Tauri rejections, HTTP bodies, and thrown errors into a `DaemonClientError`. */
export function toDaemonClientError(error: unknown): DaemonClientError {
  if (error instanceof DaemonClientError) return error;
  if (isCoreRejection(error)) return new DaemonClientError(error.code, error.message, true);
  if (error instanceof Error) return new DaemonClientError("SERVICE_UNAVAILABLE", error.message);
  return new DaemonClientError("SERVICE_UNAVAILABLE", typeof error === "string" ? error : "Unknown daemon error");
}

/** Rejects with a typed `SERVICE_UNAVAILABLE` for operations a transport does not expose yet. */
export function unsupported(transport: string, operation: string): Promise<never> {
  return Promise.reject(
    new DaemonClientError("SERVICE_UNAVAILABLE", `${operation} is not exposed over ${transport} yet`),
  );
}

/** Codes whose own sentence beats the daemon's detail in every language. */
const EXPLAINED_CODES: ReadonlySet<RejectionCode> = new Set(["WORKTREE_LIMIT", "QUEUE_FULL", "REVISION_CONFLICT", "INVALID_PERSONA", "SEAT_NOT_FOUND", "WORKSPACE_UNREADABLE", "UNSUPPORTED_MODEL", "FILES_NOT_STEERABLE", "COMMAND_NOT_STEERABLE"]);

/**
 * A message the app wrote is shown as is. The daemon's is English: shown as is in English, and as the
 * code's own sentence elsewhere.
 */
export function rejectionMessage(rejection: CoreRejection, agent = translateCurrent("history.agent")): string {
  const { code, message } = rejection;
  const locale = useLocaleStore.getState().locale;
  if (rejection instanceof DaemonClientError && !rejection.fromDaemon) {
    if (locale === "en" || !isRejectionCode(code)) return message;
    return translateCurrent(`errors.code.${code}`, { agent });
  }
  if (!EXPLAINED_CODES.has(code) && locale === "en") return message;
  return translateCurrent(`errors.code.${code}`, { agent });
}
