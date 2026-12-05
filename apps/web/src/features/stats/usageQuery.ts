/** Ledger 2 (Usage & Cost) from the daemon's own sums: every record counts, not only the newest ones. */
import type { ProjectId, SeatInstance, UsageGroupKey, UsageQuery, UsageRow } from "@acr/shared-types";

import type { DaemonClient, UsageTotals } from "../../services";
import { getClient } from "../../stores/guild/support";
import { readAllPages } from "../shared/pages";
import type { UsageColumns, UsageGroup, UsageRange, UsageSlice } from "./usageMath";
import { csvText, emptyColumns, rangeStart, shareOut } from "./usageMath";

const HALF_HOUR = 1_800_000;
const HALF_DAY = 12 * 3_600_000;
/** No record of this app is older. */
const FIRST_DAY = Date.UTC(2025, 0, 1);

export interface UsageReport {
  from: number;
  totals: UsageTotals;
  costUsd: number | null;
  chart: UsageColumns;
  complete: boolean;
}

export function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unpriced: 0, turns: 0 };
}

export function addRow(totals: UsageTotals, row: UsageRow): void {
  totals.input += row.input;
  totals.output += row.output;
  totals.cacheRead += row.cacheRead;
  totals.cacheWrite += row.cacheWrite;
  totals.costUsd += row.costUsd ?? 0;
  totals.unpriced += row.unpricedTurns;
  totals.turns += row.turns;
}

/** Null when nothing reported a price; a reported zero stays zero. */
export function rowsCost(rows: readonly UsageRow[]): number | null {
  return rows.some(({ costUsd }) => costUsd !== null) ? rows.reduce((sum, { costUsd }) => sum + (costUsd ?? 0), 0) : null;
}

/** Where the question starts. Everything older than the first record is empty anyway. */
export function queryStart(range: UsageRange, now: number): number {
  return range === "all" ? FIRST_DAY : rangeStart(range, now, []);
}

export function usageQueryBase(range: UsageRange, now: number, projectId: string | null): Omit<UsageQuery, "bucket" | "groupBy"> {
  return {
    from: new Date(queryStart(range, now)).toISOString(),
    to: new Date(now).toISOString(),
    utcOffsetMinutes: -new Date(now).getTimezoneOffset(),
    ...(projectId === null ? {} : { projectId }),
  };
}

/** Rows per hour or day, placed on the columns of the chosen range. */
export function reportOf(rows: readonly UsageRow[], range: UsageRange, now: number, complete: boolean): UsageReport {
  const starts = rows.flatMap(({ bucketStart }) => (bucketStart === null ? [] : [Date.parse(bucketStart)])).filter((time) => !Number.isNaN(time));
  const from = range !== "all" ? rangeStart(range, now, []) : starts.length > 0 ? Math.min(...starts) : now;
  const chart = emptyColumns(range, from, now);
  const totals = emptyTotals();
  for (const row of rows) {
    addRow(totals, row);
    // Buckets are cut with one clock offset, so after a clock change they start an hour beside the local day: place them by their middle.
    const middle = row.bucketStart === null ? Number.NaN : Date.parse(row.bucketStart) + (range === "day" ? HALF_HOUR : HALF_DAY);
    const column = chart.columns.find(({ start, end }) => middle >= start && middle < end);
    if (!column) continue;
    column.tokens += row.input + row.output;
    column.turns += row.turns;
    if (row.costUsd !== null) column.costUsd = (column.costUsd ?? 0) + row.costUsd;
  }
  return { from, totals, costUsd: rowsCost(rows), chart, complete };
}

const GROUP_KEYS: Readonly<Record<UsageGroup, UsageGroupKey[]>> = {
  seat: ["seat", "model"],
  project: ["project"],
  model: ["model"],
  harness: ["harness"],
  child: ["seat", "child", "model"],
};

export function groupKeysFor(group: UsageGroup): UsageGroupKey[] {
  return GROUP_KEYS[group];
}

function sliceKey(row: UsageRow, group: UsageGroup): string | null {
  if (group !== "child") return row.keys[group] ?? "";
  return row.keys.child ? `${row.keys.seat ?? ""}|${row.keys.child}` : null;
}

/** Largest first. "Subagent" leaves the leads' own turns out. */
export function slicesOf(rows: readonly UsageRow[], group: UsageGroup): UsageSlice[] {
  const groups = new Map<string, UsageRow[]>();
  for (const row of rows) {
    const key = sliceKey(row, group);
    if (key === null) continue;
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  return shareOut(
    [...groups.entries()].map(([key, own]): UsageSlice => {
      const totals = emptyTotals();
      for (const row of own) addRow(totals, row);
      const prompt = totals.input + totals.cacheRead;
      return {
        key,
        totals,
        seatId: group === "seat" || group === "child" ? own[0]?.keys.seat ?? null : null,
        models: [...new Set(own.map(({ keys }) => keys.model ?? "").filter(Boolean))],
        share: 0,
        cacheHitRatio: prompt > 0 ? totals.cacheRead / prompt : null,
        costUsd: rowsCost(own),
      };
    }),
  );
}

export async function readUsageReport(client: DaemonClient, range: UsageRange, now: number, projectId: string | null): Promise<UsageReport> {
  const base = usageQueryBase(range, now, projectId);
  const { items, complete } = await readAllPages((page) => client.queryUsage({ ...base, ...page, bucket: range === "day" ? "hour" : "day", groupBy: [] }));
  return reportOf(items, range, now, complete);
}

export async function readUsageSlices(client: DaemonClient, range: UsageRange, now: number, projectId: string | null, group: UsageGroup): Promise<UsageSlice[]> {
  const base = usageQueryBase(range, now, projectId);
  const { items } = await readAllPages((page) => client.queryUsage({ ...base, ...page, bucket: "none", groupBy: groupKeysFor(group) }));
  return slicesOf(items, group);
}

/** One row per day, agent, project, CLI, model and subagent, newest first. Column names stay in English so scripts can rely on them. */
export function usageRowsCsv(rows: readonly UsageRow[], seats: readonly SeatInstance[], projectNames: ReadonlyMap<ProjectId, string>): string {
  const names = new Map(seats.map((seat) => [seat.seatId, seat.displayName] as const));
  const head = ["day", "agent", "project", "cli", "model", "subagent", "turns", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reported_cost_usd", "turns_without_price"];
  return csvText([
    head,
    ...rows.map(({ keys, ...row }): Array<string | number | null> => [
      row.bucketStart === null ? "" : localDay(row.bucketStart),
      keys.seat ? names.get(keys.seat) ?? keys.seat : "",
      keys.project ? projectNames.get(keys.project) ?? keys.project : "",
      keys.harness ?? "",
      keys.model ?? "",
      keys.child ?? "",
      row.turns,
      row.input,
      row.output,
      row.cacheRead,
      row.cacheWrite,
      row.costUsd,
      row.unpricedTurns,
    ]),
  ]);
}

function localDay(iso: string): string {
  const date = new Date(Date.parse(iso) + HALF_DAY);
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export async function readUsageCsv(range: UsageRange, projectId: string | null, seats: readonly SeatInstance[], projectNames: ReadonlyMap<ProjectId, string>): Promise<string> {
  const base = usageQueryBase(range, Date.now(), projectId);
  const { items } = await readAllPages((page) => getClient().queryUsage({ ...base, ...page, bucket: "day", groupBy: ["seat", "project", "harness", "model", "child"] }), 100);
  return usageRowsCsv(items, seats, projectNames);
}
