/**
 * Companion unlock — server-authoritative only (P0-05, P1-01).
 *
 * There is no browser-side passphrase verifier and no local passkey ceremony: a live Companion is
 * opened exclusively by
 *   · enrollment (`POST /api/v1/auth/enroll`: passphrase + daemon-issued challenge + 6-digit code),
 *     which returns the HttpOnly session cookie and the in-memory CSRF write key, or
 *   · a server session check (`GET /api/v1/snapshot`) while this page still holds that write key.
 * Locking signs this tab out (the write key is dropped), and any `401` / revocation re-locks.
 */
import { clearCompanionSession, enrollCompanionDevice, hasCompanionWriteKey, verifyCompanionSession } from "../../services";

/** Scopes requested for a Pocket Companion device. */
export const COMPANION_DEVICE_SCOPES: readonly string[] = ["companion:read", "companion:write"];

export interface EnrollmentInput {
  passphrase: string;
  challengeId: string;
  sixDigitCode: string;
  deviceLabel: string;
}

/** Enroll this browser with the daemon on the pinned HTTPS origin. */
export async function enrollThisDevice(input: EnrollmentInput): Promise<void> {
  await enrollCompanionDevice({ ...input, scopes: [...COMPANION_DEVICE_SCOPES] });
}

/** `true` only when the daemon still accepts this tab's session and the write key is in memory. */
export function resumeServerSession(): Promise<boolean> {
  return verifyCompanionSession();
}

export function canResumeSession(): boolean {
  return hasCompanionWriteKey();
}

/** Manual lock on a live Companion: sign this tab out (re-entry needs the daemon again). */
export function signOutThisTab(): void {
  clearCompanionSession();
}

/** Pairing challenge id carried by the QR link (`?challenge=<id>`, with `?c=<id>` fallback). */
export function challengeFromLocation(): string | null {
  const params = new URLSearchParams(window.location.search);
  const value = params.get("challenge") ?? params.get("c");
  return value && /^[\w.-]{4,128}$/.test(value) ? value : null;
}
