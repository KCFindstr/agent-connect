/**
 * Estimates the daemon host's clock so countdowns computed from host timestamps stay right on a
 * Remote PC or phone whose own clock differs. The offset comes from each fresh snapshot's
 * `generatedAt`; network latency makes it off by at most one round trip.
 */
let offsetMs = 0;
let lastGeneratedAt: string | null = null;

/** Records the host time carried by a snapshot. A re-applied snapshot (same `generatedAt`) is ignored. */
export function noteServerTime(generatedAt: string, receivedAtMs: number = Date.now()): void {
  if (generatedAt === lastGeneratedAt) return;
  const serverMs = Date.parse(generatedAt);
  if (!Number.isFinite(serverMs)) return;
  lastGeneratedAt = generatedAt;
  offsetMs = serverMs - receivedAtMs;
}

/** The current time on the daemon host, in epoch milliseconds. */
export function serverNowMs(clientNowMs: number = Date.now()): number {
  return clientNowMs + offsetMs;
}

/** Test hook: forget the recorded offset. */
export function resetServerClock(): void {
  offsetMs = 0;
  lastGeneratedAt = null;
}
