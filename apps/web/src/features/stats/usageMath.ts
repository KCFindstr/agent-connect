/**
 * Ledger 2 (Usage & Cost) math: the chosen time range, its columns, and the split by agent, project,
 * model, CLI or subagent. Ledger 2 is never mixed with quotas (1), context fill (3), or careers (4).
 */
import type { ProjectId, SeatId, SeatInstance, UsageSample } from "@acr/shared-types";

import type { UsageTotals } from "../../services";
import { cacheHitRatioOf, totalUsageTokens, usageTotals } from "../../services";

export {
  cacheHitRatioOf,
  dedupeUsage,
  sampleTokenBreakdown,
  totalInputTokens,
  totalUsageTokens,
  usageTotals,
} from "../../services";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_COLUMNS = 62;

export const USAGE_RANGES = ["day", "week", "month", "all"] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];
export const USAGE_GROUPS = ["seat", "project", "model", "harness", "child"] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];
export type ColumnUnit = "hour" | "day" | "week" | "month";

export interface UsageColumn {
  start: number;
  end: number;
  tokens: number;
  turns: number;
  /** Reported cost; null when nothing in the column reported one. */
  costUsd: number | null;
}

export interface UsageColumns {
  unit: ColumnUnit;
  columns: UsageColumn[];
}

export interface UsageSlice {
  key: string;
  totals: UsageTotals;
  /** Seat the slice belongs to, when it belongs to exactly one. */
  seatId: SeatId | null;
  models: string[];
  /** Share of all tokens in view (0 to 1). */
  share: number;
  /** Share of prompt tokens served from cache (0 to 1). */
  cacheHitRatio: number | null;
  costUsd: number | null;
}

function startOfDay(time: number): Date {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date;
}

/** First moment of a range. Days are the viewer's own calendar days; "all" starts with the oldest sample. */
export function rangeStart(range: UsageRange, now: number, samples: readonly UsageSample[]): number {
  if (range === "day") return Math.floor(now / HOUR_MS) * HOUR_MS - 23 * HOUR_MS;
  if (range === "all") {
    const times = samples.map(({ observedAt }) => Date.parse(observedAt)).filter((time) => !Number.isNaN(time));
    return times.length > 0 ? Math.min(...times) : startOfDay(now).getTime();
  }
  const date = startOfDay(now);
  date.setDate(date.getDate() - (range === "week" ? 6 : 29));
  return date.getTime();
}

export function samplesBetween(samples: readonly UsageSample[], from: number, to: number): UsageSample[] {
  return samples.filter(({ observedAt }) => {
    const time = Date.parse(observedAt);
    return !Number.isNaN(time) && time >= from && time <= to;
  });
}

function unitFor(range: UsageRange, from: number, now: number): ColumnUnit {
  if (range === "day") return "hour";
  if (range !== "all") return "day";
  const days = (now - from) / DAY_MS;
  return days <= 1 ? "hour" : days <= MAX_COLUMNS ? "day" : days <= MAX_COLUMNS * 7 ? "week" : "month";
}

function columnStart(time: number, unit: ColumnUnit): Date {
  if (unit === "hour") return new Date(Math.floor(time / HOUR_MS) * HOUR_MS);
  const date = startOfDay(time);
  if (unit === "week") date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  if (unit === "month") date.setDate(1);
  return date;
}

function nextColumn(date: Date, unit: ColumnUnit): Date {
  const next = new Date(date);
  if (unit === "hour") next.setTime(next.getTime() + HOUR_MS);
  else if (unit === "month") next.setMonth(next.getMonth() + 1);
  else next.setDate(next.getDate() + (unit === "week" ? 7 : 1));
  return next;
}

export function reportedCost(samples: readonly UsageSample[]): number | null {
  const totals = usageTotals(samples);
  return totals.unpriced >= samples.length ? null : totals.costUsd;
}

/** One column per hour, day, week or month. */
export function emptyColumns(range: UsageRange, from: number, now: number): UsageColumns {
  const unit = unitFor(range, from, now);
  const columns: UsageColumn[] = [];
  for (let start = columnStart(from, unit); start.getTime() <= now && columns.length < 400; start = nextColumn(start, unit)) {
    columns.push({ start: start.getTime(), end: nextColumn(start, unit).getTime(), tokens: 0, turns: 0, costUsd: null });
  }
  return { unit, columns };
}

