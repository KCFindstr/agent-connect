/** Account limits: one row per real window, its name, and where the current pace leads. */
import type { AccountQuotaRecord, HarnessKind } from "@acr/shared-types";

import type { TranslateFn } from "../../i18n";
import { humanizeId } from "../shared/format";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The CLIs report one provider under more than one name. */
const PROVIDER_ALIASES: Readonly<Record<string, string>> = { "openai-codex": "openai" };

/** Share of a limit left (0–1), from the share used (0–1); out-of-range readings are clamped. */
export function quotaLeft(used: number): number {
  return Number.isFinite(used) ? Math.min(Math.max(1 - used, 0), 1) : 0;
}

const percentFormats = new Map<string, Intl.NumberFormat>();

/**
 * A share left (0–1) as a percent number for a `{value}%` string, with at most two decimals and no
 * trailing zeros: 1 → "100", 0.992 → "99.2", 0.12345 → "12.35". Readings outside 0–1 are clamped,
 * and a reading that rounds to nothing shows as "0", never "-0".
 */
export function formatQuotaPercent(left: number, locale?: string): string {
  const key = locale ?? "";
  let format = percentFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, { minimumFractionDigits: 0, maximumFractionDigits: 2, useGrouping: false });
    percentFormats.set(key, format);
  }
  const percent = Number.isFinite(left) ? Math.min(Math.max(left * 100, 0), 100) : 0;
  // Trim float noise before rounding: 1 - 0.00255 is stored a hair under 0.99745, and should still
  // round up to 99.75 like the decimal it stands for.
  const hundredths = Math.round(Number((percent * 100).toPrecision(12)));
  // `Math.max(0, -0)` is `+0`, so a negative reading can't print a sign.
  return format.format(Math.max(0, hundredths / 100));
}

export function quotaProvider(provider: string): string {
  return PROVIDER_ALIASES[provider] ?? provider;
}

const HARNESS_OF_PROVIDER: Readonly<Record<string, HarnessKind>> = { openai: "codex", anthropic: "claude_code", google: "acp", xai: "grok" };

export function harnessOfProvider(provider: string): HarnessKind | null {
  return HARNESS_OF_PROVIDER[quotaProvider(provider)] ?? null;
}

/** Accounts named after an agent, or `local`, all mean the one account the CLI is signed in to. */
function accountKey(accountId: string): string {
  return accountId === "local" || /-seat-/.test(accountId) ? "" : accountId;
}

export interface WindowName {
  /** Set when a limit applies to part of the account, for example one model. */
  limit: string | null;
  /** `5h`, `7d`, `monthly`, a number of minutes, or the CLI's own word. */
  span: "5h" | "7d" | "monthly" | number | string;
}

export function windowName(bucket: string): WindowName {
  const raw = bucket.replace(/^by_id:/, "");
  const colonCut = raw.lastIndexOf(":");
  if (colonCut >= 0) {
    const tail = raw.slice(colonCut + 1);
    const head = raw.slice(0, colonCut);
    const limit = head === "" || head === "codex" ? null : head;
    if (tail === "5h" || tail === "five_hour" || tail === "300m") return { limit, span: "5h" };
    if (tail === "7d" || tail === "seven_day" || tail === "weekly" || tail === "10080m") return { limit, span: "7d" };
    if (tail === "monthly") return { limit, span: "monthly" };
    const weekly = /^seven_day_(.+)$/.exec(tail);
    if (weekly) return { limit: weekly[1] ?? limit, span: "7d" };
    const minutes = /^(\d{1,7})m$/.exec(tail);
    return minutes ? { limit, span: Number(minutes[1]) } : { limit, span: tail };
  }
  if (raw === "5h" || raw === "five_hour" || raw === "300m") return { limit: null, span: "5h" };
  if (raw === "7d" || raw === "seven_day" || raw === "weekly" || raw === "10080m") return { limit: null, span: "7d" };
  if (raw === "monthly") return { limit: null, span: "monthly" };
  const hyphenWindow = /^(.+)-(5h|five_hour|300m|7d|seven_day|weekly|monthly|10080m|\d{1,7}m)$/.exec(raw);
  if (hyphenWindow) {
    const head = hyphenWindow[1] ?? "";
    const tail = hyphenWindow[2] ?? "";
    const limit = head === "" || head === "codex" ? null : head;
    if (tail === "5h" || tail === "five_hour" || tail === "300m") return { limit, span: "5h" };
    if (tail === "7d" || tail === "seven_day" || tail === "weekly" || tail === "10080m") return { limit, span: "7d" };
    if (tail === "monthly") return { limit, span: "monthly" };
    const minutes = /^(\d{1,7})m$/.exec(tail);
    if (minutes) return { limit, span: Number(minutes[1]) };
  }
  const weekly = /^seven_day_(.+)$/.exec(raw);
  if (weekly) return { limit: weekly[1] ?? null, span: "7d" };
  const minutes = /^(\d{1,7})m$/.exec(raw);
  return minutes ? { limit: null, span: Number(minutes[1]) } : { limit: null, span: raw };
}

