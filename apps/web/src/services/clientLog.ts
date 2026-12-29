/**
 * What this page notes for the developer log: its own errors, and requests the browser could not finish.
 * Kept in memory only, and sent while developer mode is on. Never holds message text, keys, cookies or ids.
 */
import { type ClientLogEntry, MAX_CLIENT_LOG_ENTRIES } from "@acr/shared-types";

const MAX_TEXT = 1024;

let entries: readonly ClientLogEntry[] = [];
const listeners = new Set<() => void>();
let lastRequestAt: number | null = null;

export function subscribeClientLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function pendingClientLog(): readonly ClientLogEntry[] {
  return entries;
}

export function recordClientLog(entry: Omit<ClientLogEntry, "occurredAt">): void {
  entries = [...entries, { ...entry, message: entry.message.slice(0, MAX_TEXT), occurredAt: new Date().toISOString() }].slice(-MAX_CLIENT_LOG_ENTRIES);
  for (const listener of listeners) listener();
}

/** Drops what the daemon took. Entries noted meanwhile stay. */
export function dropClientLog(sent: readonly ClientLogEntry[]): void {
  const taken = new Set(sent);
  entries = entries.filter((entry) => !taken.has(entry));
}

/** The protocol of the newest answer from the daemon, as the browser names it (`h2`, `h3`), and when it came. */
let lastAnswer: { protocol: string; at: number } | null = null;
let watchingProtocol = false;

/** Observed, not read from the timing list: the browser stops filling that list after a few hundred files. */
function watchProtocol(): void {
  if (watchingProtocol || typeof PerformanceObserver === "undefined" || typeof window === "undefined") return;
  watchingProtocol = true;
  try {
    new PerformanceObserver((list) => {
      for (const { name, nextHopProtocol, responseEnd } of list.getEntries() as PerformanceResourceTiming[]) {
        if (nextHopProtocol && name.startsWith(window.location.origin)) lastAnswer = { protocol: nextHopProtocol, at: Date.now() - performance.now() + responseEnd };
      }
    }).observe({ type: "resource", buffered: true });
  } catch {
    // This browser does not observe files: the log goes without the protocol.
  }
}

export interface AnswerFacts {
  status: number;
  /** Cloudflare's own number for the request, to find it in the tunnel's logs. */
  cfRay: string | null;
}

export interface RequestTrace {
  /**
   * `send`: the browser gave up before any answer. `read`: while the answer was arriving. `answer`: it arrived whole,
   * but is no reply of the daemon.
   */
  failed: (error: unknown, phase: "send" | "read" | "answer", facts?: AnswerFacts) => void;
}

/** Call right before a request. `route` is the template, so it names no project, agent or file. */
export function traceRequest(method: string, route: string, now: () => number = Date.now): RequestTrace {
  watchProtocol();
  const startedAt = now();
  const sinceLastRequestMs = lastRequestAt === null ? null : startedAt - lastRequestAt;
  lastRequestAt = startedAt;
  return {
    failed: (error, phase, facts) => {
      // Cancelled by the page itself.
      if (error instanceof DOMException && error.name === "AbortError") return;
      recordClientLog({
        level: "error",
        target: "web.fetch",
        message: phase === "answer" ? "Unexpected answer to a request" : "Request failed in the browser",
        fields: {
          method,
          route,
          phase,
          error: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, MAX_TEXT),
          durationMs: now() - startedAt,
          sinceLastRequestMs,
          ...(facts ? { status: facts.status, cfRay: facts.cfRay } : {}),
          lastProtocol: lastAnswer?.protocol ?? null,
          sinceLastAnswerMs: lastAnswer === null ? null : Math.round(startedAt - lastAnswer.at),
          online: typeof navigator === "undefined" ? null : navigator.onLine,
          visible: typeof document === "undefined" ? null : document.visibilityState === "visible",
        },
      });
    },
  };
}