/** The columns of a range filled from single records, empty columns included. */
export function usageColumns(samples: readonly UsageSample[], range: UsageRange, from: number, now: number): UsageColumns {
  const { unit, columns } = emptyColumns(range, from, now);
  const members: UsageSample[][] = columns.map(() => []);
  for (const sample of samples) {
    const time = Date.parse(sample.observedAt);
    const index = columns.findIndex(({ start, end }) => time >= start && time < end);
    members[index]?.push(sample);
  }
  columns.forEach((column, index) => {
    const own = members[index] ?? [];
    const totals = usageTotals(own);
    column.tokens = totalUsageTokens(totals);
    column.turns = totals.turns;
    column.costUsd = reportedCost(own);
  });
  return { unit, columns };
}

function groupKey(sample: UsageSample, group: UsageGroup, projectOf: ReadonlyMap<SeatId, ProjectId>): string | null {
  switch (group) {
    case "seat":
      return sample.seatId;
    case "project":
      return projectOf.get(sample.seatId) ?? "";
    case "model":
      return sample.modelSlug;
    case "harness":
      return sample.harness;
    case "child": {
      const child = sample.childKey || sample.childId;
      return child ? `${sample.seatId}|${child}` : null;
    }
  }
}

/** Largest first. "Subagent" leaves the leads' own turns out. */
export function usageSlices(samples: readonly UsageSample[], group: UsageGroup, seats: readonly SeatInstance[]): UsageSlice[] {
  const projectOf = new Map(seats.map((seat) => [seat.seatId, seat.projectId] as const));
  const groups = new Map<string, UsageSample[]>();
  for (const sample of samples) {
    const key = groupKey(sample, group, projectOf);
    if (key === null) continue;
    const list = groups.get(key);
    if (list) list.push(sample);
    else groups.set(key, [sample]);
  }
  const slices = [...groups.entries()].map(([key, own]): UsageSlice => {
    const totals = usageTotals(own);
    const seatIds = new Set(own.map(({ seatId }) => seatId));
    return {
      key,
      totals,
      seatId: seatIds.size === 1 ? own[0]?.seatId ?? null : null,
      models: [...new Set(own.map(({ modelSlug }) => modelSlug).filter(Boolean))],
      share: 0,
      cacheHitRatio: cacheHitRatioOf(totals),
      costUsd: reportedCost(own),
    };
  });
  return shareOut(slices);
}

/** Sorts slices by size and fills in each one's share of all tokens. */
export function shareOut(slices: UsageSlice[]): UsageSlice[] {
  const size = ({ totals }: UsageSlice): number => totalUsageTokens(totals);
  const all = slices.reduce((sum, slice) => sum + size(slice), 0);
  for (const slice of slices) slice.share = all > 0 ? size(slice) / all : 0;
  return slices.sort((a, b) => size(b) - size(a) || a.key.localeCompare(b.key));
}

/** Round axis top: 1, 2, 2.5, 5 or 10 times a power of ten. */
export function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((factor) => value <= factor * power * (1 + 1e-9)) ?? 10;
  return step * power;
}

export function csvText(rows: ReadonlyArray<ReadonlyArray<string | number | null>>): string {
  return `\ufeff${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

function csvCell(value: string | number | null): string {
  if (value === null) return "";
  if (typeof value === "number") return String(value);
  // A leading =, +, - or @ would run as a formula in a spreadsheet.
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One row per record, newest first. Column names stay in English so scripts can rely on them. */
export function usageCsv(samples: readonly UsageSample[], seats: readonly SeatInstance[], projectNames: ReadonlyMap<ProjectId, string>): string {
  const seatOf = new Map(seats.map((seat) => [seat.seatId, seat] as const));
  const head = ["time", "agent", "project", "cli", "model", "turn", "subagent", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reported_cost_usd"];
  const rows = samples.map((sample): Array<string | number | null> => {
    const seat = seatOf.get(sample.seatId);
    return [
      sample.observedAt,
      seat?.displayName ?? sample.seatId,
      seat ? projectNames.get(seat.projectId) ?? "" : "",
      sample.harness,
      sample.modelSlug,
      sample.harnessTurnId,
      sample.childId,
      sample.inputTokens,
      sample.outputTokens,
      sample.cacheReadTokens,
      sample.cacheWriteTokens,
      sample.estimatedCostUsd,
    ];
  });
  return csvText([head, ...rows]);
}
