/** The shared relative formatter: past times follow the time-format preference, future ones stay relative. */
import type { TranslateFn } from "../../i18n";
import { formatRelative } from "./format";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`format: ${message}`);
}

const t: TranslateFn = (key, params) => `${key}:${String(params?.count ?? "")}`;

export function runFormatTests(): { passed: number } {
  const now = new Date(2026, 5, 10, 15, 0, 0).getTime();
  const at = (year: number, month: number, day: number, hour: number, minute: number): string => new Date(year, month, day, hour, minute).toISOString();
  const today = at(2026, 5, 10, 14, 5);
  const earlier = at(2026, 5, 8, 9, 30);

  assert(formatRelative(t, today, now) === "time.minutesAgo:55", "relative is the default");
  assert(formatRelative(t, today, now, "clock24", "en") === "14:05", "clock24 shows the clock today");
  const old = formatRelative(t, earlier, now, "clock24", "en");
  assert(old.includes("09:30") && /Jun/.test(old) && /8/.test(old), `clock24 adds month and day: ${old}`);
  const full = formatRelative(t, today, now, "full", "en");
  assert(full.includes("2026") && full.includes("14:05"), `full always has date and time: ${full}`);
  const future = at(2026, 5, 10, 17, 0);
  assert(formatRelative(t, future, now, "full", "en") === "time.inHours:2", "future times stay relative");
  assert(formatRelative(null as never, null, now, "full") === "-", "missing time stays a dash");
  return { passed: 6 };
}
