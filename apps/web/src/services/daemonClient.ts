/**
 * Unified daemon client selection:
 *   1. Tauri v2 desktop IPC when `window.__TAURI_INTERNALS__` is present,
 *   2. Remote Companion when this page's HTTPS or private IPv4 HTTP origin answers
 *      `/api/v1/health`. Requests stay on that origin and loopback dev HTTP remains separate.
 *   3. otherwise the rich interactive local sandbox.
 */
import { pinnedCompanionOrigin, probeCompanion } from "./companionBridge";
import { createCompanionClient } from "./companionClient";
import { createTauriClient, isTauriAvailable } from "./tauriBridge";
import type { DaemonClient, TransportMode } from "./types";

export interface ConnectOptions {
  /** Force a transport (e.g. `?transport=demo` for screenshots and tests). */
  prefer?: TransportMode;
}

function preferredFromQuery(): TransportMode | undefined {
  if (typeof window === "undefined") return undefined;
  const value = new URLSearchParams(window.location.search).get("transport");
  return value === "tauri" || value === "companion" || value === "demo" ? value : undefined;
}

export async function connectDaemonClient(options: ConnectOptions = {}): Promise<DaemonClient> {
  const prefer = options.prefer ?? preferredFromQuery();
  if (prefer !== "demo") {
    if (prefer !== "companion" && isTauriAvailable()) return createTauriClient();
    if (pinnedCompanionOrigin() !== null && (await probeCompanion())) return createCompanionClient();
  }
  const { createDemoSandboxClient } = await import("./demoSandbox");
  const preview = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("demoCompanion");
  return createDemoSandboxClient({ companionPreview: preview === "read" || preview === "write" ? preview : undefined });
}
