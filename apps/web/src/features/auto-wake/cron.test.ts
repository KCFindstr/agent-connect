/**
 * Cron dialect tests mirroring the daemon's cases: wildcards, steps, ranges, lists, names, Sunday as
 * 0 or 7, Vixie DOM/DOW matching, Feb 29, error codes, never-matching schedules, active hours, and
 * DST gaps / repeats through an injected local clock.
 */
import type { AutoWakeActiveHours } from "@acr/shared-types";

import {
  nextCronOccurrence,
  normalizeCronExpression,
  parseCron,
  systemClock,
  validateCron,
  type CronErrorCode,
  type CronSpec,
  type LocalClock,
  type WallTime,
} from "./cron";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`cron: ${message}`);
}

const MIN = 60_000;

/** A zone with one offset change at `transitionMs` (offsets in minutes east of UTC). */
function transitionClock(transitionMs: number, beforeMinutes: number, afterMinutes: number): LocalClock {
  const offsetAt = (ms: number): number => (ms < transitionMs ? beforeMinutes : afterMinutes);
  const toWall = (ms: number): WallTime => {
    const date = new Date(ms + offsetAt(ms) * MIN);
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
    };
  };
  return {
    toWall,
    fromWall(wall) {
      const naive = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
      const found = new Set<number>();
      for (const offset of [beforeMinutes, afterMinutes]) {
        const candidate = naive - offset * MIN;
        if (offsetAt(candidate) === offset) found.add(candidate);
      }
      return [...found].sort((a, b) => a - b);
    },
  };
}

const utc = transitionClock(0, 0, 0);

function spec(expression: string): CronSpec {
  const parsed = parseCron(expression);
  if (!parsed.ok) throw new Error(`cron: expected "${expression}" to parse, got ${parsed.error.code}`);
  return parsed.spec;
}

function next(expression: string, fromIso: string, clock: LocalClock = utc, activeHours: AutoWakeActiveHours | null = null): string | null {
  const ms = nextCronOccurrence(spec(expression), Date.parse(fromIso), { clock, activeHours });
  return ms === null ? null : new Date(ms).toISOString();
}

function expectError(expression: string, code: CronErrorCode, field?: number): void {
  const parsed = parseCron(expression);
  assert(!parsed.ok, `"${expression}" should be rejected`);
  assert(parsed.error.code === code, `"${expression}" code ${parsed.error.code} != ${code}`);
  assert(parsed.error.field === field, `"${expression}" field ${String(parsed.error.field)} != ${String(field)}`);
}

const same = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const setOf = (s: ReadonlySet<number>): number[] => [...s].sort((a, b) => a - b);

