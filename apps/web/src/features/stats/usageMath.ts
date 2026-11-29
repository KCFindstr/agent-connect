/**
 * Ledger 2 (Usage & Cost) Treasury math: per-seat efficiency and activity buckets over the shared
 * de-duplication / totals primitives (`services/usageLedger`). Ledger 2 is never mixed with quotas
 * (1), context fill (3), or careers (4).
 */
import type { HarnessKind, SeatId, UsageSample } from "@acr/shared-types";

import type { UsageTotals } from "../../services";
import { usageTotals } from "../../services";

export { dedupeUsage, usageTotals } from "../../services";

const MINUTE_MS = 60_000;
const MIN_SPAN_MS = 10 * MINUTE_MS;
const MAX_SPAN_MS = 24 * 60 * MINUTE_MS;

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
        modelSlug: first?.modelSlug ?? "-",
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
    const input = Number.isFinite(sample.inputTokens) && sample.inputTokens > 0 ? sample.inputTokens : 0;
    const output = Number.isFinite(sample.outputTokens) && sample.outputTokens > 0 ? sample.outputTokens : 0;
    if (bucket) bucket.tokens += input + output;
  });
  return buckets;
}
