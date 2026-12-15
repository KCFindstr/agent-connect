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

const IS_DEV_BUILD = Boolean(import.meta.env?.DEV);

function preferredFromQuery(): TransportMode | undefined {
  if (typeof window === "undefined") return undefined;
  const value = new URLSearchParams(window.location.search).get("transport");
  if (value === "demo" && !IS_DEV_BUILD) return undefined;
  return value === "tauri" || value === "companion" || value === "demo" ? value : undefined;
}

export async function connectDaemonClient(options: ConnectOptions = {}): Promise<DaemonClient> {
  const prefer = options.prefer ?? preferredFromQuery();
  if (prefer !== "demo") {
    if (prefer !== "companion" && isTauriAvailable()) return createTauriClient();
    if (pinnedCompanionOrigin() !== null) {
      // Production hosted Companion pages must NEVER silently fall back to fake demo data if
      // `/api/v1/health` is temporarily slow or unreachable; return the real Companion client so
      // the user sees the reconnecting/offline retry UX instead.
      if (!IS_DEV_BUILD || prefer === "companion" || (await probeCompanion())) {
        return createCompanionClient();
      }
    }
  }
  const { createDemoSandboxClient } = await import("./demoSandbox");
  const preview =
    IS_DEV_BUILD && typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("demoCompanion")
      : null;
  return createDemoSandboxClient({ companionPreview: preview === "read" || preview === "write" ? preview : undefined });
}
