/**
 * Ledger 2 (Usage & Cost) primitives shared by the Treasury, the Project Showcase, and the demo
 * sandbox: de-duplication, totals, and the per-pod rolling windows budget caps are measured against.
 */
import type { SeatId, TokenCounts, UsageSample } from "@acr/shared-types";

const HOUR_MS = 3_600_000;
const WATERMARK_SENTINEL = "__watermark__";

function isCumulative(sample: UsageSample): boolean {
  return sample.accountingMode === "cumulative_watermark" || sample.isCumulative;
}

function isWatermarkSentinel(sample: UsageSample): boolean {
  return sample.harnessTurnId === WATERMARK_SENTINEL;
}

function startOfUtcDayMs(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/**
 * Identity of one usage observation, matching `acr_core::ledgers` (seat, harness turn, child, frame).
 * A bare `sourceFrameId` is not unique: two seats (or a lead and its child) can share frame ids.
 */
function usageSampleKey(sample: UsageSample): string {
  return `${sample.seatId}|${sample.harnessTurnId}|${sample.childKey ?? sample.childId ?? ""}|${sample.sourceFrameId ?? sample.id}`;
}

/**
 * One row per (seat, turn, child, frame), excluding internal `__watermark__` baseline rows (P2 #12);
 * legacy cumulative-watermark streams keep only their latest row per (seat, child, sourceFrameId)
 * matching `acr_core::sqlite::world` aggregation.
 */
export function dedupeUsage(samples: readonly UsageSample[]): UsageSample[] {
  const byFrame = new Map<string, UsageSample>();
  for (const sample of samples) {
    if (isWatermarkSentinel(sample)) continue;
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
    const key = `${sample.seatId}|${sample.childKey ?? sample.childId ?? "lead"}|${sample.sourceFrameId ?? sample.harnessTurnId}`;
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

export interface TokenBreakdown {
  input?: number | null;
  output?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
}

function safeTokenCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Total prompt input across disjoint ledger buckets: uncached input + cache read + cache write. */
export function totalInputTokens(tokens: TokenBreakdown): number {
  return safeTokenCount(tokens.input) + safeTokenCount(tokens.cacheRead) + safeTokenCount(tokens.cacheWrite);
}

/** Total tokens processed: total input (uncached + cache read + cache write) + output. */
export function totalUsageTokens(tokens: TokenBreakdown): number {
  return totalInputTokens(tokens) + safeTokenCount(tokens.output);
}

/** Share of total prompt input served from cache (`cacheRead / totalInput`), or null when there was no prompt input. */
export function cacheHitRatioOf(tokens: TokenBreakdown): number | null {
  const prompt = totalInputTokens(tokens);
  if (prompt <= 0) return null;
  return Math.min(1, safeTokenCount(tokens.cacheRead) / prompt);
}

/** Projects a raw `UsageSample` (`*Tokens` keys) onto the shared `TokenCounts` shape. */
export function sampleTokenBreakdown(
  sample: Pick<UsageSample, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">,
): TokenCounts {
  return {
    input: safeTokenCount(sample.inputTokens),
    output: safeTokenCount(sample.outputTokens),
    cacheRead: safeTokenCount(sample.cacheReadTokens),
    cacheWrite: safeTokenCount(sample.cacheWriteTokens),
  };
}

export function usageTotals(samples: readonly UsageSample[]): UsageTotals {
  const turns = new Set<string>();
  const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unpriced: 0, turns: 0 };
  for (const sample of samples) {
    if (isWatermarkSentinel(sample)) continue;
    totals.input += safeTokenCount(sample.inputTokens);
    totals.output += safeTokenCount(sample.outputTokens);
    totals.cacheRead += safeTokenCount(sample.cacheReadTokens);
    totals.cacheWrite += safeTokenCount(sample.cacheWriteTokens);
    if (sample.estimatedCostUsd === null || !Number.isFinite(sample.estimatedCostUsd) || sample.estimatedCostUsd < 0) {
      totals.unpriced += 1;
    } else {
      totals.costUsd += sample.estimatedCostUsd;
    }
    turns.add(`${sample.seatId}|${sample.harnessTurnId}`);
  }
  totals.turns = turns.size;
  return totals;
}

/**
 * Spend aggregation matching `acr_core::sqlite::world` (`sum_project_spend_since_tx`):
 * delta rows sum directly, while legacy `cumulative_watermark` rows take the maximum spend per
 * `(seatId, childKey, sourceFrameId)`, excluding `__watermark__` rows.
 */
function sumSpendSince(samples: readonly UsageSample[], sinceMs: number): number {
  let deltaSpend = 0;
  const watermarkMax = new Map<string, number>();
  for (const sample of samples) {
    if (isWatermarkSentinel(sample)) continue;
    const observedMs = Date.parse(sample.observedAt);
    if (Number.isNaN(observedMs) || observedMs < sinceMs) continue;
    const raw = sample.estimatedCostUsd;
    const cost = raw !== null && Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (!isCumulative(sample)) {
      deltaSpend += cost;
    } else {
      const key = `${sample.seatId}|${sample.childKey ?? sample.childId ?? ""}|${sample.sourceFrameId ?? sample.id}`;
      const prev = watermarkMax.get(key) ?? 0;
      if (cost > prev) watermarkMax.set(key, cost);
    }
  }
  let total = deltaSpend;
  for (const value of watermarkMax.values()) total += value;
  return total;
}

/** Rolling windows a pod's budget caps are measured against (hourly turns / tokens, UTC-day spend). */
export interface PodUsageWindow {
  turnsLastHour: number;
  tokensLastHour: number;
  spendUsdToday: number;
}

/** Ledger-2 windows for the given seats: the last hour, and UTC midnight onwards for spend. */
export function podUsageWindow(samples: readonly UsageSample[], seatIds: ReadonlySet<SeatId>, now: number): PodUsageWindow {
  const utcDayStart = startOfUtcDayMs(now);
  const rawOwn = samples.filter((sample) => seatIds.has(sample.seatId) && !isWatermarkSentinel(sample));
  const own = dedupeUsage(rawOwn);
  const lastHour = usageTotals(own.filter((sample) => now - Date.parse(sample.observedAt) <= HOUR_MS));
  return {
    turnsLastHour: lastHour.turns,
    tokensLastHour: totalUsageTokens(lastHour),
    spendUsdToday: sumSpendSince(rawOwn, utcDayStart),
  };
}
