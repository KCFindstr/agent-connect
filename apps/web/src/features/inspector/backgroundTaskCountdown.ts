import type { BackgroundTaskSummary } from "@acr/shared-types";

const DURATION_TOKEN_RE = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?$/i;

/** Parses a one-shot timer duration string such as `"15s"`, `"2m"`, or `"1m 30s"` into seconds. */
export function parseTimerDurationSeconds(schedule: string | undefined): number | null {
  if (!schedule) return null;
  const trimmed = schedule.trim();
  if (!trimmed) return null;
  const match = DURATION_TOKEN_RE.exec(trimmed);
  if (!match || (!match[1] && !match[2] && !match[3])) return null;
  const hours = match[1] ? Number.parseInt(match[1], 10) : 0;
  const minutes = match[2] ? Number.parseInt(match[2], 10) : 0;
  const seconds = match[3] ? Number.parseInt(match[3], 10) : 0;
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

export function formatCountdown(remainingSeconds: number): string {
  const clamped = Math.max(0, Math.floor(remainingSeconds));
  if (clamped < 60) return `${clamped}s`;
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function timerCountdownLabel(task: BackgroundTaskSummary, nowMs: number, dueLabel?: string): string | null {
  if (task.kind !== "timer" || task.status !== "waiting") return null;
  const totalSeconds = parseTimerDurationSeconds(task.schedule);
  if (totalSeconds === null) return null;
  const startedMs = Date.parse(task.startedAt);
  if (!Number.isFinite(startedMs)) return null;
  const remainingSeconds = Math.min(totalSeconds, Math.max(0, Math.ceil((startedMs + totalSeconds * 1000 - nowMs) / 1000)));
  if (remainingSeconds === 0 && dueLabel) return dueLabel;
  return formatCountdown(remainingSeconds);
}
