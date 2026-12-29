/** Locale-aware display formatting shared by every feature surface. */
import { useCallback } from "react";

import type { Locale, TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { useDevicePref, type DevicePrefValues } from "../../stores/devicePrefs";

export type TimeFormat = DevicePrefValues["appearance.timeFormat"];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const compactFormatters = new Map<Locale, Intl.NumberFormat>();

/** `42_300` → `42K` / `4.2万`. */
export function formatCompact(locale: Locale, value: number): string {
  let formatter = compactFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
    compactFormatters.set(locale, formatter);
  }
  return formatter.format(value);
}

/** Past time as a clock ("14:05", with month and day when not today) or always with date and time. */
function formatAbsolute(locale: Locale, time: number, now: number, format: "clock24" | "full"): string {
  const date = new Date(time);
  const clock: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  const sameDay = date.toDateString() === new Date(now).toDateString();
  if (format === "clock24" && sameDay) return new Intl.DateTimeFormat(locale, clock).format(date);
  const day: Intl.DateTimeFormatOptions = format === "full" ? { year: "numeric", month: "2-digit", day: "2-digit" } : { month: "short", day: "numeric" };
  return new Intl.DateTimeFormat(locale, { ...day, ...clock }).format(date);
}

/** Relative time phrase ("3m ago" / "in 2h") using the i18n `time.*` keys. Past times follow `format`. */
export function formatRelative(t: TranslateFn, iso: string | null, now: number = Date.now(), format: TimeFormat = "relative", locale: Locale = "en"): string {
  if (!iso) return "-";
  const delta = Date.parse(iso) - now;
  if (Number.isNaN(delta)) return "-";
  if (delta <= 0 && format !== "relative") return formatAbsolute(locale, Date.parse(iso), now, format);
  const abs = Math.abs(delta);
  if (abs < MINUTE) return t("time.justNow");
  const future = delta > 0;
  if (abs < HOUR) return t(future ? "time.inMinutes" : "time.minutesAgo", { count: Math.round(abs / MINUTE) });
  if (abs < DAY) return t(future ? "time.inHours" : "time.hoursAgo", { count: Math.round(abs / HOUR) });
  return t(future ? "time.inDays" : "time.daysAgo", { count: Math.round(abs / DAY) });
}

/** Hook form bound to the active locale. */
export function useFormatters(): {
  relative: (iso: string | null) => string;
  compact: (value: number) => string;
} {
  const { t, locale } = useI18n();
  const timeFormat = useDevicePref("appearance.timeFormat");
  const relative = useCallback((iso: string | null) => formatRelative(t, iso, Date.now(), timeFormat, locale), [t, timeFormat, locale]);
  const compact = useCallback((value: number) => formatCompact(locale, value), [locale]);
  return { relative, compact };
}

const BYTE_UNITS = ["B", "KB", "MB", "GB"] as const;

/** `48_213` → `47.1 KB` (binary multiples, locale digits). */
export function formatBytes(locale: Locale, bytes: number): string {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value)} ${BYTE_UNITS[unit] ?? "B"}`;
}

/** Estimated USD (sub-dollar amounts keep a third decimal unless a valid `fixedFractionDigits` is supplied); `-` when unpriced or non-finite. */
export function formatUsd(locale: string, value: number | null, fixedFractionDigits?: number): string {
  if (value === null || !Number.isFinite(value)) return "-";
  const validFixed =
    typeof fixedFractionDigits === "number" &&
    Number.isInteger(fixedFractionDigits) &&
    fixedFractionDigits >= 0 &&
    fixedFractionDigits <= 20
      ? fixedFractionDigits
      : undefined;
  const min = validFixed ?? 2;
  const max = validFixed ?? (Math.abs(value) < 1 ? 3 : 2);
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: min,
    maximumFractionDigits: max,
  }).format(value);
}

/** `sha256` → `3f9a1c…b27e` for badges (full value stays in `title`). */
export function shortHash(hash: string, head = 8, tail = 4): string {
  return hash.length <= head + tail + 1 ? hash : `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

/** Readable identifier for raw enum values (`in_progress` → `in progress`). */
export function humanizeId(value: string): string {
  return value.replace(/_/g, " ");
}

/** `850` → `0.9s`, `83_000` → `1m 23s`, `7_500_000` → `2h 5m` (narrow units of the locale). */
export function formatDuration(locale: string, milliseconds: number | null): string {
  if (milliseconds === null || !Number.isFinite(milliseconds)) return "-";
  const unit = (value: number, name: "second" | "minute" | "hour" | "day", digits = 0): string =>
    new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay: "narrow", maximumFractionDigits: digits }).format(value);
  const ms = Math.max(0, milliseconds);
  if (ms < 9_950) return unit(ms / 1000, "second", 1);
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return unit(seconds, "second");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return [unit(minutes, "minute"), ...(seconds % 60 > 0 ? [unit(seconds % 60, "second")] : [])].join(" ");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return [unit(hours, "hour"), ...(minutes % 60 > 0 ? [unit(minutes % 60, "minute")] : [])].join(" ");
  return [unit(Math.floor(hours / 24), "day"), ...(hours % 24 > 0 ? [unit(hours % 24, "hour")] : [])].join(" ");
}
