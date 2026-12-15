import { enrollCompanionDevice, signOutCompanionSession, verifyCompanionSession } from "../../services";

/** Scopes requested for a Pocket Companion device. */
export const COMPANION_DEVICE_SCOPES: readonly string[] = ["companion:read", "companion:write"];

export interface EnrollmentInput {
  passphrase: string;
  challengeId?: string;
  pairingCode?: string;
  accessMode?: "pocket" | "desktop" | null;
  deviceLabel: string;
  rememberMe: boolean;
}

/** Enroll this browser with the daemon on the pinned Companion origin using either a restricted one-time pairing link or the host passphrase. */
export async function enrollThisDevice(input: EnrollmentInput): Promise<void> {
  const isOneTimeRestricted = Boolean(input.challengeId && input.pairingCode);
  const scopes = !input.challengeId && input.accessMode === "pocket" ? [...COMPANION_DEVICE_SCOPES] : [];
  await enrollCompanionDevice({
    passphrase: isOneTimeRestricted ? "" : input.passphrase,
    ...(input.challengeId ? { challengeId: input.challengeId } : {}),
    ...(input.pairingCode ? { pairingCode: input.pairingCode } : {}),
    deviceLabel: input.deviceLabel,
    scopes,
    rememberMe: isOneTimeRestricted ? true : input.rememberMe,
  });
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
  url.searchParams.delete("code");
  url.searchParams.delete("mode");
  window.history.replaceState(window.history.state, "", url);
}

/** Pairing challenge id carried by a restricted pairing QR/link (`?challenge=<id>&code=<code>`). */
export function challengeFromLocation(): string | null {
  const value = new URLSearchParams(window.location.search).get("challenge");
  return value && /^[\w.-]{4,128}$/.test(value) ? value : null;
}

/** Independent one-time pairing code carried by a restricted Pocket Companion QR/link (`?code=<code>`). */
export function pairingCodeFromLocation(): string | null {
  const value = new URLSearchParams(window.location.search).get("code");
  return value && /^[A-Za-z0-9-]{8,64}$/.test(value) ? value : null;
}

/** Access mode hint carried by a static access QR/link (`?mode=pocket` or `?mode=desktop`). */
export function accessModeFromLocation(): "pocket" | "desktop" | null {
  const value = new URLSearchParams(window.location.search).get("mode");
  return value === "pocket" || value === "desktop" ? value : null;
}