export function runCronTests(): { passed: number } {
  let passed = 0;

  // 1. Wildcards, steps, ranges, lists, a-b/n, a/n.
  const every = spec("* * * * *");
  assert(every.minutes.length === 60 && every.hours.length === 24, "wildcards cover the field");
  assert(same(spec("*/15 * * * *").minutes, [0, 15, 30, 45]), "*/15");
  assert(same(spec("0 9-12 * * *").hours, [9, 10, 11, 12]), "a-b range");
  assert(same(spec("0,30,15 * * * *").minutes, [0, 15, 30]), "list sorted");
  assert(same(spec("10-50/20 * * * *").minutes, [10, 30, 50]), "a-b/n");
  assert(same(spec("5/20 * * * *").minutes, [5, 25, 45]), "a/n = a-max/n");
  assert(same(spec("*/60 * * * *").minutes, [0]), "step equal to the field span is allowed");
  assert(next("* * * * *", "2026-01-05T10:00:30Z") === "2026-01-05T10:01:00.000Z", "every minute is strictly after");
  assert(next("*/15 * * * *", "2026-01-05T10:15:00Z") === "2026-01-05T10:30:00.000Z", "same minute is skipped");
  passed += 1;

  // 2. Names (case-insensitive, range ends, steps) and Sunday as 0 or 7.
  const named = spec("0 9 * jan-MAR/2 MON-fri");
  assert(same(setOf(named.months), [1, 3]), "month names with step");
  assert(same(setOf(named.daysOfWeek), [1, 2, 3, 4, 5]), "weekday names");
  assert(same(setOf(spec("0 0 * * 7").daysOfWeek), [0]), "7 is Sunday");
  assert(same(setOf(spec("0 0 * * 0").daysOfWeek), [0]), "0 is Sunday");
  assert(same(setOf(spec("0 0 * * 5-7").daysOfWeek), [0, 5, 6]), "5-7 wraps to Sunday");
  assert(next("0 0 * * 7", "2026-01-05T00:00:00Z") === "2026-01-11T00:00:00.000Z", "next Sunday");
  passed += 1;

  // 3. Vixie day matching: both restricted = OR, either starting with * = AND.
  // 2026-01-01 is a Thursday; Jan 2 is a Friday.
  assert(next("0 0 13 * 5", "2026-01-01T00:00:00Z") === "2026-01-02T00:00:00.000Z", "DOM or DOW when both restricted");
  assert(next("0 0 */2 * 5", "2026-01-01T00:00:00Z") === "2026-01-09T00:00:00.000Z", "*/2 DOM AND Friday");
  assert(next("0 0 13 * *", "2026-01-01T00:00:00Z") === "2026-01-13T00:00:00.000Z", "DOM only");
  assert(next("0 0 * * 5", "2026-01-01T00:00:00Z") === "2026-01-02T00:00:00.000Z", "DOW only");
  passed += 1;

  // 4. Feb 29 fires only in leap years, including across the 2100 gap within the horizon.
  assert(next("0 0 29 2 *", "2026-03-01T00:00:00Z") === "2028-02-29T00:00:00.000Z", "next leap day");
  assert(next("0 0 29 2 *", "2096-03-01T00:00:00Z") === "2104-02-29T00:00:00.000Z", "2100 is not a leap year");
  passed += 1;

  // 5. Error codes with field indexes.
  expectError("", "empty");
  expectError("   ", "empty");
  expectError(`0 0 * * ${"1,".repeat(60)}1`, "too_long");
  expectError("* * * *", "field_count");
  expectError("0 * * * * *", "field_count");
  expectError("@daily", "field_count");
  expectError("60 * * * *", "out_of_range", 0);
  expectError("0 24 * * *", "out_of_range", 1);
  expectError("0 0 0 * *", "out_of_range", 2);
  expectError("0 0 * 13 *", "out_of_range", 3);
  expectError("0 0 * * 8", "out_of_range", 4);
  expectError("5-1 * * * *", "bad_range", 0);
  expectError("0 0 * * FRI-MON", "bad_range", 4);
  expectError("*/0 * * * *", "bad_step", 0);
  expectError("*/61 * * * *", "bad_step", 0);
  expectError("0 */x * * *", "bad_step", 1);
  expectError("0 0 1/ * *", "bad_step", 2);
  expectError("? * * * *", "bad_token", 0);
  expectError("0 0 L * *", "bad_token", 2);
  expectError("0 0 15W * *", "bad_token", 2);
  expectError("0 0 * * 1#2", "bad_token", 4);
  expectError("1,,2 * * * *", "bad_token", 0);
  expectError("MON * * * *", "bad_token", 0);
  expectError("1-2-3 * * * *", "bad_token", 0);
  expectError("1/2/3 * * * *", "bad_step", 0);
  expectError("*/5/2 * * * *", "bad_step", 0);
  expectError("* * * FOO/x *", "bad_step", 3);
  expectError("-5 * * * *", "bad_token", 0);
  expectError("*/a * * * *", "bad_step", 0);
  expectError("*/ * * * *", "bad_step", 0);
  expectError("0 9 * * \u017Fun", "bad_token", 4);
  expectError("0 9 * * FR\u0131", "bad_token", 4);
  expectError("0 9 * * toString", "bad_token", 4);
  assert(normalizeCronExpression("  0   9 *\t* 1-5 ") === "0 9 * * 1-5", "normalized form");
  passed += 1;

  // 6. Impossible schedules never match (bounded search, no spinning).
  const nowMs = Date.parse("2026-01-01T00:00:00Z");
  assert(validateCron("0 0 30 2 *", { nowMs, clock: utc })?.code === "never_matches", "Feb 30");
  assert(validateCron("0 0 31 4,6,9,11 *", { nowMs, clock: utc })?.code === "never_matches", "31st of a 30-day month");
  assert(validateCron("0 0 30 2 1", { nowMs, clock: utc }) === null, "OR with a weekday still matches");
  assert(validateCron("0 9 * * 1-5", { nowMs, clock: utc }) === null, "valid schedule");
  passed += 1;

  // 7. Active hours skip occurrences outside the window (checked on the occurrence's local time).
  const workHours: AutoWakeActiveHours = { startMinute: 9 * 60, endMinute: 18 * 60, weekdays: [1, 2, 3, 4, 5] };
  assert(next("0 7,10 * * *", "2026-01-05T00:00:00Z", utc, workHours) === "2026-01-05T10:00:00.000Z", "7:00 skipped");
  assert(next("0 10 * * *", "2026-01-09T12:00:00Z", utc, workHours) === "2026-01-12T10:00:00.000Z", "weekend skipped");
  assert(validateCron("0 3 * * *", { nowMs, clock: utc, activeHours: workHours })?.code === "never_matches", "never inside hours");
  // An impossible intersection is rejected without scanning dates.
  const lateHour: AutoWakeActiveHours = { startMinute: 23 * 60, endMinute: 23 * 60 + 59, weekdays: [1, 2, 3, 4, 5] };
  const started = performance.now();
  assert(validateCron("* 0-22 * * *", { nowMs, clock: utc, activeHours: lateHour })?.code === "never_matches", "no cron minute inside 23:00-23:59");
  const elapsed = performance.now() - started;
  assert(elapsed < 50, `impossible intersection took ${elapsed.toFixed(1)} ms`);
  const overnight: AutoWakeActiveHours = { startMinute: 22 * 60, endMinute: 6 * 60, weekdays: [5] };
  assert(next("0 2 * * *", "2026-01-05T00:00:00Z", utc, overnight) === "2026-01-10T02:00:00.000Z", "overnight window spills into Saturday");
  passed += 1;

  // 8. DST spring-forward: a missing local time fires once at the first instant after the gap.
  // UTC-8 -> UTC-7 at 2026-03-08 10:00Z (local 02:00 jumps to 03:00).
  const spring = transitionClock(Date.parse("2026-03-08T10:00:00Z"), -480, -420);
  assert(next("30 2 * * *", "2026-03-08T08:00:00Z", spring) === "2026-03-08T10:00:00.000Z", "gap occurrence moves to 03:00");
  assert(next("30 2 * * *", "2026-03-08T10:00:00Z", spring) === "2026-03-09T09:30:00.000Z", "then the next day");
  assert(next("*/15 2 * * *", "2026-03-08T08:00:00Z", spring) === "2026-03-08T10:00:00.000Z", "a gap hour fires once");
  assert(next("*/15 2 * * *", "2026-03-08T10:00:00Z", spring) === "2026-03-09T09:00:00.000Z", "no duplicate after the gap");
  assert(next("0 3 * * *", "2026-03-08T10:00:00Z", spring) === "2026-03-09T10:00:00.000Z", "03:00 merges with the shifted gap fire");
  passed += 1;

  // 9. DST fall-back: a repeated local time fires only at its earliest instant.
  // UTC-7 -> UTC-8 at 2026-11-01 09:00Z (local 01:00-01:59 happens twice).
  const fall = transitionClock(Date.parse("2026-11-01T09:00:00Z"), -420, -480);
  assert(next("30 1 * * *", "2026-11-01T07:00:00Z", fall) === "2026-11-01T08:30:00.000Z", "earliest instant");
  assert(next("30 1 * * *", "2026-11-01T08:30:00Z", fall) === "2026-11-02T09:30:00.000Z", "repeat skipped");
  assert(next("30 1 * * *", "2026-11-01T09:10:00Z", fall) === "2026-11-02T09:30:00.000Z", "inside the repeat: counts as done");
  assert(next("0 * * * *", "2026-11-01T08:30:00Z", fall) === "2026-11-01T10:00:00.000Z", "hourly skips the repeated 01:00");
  passed += 1;

  // 10. Runner timezone: a year of chained daily and hourly searches never throws, stalls, or repeats.
  for (const expression of ["30 2 * * *", "0 * * * *"]) {
    const parsed = spec(expression);
    let cursor = Date.parse("2026-01-01T00:00:00Z");
    const steps = expression === "0 * * * *" ? 24 * 40 : 400;
    for (let i = 0; i < steps; i += 1) {
      const fire = nextCronOccurrence(parsed, cursor, { clock: systemClock });
      assert(fire !== null && fire > cursor, `${expression} advances at step ${i}`);
      cursor = fire;
    }
  }
  const twoAm = systemClock.fromWall({ year: 2026, month: 6, day: 1, hour: 2, minute: 0 });
  assert(twoAm.length >= 1, "system clock resolves an ordinary local time");
  passed += 1;

  return { passed };
}
