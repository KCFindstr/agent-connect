import { enrollCompanionDevice, signOutCompanionSession, verifyCompanionSession } from "../../services";

/** Scopes requested for a Pocket Companion device. */
export const COMPANION_DEVICE_SCOPES: readonly string[] = ["companion:read", "companion:write"];

export interface EnrollmentInput {
  passphrase: string;
  challengeId: string;
  sixDigitCode: string;
  deviceLabel: string;
}

/** Enroll this browser with the daemon on the pinned Companion origin using the challenge's authorized scopes. */
export async function enrollThisDevice(input: EnrollmentInput): Promise<void> {
  await enrollCompanionDevice({ ...input, scopes: [] });
  clearPairingLink();
}

/** Resume the authenticated browser session and restore its in-memory write key. */
export function resumeServerSession(): Promise<boolean> {
  return verifyCompanionSession();
}

export async function signOutThisTab(): Promise<void> {
  await signOutCompanionSession();
  clearPairingLink();
}

export function clearPairingLink(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete("challenge");
  window.history.replaceState(window.history.state, "", url);
}

/** Pairing challenge id carried by the QR link (`?challenge=<id>`). */
export function challengeFromLocation(): string | null {
  const value = new URLSearchParams(window.location.search).get("challenge");
  return value && /^[\w.-]{4,128}$/.test(value) ? value : null;
}
