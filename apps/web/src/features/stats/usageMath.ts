/**
 * Ledger 2 (Usage & Cost) pure math: de-duplication, totals, per-seat efficiency, and activity
 * buckets. Ledger 2 is never mixed with quotas (1), context fill (3), or careers (4).
 */
import type { HarnessKind, SeatId, UsageSample } from "@agc/shared-types";

const MINUTE_MS = 60_000;
const MIN_SPAN_MS = 10 * MINUTE_MS;
const MAX_SPAN_MS = 24 * 60 * MINUTE_MS;

function isCumulative(sample: UsageSample): boolean {
  return sample.accountingMode === "cumulative_watermark" || sample.isCumulative;
}

/**
 * Identity of one usage observation, matching `agc_core::ledgers` (seat, harness turn, child, frame).
 * A bare `sourceFrameId` is not unique: two seats (or a lead and its child) can share frame ids.
 */
export function usageSampleKey(sample: UsageSample): string {
  return `${sample.seatId}|${sample.harnessTurnId}|${sample.childId ?? ""}|${sample.sourceFrameId ?? sample.id}`;
}

/**
 * One row per (seat, turn, child, frame); cumulative-watermark streams (Codex) keep only their latest
 * watermark per (seat, turn, child) so totals are never double-counted.
 */
export function dedupeUsage(samples: readonly UsageSample[]): UsageSample[] {
  const byFrame = new Map<string, UsageSample>();
  for (const sample of samples) {
    const key = usageSampleKey(sample);
    const previous = byFrame.get(key);
    if (!previous || previous.observedAt <= sample.observedAt) byFrame.set(key, sample);
  }
  const deltas: UsageSample[] = [];
  const watermarks = new Map<string, UsageSample>();
  for (const sample of byFrame.values()) {
    if (!isCumulative(sample)) {
      deltas.push(sample);
      continue;
    }
    const key = `${sample.seatId}|${sample.harnessTurnId}|${sample.childKey ?? sample.childId ?? "lead"}`;
    const previous = watermarks.get(key);
    if (!previous || previous.observedAt <= sample.observedAt) watermarks.set(key, sample);
  }
  return [...deltas, ...watermarks.values()].sort((a, b) => b.observedAt.localeCompare(a.observedAt));
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  /** Samples whose harness reported no price (excluded from `costUsd`). */
  unpriced: number;
  turns: number;
}

export function usageTotals(samples: readonly UsageSample[]): UsageTotals {
  const turns = new Set<string>();
  const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unpriced: 0, turns: 0 };
  for (const sample of samples) {
    totals.input += sample.inputTokens;
    totals.output += sample.outputTokens;
    totals.cacheRead += sample.cacheReadTokens;
    totals.cacheWrite += sample.cacheWriteTokens;
    if (sample.estimatedCostUsd === null) totals.unpriced += 1;
    else totals.costUsd += sample.estimatedCostUsd;
    turns.add(`${sample.seatId}|${sample.harnessTurnId}`);
  }
  totals.turns = turns.size;
  return totals;
}

export interface SeatEfficiency {
  seatId: SeatId;
  harness: HarnessKind;
  modelSlug: string;
  totals: UsageTotals;
  /** Share of prompt tokens served from cache (0–1). */
  cacheHitRatio: number | null;
  /** USD per 1k output tokens (null when unpriced). */
  costPerKOutput: number | null;
}

export function usageBySeat(samples: readonly UsageSample[]): SeatEfficiency[] {
  const groups = new Map<SeatId, UsageSample[]>();
  for (const sample of samples) groups.set(sample.seatId, [...(groups.get(sample.seatId) ?? []), sample]);
  return [...groups.entries()]
    .map(([seatId, group]) => {
      const totals = usageTotals(group);
      const prompt = totals.input + totals.cacheRead;
      const first = group[0];
      return {
        seatId,
        harness: first?.harness ?? "byok",
        modelSlug: first?.modelSlug ?? "—",
        totals,
        cacheHitRatio: prompt > 0 ? totals.cacheRead / prompt : null,
        costPerKOutput: totals.output > 0 && totals.unpriced < group.length ? (totals.costUsd / totals.output) * 1000 : null,
      };
    })
    .sort((a, b) => b.totals.input + b.totals.output - (a.totals.input + a.totals.output));
}

export interface ActivityBucket {
  start: number;
  end: number;
  /** Input + output tokens observed in the bucket. */
  tokens: number;
}

/** Evenly spaced activity buckets from the oldest sample (clamped to 10 min – 24 h) up to `now`. */
export function activityBuckets(samples: readonly UsageSample[], now: number, count = 12): ActivityBucket[] {
  const times = samples.map((sample) => Date.parse(sample.observedAt));
  const valid = times.filter((time) => !Number.isNaN(time));
  const oldest = valid.length > 0 ? Math.min(...valid) : now - MIN_SPAN_MS;
  const span = Math.min(Math.max(now - oldest, MIN_SPAN_MS), MAX_SPAN_MS);
  const size = span / count;
  const start = now - span;
  const buckets: ActivityBucket[] = Array.from({ length: count }, (_, index) => ({ start: start + index * size, end: start + (index + 1) * size, tokens: 0 }));
  samples.forEach((sample, index) => {
    const time = times[index];
    if (time === undefined || Number.isNaN(time) || time < start) return;
    const bucket = buckets[Math.min(Math.floor((time - start) / size), count - 1)];
    if (bucket) bucket.tokens += sample.inputTokens + sample.outputTokens;
  });
  return buckets;
}