export function quotaScopeLabel(t: TranslateFn, limit: string): string {
  const lower = limit.toLowerCase();
  if (lower === "gemini") return t("stats.quota.group.gemini");
  if (lower === "3p") return t("stats.quota.group.3p");
  return humanizeId(limit).replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

export function windowLabel(t: TranslateFn, bucket: string): string {
  const { limit, span } = windowName(bucket);
  const base =
    span === "5h" ? t("stats.quota.window.5h")
    : span === "7d" ? t("stats.quota.window.7d")
    : span === "monthly" ? t("stats.quota.window.monthly")
    : typeof span === "number" ? (span % 1440 === 0 ? t("stats.quota.window.days", { count: span / 1440 }) : span % 60 === 0 ? t("stats.quota.window.hours", { count: span / 60 }) : t("stats.quota.window.minutes", { count: span }))
    : t("stats.quota.window", { bucket: humanizeId(span) });
  return limit === null ? base : t("stats.quota.window.limit", { window: base, limit: quotaScopeLabel(t, limit) });
}

export function windowLength(bucket: string): number | null {
  const { span } = windowName(bucket);
  return span === "5h" ? 5 * HOUR : span === "7d" ? 7 * DAY : span === "monthly" ? 30 * DAY : typeof span === "number" ? span * MINUTE : null;
}

/** One record per account and window: the newest, whichever agent or read observed it. */
export function mergeQuotaWindows(records: readonly AccountQuotaRecord[]): AccountQuotaRecord[] {
  const newest = new Map<string, AccountQuotaRecord>();
  for (const record of records) {
    const { limit, span } = windowName(record.limitBucket);
    const key = JSON.stringify([quotaProvider(record.provider), accountKey(record.accountId), limit, span]);
    const known = newest.get(key);
    if (!known || Date.parse(record.observedAt) > Date.parse(known.observedAt)) newest.set(key, record);
  }
  return [...newest.values()].sort((a, b) => (windowLength(a.limitBucket) ?? Infinity) - (windowLength(b.limitBucket) ?? Infinity) || a.limitBucket.localeCompare(b.limitBucket));
}

export interface QuotaPoint {
  at: number;
  /** 0 to 1. */
  used: number;
}

/** Oldest first, only readings that carry a number. */
export function quotaPoints(records: readonly AccountQuotaRecord[]): QuotaPoint[] {
  return records
    .flatMap((record): QuotaPoint[] => {
      const at = Date.parse(record.observedAt);
      return record.utilization === null || Number.isNaN(at) ? [] : [{ at, used: Math.min(1, Math.max(0, record.utilization)) }];
    })
    .sort((a, b) => a.at - b.at);
}

export type QuotaForecast =
  | { kind: "full"; at: number; rate: number }
  | { kind: "below"; used: number; rate: number }
  | { kind: "steady" }
  | { kind: "unknown" };

/**
 * Where the pace of the last third of the window leads by the reset. Readings before the last
 * reset (a fall of five points or more) belong to an earlier window and are left out.
 */
export function forecastQuota(points: readonly QuotaPoint[], resetsAt: number | null, length: number | null, now: number): QuotaForecast {
  if (resetsAt === null || length === null || resetsAt <= now) return { kind: "unknown" };
  const start = resetsAt - length;
  let own = points.filter(({ at }) => at >= start && at <= now);
  for (let index = own.length - 1; index > 0; index -= 1) {
    if ((own[index - 1]?.used ?? 0) - (own[index]?.used ?? 0) >= 0.05) {
      own = own.slice(index);
      break;
    }
  }
  const last = own[own.length - 1];
  if (!last) return { kind: "unknown" };
  if (last.used >= 1) return { kind: "full", at: last.at, rate: 0 };
  const since = last.at - length / 3;
  const recent = own.filter(({ at }) => at >= since);
  const first = recent[0];
  if (!first || last.at - first.at < length / 60) return { kind: "unknown" };
  const rate = (last.used - first.used) / (last.at - first.at);
  if (rate <= 0) return { kind: "steady" };
  const used = last.used + rate * (resetsAt - last.at);
  return used >= 1 ? { kind: "full", at: last.at + (1 - last.used) / rate, rate } : { kind: "below", used, rate };
}

/** How much past to draw beside a window: a day for short windows, four weeks for long ones. */
export function trendSpan(length: number | null): number {
  return length !== null && length <= DAY ? DAY : 28 * DAY;
}

/** Readings as runs without holes: nothing is drawn across the time nobody looked. */
export function pointRuns(points: readonly QuotaPoint[], maxGap: number): QuotaPoint[][] {
  const runs: QuotaPoint[][] = [];
  for (const point of points) {
    const run = runs[runs.length - 1];
    const last = run?.[run.length - 1];
    if (run && last && point.at - last.at <= maxGap) run.push(point);
    else runs.push([point]);
  }
  return runs;
}
